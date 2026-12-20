use crate::platform::{App, Error, bad, conflict, digest, forbidden, missing};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::http::{HeaderValue, header};
use axum::response::IntoResponse;
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::Digest;
use sha2::Sha256;
use sqlx::Row;
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

use std::fmt;
use std::fs::File;
use std::io::Read as _;
use std::sync::OnceLock;
use std::time::Duration;

const DEV_OAUTH_ORIGIN: &str = "http://127.0.0.1:39743";
const STATE_COOKIE_NAME: &str = "synalogue_oauth_state";
const STATE_COOKIE_PATH: &str = "/api/v1/oauth";
const STATE_TTL_SECONDS: i32 = 600;
const RANDOM_TOKEN_BYTES: usize = 32;
const MAX_INVITE_LEN: usize = 256;
const MAX_CODE_LEN: usize = 2048;
const MAX_STATE_LEN: usize = 256;
const HTTP_TIMEOUT: Duration = Duration::from_secs(10);
const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_WORKSPACE_NAME: &str = "개인 워크스페이스";
const OAUTH_USER_AGENT: &str = "SynaLogue-OAuth/1.0";

const GOOGLE_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL: &str = "https://openidconnect.googleapis.com/v1/userinfo";

const GITHUB_AUTH_URL: &str = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL: &str = "https://github.com/login/oauth/access_token";
const GITHUB_USER_URL: &str = "https://api.github.com/user";
const GITHUB_EMAILS_URL: &str = "https://api.github.com/user/emails";

static HTTP_CLIENT: OnceLock<Result<reqwest::Client, ()>> = OnceLock::new();

pub fn routes() -> Router<App> {
    Router::new()
        .route("/oauth/providers", get(list_providers))
        .route("/oauth/{provider}/start", post(start_oauth))
        .route("/oauth/{provider}/callback", get(callback_oauth))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Provider {
    Google,
    Github,
}

impl Provider {
    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "google" => Some(Self::Google),
            "github" => Some(Self::Github),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Google => "google",
            Self::Github => "github",
        }
    }
}

#[derive(Clone)]
struct ProviderCredentials {
    client_id: String,
    client_secret: String,
}

impl fmt::Debug for ProviderCredentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProviderCredentials")
            .field("client_id", &self.client_id)
            .field("client_secret", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Debug)]
struct OAuthConfig {
    origin: String,
    google: Option<ProviderCredentials>,
    github: Option<ProviderCredentials>,
}

impl OAuthConfig {
    fn from_env() -> Option<Self> {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    fn from_lookup<F>(lookup: F) -> Option<Self>
    where
        F: Fn(&str) -> Option<String>,
    {
        let raw_origin = lookup("OAUTH_ORIGIN")?;
        let origin = validate_origin(&raw_origin).ok()?;

        let google = load_credentials(lookup("GOOGLE_CLIENT_ID"), lookup("GOOGLE_CLIENT_SECRET"));
        let github = load_credentials(lookup("GITHUB_CLIENT_ID"), lookup("GITHUB_CLIENT_SECRET"));

        Some(Self {
            origin,
            google,
            github,
        })
    }

    fn enabled_providers(&self) -> Vec<&'static str> {
        let mut enabled = Vec::with_capacity(2);
        if self.google.is_some() {
            enabled.push(Provider::Google.as_str());
        }
        if self.github.is_some() {
            enabled.push(Provider::Github.as_str());
        }
        enabled
    }

    fn credentials(&self, provider: Provider) -> Option<&ProviderCredentials> {
        match provider {
            Provider::Google => self.google.as_ref(),
            Provider::Github => self.github.as_ref(),
        }
    }

    fn redirect_uri(&self, provider: Provider) -> String {
        format!(
            "{}/api/v1/oauth/{}/callback",
            self.origin,
            provider.as_str()
        )
    }

    fn is_secure_origin(&self) -> bool {
        self.origin.starts_with("https://")
    }
}

fn load_credentials(
    client_id: Option<String>,
    client_secret: Option<String>,
) -> Option<ProviderCredentials> {
    let client_id = client_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())?;
    let client_secret = client_secret
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())?;
    if client_id.chars().any(char::is_control) || client_secret.chars().any(char::is_control) {
        return None;
    }
    Some(ProviderCredentials {
        client_id,
        client_secret,
    })
}

#[derive(Deserialize, Default)]
struct StartInput {
    #[serde(default)]
    invite: Option<String>,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    display_name: Option<String>,
}

#[derive(Deserialize)]
struct CallbackQuery {
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

struct ValidatedStart {
    invite_hash: Option<Vec<u8>>,
    desired_username: Option<String>,
    desired_display_name: Option<String>,
}

struct ConsumedState {
    pkce_verifier: String,
    invite_hash: Option<Vec<u8>>,
    desired_username: Option<String>,
    desired_display_name: Option<String>,
}

impl fmt::Debug for ConsumedState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConsumedState")
            .field("pkce_verifier", &"[REDACTED]")
            .field("has_invite", &self.invite_hash.is_some())
            .field("desired_username", &self.desired_username)
            .field("desired_display_name", &self.desired_display_name)
            .finish()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct VerifiedProfile {
    provider: Provider,
    subject: String,
    email: String,
    name: Option<String>,
    login_hint: Option<String>,
}

#[derive(Deserialize)]
struct GoogleTokenResponse {
    #[serde(default)]
    access_token: Option<String>,
}

impl fmt::Debug for GoogleTokenResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GoogleTokenResponse")
            .field("has_access_token", &self.access_token.is_some())
            .finish()
    }
}

#[derive(Deserialize)]
struct GoogleUserInfo {
    #[serde(default)]
    sub: String,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    email_verified: Option<bool>,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Deserialize)]
struct GitHubTokenResponse {
    #[serde(default)]
    access_token: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

impl fmt::Debug for GitHubTokenResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GitHubTokenResponse")
            .field("has_access_token", &self.access_token.is_some())
            .field("error", &self.error)
            .finish()
    }
}

#[derive(Deserialize)]
struct GitHubUser {
    id: u64,
    #[serde(default)]
    login: String,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Deserialize)]
struct GitHubEmail {
    email: String,
    primary: bool,
    verified: bool,
}

async fn list_providers() -> Result<Json<Value>, Error> {
    let providers = OAuthConfig::from_env()
        .map(|cfg| cfg.enabled_providers())
        .unwrap_or_default();
    Ok(Json(json!(providers)))
}

