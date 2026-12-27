//! OpenID Connect against the account service, with the `openidconnect`
//! library: authorization code + PKCE S256, ID tokens signed with EdDSA only
//! (SRV-1). Discovery and signing keys are cached; an unknown key ID fetches the
//! keys again, at most once per 30 seconds.

use std::time::{Duration, Instant};

use openidconnect::core::{
    CoreAuthDisplay, CoreAuthPrompt, CoreAuthenticationFlow, CoreErrorResponseType,
    CoreGenderClaim, CoreJsonWebKey, CoreJsonWebKeySet, CoreJweContentEncryptionAlgorithm,
    CoreJwsSigningAlgorithm, CoreProviderMetadata, CoreRevocableToken, CoreRevocationErrorResponse,
    CoreTokenIntrospectionResponse, CoreTokenType,
};
use openidconnect::{
    AdditionalClaims, AuthorizationCode, ClaimsVerificationError, ClientId, ClientSecret,
    CsrfToken, EmptyExtraTokenFields, EndpointMaybeSet, EndpointNotSet, EndpointSet, IdTokenFields,
    IssuerUrl, Nonce, PkceCodeChallenge, PkceCodeVerifier, RedirectUrl, RequestTokenError, Scope,
    SignatureVerificationError, StandardErrorResponse, StandardTokenResponse, TokenResponse,
};
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

use super::registry::{check_url, http};

const METADATA_AGE: Duration = Duration::from_secs(3600);
const REFETCH_EVERY: Duration = Duration::from_secs(30);
const PROBE_AGE: Duration = Duration::from_secs(3);
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Numbers {
    sgen: i64,
    cgen: i64,
}
impl AdditionalClaims for Numbers {}

type Tokens = StandardTokenResponse<
    IdTokenFields<
        Numbers,
        EmptyExtraTokenFields,
        CoreGenderClaim,
        CoreJweContentEncryptionAlgorithm,
        CoreJwsSigningAlgorithm,
    >,
    CoreTokenType,
>;

type Client = openidconnect::Client<
    Numbers,
    CoreAuthDisplay,
    CoreGenderClaim,
    CoreJweContentEncryptionAlgorithm,
    CoreJsonWebKey,
    CoreAuthPrompt,
    StandardErrorResponse<CoreErrorResponseType>,
    Tokens,
    CoreTokenIntrospectionResponse,
    CoreRevocableToken,
    CoreRevocationErrorResponse,
    EndpointSet,
    EndpointNotSet,
    EndpointNotSet,
    EndpointNotSet,
    EndpointMaybeSet,
    EndpointMaybeSet,
>;

struct Cached {
    issuer: String,
    metadata: CoreProviderMetadata,
    fetched: Instant,
    keys_refetched: Option<Instant>,
}

static CACHE: Mutex<Option<Cached>> = Mutex::const_new(None);

/// Who signed in, from a verified ID token.
pub(super) struct Identity {
    pub(super) sub: String,
    pub(super) username: String,
    pub(super) name: String,
    pub(super) sgen: i64,
    pub(super) cgen: i64,
    /// When the person last typed their password, in seconds.
    pub(super) auth_time: i64,
}

