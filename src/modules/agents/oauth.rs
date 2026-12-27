use axum::Json;
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::response::Redirect;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use reqwest::Url;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::platform::{
    App, Error, Tx, access, auth, bad, conflict, digest, effective_scopes, forbidden, missing,
    resolve_public_origin, unauthorized,
};

use super::registry::{
    ALLOWED_SCOPES, connection_lifetime, disconnect_agent, gen_secret, lock_agent, validate_scopes,
};

#[derive(Deserialize)]
pub(super) struct ExchangeIn {
    enrollment_code: String,
    #[serde(default)]
    origin_label: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct RefreshIn {
    refresh_token: String,
}

#[derive(Deserialize)]
pub(super) struct AuthorizeQuery {
    #[serde(default)]
    client_id: String,
    #[serde(default)]
    redirect_uri: String,
    #[serde(default)]
    state: String,
    #[serde(default)]
    code_challenge: String,
    #[serde(default)]
    code_challenge_method: String,
    #[serde(default)]
    scope: String,
}

#[derive(Deserialize)]
pub(super) struct ApproveOAuthIn {
    agent_id: Uuid,
    client_id: String,
    redirect_uri: String,
    code_challenge: String,
    #[serde(default)]
    code_challenge_method: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    scopes: Option<Vec<String>>,
    #[serde(default)]
    connection_lifetime_days: Option<i32>,
}

#[derive(Deserialize)]
pub(super) struct OAuthTokenIn {
    grant_type: String,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    code_verifier: Option<String>,
    #[serde(default)]
    redirect_uri: Option<String>,
    #[serde(default)]
    client_id: Option<String>,
    #[serde(default)]
    refresh_token: Option<String>,
}

type RefreshTokenRow = (
    Uuid,
    Uuid,
    Uuid,
    Uuid,
    bool,
    bool,
    bool,
    Option<Vec<String>>,
);
type EnrollmentRow = (Uuid, Uuid, Uuid, Vec<String>, Option<i32>);
type OAuthCodeRow = (
    Uuid,
    Uuid,
    Option<String>,
    Option<String>,
    Option<String>,
    Vec<String>,
    Option<i32>,
);

struct IssuedTokens {
    access_token: String,
    refresh_token: String,
    expires_in: i64,
    lifetime_days: Option<i32>,
    /// `null` when unlimited, or for a connection that still expires when idle.
    ends_at: Value,
}

impl IssuedTokens {
    fn add_to(&self, mut body: Value) -> Value {
        body["token_type"] = json!("Bearer");
        body["access_token"] = json!(self.access_token);
        body["refresh_token"] = json!(self.refresh_token);
        body["expires_in"] = json!(self.expires_in);
        body["connection_lifetime_days"] = json!(self.lifetime_days);
        body["connection_expires_at"] = self.ends_at.clone();
        body
    }
}

/// `lifetime_days` matters for the first pair of a family only: the database
/// trigger of migration 0036 carries the end date over to every rotation.
async fn issue_token_pair(
    tx: &mut Tx,
    agent_session_id: Uuid,
    owner_user_id: Uuid,
    family_id: Uuid,
    scopes: Option<&[String]>,
    lifetime_days: Option<i32>,
) -> Result<IssuedTokens, Error> {
    let access_token = gen_secret("syna_agt_");
    let refresh_token = gen_secret("syna_rft_");
    let (expires_in, lifetime_days, ends_at): (i64, Option<i32>, Option<Value>) = sqlx::query_as(
        "INSERT INTO app.agent_tokens
           (agent_session_id, owner_user_id, family_id, access_hash, refresh_hash,
            access_expires_at, refresh_expires_at, scopes, lifetime_days)
         VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour', now() + interval '30 days', $6, $7)
         RETURNING ceil(extract(epoch FROM access_expires_at - now()))::bigint,
                   lifetime_days,
                   CASE WHEN lifetime_days > 0 THEN to_jsonb(refresh_expires_at) END",
    )
    .bind(agent_session_id)
    .bind(owner_user_id)
    .bind(family_id)
    .bind(digest(&access_token))
    .bind(digest(&refresh_token))
    .bind(scopes)
    .bind(lifetime_days)
    .fetch_one(&mut **tx)
    .await?;
    Ok(IssuedTokens {
        access_token,
        refresh_token,
        expires_in,
        lifetime_days,
        ends_at: ends_at.unwrap_or(Value::Null),
    })
}

/// HTTPS, or plain HTTP to exactly a loopback host. The URL is parsed rather than
/// prefix-matched so that lookalike hosts and userinfo cannot redirect the code.
fn is_allowed_redirect_uri(uri: &str) -> bool {
    // Parsers silently drop or reinterpret these, so what was validated could differ.
    if uri.len() > 2000 || uri.contains(|c: char| c.is_whitespace() || c.is_control() || c == '\\')
    {
        return false;
    }
    // Without "//" a browser may treat the value as a relative reference.
    if !(uri.starts_with("https://") || uri.starts_with("http://")) {
        return false;
    }
    let Ok(url) = Url::parse(uri) else {
        return false;
    };
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return false;
    }
    url.scheme() == "https" || matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"))
}

