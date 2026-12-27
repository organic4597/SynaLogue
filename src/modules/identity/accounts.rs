use crate::platform::{
    App, Error, auth, bad, digest, forbidden, session_cookie, session_only, unauthorized,
};
use argon2::{
    Argon2, PasswordHasher, PasswordVerifier,
    password_hash::{PasswordHash, SaltString, rand_core::OsRng},
};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::response::Response;
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::Semaphore;
use uuid::Uuid;
static HASHERS: Semaphore = Semaphore::const_new(4);
pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/signup", post(signup))
        .route("/login", post(login))
        .route("/logout", post(logout))
        .route("/me", get(me))
        .route("/operator", get(admin))
        .route("/operator/invites", post(invite))
        .route("/operator/invites/{id}", delete(revoke))
        .route("/operator/users/{id}", patch(manage))
}
#[derive(Deserialize)]
struct Credentials {
    email: String,
    password: String,
}
#[derive(Deserialize)]
struct Signup {
    #[serde(flatten)]
    credentials: Credentials,
    username: String,
    display_name: String,
    invite: String,
}
async fn password(p: String, encoded: Option<String>) -> Result<String, Error> {
    let permit = HASHERS
        .try_acquire()
        .map_err(|_| Error(StatusCode::TOO_MANY_REQUESTS, "잠시 후 다시 시도하세요."))?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let hasher = Argon2::default();
        if let Some(hash) = encoded {
            let parsed = PasswordHash::new(&hash).map_err(|_| unauthorized())?;
            hasher
                .verify_password(p.as_bytes(), &parsed)
                .map_err(|_| unauthorized())?;
            Ok(hash)
        } else {
            hasher
                .hash_password(p.as_bytes(), &SaltString::generate(&mut OsRng))
                .map(|v| v.to_string())
                .map_err(|_| bad("비밀번호를 처리할 수 없습니다."))
        }
    })
    .await
    .map_err(|_| unauthorized())?
}
async fn signup(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<Signup>,
) -> Result<Response, Error> {
    let email = x.credentials.email.trim().to_lowercase();
    let username = x.username.trim().to_lowercase();
    let p = x.credentials.password;
    if p.chars().count() < 12
        || p.len() > 256
        || email.len() > 254
        || email.contains(char::is_whitespace)
        || !email
            .split_once('@')
            .is_some_and(|(l, r)| !l.is_empty() && r.contains('.') && !r.contains('@'))
        || x.invite.is_empty()
    {
        return Err(bad(
            "이메일, 초대 코드와 12자 이상의 비밀번호를 확인하세요.",
        ));
    }
    crate::modules::central::require_local_signup(&a.pool).await?;
    let hash = password(p, None).await?;
    let mut tx = a.pool.begin().await?;
    let id: Uuid =
        sqlx::query_scalar("INSERT INTO app.users(email,password_hash) VALUES($1,$2) RETURNING id")
            .bind(email)
            .bind(hash)
            .fetch_one(&mut *tx)
            .await?;
    if !sqlx::query_scalar::<_, bool>("SELECT app.claim_invite($1,$2)")
        .bind(digest(x.invite.trim()))
        .bind(id)
        .fetch_one(&mut *tx)
        .await?
    {
        return Err(bad("초대 코드가 유효하지 않습니다."));
    }
    sqlx::query("SELECT set_config('app.user_id',$1,true)")
        .bind(id.to_string())
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO app.user_profiles(user_id,username,display_name) VALUES($1,$2,$3)")
        .bind(id)
        .bind(username)
        .bind(x.display_name.trim())
        .execute(&mut *tx)
        .await?;
    for q in [
        "INSERT INTO app.user_storage_quotas(user_id) VALUES($1)",
        "INSERT INTO app.user_workspaces(owner_user_id,name) VALUES($1,'내 서버')",
        "INSERT INTO app.vaults(owner_user_id) VALUES($1)",
        "INSERT INTO app.audit_logs(actor_id,action,target_id) VALUES($1,'signup',$1)",
    ] {
        sqlx::query(q).bind(id).execute(&mut *tx).await?;
    }
    let lbl = h
        .get("x-synalogue-client")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("Web");
    super::session::create_with_label(tx, id, lbl).await
}
async fn login(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<Credentials>,
) -> Result<Response, Error> {
    crate::modules::central::require_local_login(&a.pool).await?;
    if x.password.len() > 256 {
        return Err(unauthorized());
    }
    let row:Option<(Uuid,String)>=sqlx::query_as("SELECT id,password_hash FROM app.users WHERE lower(email)=$1 AND state='active' AND password_hash IS NOT NULL").bind(x.email.trim().to_lowercase()).fetch_optional(&a.pool).await?;
    let Some((id, hash)) = row else {
        password(x.password, None).await?;
        return Err(unauthorized());
    };
    password(x.password, Some(hash)).await?;
    let lbl = h
        .get("x-synalogue-client")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("Web");
    super::session::create_with_label(a.pool.begin().await?, id, lbl).await
}
async fn logout(State(a): State<App>, h: HeaderMap) -> Result<Response, Error> {
    // Signing out must work for a blocked user too.
    let (mut tx, ..) = session_only(&a, &h).await?;
    sqlx::query("DELETE FROM app.auth_sessions WHERE id=current_setting('app.session_id')::uuid")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(([("set-cookie", session_cookie("", 0))], Json(json!({}))).into_response())
}
async fn me(
    State(a): State<App>,
    h: HeaderMap,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Result<Json<Value>, Error> {
    let optional = params.get("optional").is_some_and(|value| value == "1");
    let (mut tx, id) = match auth(&a, &h).await {
        Ok(session) => session,
        // A blocked account (403) is told why instead of looking signed out.
        Err(err) if optional && err.0 != StatusCode::FORBIDDEN => return Ok(Json(Value::Null)),
        Err(err) => return Err(err),
    };
    let prefs = super::settings::load_preferences_json(&mut tx, id).await?;
    let central = crate::modules::central::account_info(&mut tx, id).await?;
    let v: Value = sqlx::query_scalar(
        "SELECT to_jsonb(p)||jsonb_build_object(
           'id', p.user_id,
           'email', u.email,
           'used', q.used_bytes,
           'quota', q.quota_bytes,
           'avatar_url', CASE WHEN av.sha256 IS NOT NULL THEN '/api/v1/users/' || p.user_id::text || '/avatar?v=' || left(av.sha256, 12) ELSE NULL END,
           'preferences', $2::jsonb
         )
         FROM app.user_profiles p
         JOIN app.users u ON u.id=p.user_id
         JOIN app.user_storage_quotas q ON q.user_id=p.user_id
         LEFT JOIN app.user_avatars av ON av.user_id=p.user_id
         WHERE p.user_id=$1",
    )
    .bind(id)
    .bind(prefs)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    let mut v = v;
    // Absent on a server that does not use central sign-in.
    if let Some(central) = central {
        v["central"] = central;
    }
    Ok(Json(v))
}
async fn admin(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, _) = super::access::operator(&a, &h).await?;
    let users=sqlx::query_scalar::<_,Value>("SELECT jsonb_build_object('id',p.user_id,'username',username,'state',state,'quota',quota_bytes,'used',used_bytes) FROM app.user_profiles p JOIN app.users u ON p.user_id=u.id JOIN app.user_storage_quotas q ON q.user_id=u.id").fetch_all(&mut *tx).await?;
    let invites=sqlx::query_scalar::<_,Value>("SELECT to_jsonb(i)-'code_hash' FROM app.signup_invites i WHERE revoked_at IS NULL AND expires_at>now() AND used_count<max_uses").fetch_all(&mut *tx).await?;
    let audit = sqlx::query_scalar::<_, Value>(
        "SELECT to_jsonb(l) FROM app.audit_logs l ORDER BY occurred_at DESC LIMIT 100",
    )
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({"users":users,"invites":invites,"audit":audit})))
}
#[derive(Deserialize)]
struct Invite {
    uses: i32,
}
async fn invite(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<Invite>,
) -> Result<Json<Value>, Error> {
    let (mut tx, id) = super::access::operator(&a, &h).await?;
    crate::modules::central::require_invites_open(&mut tx).await?;
    if !(1..=100).contains(&x.uses) {
        return Err(bad("1~100명을 지정하세요."));
    }
    let code = super::session::new_token();
    sqlx::query("WITH i AS (INSERT INTO app.signup_invites(code_hash,max_uses,expires_at,created_by) VALUES($1,$2,now()+interval '7 days',$3) RETURNING id) INSERT INTO app.audit_logs(actor_id,action,target_id) SELECT $3,'invite',id FROM i").bind(digest(&code)).bind(x.uses).bind(id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({"code":code})))
}
async fn revoke(
    State(a): State<App>,
    h: HeaderMap,
    Path(target): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, id) = super::access::operator(&a, &h).await?;
    sqlx::query("WITH i AS (UPDATE app.signup_invites SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL RETURNING id) INSERT INTO app.audit_logs(actor_id,action,target_id) SELECT $2,'revoke',id FROM i").bind(target).bind(id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({})))
}
#[derive(Deserialize)]
struct Manage {
    state: Option<String>,
    quota: Option<i64>,
}
async fn manage(
    State(a): State<App>,
    h: HeaderMap,
    Path(target): Path<Uuid>,
    Json(x): Json<Manage>,
) -> Result<Json<Value>, Error> {
    let (mut tx, id) = super::access::operator(&a, &h).await?;
    let suspended = x.state.as_deref() == Some("suspended");
    if let Some(state) = x.state {
        if target == id || !matches!(state.as_str(), "active" | "suspended") {
            return Err(forbidden());
        }
        sqlx::query("UPDATE app.users SET state=$1 WHERE id=$2 AND state<>'deleted'")
            .bind(state)
            .bind(target)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM app.auth_sessions WHERE user_id=$1")
            .bind(target)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(q) = x.quota {
        sqlx::query("UPDATE app.user_storage_quotas SET quota_bytes=$1 WHERE user_id=$2")
            .bind(q)
            .bind(target)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("INSERT INTO app.audit_logs(actor_id,action,target_id) VALUES($1,'manage',$2)")
        .bind(id)
        .bind(target)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    if suspended {
        let _ = a.updates.send(Uuid::nil());
    }
    Ok(Json(json!({})))
}
