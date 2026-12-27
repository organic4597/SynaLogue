//! Sign-in with the central account (web and desktop app), linking it to an
//! existing user, confirming it again for sensitive actions, and the
//! terminal's emergency link.

use std::sync::Mutex;
use std::time::Instant;

use argon2::{Argon2, PasswordVerifier, password_hash::PasswordHash};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::files::Files;
use super::oidc::{self, Identity, OidcError};
use super::registry::random_token;
use super::{Settings, server, settings, sign};
use crate::modules::identity::session;
use crate::platform::{
    App, Error, Tx, access, auth, bad, conflict, digest, forbidden, missing, session_cookie,
    session_only, too_many, unauthorized,
};

const STATE_COOKIE: &str = "synalogue_central_state";
const STATE_PATH: &str = "/api/v1/oauth/central";
pub(super) const TICKET_COOKIE: &str = "synalogue_central_ticket";
const TICKET_PATH: &str = "/api/v1/central";
/// Attempts that may be waiting at once; each lives ten minutes.
const MAX_WAITING: i64 = 2000;

pub(super) fn routes() -> Router<App> {
    Router::new()
        .route("/central/config", get(config))
        .route("/central/login", post(start_login))
        .route("/central/app/start", get(start_app))
        .route("/oauth/central/callback", get(callback))
        .route("/auth/app/token", post(app_token))
        .route("/auth/status", get(status))
        .route("/central/emergency", post(emergency))
        .route("/central/link/start", post(link_start))
        .route(
            "/central/link",
            get(link_pending).post(link_confirm).delete(link_cancel),
        )
        .route("/central/reauth", post(reauth_start))
        .route("/central/rules", get(rules).post(accept_rules))
}

/// SEC-1, on top of the CSRF header: a browser that names another origin is
/// refused.
pub(super) fn same_origin(a: &App, h: &HeaderMap) -> Result<(), Error> {
    if let Some(expected) = &a.public_origin
        && let Some(sent) = h.get(header::ORIGIN).and_then(|v| v.to_str().ok())
        && sent != expected
    {
        return Err(forbidden());
    }
    Ok(())
}

pub(super) fn cookie(name: &str, value: &str, path: &str, same_site: &str, max_age: i64) -> String {
    let secure = !matches!(
        std::env::var("SYNALOGUE_COOKIE_SECURE").as_deref(),
        Ok("0") | Ok("false")
    );
    format!(
        "{name}={value}; HttpOnly; SameSite={same_site}; Path={path}; Max-Age={max_age}{}",
        if secure { "; Secure" } else { "" }
    )
}

pub(super) fn read_cookie<'a>(h: &'a HeaderMap, name: &str) -> Option<&'a str> {
    h.get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .find_map(|part| part.trim().strip_prefix(name)?.strip_prefix('='))
        .filter(|v| !v.is_empty())
}

pub(super) fn with_cookie(mut response: Response, value: &str) -> Response {
    if let Ok(value) = HeaderValue::from_str(value) {
        response.headers_mut().append(header::SET_COOKIE, value);
    }
    response
}

fn redirect(to: &str) -> Response {
    let mut response = StatusCode::SEE_OTHER.into_response();
    let headers = response.headers_mut();
    if let Ok(to) = HeaderValue::from_str(to) {
        headers.insert(header::LOCATION, to);
    }
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// Back to the app with a code the screen turns into an explanation. Only fixed
/// codes: nothing from the request is shown (SEC-6).
fn failed(code: &str) -> Response {
    redirect(&format!("/#central-error={code}"))
}

pub(super) fn client_label(h: &HeaderMap) -> &str {
    h.get("x-synalogue-client")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("Web")
}

/// Settings of a server that offers central sign-in, or why it does not.
async fn available(a: &App) -> Result<Settings, &'static str> {
    let s = settings(&a.pool).await.map_err(|_| "failed")?;
    if s.mode() == "local" || s.server_id.is_none() || s.issuer.is_none() {
        return Err("not_available");
    }
    if s.closed() {
        return Err("closed");
    }
    Ok(s)
}

