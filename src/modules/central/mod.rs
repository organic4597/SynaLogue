//! Sign-in with a SynaLogue central account.
//!
//! Off until the operator runs `synalogue central register` in the terminal.
//! Public entry points: `routes`, `open_routes`, `start`, `cli`, and the small
//! questions other modules ask (`require_local_login`, `require_local_signup`,
//! `require_invites_open`, `account_info`, `require_fresh_reauth`).
//! Who may use the server is decided in one place, `app.access_denial`
//! (`platform::access`), never here.

mod cli;
mod entry;
mod files;
mod login;
mod oidc;
mod poller;
mod proof;
mod registry;
mod server;
mod sign;

use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;

use crate::platform::{App, Error, Tx, conflict};

pub(crate) use cli::run as cli;

/// How a brand-new installation (no user yet) signs people in until it
/// registers. Change to `"central"` when the central service is open.
pub(crate) const NEW_INSTALL_LOGIN_MODE: &str = "local";
/// The central registry, unless `SYNALOGUE_CENTRAL_URL` or `--registry` says
/// otherwise.
const DEFAULT_REGISTRY_URL: &str = "https://synalogue.site";

/// The one row of `app.central_settings`.
#[derive(Deserialize, Default, Clone)]
struct Settings {
    login_mode: Option<String>,
    registry_url: Option<String>,
    origin: Option<String>,
    server_id: Option<String>,
    issuer: Option<String>,
    client_id: Option<String>,
    owner_sub: Option<String>,
    owner_username: Option<String>,
    server_state: Option<String>,
    state_reason: Option<String>,
    ends_epoch: Option<i64>,
    #[serde(default)]
    ended: bool,
    name: Option<String>,
    description: Option<String>,
    language: Option<String>,
    #[serde(default)]
    listed: bool,
    #[serde(default)]
    listed_confirmed: bool,
    hidden_reason: Option<String>,
    pending_review: Option<String>,
    pending_purpose: Option<String>,
    pending_origin: Option<String>,
    pending_live: Option<bool>,
    last_ok_epoch: Option<i64>,
    last_error: Option<String>,
}

impl Settings {
    fn mode(&self) -> &str {
        self.login_mode.as_deref().unwrap_or("local")
    }

    /// Suspended, rejected or removed: nobody signs in anew.
    fn closed(&self) -> bool {
        matches!(
            self.server_state.as_deref(),
            Some("suspended" | "rejected" | "removed")
        )
    }
}

async fn settings<'e>(db: impl sqlx::PgExecutor<'e>) -> Result<Settings, Error> {
    let row: Value = sqlx::query_scalar(
        "SELECT to_jsonb(s) || jsonb_build_object(
            'ends_epoch', extract(epoch FROM s.ends_at)::bigint,
            'last_ok_epoch', extract(epoch FROM s.last_ok_at)::bigint,
            'pending_live', s.pending_expires_at > now())
         FROM app.central_settings s",
    )
    .fetch_one(db)
    .await?;
    serde_json::from_value(row).map_err(|_| {
        Error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "중앙 로그인 설정을 읽지 못했습니다.",
        )
    })
}

/// The old password, Google and GitHub sign-in.
pub(crate) async fn require_local_login(pool: &sqlx::PgPool) -> Result<(), Error> {
    if settings(pool).await?.mode() == "central" {
        return Err(Error(
            StatusCode::FORBIDDEN,
            "이 서버는 SynaLogue 계정으로만 로그인합니다. 'SynaLogue 계정으로 로그인'을 눌러 주세요.",
        ));
    }
    Ok(())
}

/// A new account without a central one.
pub(crate) async fn require_local_signup(pool: &sqlx::PgPool) -> Result<(), Error> {
    if settings(pool).await?.mode() != "local" {
        return Err(Error(
            StatusCode::FORBIDDEN,
            "이 서버의 새 가입은 SynaLogue 계정으로만 받습니다. 'SynaLogue 계정으로 로그인'을 눌러 주세요.",
        ));
    }
    Ok(())
}