async fn start_oauth(
    State(a): State<App>,
    Path(provider_raw): Path<String>,
    Json(input): Json<StartInput>,
) -> Result<Response, Error> {
    let provider = Provider::parse(&provider_raw).ok_or_else(missing)?;
    let config = load_active_config(provider)?;
    let validated = validate_start_input(input)?;

    let state = generate_random_token()?;
    let pkce_verifier = generate_random_token()?;
    let challenge = pkce_challenge(&pkce_verifier);
    let hashed_state = hash_state(&state);
    let authorize_url = build_authorize_url(&config, provider, &state, &challenge)?;

    sqlx::query("SELECT app.oauth_create_state($1, $2, $3, $4, $5, $6, $7)")
        .bind(&hashed_state)
        .bind(provider.as_str())
        .bind(&pkce_verifier)
        .bind(validated.invite_hash.as_deref())
        .bind(validated.desired_username.as_deref())
        .bind(validated.desired_display_name.as_deref())
        .bind(STATE_TTL_SECONDS)
        .execute(&a.pool)
        .await?;

    let cookie_value =
        HeaderValue::from_str(&build_state_cookie(&state, config.is_secure_origin()))
            .map_err(|_| bad("OAuth 상태 쿠키를 생성할 수 없습니다."))?;

    let mut response = (StatusCode::OK, Json(json!({ "url": authorize_url }))).into_response();
    let headers = response.headers_mut();
    headers.append(header::SET_COOKIE, cookie_value);
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    Ok(response)
}

async fn callback_oauth(
    State(a): State<App>,
    h: HeaderMap,
    Path(provider_raw): Path<String>,
    Query(query): Query<CallbackQuery>,
) -> Result<Response, Error> {
    let provider = Provider::parse(&provider_raw).ok_or_else(missing)?;
    let config = load_active_config(provider)?;
    let creds = config
        .credentials(provider)
        .ok_or_else(|| bad("해당 OAuth 제공자가 활성화되어 있지 않습니다."))?;

    let cookie_state = extract_cookie(&h, STATE_COOKIE_NAME)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= MAX_STATE_LEN);

    let query_state = query
        .state
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= MAX_STATE_LEN);

    if query.error.is_some() {
        if let (Some(cs), Some(qs)) = (cookie_state, query_state)
            && ct_eq(cs.as_bytes(), qs.as_bytes())
        {
            let _ = consume_state(&a.pool, &hash_state(qs), provider).await;
        }
        return Err(bad("OAuth 인증이 취소되었거나 거부되었습니다."));
    }

    let cookie_state = cookie_state.ok_or_else(|| bad("OAuth 상태 쿠키가 없습니다."))?;
    let query_state = query_state.ok_or_else(|| bad("OAuth 상태 값이 누락되었습니다."))?;

    if !ct_eq(cookie_state.as_bytes(), query_state.as_bytes()) {
        return Err(forbidden());
    }

    let code = query
        .code
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= MAX_CODE_LEN && !s.chars().any(char::is_control))
        .ok_or_else(|| bad("OAuth 인증 코드가 유효하지 않습니다."))?;

    let consumed = consume_state(&a.pool, &hash_state(query_state), provider)
        .await?
        .ok_or_else(|| bad("OAuth 인증 요청이 만료되었거나 이미 사용되었습니다."))?;

    let profile = match provider {
        Provider::Google => exchange_google(&config, creds, code, &consumed.pkce_verifier).await?,
        Provider::Github => exchange_github(&config, creds, code, &consumed.pkce_verifier).await?,
    };

    let mut tx = a.pool.begin().await?;
    let existing_user_id: Option<Uuid> =
        sqlx::query_scalar("SELECT app.oauth_lookup_identity($1, $2)")
            .bind(provider.as_str())
            .bind(&profile.subject)
            .fetch_one(&mut *tx)
            .await?;

    let session_response = match existing_user_id {
        Some(user_id) => {
            if consumed.invite_hash.is_some() {
                return Err(conflict(
                    "이미 가입된 OAuth 계정입니다. 일반 로그인을 이용해 주세요.",
                ));
            }
            login_existing_user(tx, user_id, &profile).await?
        }
        None => {
            let invite_hash = consumed.invite_hash.as_deref().ok_or_else(|| {
                bad("등록된 OAuth 계정이 없습니다. 초대 코드를 사용해 가입해 주세요.")
            })?;
            signup_with_invite(
                tx,
                &profile,
                invite_hash,
                consumed.desired_username.as_deref(),
                consumed.desired_display_name.as_deref(),
            )
            .await?
        }
    };

    build_callback_redirect(session_response, config.is_secure_origin())
}

async fn consume_state(
    pool: &PgPool,
    hashed_state: &[u8],
    provider: Provider,
) -> Result<Option<ConsumedState>, Error> {
    let row = sqlx::query(
        "SELECT pkce_verifier, invite_hash, desired_username, desired_display_name \
         FROM app.oauth_consume_state($1, $2)",
    )
    .bind(hashed_state)
    .bind(provider.as_str())
    .fetch_optional(pool)
    .await?;

    let Some(row) = row else {
        return Ok(None);
    };

    Ok(Some(ConsumedState {
        pkce_verifier: row.try_get("pkce_verifier")?,
        invite_hash: row.try_get("invite_hash")?,
        desired_username: row.try_get("desired_username")?,
        desired_display_name: row.try_get("desired_display_name")?,
    }))
}

async fn login_existing_user(
    mut tx: Transaction<'static, Postgres>,
    user_id: Uuid,
    profile: &VerifiedProfile,
) -> Result<Response, Error> {
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(user_id.to_string())
        .execute(&mut *tx)
        .await?;

    let account_row = sqlx::query(
        "SELECT state, app.current_user_id() AS active_uid FROM app.users WHERE id = $1",
    )
    .bind(user_id)
    .fetch_optional(&mut *tx)
    .await?;

    let Some(row) = account_row else {
        return Err(forbidden());
    };
    let state: String = row.try_get("state")?;
    let active_uid: Option<Uuid> = row.try_get("active_uid")?;
    if state != "active" || active_uid != Some(user_id) {
        return Err(forbidden());
    }

    sqlx::query(
        "UPDATE app.oauth_identities \
         SET email = $1, last_login_at = now() \
         WHERE user_id = $2 AND provider = $3 AND provider_subject = $4",
    )
    .bind(&profile.email)
    .bind(user_id)
    .bind(profile.provider.as_str())
    .bind(&profile.subject)
    .execute(&mut *tx)
    .await?;

    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $1)")
        .bind(user_id)
        .bind("oauth.login")
        .execute(&mut *tx)
        .await?;

    super::accounts::session(tx, user_id).await
}