fn verify_pkce_s256(verifier: &str, expected_challenge: &str) -> bool {
    if verifier.len() < 43 || verifier.len() > 128 {
        return false;
    }
    let computed = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    computed == expected_challenge
}

/// RFC 9728 OAuth 2.0 Protected Resource Metadata (domain-agnostic dynamic origin)
pub(super) async fn protected_resource_metadata(State(a): State<App>, h: HeaderMap) -> Json<Value> {
    let origin = resolve_public_origin(&a, &h);
    Json(json!({
        "resource": format!("{origin}/mcp"),
        "authorization_servers": [origin],
        "bearer_methods_supported": ["header"],
        "scopes_supported": ALLOWED_SCOPES,
    }))
}

/// RFC 8414 OAuth 2.0 Authorization Server Metadata (domain-agnostic dynamic origin)
pub(super) async fn authorization_server_metadata(
    State(a): State<App>,
    h: HeaderMap,
) -> Json<Value> {
    let origin = resolve_public_origin(&a, &h);
    Json(json!({
        "issuer": origin,
        "authorization_endpoint": format!("{origin}/oauth/authorize"),
        "token_endpoint": format!("{origin}/oauth/token"),
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "code_challenge_methods_supported": ["S256"],
        "token_endpoint_auth_methods_supported": ["none"],
        "scopes_supported": ALLOWED_SCOPES,
    }))
}

/// Browser GET /oauth/authorize redirects into the SPA consent screen preserving OAuth query params
pub(super) async fn oauth_authorize_redirect(Query(q): Query<AuthorizeQuery>) -> Redirect {
    let mut pairs = Vec::new();
    for (k, v) in [
        ("client_id", q.client_id),
        ("redirect_uri", q.redirect_uri),
        ("state", q.state),
        ("code_challenge", q.code_challenge),
        ("code_challenge_method", q.code_challenge_method),
        ("scope", q.scope),
    ] {
        if !v.is_empty() {
            pairs.push(format!("{k}={}", url_encode(&v)));
        }
    }
    let target = if pairs.is_empty() {
        "/#agent-oauth".to_string()
    } else {
        format!("/#agent-oauth?{}", pairs.join("&"))
    };
    Redirect::temporary(&target)
}

fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Logged-in user approves OAuth 2.1 PKCE consent for one of their agents
pub(super) async fn approve_oauth_pkce(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<ApproveOAuthIn>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    if x.client_id.trim().is_empty() || x.client_id.len() > 160 {
        return Err(bad("client_id가 올바르지 않습니다."));
    }
    let redirect_uri = x.redirect_uri.trim();
    if !is_allowed_redirect_uri(redirect_uri) {
        return Err(bad("redirect_uri는 HTTPS 또는 localhost여야 합니다."));
    }
    if x.code_challenge_method.as_deref().unwrap_or("S256") != "S256" {
        return Err(bad("PKCE S256 방식만 지원합니다."));
    }
    if x.code_challenge.trim().len() < 32 || x.code_challenge.trim().len() > 128 {
        return Err(bad("code_challenge 형식이 올바르지 않습니다."));
    }

    lock_agent(&mut tx, x.agent_id).await?;
    let row: Option<(Uuid, Vec<String>, bool)> = sqlx::query_as(
        "SELECT owner_user_id, scopes, (revoked_at IS NOT NULL)
         FROM app.agent_sessions
         WHERE id = $1",
    )
    .bind(x.agent_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((owner_user_id, agent_scopes, is_revoked)) = row else {
        return Err(missing());
    };
    if owner_user_id != uid {
        return Err(forbidden());
    }
    if is_revoked {
        return Err(conflict("이미 회수된 에이전트입니다."));
    }

    let granted_scopes = match x.scopes {
        Some(req) => {
            let valid = validate_scopes(&req)?;
            valid
                .into_iter()
                .filter(|s| agent_scopes.contains(s))
                .collect::<Vec<_>>()
        }
        None => agent_scopes,
    };
    if granted_scopes.is_empty() {
        return Err(bad("허용 가능한 스코프가 없습니다."));
    }

    let lifetime = connection_lifetime(x.connection_lifetime_days)?;
    // Like a new enrollment code: what was connected before is disconnected now.
    disconnect_agent(&mut tx, x.agent_id).await?;
    let code = gen_secret("syna_oac_");
    sqlx::query(
        "INSERT INTO app.agent_auth_codes
           (kind, code_hash, agent_session_id, user_id, client_id, redirect_uri,
            code_challenge, scopes, expires_at, lifetime_days)
         VALUES ('oauth_pkce', $1, $2, $3, $4, $5, $6, $7, now() + interval '10 minutes', $8)",
    )
    .bind(digest(&code))
    .bind(x.agent_id)
    .bind(uid)
    .bind(x.client_id.trim())
    .bind(redirect_uri)
    .bind(x.code_challenge.trim())
    .bind(&granted_scopes)
    .bind(lifetime)
    .execute(&mut *tx)
    .await?;

    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(uid)
        .bind("agent.oauth.approve")
        .bind(x.agent_id)
        .execute(&mut *tx)
        .await?;

    tx.commit().await?;

    let sep = if redirect_uri.contains('?') { '&' } else { '?' };
    let mut redirect_to = format!("{redirect_uri}{sep}code={}", url_encode(&code));
    if let Some(st) = x.state.as_deref().filter(|s| !s.is_empty()) {
        redirect_to.push_str("&state=");
        redirect_to.push_str(&url_encode(st));
    }

    Ok(Json(json!({
        "code": code,
        "redirect_to": redirect_to,
        "scopes": granted_scopes,
    })))
}

/// `lock_agent` for the agent a code belongs to, before the code itself is consumed.
async fn lock_code_agent(tx: &mut Tx, code: &str) -> Result<(), Error> {
    let owner: Option<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT agent_session_id, user_id FROM app.agent_auth_codes WHERE code_hash = $1",
    )
    .bind(digest(code))
    .fetch_optional(&mut **tx)
    .await?;
    if let Some((agent_id, owner_uid)) = owner {
        sqlx::query("SELECT set_config('app.user_id', $1, true)")
            .bind(owner_uid.to_string())
            .execute(&mut **tx)
            .await?;
        lock_agent(tx, agent_id).await?;
    }
    Ok(())
}