/// SRV-13: no invites while the server waits for approval.
pub(crate) async fn require_invites_open(tx: &mut Tx) -> Result<(), Error> {
    let s = settings(&mut **tx).await?;
    if s.mode() != "local" && s.server_state.as_deref() == Some("pending") {
        return Err(conflict("서버가 승인되기 전에는 초대를 만들 수 없습니다."));
    }
    Ok(())
}

/// What `/me` says about central sign-in; `None` keeps it as before.
pub(crate) async fn account_info(tx: &mut Tx, user: Uuid) -> Result<Option<Value>, Error> {
    Ok(sqlx::query_scalar(
        "SELECT CASE WHEN coalesce(s.login_mode,'local') <> 'local' OR c.user_id IS NOT NULL THEN
            jsonb_build_object(
              'mode', coalesce(s.login_mode,'local'),
              'linked', c.user_id IS NOT NULL,
              'username', nullif(c.username,''),
              'id', c.sub,
              'owner', c.sub IS NOT DISTINCT FROM s.owner_sub,
              'has_password', u.password_hash IS NOT NULL,
              'server_state', s.server_state,
              'reason', s.state_reason,
              'ends_at', extract(epoch FROM s.ends_at)::bigint,
              -- Warn well before the seven days run out.
              'unverified_since', CASE WHEN coalesce(s.login_mode,'local') <> 'local'
                  AND c.checked_at < now() - interval '1 day'
                  THEN extract(epoch FROM c.checked_at)::bigint END)
         END
         FROM app.central_settings s
         JOIN app.users u ON u.id = $1
         LEFT JOIN app.central_accounts c ON c.user_id = u.id",
    )
    .bind(user)
    .fetch_one(&mut **tx)
    .await?)
}

/// SRV-9: before deleting an account that signs in centrally, the same central
/// account must have signed in again in this session within five minutes.
/// Accounts that can still use a local password are asked for that instead,
/// except when the server only uses central sign-in. Returns whether the
/// central confirmation replaces the password.
pub(crate) async fn require_fresh_reauth(tx: &mut Tx) -> Result<bool, Error> {
    let row: (bool, bool, bool) = sqlx::query_as(
        "SELECT c.user_id IS NOT NULL,
                coalesce(a.central_reauth_at > now() - interval '5 minutes', false),
                u.password_hash IS NOT NULL AND coalesce(s.login_mode,'local') <> 'central'
         FROM app.auth_sessions a
         JOIN app.users u ON u.id = a.user_id
         CROSS JOIN app.central_settings s
         LEFT JOIN app.central_accounts c ON c.user_id = a.user_id
         WHERE a.id = current_setting('app.session_id')::uuid",
    )
    .fetch_one(&mut **tx)
    .await?;
    match row {
        // Not linked, or the password still works: ask for the password.
        (false, ..) | (true, false, true) => Ok(false),
        (true, true, _) => Ok(true),
        (true, false, false) => Err(Error(
            StatusCode::FORBIDDEN,
            "먼저 SynaLogue 계정으로 다시 확인해 주세요.",
        )),
    }
}

/// Run once when the server starts: remember how this installation signs in,
/// then poll the registry in the background.
pub(crate) async fn start(a: &App) {
    // An installation that already has users keeps its own login (MIG-2).
    let set = sqlx::query(
        "UPDATE app.central_settings
            SET login_mode = CASE WHEN EXISTS(SELECT 1 FROM app.users) THEN 'local' ELSE $1 END
          WHERE login_mode IS NULL",
    )
    .bind(NEW_INSTALL_LOGIN_MODE)
    .execute(&a.pool)
    .await;
    if set.is_err() {
        eprintln!("central: settings unavailable; apply database migration 0040_central_login.sql");
        return;
    }
    tokio::spawn(poller::run(a.clone()));
}

/// Routes behind the CSRF guard.
pub(crate) fn routes() -> Router<App> {
    login::routes()
        .merge(entry::routes())
        // SEC-8.
        .layer(DefaultBodyLimit::max(64 * 1024))
}

/// Called by the registry, which has no session and sends no CSRF header.
pub(crate) fn open_routes() -> Router<App> {
    proof::routes()
}