async fn signup_with_invite(
    mut tx: Transaction<'static, Postgres>,
    profile: &VerifiedProfile,
    invite_hash: &[u8],
    desired_username: Option<&str>,
    desired_display_name: Option<&str>,
) -> Result<Response, Error> {
    let email_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM app.users WHERE lower(email) = lower($1))",
    )
    .bind(&profile.email)
    .fetch_one(&mut *tx)
    .await?;

    if email_exists {
        return Err(conflict(
            "이미 등록된 이메일 주소입니다. 기존 계정으로 로그인해 주세요.",
        ));
    }

    let user_id: Uuid =
        match sqlx::query_scalar("INSERT INTO app.users (email) VALUES ($1) RETURNING id")
            .bind(&profile.email)
            .fetch_one(&mut *tx)
            .await
        {
            Ok(id) => id,
            Err(err) if is_unique_violation(&err) => {
                return Err(conflict(
                    "이미 등록된 이메일 주소입니다. 기존 계정으로 로그인해 주세요.",
                ));
            }
            Err(err) => return Err(err.into()),
        };

    let claimed: bool = sqlx::query_scalar("SELECT app.claim_invite($1, $2)")
        .bind(invite_hash)
        .bind(user_id)
        .fetch_one(&mut *tx)
        .await?;

    if !claimed {
        return Err(bad("유효하지 않거나 이미 사용된 초대 코드입니다."));
    }

    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(user_id.to_string())
        .execute(&mut *tx)
        .await?;

    insert_user_profile(
        &mut tx,
        user_id,
        desired_username,
        desired_display_name,
        profile,
    )
    .await?;

    sqlx::query("INSERT INTO app.user_storage_quotas (user_id) VALUES ($1)")
        .bind(user_id)
        .execute(&mut *tx)
        .await?;

    sqlx::query("INSERT INTO app.user_workspaces (owner_user_id, name) VALUES ($1, $2)")
        .bind(user_id)
        .bind(DEFAULT_WORKSPACE_NAME)
        .execute(&mut *tx)
        .await?;

    sqlx::query("INSERT INTO app.vaults (owner_user_id) VALUES ($1)")
        .bind(user_id)
        .execute(&mut *tx)
        .await?;

    match sqlx::query(
        "INSERT INTO app.oauth_identities \
         (user_id, provider, provider_subject, email, email_verified) \
         VALUES ($1, $2, $3, $4, true)",
    )
    .bind(user_id)
    .bind(profile.provider.as_str())
    .bind(&profile.subject)
    .bind(&profile.email)
    .execute(&mut *tx)
    .await
    {
        Ok(_) => {}
        Err(err) if is_unique_violation(&err) => {
            return Err(conflict("이미 연결된 OAuth 계정입니다."));
        }
        Err(err) => return Err(err.into()),
    }

    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $1)")
        .bind(user_id)
        .bind("oauth.signup")
        .execute(&mut *tx)
        .await?;

    super::accounts::session(tx, user_id).await
}

async fn insert_user_profile(
    tx: &mut Transaction<'static, Postgres>,
    user_id: Uuid,
    desired_username: Option<&str>,
    desired_display_name: Option<&str>,
    profile: &VerifiedProfile,
) -> Result<String, Error> {
    if let Some(username) = desired_username {
        let display_name = derive_display_name(desired_display_name, profile, username);
        match sqlx::query(
            "INSERT INTO app.user_profiles (user_id, username, display_name) VALUES ($1, $2, $3)",
        )
        .bind(user_id)
        .bind(username)
        .bind(&display_name)
        .execute(&mut **tx)
        .await
        {
            Ok(_) => return Ok(username.to_string()),
            Err(err) if is_unique_violation(&err) => {
                return Err(conflict("이미 사용 중인 사용자 이름입니다."));
            }
            Err(err) => return Err(err.into()),
        }
    }

    let base = derive_username_base(profile);
    for attempt in 0..6 {
        let candidate = if attempt == 0 {
            base.clone()
        } else {
            let suffix = generate_random_suffix(5)?;
            let max_prefix = 32 - 1 - suffix.len();
            let prefix: String = base.chars().take(max_prefix).collect();
            let prefix = prefix.trim_end_matches(|c| c == '_' || c == '-');
            if prefix.is_empty() {
                format!("user_{suffix}")
            } else {
                format!("{prefix}_{suffix}")
            }
        };
        let display_name = derive_display_name(desired_display_name, profile, &candidate);

        sqlx::query("SAVEPOINT sp_oauth_profile")
            .execute(&mut **tx)
            .await?;

        match sqlx::query(
            "INSERT INTO app.user_profiles (user_id, username, display_name) VALUES ($1, $2, $3)",
        )
        .bind(user_id)
        .bind(&candidate)
        .bind(&display_name)
        .execute(&mut **tx)
        .await
        {
            Ok(_) => {
                sqlx::query("RELEASE SAVEPOINT sp_oauth_profile")
                    .execute(&mut **tx)
                    .await?;
                return Ok(candidate);
            }
            Err(err) if is_unique_violation(&err) => {
                sqlx::query("ROLLBACK TO SAVEPOINT sp_oauth_profile")
                    .execute(&mut **tx)
                    .await?;
                sqlx::query("RELEASE SAVEPOINT sp_oauth_profile")
                    .execute(&mut **tx)
                    .await?;
            }
            Err(err) => return Err(err.into()),
        }
    }

    Err(conflict(
        "사용 가능한 사용자 이름을 자동 생성하지 못했습니다. 사용자 이름을 직접 입력해 주세요.",
    ))
}

