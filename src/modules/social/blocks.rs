use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, missing};

use super::shared::{TargetUserInput, ordered_pair, resolve_target_user, write_audit};

pub(super) async fn list_blocks(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let blocks: Value = sqlx::query_scalar(
        "SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'user_id', p.user_id,
                    'username', p.username,
                    'display_name', p.display_name,
                    'created_at', b.created_at
                )
                ORDER BY b.created_at DESC
            ),
            '[]'::jsonb
        )
        FROM app.social_blocks b
        JOIN app.user_profiles p ON p.user_id = b.blocked_id
        WHERE b.blocker_id = $1",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({ "blocks": blocks })))
}

pub(super) async fn block_user(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<TargetUserInput>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let target_id = resolve_target_user(&mut tx, &x).await?;
    if target_id == uid {
        return Err(bad("자기 자신은 차단할 수 없습니다."));
    }

    sqlx::query(
        "INSERT INTO app.social_blocks (blocker_id, blocked_id)
        VALUES ($1, $2)
        ON CONFLICT (blocker_id, blocked_id) DO NOTHING",
    )
    .bind(uid)
    .bind(target_id)
    .execute(&mut *tx)
    .await?;

    let (low, high) = ordered_pair(uid, target_id);
    sqlx::query("DELETE FROM app.social_friendships WHERE user_low = $1 AND user_high = $2")
        .bind(low)
        .bind(high)
        .execute(&mut *tx)
        .await?;

    sqlx::query(
        "UPDATE app.social_friend_requests
        SET status = 'declined', responded_at = now()
        WHERE status = 'pending'
          AND ((sender_id = $1 AND recipient_id = $2) OR (sender_id = $2 AND recipient_id = $1))",
    )
    .bind(uid)
    .bind(target_id)
    .execute(&mut *tx)
    .await?;

    let blocked: Value = sqlx::query_scalar(
        "SELECT jsonb_build_object(
            'user_id', p.user_id,
            'username', p.username,
            'display_name', p.display_name,
            'created_at', b.created_at
        )
        FROM app.social_blocks b
        JOIN app.user_profiles p ON p.user_id = b.blocked_id
        WHERE b.blocker_id = $1 AND b.blocked_id = $2",
    )
    .bind(uid)
    .bind(target_id)
    .fetch_one(&mut *tx)
    .await?;

    write_audit(&mut tx, uid, "social.block", target_id).await?;
    tx.commit().await?;
    Ok(Json(json!({ "blocked": blocked })))
}

pub(super) async fn unblock_user(
    State(a): State<App>,
    h: HeaderMap,
    Path(target_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let res =
        sqlx::query("DELETE FROM app.social_blocks WHERE blocker_id = $1 AND blocked_id = $2")
            .bind(uid)
            .bind(target_id)
            .execute(&mut *tx)
            .await?;
    if res.rows_affected() == 0 {
        return Err(missing());
    }
    write_audit(&mut tx, uid, "social.unblock", target_id).await?;
    tx.commit().await?;
    Ok(Json(json!({ "unblocked": true, "user_id": target_id })))
}