fn oidc_config(s: &Settings) -> Result<oidc::Config, &'static str> {
    let secret = Files::from_env().secret().ok().flatten().ok_or_else(|| {
        eprintln!("central: the client secret file is missing; run `synalogue central new-secret`");
        "failed"
    })?;
    let (Some(issuer), Some(client_id), Some(origin)) = (&s.issuer, &s.client_id, &s.origin) else {
        return Err("not_available");
    };
    Ok(oidc::Config {
        issuer: issuer.clone(),
        client_id: client_id.clone(),
        client_secret: secret,
        redirect_uri: format!("{origin}/api/v1/oauth/central/callback"),
    })
}

#[derive(Default)]
struct Start {
    invite_hash: Option<Vec<u8>>,
    session: Option<Uuid>,
    app: Option<(i32, String, String)>,
}

/// Remember one attempt and return the account service address and the cookie
/// that binds the attempt to this browser (SRV-2).
async fn begin(
    a: &App,
    s: &Settings,
    purpose: &str,
    start: Start,
) -> Result<(String, String), &'static str> {
    let config = oidc_config(s)?;
    let (state, nonce, verifier) = (random_token(), random_token(), random_token());
    let fresh = matches!(purpose, "link" | "reauth");
    let url = oidc::authorize_url(&config, &state, &nonce, &verifier, fresh)
        .await
        .map_err(|_| "unreachable")?;
    let (port, challenge, app_state) = match start.app {
        Some((port, challenge, state)) => (Some(port), Some(challenge), Some(state)),
        None => (None, None, None),
    };
    let added = sqlx::query(
        "INSERT INTO app.central_login_states(state_hash,purpose,nonce,pkce_verifier,invite_hash,
                session_id,app_port,app_challenge,app_state,expires_at)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '10 minutes'
          WHERE (SELECT count(*) FROM app.central_login_states WHERE expires_at>now()) < $10",
    )
    .bind(digest(&state))
    .bind(purpose)
    .bind(&nonce)
    .bind(&verifier)
    .bind(start.invite_hash)
    .bind(start.session)
    .bind(port)
    .bind(challenge)
    .bind(app_state)
    .bind(MAX_WAITING)
    .execute(&a.pool)
    .await
    .map_err(|_| "failed")?;
    if added.rows_affected() == 0 {
        return Err("busy");
    }
    Ok((url, cookie(STATE_COOKIE, &state, STATE_PATH, "Lax", 600)))
}

/// The same errors as JSON, for requests made by the page itself.
fn start_error(code: &str) -> Error {
    match code {
        "not_available" => missing(),
        "closed" => access::denial("server_closed"),
        "busy" => too_many("잠시 후 다시 시도하세요."),
        "unreachable" => Error(
            StatusCode::BAD_GATEWAY,
            "SynaLogue 계정 서비스에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.",
        ),
        _ => Error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SynaLogue 계정 로그인을 시작하지 못했습니다. 운영자에게 알려 주세요.",
        ),
    }
}

fn url_answer((url, cookie): (String, String)) -> Response {
    with_cookie(Json(json!({ "url": url })).into_response(), &cookie)
}

async fn config(State(a): State<App>) -> Result<Json<Value>, Error> {
    let s = settings(&a.pool).await?;
    if s.mode() == "local" {
        return Ok(Json(json!({"mode": "local"})));
    }
    Ok(Json(json!({
        "mode": s.mode(),
        "registered": s.server_id.is_some(),
        "closed": s.closed(),
        "server_state": s.server_state,
        "ends_at": s.ends_epoch,
        "ended": s.ended,
    })))
}

#[derive(Deserialize, Default)]
struct LoginInput {
    #[serde(default)]
    invite: Option<String>,
}