/// Headless one-time enrollment code exchange -> short-lived access + rotating refresh token
pub(super) async fn exchange_enrollment(
    State(a): State<App>,
    Json(x): Json<ExchangeIn>,
) -> Result<Json<Value>, Error> {
    let raw_code = x.enrollment_code.trim();
    if raw_code.is_empty() {
        return Err(bad("등록 코드를 입력해 주세요."));
    }
    let mut tx = a.pool.begin().await?;
    lock_code_agent(&mut tx, raw_code).await?;
    let row: Option<EnrollmentRow> = sqlx::query_as(
        "UPDATE app.agent_auth_codes c
            SET consumed_at = now()
          WHERE c.code_hash = $1
            AND c.kind = 'enrollment'
            AND c.consumed_at IS NULL
            AND c.expires_at > now()
         RETURNING c.id, c.agent_session_id, c.user_id, c.scopes, c.lifetime_days",
    )
    .bind(digest(raw_code))
    .fetch_optional(&mut *tx)
    .await?;

    let Some((_code_id, agent_id, owner_uid, scopes, lifetime)) = row else {
        return Err(unauthorized());
    };

    // Set RLS user context immediately so agent_sessions and audit_logs operate under full RLS.
    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(owner_uid.to_string())
        .execute(&mut *tx)
        .await?;

    let agent_row: Option<(Uuid, String, String, String)> = sqlx::query_as(
        "SELECT s.server_id, s.name, s.slug, s.role
         FROM app.agent_sessions s
         JOIN app.users u ON u.id = s.owner_user_id
         WHERE s.id = $1 AND s.owner_user_id = $2 AND s.revoked_at IS NULL AND u.state = 'active'",
    )
    .bind(agent_id)
    .bind(owner_uid)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((server_id, name, slug, role)) = agent_row else {
        return Err(unauthorized());
    };
    access::require(&mut tx, owner_uid).await?;

    let is_member: bool = sqlx::query_scalar(
        "SELECT EXISTS (
           SELECT 1 FROM app.team_server_roster
           WHERE server_id = $1 AND user_id = $2 AND active
         )",
    )
    .bind(server_id)
    .bind(owner_uid)
    .fetch_one(&mut *tx)
    .await?;
    if !is_member {
        return Err(forbidden());
    }

    if let Some(lbl) = x
        .origin_label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.chars().count() <= 80)
    {
        sqlx::query(
            "UPDATE app.agent_sessions SET origin_label = $2, status = 'online', last_seen_at = now() WHERE id = $1",
        )
        .bind(agent_id)
        .bind(lbl)
        .execute(&mut *tx)
        .await?;
    } else {
        sqlx::query(
            "UPDATE app.agent_sessions SET status = 'online', last_seen_at = now() WHERE id = $1",
        )
        .bind(agent_id)
        .execute(&mut *tx)
        .await?;
    }

    let family_id = Uuid::now_v7();
    let tokens = issue_token_pair(&mut tx, agent_id, owner_uid, family_id, None, lifetime).await?;
    let instance_id: Option<Uuid> = sqlx::query_scalar("SELECT app.server_instance_id()")
        .fetch_one(&mut *tx)
        .await?;

    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(owner_uid)
        .bind("agent.token.exchange")
        .bind(agent_id)
        .execute(&mut *tx)
        .await?;

    tx.commit().await?;
    Ok(Json(tokens.add_to(json!({
        "agent_id": agent_id,
        "server_id": server_id,
        "server_instance_id": instance_id,
        "name": name,
        "slug": slug,
        "role": role,
        "scopes": scopes,
    }))))
}

