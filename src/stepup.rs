use crate::platform::{App, Error, Tx, auth, bad, conflict, forbidden};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};
use totp_rs::{Algorithm, Secret, TOTP};
use uuid::Uuid;

const TTL_SECONDS: i64 = 600;
const TOTP_STEP: u64 = 30;
const SKEW_STEPS: i64 = 1;
const MAX_FAILS: i32 = 5;
const LOCK_SECONDS: i64 = 300;
const WINDOW_SECONDS: i64 = 600;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/stepup/status", get(status))
        .route("/stepup/verify", post(verify))
        .route("/stepup/revoke", post(revoke))
        .route("/probe/support", get(probe_support))
        .route("/probe/operator", get(probe_operator))
}
async fn probe_support(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    require(&mut tx, uid).await?;
    tx.commit().await?;
    Ok(Json(json!({})))
}
async fn probe_operator(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = crate::modules::identity::access::operator(&a, &h).await?;
    require(&mut tx, uid).await?;
    tx.commit().await?;
    Ok(Json(json!({})))
}

#[derive(Deserialize)]
struct CodeInput {
    code: String,
}

fn required() -> Error {
    Error(StatusCode::FORBIDDEN, "운영자 2단계 인증이 필요합니다.")
}

fn throttled() -> Error {
    Error(
        StatusCode::TOO_MANY_REQUESTS,
        "시도 횟수를 초과했습니다. 잠시 후 다시 시도하세요.",
    )
}

fn now_secs() -> Result<u64, Error> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .map_err(|_| {
            Error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "서버 시각을 확인할 수 없습니다.",
            )
        })
}

// Base32 secret comes only from SYNALOGUE_TOTP_<uuid without dashes>; missing or invalid means denied.
fn totp(uid: Uuid) -> Option<TOTP> {
    let raw = std::env::var(format!("SYNALOGUE_TOTP_{}", uid.simple())).ok()?;
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let bytes = Secret::Encoded(raw.to_string()).to_bytes().ok()?;
    TOTP::new(Algorithm::SHA1, 6, SKEW_STEPS as u8, TOTP_STEP, bytes).ok()
}

async fn session_id(tx: &mut Tx) -> Result<Uuid, Error> {
    let sid: Option<Uuid> =
        sqlx::query_scalar("SELECT nullif(current_setting('app.session_id', true), '')::uuid")
            .fetch_one(&mut **tx)
            .await?;
    sid.ok_or_else(forbidden)
}

async fn is_operator(tx: &mut Tx, uid: Uuid) -> Result<bool, Error> {
    Ok(
        sqlx::query_scalar("SELECT operator FROM app.user_profiles WHERE user_id = $1")
            .bind(uid)
            .fetch_optional(&mut **tx)
            .await?
            .unwrap_or(false),
    )
}

async fn audit(tx: &mut Tx, uid: Uuid, action: &str, target: Uuid) -> Result<(), Error> {
    sqlx::query("INSERT INTO app.audit_logs(actor_id, action, target_id) VALUES($1, $2, $3)")
        .bind(uid)
        .bind(action)
        .bind(target)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn fail(tx: &mut Tx, uid: Uuid, failed: i32, expired: bool) -> Result<bool, Error> {
    let next = if expired { 1 } else { failed.saturating_add(1) };
    let lock = next >= MAX_FAILS;
    sqlx::query(
        "UPDATE app.operator_stepup_attempts
         SET failed_count = $2,
             window_started_at = CASE WHEN $3 THEN now() ELSE window_started_at END,
             locked_until = CASE WHEN $4 THEN now() + make_interval(secs => $5) ELSE locked_until END,
             last_attempt_at = now()
         WHERE user_id = $1",
    )
    .bind(uid)
    .bind(next)
    .bind(expired)
    .bind(lock)
    .bind(LOCK_SECONDS as f64)
    .execute(&mut **tx)
    .await?;
    Ok(lock)
}

// Called by gated endpoints inside the request transaction, so the step-up must belong to this session.
pub async fn require(tx: &mut Tx, uid: Uuid) -> Result<(), Error> {
    let ok: bool = sqlx::query_scalar(
        "SELECT coalesce(p.operator, false) AND EXISTS(
             SELECT 1 FROM app.operator_stepup_sessions s
             WHERE s.session_id = nullif(current_setting('app.session_id', true), '')::uuid
               AND s.user_id = $1 AND s.revoked_at IS NULL AND s.expires_at > now())
         FROM app.user_profiles p WHERE p.user_id = $1",
    )
    .bind(uid)
    .fetch_optional(&mut **tx)
    .await?
    .unwrap_or(false);
    if ok { Ok(()) } else { Err(required()) }
}