async fn start_login(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<LoginInput>,
) -> Result<Response, Error> {
    same_origin(&a, &h)?;
    let s = available(&a).await.map_err(start_error)?;
    let invite_hash = x
        .invite
        .as_deref()
        .map(str::trim)
        .filter(|i| !i.is_empty() && i.len() <= 256)
        .map(digest);
    let started = begin(
        &a,
        &s,
        "login",
        Start {
            invite_hash,
            ..Start::default()
        },
    )
    .await
    .map_err(start_error)?;
    Ok(url_answer(started))
}

#[derive(Deserialize)]
struct AppStart {
    port: u16,
    challenge: String,
    state: String,
}

fn url_safe(s: &str, lengths: std::ops::RangeInclusive<usize>) -> bool {
    lengths.contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// SRV-10: the app opens this in the system browser; the answer goes back to
/// `127.0.0.1` only.
async fn start_app(State(a): State<App>, Query(q): Query<AppStart>) -> Result<Response, Error> {
    if q.port < 1024 || !url_safe(&q.challenge, 43..=43) || !url_safe(&q.state, 8..=200) {
        return Err(bad("앱 로그인 요청이 올바르지 않습니다."));
    }
    let s = match available(&a).await {
        Ok(s) => s,
        Err(code) => return Ok(failed(code)),
    };
    let start = Start {
        app: Some((i32::from(q.port), q.challenge, q.state)),
        ..Start::default()
    };
    Ok(match begin(&a, &s, "app", start).await {
        Ok((url, cookie)) => with_cookie(redirect(&url), &cookie),
        Err(code) => failed(code),
    })
}

#[derive(Deserialize)]
struct Callback {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
    iss: Option<String>,
}

#[derive(sqlx::FromRow)]
struct Waiting {
    purpose: String,
    nonce: String,
    pkce_verifier: String,
    invite_hash: Option<Vec<u8>>,
    session_id: Option<Uuid>,
    app_port: Option<i32>,
    app_challenge: Option<String>,
    app_state: Option<String>,
    started: i64,
}

async fn callback(State(a): State<App>, h: HeaderMap, Query(q): Query<Callback>) -> Response {
    let clear = cookie(STATE_COOKIE, "", STATE_PATH, "Lax", 0);
    let response = match finish(&a, &h, q).await {
        Ok(response) => response,
        Err(code) => failed(code),
    };
    with_cookie(response, &clear)
}

async fn new_secret_after_refusal(s: &Settings) -> bool {
    static LAST: Mutex<Option<Instant>> = Mutex::new(None);
    {
        let mut last = LAST.lock().unwrap_or_else(|p| p.into_inner());
        if last.is_some_and(|at| at.elapsed().as_secs() < 600) {
            return false;
        }
        *last = Some(Instant::now());
    }
    let files = Files::from_env();
    let Ok(registry) = server::client(s, &files) else {
        return false;
    };
    // The central service may have been restored from a backup.
    match server::new_secret(&registry, &files).await {
        Ok(()) => true,
        Err(e) => {
            eprintln!("central: could not get a new client secret: {e}");
            false
        }
    }
}

async fn finish(a: &App, h: &HeaderMap, q: Callback) -> Result<Response, &'static str> {
    let state = q.state.filter(|s| url_safe(s, 16..=256)).ok_or("expired")?;
    // Only the browser that started the attempt may finish it.
    if read_cookie(h, STATE_COOKIE).map(digest) != Some(digest(&state)) {
        return Err("other_browser");
    }
    // Single use, whatever happens next.
    let w: Waiting = sqlx::query_as(
        "DELETE FROM app.central_login_states WHERE state_hash=$1 AND expires_at>now()
         RETURNING purpose,nonce,pkce_verifier,invite_hash,session_id,app_port,app_challenge,
                   app_state,extract(epoch FROM created_at)::bigint AS started",
    )
    .bind(digest(&state))
    .fetch_optional(&a.pool)
    .await
    .map_err(|_| "failed")?
    .ok_or("expired")?;
    if q.error.is_some() {
        return Err("cancelled");
    }
    let s = available(a).await?;
    if q.iss.is_some() && q.iss != s.issuer {
        return Err("failed");
    }
    let code = q
        .code
        .filter(|c| !c.is_empty() && c.len() <= 2048)
        .ok_or("failed")?;
    let mut config = oidc_config(&s)?;
    let mut answer = oidc::finish(&config, &code, &w.nonce, &w.pkce_verifier).await;
    if matches!(answer, Err(OidcError::InvalidClient)) && new_secret_after_refusal(&s).await {
        config = oidc_config(&s)?;
        answer = oidc::finish(&config, &code, &w.nonce, &w.pkce_verifier).await;
    }
    let who = answer.map_err(|e| {
        let (why, code) = match e {
            OidcError::Unreachable => ("account service unreachable", "unreachable"),
            OidcError::InvalidClient => ("client secret refused", "failed"),
            OidcError::Refused(why) => (why, "failed"),
        };
        eprintln!("central: sign-in refused: {why}");
        code
    })?;
    // SRV-13 (the account service refuses too).
    if s.server_state.as_deref() == Some("pending") && Some(&who.sub) != s.owner_sub.as_ref() {
        return Err("server_pending");
    }
    let banned: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM app.central_bans WHERE sub=$1)")
            .bind(&who.sub)
            .fetch_one(&a.pool)
            .await
            .map_err(|_| "failed")?;
    if banned {
        return Err("banned");
    }
    // SRV-9 and MIG-4: typed in again after we asked; clocks may differ by 60 s.
    if matches!(w.purpose.as_str(), "link" | "reauth") && who.auth_time < w.started - 60 {
        return Err("stale_auth");
    }
    match w.purpose.as_str() {
        "link" => remember_link(a, w.session_id, &who).await,
        "reauth" => confirm_reauth(a, w.session_id, &who).await,
        _ => sign_in(a, h, w, who).await,
    }
}

