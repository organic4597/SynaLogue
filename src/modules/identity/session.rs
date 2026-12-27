use axum::{
    Json,
    response::{IntoResponse, Response},
};
use serde_json::json;
use uuid::Uuid;

use crate::platform::{Error, Tx, access, digest, session_cookie};

pub(crate) fn new_token() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

pub(crate) async fn create(tx: Tx, id: Uuid) -> Result<Response, Error> {
    create_with_label(tx, id, "Web").await
}

pub(crate) async fn create_with_label(
    mut tx: Tx,
    id: Uuid,
    client_label: &str,
) -> Result<Response, Error> {
    let token = insert(&mut tx, id, client_label, "web", None).await?;
    tx.commit().await?;
    Ok((
        [("set-cookie", session_cookie(&token, 604800))],
        Json(json!({"id": id})),
    )
        .into_response())
}

/// The only place a web or app session is made, so every sign-in (password,
/// Google, GitHub, central, desktop app, emergency link) passes the same check.
/// Returns the token; the caller commits.
pub(crate) async fn insert(
    tx: &mut Tx,
    id: Uuid,
    client_label: &str,
    kind: &str,
    central_sgen: Option<i64>,
) -> Result<String, Error> {
    // While the server is suspended or rejected nobody signs in anew.
    let closed: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM app.central_settings
          WHERE coalesce(login_mode,'local')<>'local'
            AND server_state IN ('suspended','rejected','removed'))",
    )
    .fetch_one(&mut **tx)
    .await?;
    if closed {
        return Err(access::denial("server_closed"));
    }
    access::require(tx, id).await?;
    let token = new_token();
    let lbl = client_label.trim();
    let lbl = if lbl.is_empty() || lbl.chars().count() > 80 {
        "Web"
    } else {
        lbl
    };
    sqlx::query(
        "INSERT INTO app.auth_sessions(user_id,token_hash,client_label,kind,central_sgen,expires_at)
         VALUES($1,$2,$3,$4,$5,
                now() + CASE $4 WHEN 'app' THEN interval '30 days'
                                WHEN 'emergency' THEN interval '12 hours'
                                ELSE interval '7 days' END)",
    )
    .bind(id)
    .bind(digest(&token))
    .bind(lbl)
    .bind(kind)
    .bind(central_sgen)
    .execute(&mut **tx)
    .await?;
    Ok(token)
}