async fn status(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    if !is_operator(&mut tx, uid).await? {
        tx.commit().await?;
        return Ok(Json(json!({
            "operator": false, "required": false, "verified": false, "configured": false,
            "expires_at": null, "remaining_seconds": 0, "ttl_seconds": TTL_SECONDS,
            "locked": false, "retry_after_seconds": 0, "failed_count": 0, "max_attempts": MAX_FAILS,
        })));
    }
    let sid = session_id(&mut tx).await?;
    let session: Option<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object(
             'expires_at', expires_at,
             'remaining_seconds', GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (expires_at - now()))))::bigint)
         FROM app.operator_stepup_sessions
         WHERE session_id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > now()",
    )
    .bind(sid)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?;
    let (failed, retry): (i32, i64) = sqlx::query_as(
        "SELECT CASE WHEN window_started_at < now() - make_interval(secs => $2) THEN 0 ELSE failed_count END,
                GREATEST(0, COALESCE(CEIL(EXTRACT(EPOCH FROM (locked_until - now())))::bigint, 0))
         FROM app.operator_stepup_attempts WHERE user_id = $1",
    )
    .bind(uid)
    .bind(WINDOW_SECONDS as f64)
    .fetch_optional(&mut *tx)
    .await?
    .unwrap_or((0, 0));
    let verified = session.is_some();
    let expires_at = session
        .as_ref()
        .and_then(|v| v.get("expires_at").cloned())
        .unwrap_or(Value::Null);
    let remaining = session
        .as_ref()
        .and_then(|v| v.get("remaining_seconds"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    tx.commit().await?;
    Ok(Json(json!({
        "operator": true, "required": true, "verified": verified,
        "configured": totp(uid).is_some(),
        "expires_at": expires_at, "remaining_seconds": remaining, "ttl_seconds": TTL_SECONDS,
        "locked": retry > 0, "retry_after_seconds": retry,
        "failed_count": failed, "max_attempts": MAX_FAILS,
    })))
}

async fn verify(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<CodeInput>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    if !is_operator(&mut tx, uid).await? {
        return Err(forbidden());
    }
    let sid = session_id(&mut tx).await?;
    sqlx::query(
        "INSERT INTO app.operator_stepup_attempts(user_id) VALUES($1) ON CONFLICT DO NOTHING",
    )
    .bind(uid)
    .execute(&mut *tx)
    .await?;
    let (failed, locked, expired): (i32, bool, bool) = sqlx::query_as(
        "SELECT failed_count, COALESCE(locked_until > now(), false),
                window_started_at < now() - make_interval(secs => $2)
         FROM app.operator_stepup_attempts WHERE user_id = $1 FOR UPDATE",
    )
    .bind(uid)
    .bind(WINDOW_SECONDS as f64)
    .fetch_one(&mut *tx)
    .await?;
    if locked {
        audit(&mut tx, uid, "stepup.throttled", sid).await?;
        tx.commit().await?;
        return Err(throttled());
    }
    let Some(totp) = totp(uid) else {
        eprintln!("stepup: TOTP secret missing or invalid for operator");
        tx.rollback().await.ok();
        return Err(required());
    };
    let code = x.code.trim();
    let current = (now_secs()? / TOTP_STEP) as i64;
    let matched = (-SKEW_STEPS..=SKEW_STEPS).find_map(|offset| {
        let step = current.checked_add(offset).filter(|s| *s >= 0)?;
        (totp.generate(step as u64 * TOTP_STEP) == code).then_some(step as u64)
    });
    let Some(step) = matched else {
        let locked_now = fail(&mut tx, uid, failed, expired).await?;
        audit(&mut tx, uid, "stepup.failed", sid).await?;
        tx.commit().await?;
        return Err(if locked_now {
            throttled()
        } else {
            bad("인증 코드가 올바르지 않습니다.")
        });
    };
    let claimed: Option<i64> = sqlx::query_scalar(
        "INSERT INTO app.operator_stepup_totp_uses(user_id, time_step, session_id) VALUES($1, $2, $3)
         ON CONFLICT DO NOTHING RETURNING time_step",
    )
    .bind(uid)
    .bind(step as i64)
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?;
    if claimed.is_none() {
        let locked_now = fail(&mut tx, uid, failed, expired).await?;
        audit(&mut tx, uid, "stepup.replay", sid).await?;
        tx.commit().await?;
        return Err(if locked_now {
            throttled()
        } else {
            conflict("이미 사용된 인증 코드입니다. 다음 코드가 생성될 때까지 기다려 주세요.")
        });
    }
    let granted: Value = sqlx::query_scalar(
        "INSERT INTO app.operator_stepup_sessions(session_id, user_id, verified_at, expires_at, revoked_at)
         VALUES($1, $2, now(), now() + make_interval(secs => $3), NULL)
         ON CONFLICT (session_id) DO UPDATE
         SET user_id = EXCLUDED.user_id, verified_at = EXCLUDED.verified_at,
             expires_at = EXCLUDED.expires_at, revoked_at = NULL
         RETURNING jsonb_build_object(
             'operator', true, 'required', true, 'verified', true, 'configured', true,
             'expires_at', expires_at,
             'remaining_seconds', GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (expires_at - now()))))::bigint,
             'ttl_seconds', $3::bigint, 'locked', false, 'retry_after_seconds', 0,
             'failed_count', 0, 'max_attempts', $4)",
    )
    .bind(sid)
    .bind(uid)
    .bind(TTL_SECONDS as f64)
    .bind(MAX_FAILS)
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE app.operator_stepup_attempts
         SET failed_count = 0, window_started_at = now(), locked_until = NULL, last_attempt_at = now()
         WHERE user_id = $1",
    )
    .bind(uid)
    .execute(&mut *tx)
    .await?;
    audit(&mut tx, uid, "stepup.verified", sid).await?;
    tx.commit().await?;
    Ok(Json(granted))
}

async fn revoke(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    if !is_operator(&mut tx, uid).await? {
        return Err(forbidden());
    }
    let sid = session_id(&mut tx).await?;
    sqlx::query(
        "UPDATE app.operator_stepup_sessions SET revoked_at = now()
         WHERE session_id = $1 AND user_id = $2 AND revoked_at IS NULL",
    )
    .bind(sid)
    .bind(uid)
    .execute(&mut *tx)
    .await?;
    audit(&mut tx, uid, "stepup.revoked", sid).await?;
    tx.commit().await?;
    Ok(Json(json!({ "verified": false })))
}