/// A verified sign-in is also a successful check of that account.
async fn record_check(pool: &sqlx::PgPool, who: &Identity) -> Result<(), sqlx::Error> {
    sqlx::query(
        "SELECT app.central_apply_account(sub,'active',greatest(sgen,$2),$3)
           FROM app.central_accounts WHERE sub=$1",
    )
    .bind(&who.sub)
    .bind(who.sgen)
    .bind(who.cgen)
    .execute(pool)
    .await?;
    sqlx::query("UPDATE app.central_accounts SET username=$2 WHERE sub=$1")
        .bind(&who.sub)
        .bind(&who.username)
        .execute(pool)
        .await?;
    Ok(())
}

async fn sign_in(
    a: &App,
    h: &HeaderMap,
    w: Waiting,
    who: Identity,
) -> Result<Response, &'static str> {
    // SRV-3: found by the account ID only, never by name or e-mail.
    let user: Option<Uuid> =
        sqlx::query_scalar("SELECT user_id FROM app.central_accounts WHERE sub=$1")
            .bind(&who.sub)
            .fetch_optional(&a.pool)
            .await
            .map_err(|_| "failed")?;
    let app = match (w.app_port, w.app_challenge, w.app_state) {
        (Some(port), Some(challenge), Some(state)) => Some((port, challenge, state)),
        _ => None,
    };
    let Some(user) = user else {
        let ticket = random_token();
        let (port, challenge, app_state) = match app {
            Some((p, c, st)) => (Some(p), Some(c), Some(st)),
            None => (None, None, None),
        };
        sqlx::query(
            "INSERT INTO app.central_tickets(token_hash,sub,username,display_name,sgen,cgen,
                    invite_hash,app_port,app_challenge,app_state,expires_at)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now()+interval '30 minutes')",
        )
        .bind(digest(&ticket))
        .bind(&who.sub)
        .bind(&who.username)
        .bind(&who.name)
        .bind(who.sgen)
        .bind(who.cgen)
        .bind(w.invite_hash)
        .bind(port)
        .bind(challenge)
        .bind(app_state)
        .execute(&a.pool)
        .await
        .map_err(|_| "failed")?;
        let cookie = cookie(TICKET_COOKIE, &ticket, TICKET_PATH, "Strict", 1800);
        return Ok(with_cookie(redirect("/#join"), &cookie));
    };
    record_check(&a.pool, &who).await.map_err(|_| "failed")?;
    let mut tx = a.pool.begin().await.map_err(|_| "failed")?;
    claim_first_admin(&mut tx, user, &who.sub)
        .await
        .map_err(|_| "failed")?;
    let denied: Option<String> = sqlx::query_scalar("SELECT app.access_denial($1)")
        .bind(user)
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| "failed")?;
    if let Some(code) = denied {
        // Commit the administrator claim even so; it happens once.
        tx.commit().await.map_err(|_| "failed")?;
        return Err(denial_code(&code));
    }
    let response = match app {
        Some((port, challenge, app_state)) => {
            let code = new_app_code(&mut tx, user, &challenge, who.sgen)
                .await
                .map_err(|_| "failed")?;
            redirect(&app_callback(port, &code, &app_state))
        }
        None => {
            let token = session::insert(&mut tx, user, client_label(h), "web", Some(who.sgen))
                .await
                .map_err(|_| "failed")?;
            with_cookie(redirect("/"), &session_cookie(&token, 604800))
        }
    };
    tx.commit().await.map_err(|_| "failed")?;
    Ok(response)
}