async fn exchange_google(
    config: &OAuthConfig,
    creds: &ProviderCredentials,
    code: &str,
    code_verifier: &str,
) -> Result<VerifiedProfile, Error> {
    let client = http_client()?;
    let redirect_uri = config.redirect_uri(Provider::Google);

    let token_res = client
        .post(GOOGLE_TOKEN_URL)
        .header(header::ACCEPT, "application/json")
        .form(&[
            ("code", code),
            ("client_id", creds.client_id.as_str()),
            ("client_secret", creds.client_secret.as_str()),
            ("redirect_uri", redirect_uri.as_str()),
            ("grant_type", "authorization_code"),
            ("code_verifier", code_verifier),
        ])
        .send()
        .await
        .map_err(|_| bad("Google 인증 서버와 통신하지 못했습니다."))?;

    if !token_res.status().is_success() {
        return Err(bad("Google 인증 토큰 교환에 실패했습니다."));
    }

    let token_body: GoogleTokenResponse = token_res
        .json()
        .await
        .map_err(|_| bad("Google 토큰 응답을 해석하지 못했습니다."))?;

    let access_token = token_body
        .access_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| bad("Google 액세스 토큰을 받지 못했습니다."))?;

    let info_res = client
        .get(GOOGLE_USERINFO_URL)
        .header(header::ACCEPT, "application/json")
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|_| bad("Google 사용자 정보를 가져오지 못했습니다."))?;

    if !info_res.status().is_success() {
        return Err(bad("Google 사용자 정보 조회에 실패했습니다."));
    }

    let userinfo: GoogleUserInfo = info_res
        .json()
        .await
        .map_err(|_| bad("Google 사용자 정보 응답을 해석하지 못했습니다."))?;

    verify_google_userinfo(userinfo)
}

async fn exchange_github(
    config: &OAuthConfig,
    creds: &ProviderCredentials,
    code: &str,
    code_verifier: &str,
) -> Result<VerifiedProfile, Error> {
    let client = http_client()?;
    let redirect_uri = config.redirect_uri(Provider::Github);

    let token_res = client
        .post(GITHUB_TOKEN_URL)
        .header(header::ACCEPT, "application/json")
        .form(&[
            ("code", code),
            ("client_id", creds.client_id.as_str()),
            ("client_secret", creds.client_secret.as_str()),
            ("redirect_uri", redirect_uri.as_str()),
            ("code_verifier", code_verifier),
        ])
        .send()
        .await
        .map_err(|_| bad("GitHub 인증 서버와 통신하지 못했습니다."))?;

    if !token_res.status().is_success() {
        return Err(bad("GitHub 인증 토큰 교환에 실패했습니다."));
    }

    let token_body: GitHubTokenResponse = token_res
        .json()
        .await
        .map_err(|_| bad("GitHub 토큰 응답을 해석하지 못했습니다."))?;

    if token_body.error.is_some() {
        return Err(bad("GitHub 인증 토큰 교환이 거부되었습니다."));
    }

    let access_token = token_body
        .access_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| bad("GitHub 액세스 토큰을 받지 못했습니다."))?;

    let user_res = client
        .get(GITHUB_USER_URL)
        .header(header::ACCEPT, "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|_| bad("GitHub 사용자 정보를 가져오지 못했습니다."))?;

    if !user_res.status().is_success() {
        return Err(bad("GitHub 사용자 정보 조회에 실패했습니다."));
    }

    let user: GitHubUser = user_res
        .json()
        .await
        .map_err(|_| bad("GitHub 사용자 정보 응답을 해석하지 못했습니다."))?;

    let emails_res = client
        .get(GITHUB_EMAILS_URL)
        .header(header::ACCEPT, "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|_| bad("GitHub 이메일 정보를 가져오지 못했습니다."))?;

    if !emails_res.status().is_success() {
        return Err(bad("GitHub 이메일 정보 조회에 실패했습니다."));
    }

    let emails: Vec<GitHubEmail> = emails_res
        .json()
        .await
        .map_err(|_| bad("GitHub 이메일 응답을 해석하지 못했습니다."))?;

    verify_github_profile(user, emails)
}

fn http_client() -> Result<&'static reqwest::Client, Error> {
    let result = HTTP_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(HTTP_TIMEOUT)
            .connect_timeout(HTTP_CONNECT_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(OAUTH_USER_AGENT)
            .build()
            .map_err(|_| ())
    });

    result
        .as_ref()
        .map_err(|_| bad("OAuth HTTP 클라이언트를 초기화하지 못했습니다."))
}

fn load_active_config(provider: Provider) -> Result<OAuthConfig, Error> {
    let config =
        OAuthConfig::from_env().ok_or_else(|| bad("OAuth 기능이 설정되어 있지 않습니다."))?;
    if config.credentials(provider).is_none() {
        return Err(bad("해당 OAuth 제공자가 활성화되어 있지 않습니다."));
    }
    Ok(config)
}

fn validate_start_input(input: StartInput) -> Result<ValidatedStart, Error> {
    let invite = normalize_optional_str(input.invite);
    let raw_username = normalize_optional_str(input.username);
    let raw_display_name = normalize_optional_str(input.display_name);

    let Some(invite_code) = invite else {
        if raw_username.is_some() || raw_display_name.is_some() {
            return Err(bad("초대 코드를 입력해야 새 계정을 만들 수 있습니다."));
        }
        return Ok(ValidatedStart {
            invite_hash: None,
            desired_username: None,
            desired_display_name: None,
        });
    };

    if invite_code.len() > MAX_INVITE_LEN || invite_code.chars().any(char::is_control) {
        return Err(bad("초대 코드 형식이 올바르지 않습니다."));
    }

    let desired_username = match raw_username {
        Some(u) => Some(validate_username(&u)?),
        None => None,
    };

    let desired_display_name = match raw_display_name {
        Some(name) => Some(validate_display_name(&name)?),
        None => None,
    };

    Ok(ValidatedStart {
        invite_hash: Some(digest(&invite_code)),
        desired_username,
        desired_display_name,
    })
}

fn verify_google_userinfo(info: GoogleUserInfo) -> Result<VerifiedProfile, Error> {
    let subject = info.sub.trim();
    if subject.is_empty() || subject.len() > 255 || subject.chars().any(char::is_control) {
        return Err(bad("Google 계정 식별자가 유효하지 않습니다."));
    }

    if info.email_verified != Some(true) {
        return Err(bad(
            "이메일 인증이 완료된 Google 계정만 사용할 수 있습니다.",
        ));
    }

    let raw_email = info
        .email
        .as_deref()
        .ok_or_else(|| bad("Google 계정에서 이메일 정보를 찾을 수 없습니다."))?;
    let email = validate_email(raw_email)?;
    let name = sanitize_optional_display_name(info.name.as_deref());

    Ok(VerifiedProfile {
        provider: Provider::Google,
        subject: subject.to_string(),
        email,
        name,
        login_hint: None,
    })
}