async fn do_refresh_token(a: &App, raw_refresh: &str) -> Result<Value, Error> {
    let trimmed = raw_refresh.trim();
    if trimmed.is_empty() {
        return Err(bad("refresh_token이 필요합니다."));
    }
    let mut tx = a.pool.begin().await?;
    let owner: Option<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT agent_session_id, owner_user_id FROM app.agent_tokens WHERE refresh_hash = $1",
    )
    .bind(digest(trimmed))
    .fetch_optional(&mut *tx)
    .await?;
    if let Some((agent_id, owner_uid)) = owner {
        sqlx::query("SELECT set_config('app.user_id', $1, true)")
            .bind(owner_uid.to_string())
            .execute(&mut *tx)
            .await?;
        lock_agent(&mut tx, agent_id).await?;
    }
    let row: Option<RefreshTokenRow> = sqlx::query_as(
        "SELECT id, agent_session_id, owner_user_id, family_id,
                (rotated_at IS NOT NULL),
                (revoked_at IS NOT NULL),
                (refresh_expires_at <= now()),
                scopes
         FROM app.agent_tokens
         WHERE refresh_hash = $1
         FOR UPDATE",
    )
    .bind(digest(trimmed))
    .fetch_optional(&mut *tx)
    .await?;

    let Some((
        token_id,
        agent_id,
        owner_uid,
        family_id,
        already_rotated,
        tok_revoked,
        is_expired,
        granted,
    )) = row
    else {
        return Err(unauthorized());
    };

    sqlx::query("SELECT set_config('app.user_id', $1, true)")
        .bind(owner_uid.to_string())
        .execute(&mut *tx)
        .await?;

    // Reuse detection: presenting an already-rotated refresh token revokes the entire session!
    if already_rotated {
        sqlx::query(
            "UPDATE app.agent_tokens
                SET revoked_at = COALESCE(revoked_at, now())
              WHERE family_id = $1 OR agent_session_id = $2",
        )
        .bind(family_id)
        .bind(agent_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE app.agent_sessions
                SET revoked_at = COALESCE(revoked_at, now()),
                    status = 'offline'
              WHERE id = $1",
        )
        .bind(agent_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
            .bind(owner_uid)
            .bind("agent.token.reuse_revoked")
            .bind(agent_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        return Err(unauthorized());
    }

    if tok_revoked || is_expired {
        return Err(unauthorized());
    }

    let sess: Option<(Uuid, Vec<String>)> = sqlx::query_as(
        "SELECT s.server_id, s.scopes
         FROM app.agent_sessions s
         JOIN app.users u ON u.id = s.owner_user_id
         WHERE s.id = $1 AND s.owner_user_id = $2 AND s.revoked_at IS NULL AND u.state = 'active'",
    )
    .bind(agent_id)
    .bind(owner_uid)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((server_id, scopes)) = sess else {
        return Err(unauthorized());
    };
    // Before rotating: a blocked owner keeps the token for when it is lifted.
    access::require(&mut tx, owner_uid).await?;

    let is_member: bool = sqlx::query_scalar(
        "SELECT EXISTS (
           SELECT 1 FROM app.team_server_roster
           WHERE server_id = $1 AND user_id = $2 AND active
         )",
    )
    .bind(server_id)
    .bind(owner_uid)
    .fetch_one(&mut *tx)
    .await?;
    if !is_member {
        return Err(forbidden());
    }

    let killed: bool = sqlx::query_scalar(
        "SELECT COALESCE(
           (SELECT kill_switch FROM app.server_agent_settings WHERE server_id = $1),
           false
         )",
    )
    .bind(server_id)
    .fetch_one(&mut *tx)
    .await?;
    if killed {
        return Err(forbidden());
    }

    sqlx::query("UPDATE app.agent_tokens SET rotated_at = now(), revoked_at = now() WHERE id = $1")
        .bind(token_id)
        .execute(&mut *tx)
        .await?;

    let tokens = issue_token_pair(
        &mut tx,
        agent_id,
        owner_uid,
        family_id,
        granted.as_deref(),
        None,
    )
    .await?;
    let instance_id: Option<Uuid> = sqlx::query_scalar("SELECT app.server_instance_id()")
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    let scopes = effective_scopes(scopes, granted.as_deref());

    Ok(tokens.add_to(json!({
        "agent_id": agent_id,
        "server_id": server_id,
        "server_instance_id": instance_id,
        "scope": scopes.join(" "),
        "scopes": scopes,
    })))
}

pub(super) async fn refresh_token(
    State(a): State<App>,
    Json(x): Json<RefreshIn>,
) -> Result<Json<Value>, Error> {
    Ok(Json(do_refresh_token(&a, &x.refresh_token).await?))
}

fn url_decode_form(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(h), Some(l)) = (
                    (bytes[i + 1] as char).to_digit(16),
                    (bytes[i + 2] as char).to_digit(16),
                ) {
                    out.push(((h << 4) | l) as u8);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_form_token_in(body: &[u8]) -> Result<OAuthTokenIn, Error> {
    let s =
        std::str::from_utf8(body).map_err(|_| bad("OAuth 토큰 요청 형식이 올바르지 않습니다."))?;
    let mut grant_type = String::new();
    let mut code = None;
    let mut code_verifier = None;
    let mut redirect_uri = None;
    let mut client_id = None;
    let mut refresh_token = None;
    for pair in s.split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let key = url_decode_form(k);
        let val = url_decode_form(v);
        match key.as_str() {
            "grant_type" => grant_type = val,
            "code" => code = Some(val),
            "code_verifier" => code_verifier = Some(val),
            "redirect_uri" => redirect_uri = Some(val),
            "client_id" => client_id = Some(val),
            "refresh_token" => refresh_token = Some(val),
            _ => {}
        }
    }
    if grant_type.is_empty() {
        return Err(bad("grant_type이 필요합니다."));
    }
    Ok(OAuthTokenIn {
        grant_type,
        code,
        code_verifier,
        redirect_uri,
        client_id,
        refresh_token,
    })
}

