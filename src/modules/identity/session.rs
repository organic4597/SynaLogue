use axum::{
    Json,
    response::{IntoResponse, Response},
};
use serde_json::json;
use uuid::Uuid;

use crate::platform::{Error, Tx, digest, session_cookie};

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
    let token = new_token();
    let lbl = client_label.trim();
    let lbl = if lbl.is_empty() || lbl.chars().count() > 80 {
        "Web"
    } else {
        lbl
    };
    sqlx::query("INSERT INTO app.auth_sessions(user_id,token_hash,client_label) VALUES($1,$2,$3)")
        .bind(id)
        .bind(digest(&token))
        .bind(lbl)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok((
        [("set-cookie", session_cookie(&token, 604800))],
        Json(json!({"id": id})),
    )
        .into_response())
}