fn verify_github_profile(
    user: GitHubUser,
    emails: Vec<GitHubEmail>,
) -> Result<VerifiedProfile, Error> {
    if user.id == 0 {
        return Err(bad("GitHub 계정 식별자가 유효하지 않습니다."));
    }

    let primary_verified = emails
        .into_iter()
        .find(|e| e.primary && e.verified)
        .ok_or_else(|| bad("인증된 기본 이메일이 설정된 GitHub 계정만 사용할 수 있습니다."))?;

    let email = validate_email(&primary_verified.email)?;
    let name = sanitize_optional_display_name(user.name.as_deref());
    let login_hint = normalize_optional_str(Some(user.login));

    Ok(VerifiedProfile {
        provider: Provider::Github,
        subject: user.id.to_string(),
        email,
        name,
        login_hint,
    })
}

fn build_authorize_url(
    config: &OAuthConfig,
    provider: Provider,
    state: &str,
    code_challenge: &str,
) -> Result<String, Error> {
    let creds = config
        .credentials(provider)
        .ok_or_else(|| bad("해당 OAuth 제공자가 활성화되어 있지 않습니다."))?;
    let redirect_uri = config.redirect_uri(provider);

    let (base_url, scope, extra_params): (&str, &str, &[(&str, &str)]) = match provider {
        Provider::Google => (
            GOOGLE_AUTH_URL,
            "openid email profile",
            &[("prompt", "select_account")],
        ),
        Provider::Github => (GITHUB_AUTH_URL, "read:user user:email", &[]),
    };

    let mut params = vec![
        ("client_id", creds.client_id.as_str()),
        ("redirect_uri", redirect_uri.as_str()),
        ("response_type", "code"),
        ("scope", scope),
        ("state", state),
        ("code_challenge", code_challenge),
        ("code_challenge_method", "S256"),
    ];
    params.extend_from_slice(extra_params);

    let query = params
        .into_iter()
        .map(|(k, v)| format!("{}={}", percent_encode(k), percent_encode(v)))
        .collect::<Vec<_>>()
        .join("&");

    Ok(format!("{base_url}?{query}"))
}

fn build_callback_redirect(session_response: Response, secure: bool) -> Result<Response, Error> {
    let mut response = StatusCode::SEE_OTHER.into_response();
    let headers = response.headers_mut();
    headers.insert(header::LOCATION, HeaderValue::from_static("/"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::PRAGMA, HeaderValue::from_static("no-cache"));

    for cookie in session_response.headers().get_all(header::SET_COOKIE) {
        headers.append(header::SET_COOKIE, cookie.clone());
    }

    let clear_cookie = HeaderValue::from_str(&build_clear_state_cookie(secure))
        .map_err(|_| bad("응답 쿠키 헤더를 생성할 수 없습니다."))?;
    headers.append(header::SET_COOKIE, clear_cookie);

    Ok(response)
}

pub(super) fn validate_origin(raw: &str) -> Result<String, &'static str> {
    if raw.is_empty() || raw.len() > 255 || raw != raw.trim() {
        return Err("invalid origin whitespace or length");
    }
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("invalid origin characters");
    }
    if raw == DEV_OAUTH_ORIGIN {
        return Ok(raw.to_string());
    }

    let Some(authority) = raw.strip_prefix("https://") else {
        return Err("origin must be https or exact dev origin");
    };
    if authority.is_empty()
        || authority.contains('/')
        || authority.contains('?')
        || authority.contains('#')
        || authority.contains('@')
        || authority.contains('\\')
    {
        return Err("origin must not contain path, query, fragment, or userinfo");
    }

    let (host, port_opt) = match authority.rsplit_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (authority, None),
    };

    if let Some(port_str) = port_opt {
        if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
            return Err("invalid port");
        }
        let port: u16 = port_str.parse().map_err(|_| "port out of range")?;
        if port == 0 {
            return Err("port must be non-zero");
        }
    }

    if !is_valid_hostname(host) {
        return Err("invalid host");
    }

    Ok(raw.to_string())
}

fn is_valid_hostname(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 || host.starts_with('.') || host.ends_with('.') {
        return false;
    }
    for label in host.split('.') {
        if label.is_empty() || label.len() > 63 {
            return false;
        }
        let bytes = label.as_bytes();
        if !bytes[0].is_ascii_alphanumeric() || !bytes[bytes.len() - 1].is_ascii_alphanumeric() {
            return false;
        }
        if !bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
        {
            return false;
        }
    }
    true
}

fn generate_random_bytes(len: usize) -> Result<Vec<u8>, Error> {
    let mut buf = vec![0u8; len];
    let mut file =
        File::open("/dev/urandom").map_err(|_| bad("안전한 난수 생성기를 열 수 없습니다."))?;
    file.read_exact(&mut buf)
        .map_err(|_| bad("안전한 난수를 생성하지 못했습니다."))?;
    Ok(buf)
}

fn generate_random_token() -> Result<String, Error> {
    let bytes = generate_random_bytes(RANDOM_TOKEN_BYTES)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn generate_random_suffix(len: usize) -> Result<String, Error> {
    const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let bytes = generate_random_bytes(len)?;
    let mut out = String::with_capacity(len);
    for b in bytes {
        out.push(ALPHABET[(b as usize) % ALPHABET.len()] as char);
    }
    Ok(out)
}

fn pkce_challenge(verifier: &str) -> String {
    let digest_bytes = Sha256::digest(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest_bytes)
}

fn hash_state(state: &str) -> Vec<u8> {
    Sha256::digest(state.as_bytes()).to_vec()
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

fn build_state_cookie(state: &str, secure: bool) -> String {
    let secure_attr = if secure { "; Secure" } else { "" };
    format!(
        "{STATE_COOKIE_NAME}={state}; HttpOnly; SameSite=Lax; Path={STATE_COOKIE_PATH}; Max-Age={STATE_TTL_SECONDS}{secure_attr}"
    )
}

fn build_clear_state_cookie(secure: bool) -> String {
    let secure_attr = if secure { "; Secure" } else { "" };
    format!(
        "{STATE_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path={STATE_COOKIE_PATH}; Max-Age=0{secure_attr}"
    )
}

fn extract_cookie<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    for header_val in headers.get_all(header::COOKIE) {
        let Ok(raw) = header_val.to_str() else {
            continue;
        };
        for part in raw.split(';') {
            let trimmed = part.trim();
            if let Some((k, v)) = trimmed.split_once('=')
                && k.trim() == name
            {
                return Some(v.trim());
            }
        }
    }
    None
}

fn percent_encode(input: &str) -> String {
    let mut encoded = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                encoded.push(byte as char);
            }
            _ => {
                const HEX: &[u8; 16] = b"0123456789ABCDEF";
                encoded.push('%');
                encoded.push(HEX[(byte >> 4) as usize] as char);
                encoded.push(HEX[(byte & 0x0F) as usize] as char);
            }
        }
    }
    encoded
}