/// Fixed names of the database's answers, safe to put in an address.
fn denial_code(code: &str) -> &'static str {
    match code {
        "suspended" => "suspended",
        "central_disabled" => "central_disabled",
        "central_deleting" => "central_deleting",
        "central_deleted" => "central_deleted",
        "server_ended" => "closed",
        "server_pending" => "server_pending",
        "central_unverified" => "central_unverified",
        _ => "failed",
    }
}

pub(super) async fn claim_first_admin(tx: &mut Tx, user: Uuid, sub: &str) -> Result<(), Error> {
    sqlx::query("SELECT app.claim_first_admin($1,$2)")
        .bind(user)
        .bind(sub)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

pub(super) async fn new_app_code(
    tx: &mut Tx,
    user: Uuid,
    challenge: &str,
    sgen: i64,
) -> Result<String, Error> {
    let code = random_token();
    sqlx::query(
        "INSERT INTO app.central_app_codes(code_hash,user_id,challenge,sgen,expires_at)
         VALUES($1,$2,$3,$4,now()+interval '60 seconds')",
    )
    .bind(digest(&code))
    .bind(user)
    .bind(challenge)
    .bind(sgen)
    .execute(&mut **tx)
    .await?;
    Ok(code)
}

/// Every part is URL safe: the port is a number and both values are base64url.
pub(super) fn app_callback(port: i32, code: &str, state: &str) -> String {
    format!("http://127.0.0.1:{port}/callback?code={code}&state={state}")
}

#[derive(Deserialize)]
struct AppToken {
    code: String,
    verifier: String,
}

async fn app_token(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<AppToken>,
) -> Result<Response, Error> {
    let refused =
        || bad("앱 로그인 코드가 만료되었거나 이미 사용되었습니다. 다시 로그인해 주세요.");
    if x.code.len() > 256 || !(43..=128).contains(&x.verifier.len()) {
        return Err(refused());
    }
    // Used up by the first try, right or wrong.
    let (user, challenge, sgen): (Uuid, String, i64) = sqlx::query_as(
        "DELETE FROM app.central_app_codes WHERE code_hash=$1 AND expires_at>now()
         RETURNING user_id,challenge,sgen",
    )
    .bind(digest(&x.code))
    .fetch_optional(&a.pool)
    .await?
    .ok_or_else(refused)?;
    if digest(&sign::b64(&digest(&x.verifier))) != digest(&challenge) {
        return Err(refused());
    }
    let mut tx = a.pool.begin().await?;
    let token = session::insert(&mut tx, user, client_label(&h), "app", Some(sgen)).await?;
    tx.commit().await?;
    Ok((
        [("set-cookie", session_cookie(&token, 400 * 86400))],
        Json(json!({ "id": user })),
    )
        .into_response())
}

/// Why a signed-in user is blocked, and what they need to say to the operator.
async fn status(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, user, _, _, denied) = session_only(&a, &h).await?;
    if let Some(code @ ("signed_out" | "account_removed")) = denied.as_deref() {
        return Err(access::denial(code));
    }
    let info = super::account_info(&mut tx, user).await?;
    let local_username: Option<String> =
        sqlx::query_scalar("SELECT username FROM app.user_profiles WHERE user_id=$1")
            .bind(user)
            .fetch_optional(&mut *tx)
            .await?;
    let message = denied.as_deref().map(|c| access::denial(c).1);
    Ok(Json(json!({
        "code": denied,
        "message": message,
        "local_username": local_username,
        "central": info,
    })))
}

