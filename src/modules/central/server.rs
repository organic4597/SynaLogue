//! What the registry says about this server and its users, and storing it.

use reqwest::Method;
use serde_json::{Value, json};
use sqlx::PgPool;

use super::files::{self, Files};
use super::registry::{Failure, Registry};
use super::{Settings, settings};

pub(super) enum Trouble {
    /// Something on this side: database, files or configuration.
    Local(String),
    Registry(Failure),
}

impl std::fmt::Display for Trouble {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Trouble::Local(m) => f.write_str(m),
            Trouble::Registry(e) => e.fmt(f),
        }
    }
}

impl From<Failure> for Trouble {
    fn from(e: Failure) -> Self {
        Trouble::Registry(e)
    }
}

impl From<sqlx::Error> for Trouble {
    fn from(e: sqlx::Error) -> Self {
        let text = e
            .as_database_error()
            .map_or_else(|| e.to_string(), |d| d.message().to_string());
        Trouble::Local(format!("데이터베이스 오류: {text}"))
    }
}

impl From<std::io::Error> for Trouble {
    fn from(e: std::io::Error) -> Self {
        Trouble::Local(format!("키·비밀 값 파일 오류: {e}"))
    }
}

impl From<crate::platform::Error> for Trouble {
    fn from(e: crate::platform::Error) -> Self {
        Trouble::Local(e.1.to_string())
    }
}

pub(super) fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

/// The signed client of a registered server.
pub(super) fn client(s: &Settings, files: &Files) -> Result<Registry, Trouble> {
    let (Some(url), Some(id)) = (&s.registry_url, &s.server_id) else {
        return Err(Trouble::Local(
            "아직 등록하지 않았습니다. `synalogue central register` 를 먼저 실행하세요.".into(),
        ));
    };
    let key = files.key(files::KEY)?.ok_or_else(|| {
        Trouble::Local(format!(
            "개인 키 파일이 없습니다 ({}). 복원하거나 `synalogue central recover-key {id}` 를 실행하세요.",
            files.dir().display()
        ))
    })?;
    Ok(Registry::new(url, Some(id), key))
}

/// Store the `server` answer of the registry (`GET servers/self` or the block
/// inside an account-states answer). An unknown state is a failed check.
pub(super) async fn apply_server(pool: &PgPool, v: &Value) -> Result<(), Trouble> {
    let state = text(v, "state").unwrap_or_default();
    if !matches!(
        state.as_str(),
        "pending" | "active" | "suspended" | "rejected" | "removed"
    ) {
        return Err(Trouble::Local(
            "중앙이 알 수 없는 서버 상태를 보냈습니다. SynaLogue를 업데이트해 주세요.".into(),
        ));
    }
    let review = v.get("pending_review").and_then(|p| {
        let parts: Vec<_> = ["name", "description"]
            .iter()
            .filter_map(|k| text(p, k))
            .collect();
        (!parts.is_empty()).then(|| parts.join(" / "))
    });
    sqlx::query(
        "UPDATE app.central_settings SET
            server_state = $1,
            state_reason = $2,
            ends_at = to_timestamp($3::bigint),
            end_mode = $4,
            ended = $5,
            name = coalesce($6, name),
            description = coalesce($7, description),
            language = coalesce($8, language),
            listed = coalesce($9, listed),
            hidden_reason = $10,
            pending_review = $11,
            origin = coalesce($12, origin),
            issuer = coalesce($13, issuer),
            client_id = coalesce($14, client_id),
            owner_sub = coalesce($15, owner_sub),
            owner_username = coalesce($16, owner_username)",
    )
    .bind(&state)
    .bind(text(v, "reason"))
    .bind(v.get("ends_at").and_then(Value::as_i64))
    .bind(text(v, "end_mode"))
    .bind(v.get("ended").and_then(Value::as_bool) == Some(true))
    .bind(text(v, "name"))
    .bind(text(v, "description"))
    .bind(text(v, "language"))
    .bind(v.get("listed").and_then(Value::as_bool))
    .bind(text(v, "hidden_reason"))
    .bind(review)
    .bind(text(v, "origin"))
    .bind(text(v, "issuer"))
    .bind(text(v, "client_id"))
    .bind(v.get("owner").and_then(|o| text(o, "sub")))
    .bind(v.get("owner").and_then(|o| text(o, "username")))
    .execute(pool)
    .await?;
    Ok(())
}

/// `GET /v1/servers/self`. `removed` is an answer, not a failure.
pub(super) async fn refresh(pool: &PgPool, registry: &Registry) -> Result<(), Trouble> {
    match registry.call(Method::GET, "/v1/servers/self", None).await {
        Ok(v) => apply_server(pool, &v).await,
        Err(e) if e.code() == "removed" => {
            sqlx::query(
                "UPDATE app.central_settings SET server_state='removed', ended=true,
                    ends_at=coalesce(ends_at, now())",
            )
            .execute(pool)
            .await?;
            Ok(())
        }
        Err(e) => Err(e.into()),
    }
}