/// Standard OAuth 2.1 /oauth/token endpoint (accepts both application/x-www-form-urlencoded and application/json)
pub(super) async fn oauth_token(
    State(a): State<App>,
    h: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, Error> {
    let ct = h
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let x: OAuthTokenIn = if ct.contains("application/x-www-form-urlencoded") {
        parse_form_token_in(&body)?
    } else {
        serde_json::from_slice(&body)
            .map_err(|_| bad("OAuth 토큰 요청 형식이 올바르지 않습니다."))?
    };

    match x.grant_type.as_str() {
        "refresh_token" => {
            let rt = x
                .refresh_token
                .as_deref()
                .ok_or_else(|| bad("refresh_token이 필요합니다."))?;
            Ok(Json(do_refresh_token(&a, rt).await?))
        }
        "authorization_code" => {
            let code = x
                .code
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| bad("code가 필요합니다."))?;
            let verifier = x
                .code_verifier
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| bad("PKCE code_verifier가 필요합니다."))?;
            let mut tx = a.pool.begin().await?;
            lock_code_agent(&mut tx, code).await?;
            let row: Option<OAuthCodeRow> = sqlx::query_as(
                "UPDATE app.agent_auth_codes
                    SET consumed_at = now()
                  WHERE code_hash = $1
                    AND kind = 'oauth_pkce'
                    AND consumed_at IS NULL
                    AND expires_at > now()
                 RETURNING agent_session_id, user_id, client_id, redirect_uri, code_challenge, scopes,
                           lifetime_days",
            )
            .bind(digest(code))
            .fetch_optional(&mut *tx)
            .await?;

            let Some((
                agent_id,
                owner_uid,
                expected_client,
                expected_uri,
                challenge,
                scopes,
                lifetime,
            )) = row
            else {
                return Err(unauthorized());
            };
            if expected_client.as_deref() != x.client_id.as_deref()
                || expected_uri.as_deref() != x.redirect_uri.as_deref()
            {
                return Err(unauthorized());
            }
            let Some(ch) = challenge else {
                return Err(unauthorized());
            };
            if !verify_pkce_s256(verifier, &ch) {
                return Err(unauthorized());
            }

            sqlx::query("SELECT set_config('app.user_id', $1, true)")
                .bind(owner_uid.to_string())
                .execute(&mut *tx)
                .await?;

            let active: Option<(Uuid, Vec<String>)> = sqlx::query_as(
                "SELECT s.server_id, s.scopes
                 FROM app.agent_sessions s
                 JOIN app.users u ON u.id = s.owner_user_id
                 WHERE s.id = $1 AND s.owner_user_id = $2 AND s.revoked_at IS NULL AND u.state = 'active'",
            )
            .bind(agent_id)
            .bind(owner_uid)
            .fetch_optional(&mut *tx)
            .await?;
            let Some((server_id, session_scopes)) = active else {
                return Err(unauthorized());
            };
            access::require(&mut tx, owner_uid).await?;

            let is_member: bool = sqlx::query_scalar(
                "SELECT EXISTS (
                   SELECT 1 FROM app.team_server_roster
                   WHERE server_id = $1 AND user_id = $2 AND active
                 )",
            )
            .bind(server_id)
            .bind(owner_uid)
            .fetch_one(&mut *tx)
            .await?;
            if !is_member {
                return Err(forbidden());
            }

            let family_id = Uuid::now_v7();
            let tokens = issue_token_pair(
                &mut tx,
                agent_id,
                owner_uid,
                family_id,
                Some(&scopes),
                lifetime,
            )
            .await?;
            let instance_id: Option<Uuid> = sqlx::query_scalar("SELECT app.server_instance_id()")
                .fetch_one(&mut *tx)
                .await?;
            sqlx::query(
                "INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)",
            )
            .bind(owner_uid)
            .bind("agent.oauth.token")
            .bind(agent_id)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;

            Ok(Json(tokens.add_to(json!({
                "scope": effective_scopes(session_scopes, Some(&scopes)).join(" "),
                "agent_id": agent_id,
                "server_id": server_id,
                "server_instance_id": instance_id,
            }))))
        }
        _ => Err(bad("지원하지 않는 grant_type입니다.")),
    }
}