#[derive(Deserialize)]
struct Emergency {
    token: String,
}

/// MIG-8: the link printed by the terminal. Used once, recorded.
async fn emergency(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<Emergency>,
) -> Result<Response, Error> {
    same_origin(&a, &h)?;
    let refused = || bad("비상 로그인 링크가 만료되었거나 이미 사용되었습니다.");
    if x.token.len() > 256 {
        return Err(refused());
    }
    let mut tx = a.pool.begin().await?;
    let user: Uuid = sqlx::query_scalar(
        "DELETE FROM app.central_emergency_links WHERE token_hash=$1 AND expires_at>now()
         RETURNING user_id",
    )
    .bind(digest(&x.token))
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(refused)?;
    let token = session::insert(&mut tx, user, client_label(&h), "emergency", None).await?;
    sqlx::query("INSERT INTO app.audit_logs(actor_id,action,target_id) VALUES($1,'central.emergency_link.use',$1)")
        .bind(user)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok((
        [("set-cookie", session_cookie(&token, 12 * 3600))],
        Json(json!({ "id": user })),
    )
        .into_response())
}

#[derive(Deserialize, Default)]
struct LinkStart {
    #[serde(default)]
    password: String,
}

async fn current_session(tx: &mut Tx) -> Result<Uuid, Error> {
    Ok(
        sqlx::query_scalar("SELECT current_setting('app.session_id')::uuid")
            .fetch_one(&mut **tx)
            .await?,
    )
}

/// MIG-4 steps 1 and 2: signed in the old way, the password typed again.
async fn link_start(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<LinkStart>,
) -> Result<Response, Error> {
    same_origin(&a, &h)?;
    let (mut tx, user) = auth(&a, &h).await?;
    let s = available(&a).await.map_err(start_error)?;
    let session = current_session(&mut tx).await?;
    let (linked, hash, recent): (bool, Option<String>, bool) = sqlx::query_as(
        "SELECT EXISTS(SELECT 1 FROM app.central_accounts WHERE user_id=u.id), u.password_hash,
                coalesce(a.created_at > now() - interval '10 minutes', false)
           FROM app.users u JOIN app.auth_sessions a ON a.user_id=u.id
          WHERE u.id=$1 AND a.id=$2",
    )
    .bind(user)
    .bind(session)
    .fetch_one(&mut *tx)
    .await?;
    drop(tx);
    if linked {
        return Err(conflict("이미 SynaLogue 계정이 연결되어 있습니다."));
    }
    match hash {
        Some(hash) => verify_password(x.password, hash).await?,
        None if recent => {}
        None => {
            return Err(Error(
                StatusCode::FORBIDDEN,
                "로그아웃한 뒤 다시 로그인하고 10분 안에 연결해 주세요.",
            ));
        }
    }
    let start = Start {
        session: Some(session),
        ..Start::default()
    };
    Ok(url_answer(
        begin(&a, &s, "link", start).await.map_err(start_error)?,
    ))
}

pub(super) async fn verify_password(password: String, hash: String) -> Result<(), Error> {
    static HASHERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let wrong = || Error(StatusCode::UNAUTHORIZED, "비밀번호가 올바르지 않습니다.");
    if password.is_empty() || password.len() > 256 {
        return Err(wrong());
    }
    let permit = HASHERS
        .try_acquire()
        .map_err(|_| too_many("잠시 후 다시 시도하세요."))?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let parsed = PasswordHash::new(&hash).map_err(|_| wrong())?;
        Argon2::default()
            .verify_password(password.as_bytes(), &parsed)
            .map_err(|_| wrong())
    })
    .await
    .map_err(|_| unauthorized())?
}