pub(super) async fn new_secret(registry: &Registry, files: &Files) -> Result<(), Trouble> {
    let v = registry
        .call(Method::POST, "/v1/servers/self/secret", None)
        .await?;
    let secret = text(&v, "client_secret")
        .ok_or_else(|| Trouble::Local("중앙의 답에 비밀 값이 없습니다.".into()))?;
    files.set_secret(&secret)?;
    Ok(())
}

/// STA-6: ask about every linked account, 500 at a time. Only an `ok` answer
/// that names an account counts as a successful check of it.
pub(super) async fn check_accounts(pool: &PgPool, registry: &Registry) -> Result<bool, Trouble> {
    let subs: Vec<String> =
        sqlx::query_scalar("SELECT sub FROM app.central_accounts ORDER BY checked_at")
            .fetch_all(pool)
            .await?;
    let mut changed = false;
    for chunk in subs.chunks(500) {
        let v = registry
            .call(
                Method::POST,
                "/v1/account-states",
                Some(&json!({ "ids": chunk })),
            )
            .await?;
        match v.get("status").and_then(Value::as_str) {
            Some("ok") => {}
            Some("ended") => {
                sqlx::query("UPDATE app.central_settings SET ended=true")
                    .execute(pool)
                    .await?;
                return Ok(true);
            }
            _ => {
                return Err(Trouble::Local(
                    "중앙의 계정 정보가 최신이 아니어서 확인하지 못했습니다.".into(),
                ));
            }
        }
        if let Some(server) = v.get("server") {
            let state = text(server, "state").unwrap_or_default();
            if !matches!(
                state.as_str(),
                "pending" | "active" | "suspended" | "rejected" | "removed"
            ) {
                return Err(Trouble::Local(
                    "중앙이 알 수 없는 서버 상태를 보냈습니다. SynaLogue를 업데이트해 주세요."
                        .into(),
                ));
            }
            sqlx::query(
                "UPDATE app.central_settings SET
                    server_state = $1,
                    ends_at = to_timestamp($2::bigint), end_mode = $3, ended = $4, state_reason = $5",
            )
            .bind(&state)
            .bind(server.get("ends_at").and_then(Value::as_i64))
            .bind(text(server, "end_mode"))
            .bind(server.get("ended").and_then(Value::as_bool) == Some(true))
            .bind(text(server, "reason"))
            .execute(pool)
            .await?;
        }
        for account in v
            .get("accounts")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            changed |= apply_account(pool, account).await?;
        }
    }
    Ok(changed)
}

/// One entry of an account-states answer. `unknown` (and any state this version
/// does not know) confirms nothing.
pub(super) async fn apply_account(pool: &PgPool, account: &Value) -> Result<bool, Trouble> {
    let (Some(sub), Some(state), Some(sgen), Some(cgen)) = (
        text(account, "id"),
        text(account, "state"),
        account.get("sgen").and_then(Value::as_i64),
        account.get("cgen").and_then(Value::as_i64),
    ) else {
        return Ok(false);
    };
    if !matches!(
        state.as_str(),
        "active" | "disabled" | "deleting" | "deleted"
    ) {
        return Ok(false);
    }
    Ok(
        sqlx::query_scalar("SELECT app.central_apply_account($1,$2,$3,$4)")
            .bind(sub)
            .bind(state)
            .bind(sgen)
            .bind(cgen)
            .fetch_one(pool)
            .await?,
    )
}

/// One round: the server's own state, then its users. Records the outcome for
/// `status`. Returns whether open connections should be checked again.
pub(super) async fn poll(pool: &PgPool, files: &Files) -> Result<bool, Trouble> {
    let before = settings(pool).await?;
    if before.server_id.is_none() {
        return Ok(false);
    }
    let result = async {
        let registry = client(&before, files)?;
        refresh(pool, &registry).await?;
        let after = settings(pool).await?;
        let server_changed = after.server_state != before.server_state
            || after.ended != before.ended
            || after.ends_epoch != before.ends_epoch;
        if after.server_state.as_deref() == Some("removed") {
            return Ok(server_changed);
        }
        Ok(check_accounts(pool, &registry).await? || server_changed)
    }
    .await;
    let note = result.as_ref().err().map(|e: &Trouble| e.to_string());
    sqlx::query(
        "UPDATE app.central_settings SET last_attempt_at = now(),
            last_ok_at = CASE WHEN $1::text IS NULL THEN now() ELSE last_ok_at END,
            last_error = $1",
    )
    .bind(note)
    .execute(pool)
    .await?;
    result
}