fn normalize_optional_str(input: Option<String>) -> Option<String> {
    input.and_then(|s| {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

fn validate_username(raw: &str) -> Result<String, Error> {
    let normalized = raw.trim().to_ascii_lowercase();
    let bytes = normalized.as_bytes();
    if bytes.len() < 3 || bytes.len() > 32 {
        return Err(bad("사용자 이름은 3~32자여야 합니다."));
    }
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return Err(bad(
            "사용자 이름은 영문 소문자 또는 숫자로 시작해야 합니다.",
        ));
    }
    if !bytes[bytes.len() - 1].is_ascii_lowercase() && !bytes[bytes.len() - 1].is_ascii_digit() {
        return Err(bad("사용자 이름은 영문 소문자 또는 숫자로 끝나야 합니다."));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
    {
        return Err(bad(
            "사용자 이름은 영문 소문자, 숫자, 밑줄(_), 하이픈(-)만 사용할 수 있습니다.",
        ));
    }
    Ok(normalized)
}

fn validate_display_name(raw: &str) -> Result<String, Error> {
    let trimmed = raw.trim();
    let count = trimmed.chars().count();
    if count == 0 || count > 80 {
        return Err(bad("표시 이름은 1~80자여야 합니다."));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(bad("표시 이름에 제어 문자를 사용할 수 없습니다."));
    }
    Ok(trimmed.to_string())
}

fn sanitize_optional_display_name(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(80)
        .collect();
    let cleaned = cleaned.trim();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned.to_string())
    }
}

fn validate_email(raw: &str) -> Result<String, Error> {
    let normalized = raw.trim().to_ascii_lowercase();
    if normalized.len() < 3 || normalized.len() > 320 {
        return Err(bad("이메일 주소 형식이 올바르지 않습니다."));
    }
    if !normalized.is_ascii()
        || normalized
            .chars()
            .any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(bad("이메일 주소에 허용되지 않는 문자가 포함되어 있습니다."));
    }
    let Some((local, domain)) = normalized.split_once('@') else {
        return Err(bad("이메일 주소 형식이 올바르지 않습니다."));
    };
    if local.is_empty()
        || local.len() > 64
        || domain.is_empty()
        || domain.contains('@')
        || !domain.contains('.')
        || !is_valid_hostname(domain)
    {
        return Err(bad("이메일 주소 형식이 올바르지 않습니다."));
    }
    Ok(normalized)
}

fn derive_username_base(profile: &VerifiedProfile) -> String {
    let seed = profile
        .login_hint
        .as_deref()
        .or_else(|| profile.email.split('@').next())
        .unwrap_or("user");

    let mut cleaned = String::with_capacity(24);
    let mut last_sep = false;
    for ch in seed.chars() {
        if cleaned.len() >= 24 {
            break;
        }
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_lowercase() || lower.is_ascii_digit() {
            cleaned.push(lower);
            last_sep = false;
        } else if (lower == '_' || lower == '-' || lower == '.') && !cleaned.is_empty() && !last_sep
        {
            cleaned.push('_');
            last_sep = true;
        }
    }

    let trimmed = cleaned.trim_matches(|c| c == '_' || c == '-').to_string();
    if trimmed.len() >= 3 {
        trimmed
    } else if trimmed.is_empty() {
        "user".to_string()
    } else {
        format!("u_{trimmed}")
    }
}

fn derive_display_name(
    desired_display_name: Option<&str>,
    profile: &VerifiedProfile,
    fallback_username: &str,
) -> String {
    if let Some(name) = desired_display_name
        && !name.trim().is_empty()
    {
        return name.trim().to_string();
    }
    if let Some(name) = profile.name.as_deref()
        && !name.trim().is_empty()
    {
        return name.trim().to_string();
    }
    fallback_username.to_string()
}

