use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::Value;

use crate::platform::{App, Error, auth, bad};

const MODES: [&str; 5] = ["auto", "online", "away", "dnd", "invisible"];

#[derive(Deserialize)]
pub(super) struct PresenceModeInput {
    mode: String,
}

pub(super) async fn get_presence(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, _uid) = auth(&a, &h).await?;
    let payload: Value = sqlx::query_scalar(
        "SELECT jsonb_build_object(
            'mode', COALESCE(up.mode, 'auto'),
            'status', app.presence_status(up.mode, up.last_seen_at)
        )
        FROM (SELECT app.current_user_id() AS user_id) me
        LEFT JOIN app.user_presence up ON up.user_id = me.user_id",
    )
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(payload))
}

pub(super) async fn set_presence_mode(
    State(a): State<App>,
    h: HeaderMap,
    Json(input): Json<PresenceModeInput>,
) -> Result<Json<Value>, Error> {
    let mode = input.mode.trim();
    if !MODES.contains(&mode) {
        return Err(bad("지원하지 않는 접속 상태입니다."));
    }
    let (mut tx, uid) = auth(&a, &h).await?;
    let payload: Value = sqlx::query_scalar(
        "INSERT INTO app.user_presence (user_id, mode, last_seen_at, updated_at)
        VALUES ($1, $2, now(), now())
        ON CONFLICT (user_id) DO UPDATE
            SET mode = EXCLUDED.mode,
                last_seen_at = now(),
                updated_at = now()
        RETURNING jsonb_build_object(
            'mode', mode,
            'status', app.presence_status(mode, last_seen_at)
        )",
    )
    .bind(uid)
    .bind(mode)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(payload))
}

pub(super) async fn heartbeat_presence(
    State(a): State<App>,
    h: HeaderMap,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let payload: Value = sqlx::query_scalar(
        "INSERT INTO app.user_presence (user_id, mode, last_seen_at, updated_at)
        VALUES ($1, 'auto', now(), now())
        ON CONFLICT (user_id) DO UPDATE
            SET last_seen_at = now(),
                updated_at = now()
        RETURNING jsonb_build_object(
            'mode', mode,
            'status', app.presence_status(mode, last_seen_at)
        )",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(payload))
}