/// The user of the session that started a link or re-authentication, if that
/// session is still good. The session cookie itself is not sent on the way back
/// from the account service (`SameSite=Strict`).
async fn session_user(a: &App, session: Option<Uuid>) -> Result<(Uuid, Uuid), &'static str> {
    let session = session.ok_or("expired")?;
    let (user, denied): (Uuid, Option<String>) = sqlx::query_as(
        "SELECT user_id, app.access_denial(user_id,id) FROM app.auth_sessions
          WHERE id=$1 AND expires_at>now()",
    )
    .bind(session)
    .fetch_optional(&a.pool)
    .await
    .map_err(|_| "failed")?
    .ok_or("expired")?;
    match denied {
        Some(code) => Err(denial_code(&code)),
        None => Ok((user, session)),
    }
}

/// MIG-4 step 3 done: keep it until the user says yes.
async fn remember_link(
    a: &App,
    session: Option<Uuid>,
    who: &Identity,
) -> Result<Response, &'static str> {
    let (user, session) = session_user(a, session).await?;
    let taken: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM app.central_accounts WHERE sub=$1)")
            .bind(&who.sub)
            .fetch_one(&a.pool)
            .await
            .map_err(|_| "failed")?;
    if taken {
        return Err("linked_elsewhere");
    }
    sqlx::query(
        "INSERT INTO app.central_link_pending(session_id,user_id,sub,username,sgen,cgen,expires_at)
         VALUES($1,$2,$3,$4,$5,$6,now()+interval '10 minutes')
         ON CONFLICT (session_id) DO UPDATE SET sub=excluded.sub, username=excluded.username,
             sgen=excluded.sgen, cgen=excluded.cgen, expires_at=excluded.expires_at",
    )
    .bind(session)
    .bind(user)
    .bind(&who.sub)
    .bind(&who.username)
    .bind(who.sgen)
    .bind(who.cgen)
    .execute(&a.pool)
    .await
    .map_err(|_| "failed")?;
    Ok(redirect("/#link"))
}

async fn link_pending(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, _) = auth(&a, &h).await?;
    let pending: Option<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('local', p.username, 'central', l.username, 'central_id', l.sub)
           FROM app.central_link_pending l JOIN app.user_profiles p ON p.user_id=l.user_id
          WHERE l.session_id=current_setting('app.session_id')::uuid AND l.expires_at>now()",
    )
    .fetch_optional(&mut *tx)
    .await?;
    Ok(Json(pending.unwrap_or(Value::Null)))
}

/// MIG-4 step 4 and MIG-5.
async fn link_confirm(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    same_origin(&a, &h)?;
    let (mut tx, user) = auth(&a, &h).await?;
    let (sub, username, sgen, cgen): (String, String, i64, i64) = sqlx::query_as(
        "DELETE FROM app.central_link_pending
          WHERE session_id=current_setting('app.session_id')::uuid AND user_id=$1 AND expires_at>now()
         RETURNING sub,username,sgen,cgen",
    )
    .bind(user)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| bad("연결 요청이 만료되었습니다. 처음부터 다시 진행해 주세요."))?;
    let banned: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM app.central_bans WHERE sub=$1)")
            .bind(&sub)
            .fetch_one(&mut *tx)
            .await?;
    if banned {
        return Err(Error(
            StatusCode::FORBIDDEN,
            "이 서버의 운영자가 이 계정의 입장을 막았습니다.",
        ));
    }
    let added = sqlx::query(
        "INSERT INTO app.central_accounts(user_id,sub,username,sgen,cgen) VALUES($1,$2,$3,$4,$5)
         ON CONFLICT DO NOTHING",
    )
    .bind(user)
    .bind(&sub)
    .bind(username)
    .bind(sgen)
    .bind(cgen)
    .execute(&mut *tx)
    .await?;
    if added.rows_affected() == 0 {
        return Err(conflict(
            "이 SynaLogue 계정은 이미 이 서버의 다른 사용자에게 연결되어 있습니다.",
        ));
    }
    sqlx::query(
        "INSERT INTO app.audit_logs(actor_id,action,target_id) VALUES($1,'central.link',$1)",
    )
    .bind(user)
    .execute(&mut *tx)
    .await?;
    claim_first_admin(&mut tx, user, &sub).await?;
    tx.commit().await?;
    Ok(Json(json!({})))
}