fn is_unique_violation(err: &sqlx::Error) -> bool {
    match err {
        sqlx::Error::Database(db_err) => db_err.code().as_deref() == Some("23505"),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        GITHUB_AUTH_URL, GOOGLE_AUTH_URL, GitHubEmail, GitHubUser, GoogleUserInfo, OAuthConfig,
        Provider, STATE_COOKIE_NAME, StartInput, VerifiedProfile, build_authorize_url,
        build_callback_redirect, build_clear_state_cookie, build_state_cookie, ct_eq,
        derive_username_base, extract_cookie, generate_random_token, pkce_challenge,
        validate_origin, validate_start_input, validate_username, verify_github_profile,
        verify_google_userinfo,
    };
    use crate::platform::digest;
    use axum::{
        Json,
        http::{HeaderMap, HeaderValue, StatusCode, header},
        response::IntoResponse,
    };
    use serde_json::json;
    use std::collections::HashMap;

    fn map_lookup<'a>(
        values: &'a HashMap<&'static str, &'static str>,
    ) -> impl Fn(&str) -> Option<String> + 'a {
        move |key| values.get(key).map(|v| (*v).to_string())
    }

    #[test]
    fn origin_validation_accepts_exact_dev_and_strict_https_only() {
        assert_eq!(
            validate_origin("http://127.0.0.1:39743").unwrap(),
            "http://127.0.0.1:39743"
        );
        assert_eq!(
            validate_origin("https://synalogue.example.com").unwrap(),
            "https://synalogue.example.com"
        );
        assert_eq!(
            validate_origin("https://app.synalogue.kr:8443").unwrap(),
            "https://app.synalogue.kr:8443"
        );

        let rejected = [
            "",
            "http://127.0.0.1:39743/",
            "http://127.0.0.1:39744",
            "http://localhost:39743",
            "http://synalogue.example.com",
            "https://synalogue.example.com/",
            "https://synalogue.example.com/api",
            "https://synalogue.example.com?next=1",
            "https://synalogue.example.com#frag",
            "https://user@synalogue.example.com",
            "https://synalogue.example.com:0",
            "https://synalogue.example.com:99999",
            " https://synalogue.example.com",
            "https://-bad.example.com",
        ];
        for bad_origin in rejected {
            assert!(
                validate_origin(bad_origin).is_err(),
                "expected origin to be rejected: {bad_origin}"
            );
        }
    }

    #[test]
    fn config_loading_enables_only_complete_providers_and_redacts_secrets() {
        let mut env = HashMap::new();
        assert!(OAuthConfig::from_lookup(map_lookup(&env)).is_none());

        env.insert("OAUTH_ORIGIN", "http://localhost:39743");
        env.insert("GOOGLE_CLIENT_ID", "gid");
        env.insert("GOOGLE_CLIENT_SECRET", "gsecret");
        assert!(OAuthConfig::from_lookup(map_lookup(&env)).is_none());

        env.insert("OAUTH_ORIGIN", "http://127.0.0.1:39743");
        env.insert("GITHUB_CLIENT_ID", "ghid");
        let cfg = OAuthConfig::from_lookup(map_lookup(&env)).expect("valid dev config");
        assert_eq!(cfg.enabled_providers(), vec!["google"]);
        assert!(!cfg.is_secure_origin());

        env.insert("GITHUB_CLIENT_SECRET", "ghsecret_super_private");
        let cfg = OAuthConfig::from_lookup(map_lookup(&env)).expect("both providers enabled");
        assert_eq!(cfg.enabled_providers(), vec!["google", "github"]);

        let debug_text = format!("{cfg:?}");
        assert!(!debug_text.contains("gsecret"));
        assert!(!debug_text.contains("ghsecret_super_private"));
        assert!(debug_text.contains("[REDACTED]"));
    }

    #[test]
    fn pkce_matches_rfc7636_test_vector_and_random_tokens_are_valid() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let expected_challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
        assert_eq!(pkce_challenge(verifier), expected_challenge);

        let t1 = generate_random_token().expect("token 1");
        let t2 = generate_random_token().expect("token 2");
        assert_eq!(t1.len(), 43);
        assert_eq!(t2.len(), 43);
        assert_ne!(t1, t2);
        assert!(
            t1.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        );
    }

    #[test]
    fn authorize_urls_use_fixed_origin_pkce_and_never_leak_secret() {
        let mut env = HashMap::new();
        env.insert("OAUTH_ORIGIN", "http://127.0.0.1:39743");
        env.insert("GOOGLE_CLIENT_ID", "google-client-1");
        env.insert("GOOGLE_CLIENT_SECRET", "google-secret-do-not-leak");
        env.insert("GITHUB_CLIENT_ID", "github-client-1");
        env.insert("GITHUB_CLIENT_SECRET", "github-secret-do-not-leak");
        let cfg = OAuthConfig::from_lookup(map_lookup(&env)).unwrap();

        let google_url =
            build_authorize_url(&cfg, Provider::Google, "state_abc", "challenge_xyz").unwrap();
        assert!(google_url.starts_with(GOOGLE_AUTH_URL));
        assert!(google_url.contains(
            "redirect_uri=http%3A%2F%2F127.0.0.1%3A39743%2Fapi%2Fv1%2Foauth%2Fgoogle%2Fcallback"
        ));
        assert!(google_url.contains("code_challenge=challenge_xyz"));
        assert!(google_url.contains("code_challenge_method=S256"));
        assert!(google_url.contains("state=state_abc"));
        assert!(!google_url.contains("google-secret-do-not-leak"));

        let github_url =
            build_authorize_url(&cfg, Provider::Github, "state_def", "challenge_123").unwrap();
        assert!(github_url.starts_with(GITHUB_AUTH_URL));
        assert!(github_url.contains(
            "redirect_uri=http%3A%2F%2F127.0.0.1%3A39743%2Fapi%2Fv1%2Foauth%2Fgithub%2Fcallback"
        ));
        assert!(github_url.contains("scope=read%3Auser%20user%3Aemail"));
        assert!(github_url.contains("code_challenge_method=S256"));
        assert!(!github_url.contains("github-secret-do-not-leak"));
    }

    #[test]
    fn cookie_generation_and_extraction_work_across_headers() {
        let dev_cookie = build_state_cookie("tok123", false);
        assert!(dev_cookie.contains("synalogue_oauth_state=tok123"));
        assert!(dev_cookie.contains("HttpOnly"));
        assert!(dev_cookie.contains("SameSite=Lax"));
        assert!(dev_cookie.contains("Path=/api/v1/oauth"));
        assert!(dev_cookie.contains("Max-Age=600"));
        assert!(!dev_cookie.contains("Secure"));

        let prod_cookie = build_state_cookie("tok123", true);
        assert!(prod_cookie.contains("; Secure"));

        let clear_cookie = build_clear_state_cookie(true);
        assert!(clear_cookie.contains("Max-Age=0"));
        assert!(clear_cookie.contains("; Secure"));

        let mut headers = HeaderMap::new();
        headers.append(header::COOKIE, HeaderValue::from_static("other=1; foo=bar"));
        headers.append(
            header::COOKIE,
            HeaderValue::from_static("synalogue_oauth_state=tok123; extra=2"),
        );
        assert_eq!(extract_cookie(&headers, STATE_COOKIE_NAME), Some("tok123"));
        assert_eq!(extract_cookie(&headers, "missing"), None);
    }

    #[test]
    fn constant_time_eq_compares_accurately() {
        assert!(ct_eq(b"same-token", b"same-token"));
        assert!(!ct_eq(b"same-token", b"same-tokeN"));
        assert!(!ct_eq(b"short", b"longer"));
        assert!(ct_eq(b"", b""));
    }

    #[test]
    fn google_userinfo_requires_verified_email_and_subject() {
        let ok = verify_google_userinfo(GoogleUserInfo {
            sub: "10987654321".to_string(),
            email: Some("Alice@Example.COM".to_string()),
            email_verified: Some(true),
            name: Some("Alice Kim".to_string()),
        })
        .expect("verified google user");
        assert_eq!(ok.provider, Provider::Google);
        assert_eq!(ok.subject, "10987654321");
        assert_eq!(ok.email, "alice@example.com");
        assert_eq!(ok.name.as_deref(), Some("Alice Kim"));

        assert!(
            verify_google_userinfo(GoogleUserInfo {
                sub: "10987654321".to_string(),
                email: Some("alice@example.com".to_string()),
                email_verified: Some(false),
                name: None,
            })
            .is_err()
        );

        assert!(
            verify_google_userinfo(GoogleUserInfo {
                sub: "10987654321".to_string(),
                email: Some("alice@example.com".to_string()),
                email_verified: None,
                name: None,
            })
            .is_err()
        );

        assert!(
            verify_google_userinfo(GoogleUserInfo {
                sub: "   ".to_string(),
                email: Some("alice@example.com".to_string()),
                email_verified: Some(true),
                name: None,
            })
            .is_err()
        );
    }

    #[test]
    fn github_profile_requires_verified_primary_email() {
        let user = GitHubUser {
            id: 424242,
            login: "Octo-Cat".to_string(),
            name: Some("Octo Cat".to_string()),
        };
        let emails = vec![
            GitHubEmail {
                email: "secondary@example.com".to_string(),
                primary: false,
                verified: true,
            },
            GitHubEmail {
                email: "Primary@Example.org".to_string(),
                primary: true,
                verified: true,
            },
        ];
        let verified = verify_github_profile(user, emails).expect("verified primary github email");
        assert_eq!(verified.provider, Provider::Github);
        assert_eq!(verified.subject, "424242");
        assert_eq!(verified.email, "primary@example.org");
        assert_eq!(verified.login_hint.as_deref(), Some("Octo-Cat"));

        let unverified_primary = vec![
            GitHubEmail {
                email: "secondary@example.com".to_string(),
                primary: false,
                verified: true,
            },
            GitHubEmail {
                email: "primary@example.org".to_string(),
                primary: true,
                verified: false,
            },
        ];
        assert!(
            verify_github_profile(
                GitHubUser {
                    id: 424242,
                    login: "octocat".to_string(),
                    name: None,
                },
                unverified_primary
            )
            .is_err()
        );

        assert!(
            verify_github_profile(
                GitHubUser {
                    id: 424242,
                    login: "octocat".to_string(),
                    name: None,
                },
                vec![]
            )
            .is_err()
        );
    }

    #[test]
    fn username_validation_and_derivation_enforce_constraints() {
        assert_eq!(validate_username("Alice_01").unwrap(), "alice_01");
        assert_eq!(validate_username("dev-user").unwrap(), "dev-user");
        assert!(validate_username("ab").is_err());
        assert!(validate_username("-leading").is_err());
        assert!(validate_username("trailing_").is_err());
        assert!(validate_username("bad name").is_err());
        assert!(validate_username("bad@char").is_err());

        let profile = VerifiedProfile {
            provider: Provider::Github,
            subject: "1".to_string(),
            email: "a@example.com".to_string(),
            name: None,
            login_hint: Some("First.Last--Dev!".to_string()),
        };
        let derived = derive_username_base(&profile);
        assert_eq!(derived, "first_last_dev");
        assert!(validate_username(&derived).is_ok());

        let short_profile = VerifiedProfile {
            provider: Provider::Google,
            subject: "2".to_string(),
            email: "a@example.com".to_string(),
            name: None,
            login_hint: None,
        };
        let derived_short = derive_username_base(&short_profile);
        assert_eq!(derived_short, "u_a");
        assert!(validate_username(&derived_short).is_ok());
    }

    #[test]
    fn start_input_rejects_profile_fields_without_invite_and_hashes_invite() {
        assert!(
            validate_start_input(StartInput {
                invite: None,
                username: Some("alice".to_string()),
                display_name: None,
            })
            .is_err()
        );

        let login = validate_start_input(StartInput {
            invite: Some("   ".to_string()),
            username: Some("".to_string()),
            display_name: None,
        })
        .expect("blank fields normalize to login");
        assert!(login.invite_hash.is_none());

        let signup = validate_start_input(StartInput {
            invite: Some("INVITE-SECRET-123".to_string()),
            username: Some("Alice_99".to_string()),
            display_name: Some("앨리스".to_string()),
        })
        .expect("valid invite signup");
        assert_eq!(signup.invite_hash, Some(digest("INVITE-SECRET-123")));
        assert_eq!(signup.desired_username.as_deref(), Some("alice_99"));
        assert_eq!(signup.desired_display_name.as_deref(), Some("앨리스"));
    }

    #[test]
    fn callback_redirect_preserves_session_cookies_and_clears_state_cookie() {
        let mut session_resp = (StatusCode::OK, Json(json!({ "ok": true }))).into_response();
        session_resp.headers_mut().append(
            header::SET_COOKIE,
            HeaderValue::from_static("synalogue_session=sess_tok; HttpOnly; Path=/"),
        );
        session_resp.headers_mut().append(
            header::SET_COOKIE,
            HeaderValue::from_static("synalogue_csrf=csrf_tok; Path=/"),
        );

        let redirect = build_callback_redirect(session_resp, false).expect("redirect response");
        assert_eq!(redirect.status(), StatusCode::SEE_OTHER);
        assert_eq!(
            redirect.headers().get(header::LOCATION).unwrap(),
            HeaderValue::from_static("/")
        );
        assert_eq!(
            redirect.headers().get(header::CACHE_CONTROL).unwrap(),
            HeaderValue::from_static("no-store")
        );
        assert_eq!(
            redirect.headers().get(header::PRAGMA).unwrap(),
            HeaderValue::from_static("no-cache")
        );

        let cookies: Vec<&str> = redirect
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .map(|v| v.to_str().unwrap())
            .collect();
        assert_eq!(cookies.len(), 3);
        assert!(
            cookies
                .iter()
                .any(|c| c.starts_with("synalogue_session=sess_tok"))
        );
        assert!(
            cookies
                .iter()
                .any(|c| c.starts_with("synalogue_csrf=csrf_tok"))
        );
        assert!(
            cookies
                .iter()
                .any(|c| { c.starts_with("synalogue_oauth_state=;") && c.contains("Max-Age=0") })
        );
    }
}
