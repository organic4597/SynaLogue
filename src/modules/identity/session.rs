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

pub(crate) async fn create(mut tx: Tx, id: Uuid) -> Result<Response, Error> {
    let token = new_token();
    sqlx::query("INSERT INTO app.auth_sessions(user_id,token_hash) VALUES($1,$2)")
        .bind(id)
        .bind(digest(&token))
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok((
        [("set-cookie", session_cookie(&token, 604800))],
        Json(json!({"id": id})),
    )
        .into_response())
}