async fn link_cancel(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    same_origin(&a, &h)?;
    let (mut tx, _) = auth(&a, &h).await?;
    sqlx::query(
        "DELETE FROM app.central_link_pending WHERE session_id=current_setting('app.session_id')::uuid",
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({})))
}

/// SRV-9: confirm the central account again before something sensitive.
async fn reauth_start(State(a): State<App>, h: HeaderMap) -> Result<Response, Error> {
    same_origin(&a, &h)?;
    let (mut tx, user) = auth(&a, &h).await?;
    let s = available(&a).await.map_err(start_error)?;
    let linked: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM app.central_accounts WHERE user_id=$1)")
            .bind(user)
            .fetch_one(&mut *tx)
            .await?;
    if !linked {
        return Err(missing());
    }
    let session = current_session(&mut tx).await?;
    drop(tx);
    let start = Start {
        session: Some(session),
        ..Start::default()
    };
    Ok(url_answer(
        begin(&a, &s, "reauth", start).await.map_err(start_error)?,
    ))
}

async fn confirm_reauth(
    a: &App,
    session: Option<Uuid>,
    who: &Identity,
) -> Result<Response, &'static str> {
    let (user, session) = session_user(a, session).await?;
    // The same central account as the signed-in user, or nothing happens.
    let done = sqlx::query(
        "UPDATE app.auth_sessions SET central_reauth_at=now()
          WHERE id=$1 AND EXISTS(SELECT 1 FROM app.central_accounts WHERE user_id=$2 AND sub=$3)",
    )
    .bind(session)
    .bind(user)
    .bind(&who.sub)
    .execute(&a.pool)
    .await
    .map_err(|_| "failed")?;
    if done.rows_affected() == 0 {
        return Err("wrong_account");
    }
    Ok(redirect("/#reauth-done"))
}

async fn rules(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, _, _, _, denied) = session_only(&a, &h).await?;
    if denied.is_some() && denied.as_deref() != Some("rules") {
        access::enforce(denied)?;
    }
    let v: Value = sqlx::query_scalar(
        "SELECT jsonb_build_object('version', rules_version, 'text', rules_text, 'enabled', rules_enabled)
           FROM app.entry_settings",
    )
    .fetch_one(&mut *tx)
    .await?;
    Ok(Json(v))
}

#[derive(Deserialize)]
struct Accept {
    version: i32,
}

/// ENT-9: a member agrees to changed rules. Open to a user blocked only by this.
async fn accept_rules(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<Accept>,
) -> Result<Json<Value>, Error> {
    same_origin(&a, &h)?;
    let (mut tx, user, _, _, denied) = session_only(&a, &h).await?;
    if denied.is_some() && denied.as_deref() != Some("rules") {
        access::enforce(denied)?;
    }
    let done = sqlx::query(
        "INSERT INTO app.rule_acceptances(user_id,version)
         SELECT $1, rules_version FROM app.entry_settings WHERE rules_version=$2
         ON CONFLICT (user_id,version) DO UPDATE SET accepted_at=now()",
    )
    .bind(user)
    .bind(x.version)
    .execute(&mut *tx)
    .await?;
    if done.rows_affected() == 0 {
        return Err(conflict(
            "그사이 규칙이 바뀌었습니다. 새 규칙을 읽고 다시 동의해 주세요.",
        ));
    }
    tx.commit().await?;
    Ok(Json(json!({})))
}
