use crate::platform::{App, Error, Tx, auth, bad, session_cookie, unauthorized};
use argon2::{Argon2, PasswordVerifier, password_hash::PasswordHash};
use axum::extract::State;
use axum::http::HeaderMap;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::routing::delete;
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;

pub(crate) fn routes() -> Router<App> {
    Router::new().route("/account", delete(delete_account))
}

#[derive(Deserialize)]
struct DeleteAccountInput {
    /// Not needed after confirming the central account again.
    #[serde(default)]
    password: String,
}

async fn delete_account(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<DeleteAccountInput>,
) -> Result<Response, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    if crate::modules::central::require_fresh_reauth(&mut tx).await? {
        return delete_now(tx).await;
    }
    if x.password.is_empty() || x.password.len() > 256 {
        return Err(unauthorized());
    }
    let hash: Option<String> =
        sqlx::query_scalar("SELECT password_hash FROM app.users WHERE id=$1 AND state='active'")
            .bind(uid)
            .fetch_optional(&mut *tx)
            .await?
            .flatten();
    let Some(hash) = hash else {
        return Err(bad("비밀번호가 설정되지 않은 계정입니다."));
    };
    let password = x.password;
    tokio::task::spawn_blocking(move || {
        let parsed = PasswordHash::new(&hash).map_err(|_| unauthorized())?;
        Argon2::default()
            .verify_password(password.as_bytes(), &parsed)
            .map_err(|_| unauthorized())
    })
    .await
    .map_err(|_| unauthorized())??;
    delete_now(tx).await
}

async fn delete_now(mut tx: Tx) -> Result<Response, Error> {
    sqlx::query("SELECT app.delete_own_account()")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    Ok((
        [("set-cookie", session_cookie("", 0))],
        Json(json!({"deleted": true})),
    )
        .into_response())
}