pub(super) enum OidcError {
    Unreachable,
    /// The account service does not accept this server's secret any more.
    InvalidClient,
    /// Anything wrong with the code or the token. The text goes to the log
    /// only and never holds a token.
    Refused(&'static str),
}

pub(super) struct Config {
    pub(super) issuer: String,
    pub(super) client_id: String,
    pub(super) client_secret: String,
    pub(super) redirect_uri: String,
}

/// The cached provider metadata; `refetch_keys` asks for new signing keys if
/// the last such request is long enough ago.
async fn metadata(issuer: &str, refetch_keys: bool) -> Result<CoreProviderMetadata, OidcError> {
    check_url(issuer).map_err(|_| OidcError::Refused("issuer address"))?;
    let http = http().map_err(|_| OidcError::Unreachable)?;
    let mut cache = CACHE.lock().await;
    if let Some(c) = cache.as_mut()
        && c.issuer == issuer
        && c.fetched.elapsed() < METADATA_AGE
    {
        if refetch_keys
            && c.keys_refetched
                .is_none_or(|at| at.elapsed() >= REFETCH_EVERY)
        {
            c.keys_refetched = Some(Instant::now());
            let keys = CoreJsonWebKeySet::fetch_async(c.metadata.jwks_uri(), &http)
                .await
                .map_err(|_| OidcError::Unreachable)?;
            c.metadata = c.metadata.clone().set_jwks(keys);
        }
        return Ok(c.metadata.clone());
    }
    let url = IssuerUrl::new(issuer.to_string()).map_err(|_| OidcError::Refused("issuer"))?;
    let metadata = CoreProviderMetadata::discover_async(url, &http)
        .await
        .map_err(|_| OidcError::Unreachable)?;
    // Codes, tokens and secrets only ever travel over HTTPS.
    let endpoints = [
        Some(metadata.authorization_endpoint().url()),
        metadata.token_endpoint().map(|u| u.url()),
        Some(metadata.jwks_uri().url()),
    ];
    for endpoint in endpoints.into_iter().flatten() {
        let safe = endpoint.scheme() == "https"
            || (endpoint.scheme() == "http" && endpoint.host_str() == Some("127.0.0.1"));
        if !safe {
            return Err(OidcError::Refused("insecure endpoint"));
        }
    }
    *cache = Some(Cached {
        issuer: issuer.to_string(),
        metadata: metadata.clone(),
        fetched: Instant::now(),
        keys_refetched: None,
    });
    Ok(metadata)
}

/// With the metadata cached, a browser could be sent to a service that is down,
/// leaving its owner on an error page that is not ours. Ask first; one answer
/// is reused for a few seconds so that sign-in clicks do not add up.
async fn reachable(issuer: &str) -> Result<(), OidcError> {
    static LAST: Mutex<Option<(Instant, String, bool)>> = Mutex::const_new(None);
    let mut last = LAST.lock().await;
    let up = match last.as_ref() {
        Some((at, asked, up)) if at.elapsed() < PROBE_AGE && asked == issuer => *up,
        _ => {
            let url = format!(
                "{}/.well-known/openid-configuration",
                issuer.trim_end_matches('/')
            );
            let answer = http()
                .map_err(|_| OidcError::Unreachable)?
                .get(url)
                .timeout(PROBE_TIMEOUT)
                .send()
                .await;
            let up = answer.is_ok_and(|r| r.status().is_success());
            *last = Some((Instant::now(), issuer.to_string(), up));
            up
        }
    };
    if up {
        Ok(())
    } else {
        Err(OidcError::Unreachable)
    }
}

fn client(config: &Config, metadata: CoreProviderMetadata) -> Result<Client, OidcError> {
    let redirect = RedirectUrl::new(config.redirect_uri.clone())
        .map_err(|_| OidcError::Refused("redirect address"))?;
    Ok(Client::from_provider_metadata(
        metadata,
        ClientId::new(config.client_id.clone()),
        Some(ClientSecret::new(config.client_secret.clone())),
    )
    .set_redirect_uri(redirect))
}

/// Where to send the browser. `fresh` asks for the password again.
pub(super) async fn authorize_url(
    config: &Config,
    state: &str,
    nonce: &str,
    verifier: &str,
    fresh: bool,
) -> Result<String, OidcError> {
    let client = client(config, metadata(&config.issuer, false).await?)?;
    reachable(&config.issuer).await?;
    let challenge =
        PkceCodeChallenge::from_code_verifier_sha256(&PkceCodeVerifier::new(verifier.to_string()));
    let (state, nonce) = (state.to_string(), nonce.to_string());
    let mut request = client
        .authorize_url(
            CoreAuthenticationFlow::AuthorizationCode,
            move || CsrfToken::new(state),
            move || Nonce::new(nonce),
        )
        .add_scope(Scope::new("profile".into()))
        .set_pkce_challenge(challenge);
    if fresh {
        request = request.add_prompt(CoreAuthPrompt::Login);
    }
    let (url, _, _) = request.url();
    Ok(url.to_string())
}

/// Exchange the code and verify the ID token: signature, algorithm, `iss`,
/// `aud`, `exp` and `nonce`.
pub(super) async fn finish(
    config: &Config,
    code: &str,
    nonce: &str,
    verifier: &str,
) -> Result<Identity, OidcError> {
    let http = http().map_err(|_| OidcError::Unreachable)?;
    let oidc = client(config, metadata(&config.issuer, false).await?)?;
    let tokens = oidc
        .exchange_code(AuthorizationCode::new(code.to_string()))
        .map_err(|_| OidcError::Refused("no token endpoint"))?
        .set_pkce_verifier(PkceCodeVerifier::new(verifier.to_string()))
        .request_async(&http)
        .await
        .map_err(|e| match e {
            RequestTokenError::ServerResponse(r)
                if *r.error() == CoreErrorResponseType::InvalidClient =>
            {
                OidcError::InvalidClient
            }
            RequestTokenError::ServerResponse(_) => OidcError::Refused("code refused"),
            RequestTokenError::Request(_) => OidcError::Unreachable,
            _ => OidcError::Refused("token answer unreadable"),
        })?;
    let token = tokens.id_token().ok_or(OidcError::Refused("no ID token"))?;
    let nonce = Nonce::new(nonce.to_string());
    let verify = |oidc: &Client| {
        let verifier = oidc
            .id_token_verifier()
            .set_allowed_algs([CoreJwsSigningAlgorithm::EdDsa]);
        token.claims(&verifier, &nonce).cloned()
    };
    let claims = match verify(&oidc) {
        Err(ClaimsVerificationError::SignatureVerification(
            SignatureVerificationError::NoMatchingKey,
        )) => verify(&client(config, metadata(&config.issuer, true).await?)?),
        other => other,
    }
    .map_err(|_| OidcError::Refused("ID token rejected"))?;
    let username = claims
        .preferred_username()
        .map(|u| u.as_str().to_string())
        .unwrap_or_default();
    let name = claims
        .name()
        .and_then(|n| n.get(None))
        .map(|n| n.as_str().to_string())
        .unwrap_or_else(|| username.clone());
    let sub = claims.subject().as_str();
    if sub.is_empty() || sub.len() > 255 {
        return Err(OidcError::Refused("invalid subject"));
    }
    let numbers = claims.additional_claims();
    Ok(Identity {
        sub: sub.to_string(),
        username,
        name,
        sgen: numbers.sgen,
        cgen: numbers.cgen,
        auth_time: claims.auth_time().map_or(0, |t| t.timestamp()),
    })
}
