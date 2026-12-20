use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;

use crate::platform::{App, Error, auth, conflict};

use super::read::load_thread_json;
use super::{load_channel, load_message_meta, normalize_note, write_audit};

#[derive(Deserialize)]
pub(super) struct ResolveInput {
    #[serde(default)]
    note: Option<String>,
}

pub(super) async fn pin_message(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, cid, mid)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let ctx = load_channel(&mut tx, sid, cid, uid).await?;
    if ctx.archived {
        return Err(conflict(
            "보관된 프로젝트에서는 메시지를 고정할 수 없습니다.",
        ));
    }

    let meta = load_message_meta(&mut tx, sid, cid, mid).await?;
    if meta.deleted {
        return Err(conflict("삭제된 메시지는 고정할 수 없습니다."));
    }

    let already_pinned = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (
           SELECT 1 FROM app.team_message_pins
            WHERE message_id = $1 AND channel_id = $2 AND server_id = $3
         )",
    )
    .bind(mid)
    .bind(cid)
    .bind(sid)
    .fetch_one(&mut *tx)
    .await?;

    if !already_pinned {
        let pin_count = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*)
               FROM app.team_message_pins
              WHERE channel_id = $1 AND server_id = $2",
        )
        .bind(cid)
        .bind(sid)
        .fetch_one(&mut *tx)
        .await?;

        if pin_count >= 50 {
            return Err(conflict("채널당 최대 50개의 메시지만 고정할 수 있습니다."));
        }

        let inserted = sqlx::query_scalar::<_, Uuid>(
            "INSERT INTO app.team_message_pins (message_id, server_id, channel_id, pinned_by)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (message_id) DO NOTHING
             RETURNING message_id",
        )
        .bind(mid)
        .bind(sid)
        .bind(cid)
        .bind(uid)
        .fetch_optional(&mut *tx)
        .await?;

        if inserted.is_some() {
            write_audit(&mut tx, uid, "team_message_pin", mid).await?;
        }
    }

    let res = load_thread_json(&mut tx, sid, cid, mid, &ctx, uid).await?;
    tx.commit().await?;
    Ok(Json(res))
}

pub(super) async fn unpin_message(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, cid, mid)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let ctx = load_channel(&mut tx, sid, cid, uid).await?;
    if ctx.archived {
        return Err(conflict(
            "보관된 프로젝트에서는 고정 상태를 변경할 수 없습니다.",
        ));
    }

    let _meta = load_message_meta(&mut tx, sid, cid, mid).await?;

    let removed = sqlx::query_scalar::<_, Uuid>(
        "DELETE FROM app.team_message_pins
          WHERE message_id = $1 AND channel_id = $2 AND server_id = $3
          RETURNING message_id",
    )
    .bind(mid)
    .bind(cid)
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?;

    if removed.is_some() {
        write_audit(&mut tx, uid, "team_message_unpin", mid).await?;
    }

    let res = load_thread_json(&mut tx, sid, cid, mid, &ctx, uid).await?;
    tx.commit().await?;
    Ok(Json(res))
}

pub(super) async fn resolve_topic(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, cid, mid)): Path<(Uuid, Uuid, Uuid)>,
    Json(x): Json<ResolveInput>,
) -> Result<Json<Value>, Error> {
    let note = normalize_note(x.note)?;
    let (mut tx, uid) = auth(&a, &h).await?;
    let ctx = load_channel(&mut tx, sid, cid, uid).await?;
    if ctx.archived {
        return Err(conflict("보관된 프로젝트에서는 토픽을 해결할 수 없습니다."));
    }

    let meta = load_message_meta(&mut tx, sid, cid, mid).await?;
    if meta.deleted {
        return Err(conflict("삭제된 메시지의 토픽은 해결할 수 없습니다."));
    }

    let updated = sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO app.team_message_topics
           (message_id, server_id, channel_id, status, resolution_note, resolved_by, resolved_at, updated_by, updated_at)
         VALUES ($1, $2, $3, 'resolved', $4, $5, now(), $5, now())
         ON CONFLICT (message_id) DO UPDATE
           SET status = 'resolved',
               resolution_note = EXCLUDED.resolution_note,
               resolved_by = EXCLUDED.resolved_by,
               resolved_at = EXCLUDED.resolved_at,
               updated_by = EXCLUDED.updated_by,
               updated_at = EXCLUDED.updated_at
         WHERE app.team_message_topics.status <> 'resolved'
         RETURNING message_id",
    )
    .bind(mid)
    .bind(sid)
    .bind(cid)
    .bind(&note)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?;

    if updated.is_none() {
        return Err(conflict("이미 해결된 토픽입니다."));
    }

    write_audit(&mut tx, uid, "team_topic_resolve", mid).await?;
    let res = load_thread_json(&mut tx, sid, cid, mid, &ctx, uid).await?;
    tx.commit().await?;
    Ok(Json(res))
}

pub(super) async fn reopen_topic(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, cid, mid)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let ctx = load_channel(&mut tx, sid, cid, uid).await?;
    if ctx.archived {
        return Err(conflict(
            "보관된 프로젝트에서는 토픽을 다시 열 수 없습니다.",
        ));
    }

    let meta = load_message_meta(&mut tx, sid, cid, mid).await?;
    if meta.deleted {
        return Err(conflict("삭제된 메시지의 토픽은 다시 열 수 없습니다."));
    }

    let updated = sqlx::query_scalar::<_, Uuid>(
        "UPDATE app.team_message_topics
            SET status = 'open',
                resolution_note = NULL,
                reopened_by = $4,
                reopened_at = now(),
                updated_by = $4,
                updated_at = now()
          WHERE message_id = $1
            AND channel_id = $2
            AND server_id = $3
            AND status = 'resolved'
          RETURNING message_id",
    )
    .bind(mid)
    .bind(cid)
    .bind(sid)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?;

    if updated.is_none() {
        return Err(conflict("해결된 토픽만 다시 열 수 있습니다."));
    }

    write_audit(&mut tx, uid, "team_topic_reopen", mid).await?;
    let res = load_thread_json(&mut tx, sid, cid, mid, &ctx, uid).await?;
    tx.commit().await?;
    Ok(Json(res))
}
