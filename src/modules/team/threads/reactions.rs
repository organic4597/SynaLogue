use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, conflict};

use super::read::load_thread_json;
use super::{load_channel, load_message_meta, normalize_emoji, write_audit};

#[derive(Deserialize)]
pub(super) struct ReactionInput {
    emoji: String,
}

#[derive(Deserialize)]
pub(super) struct ReactionQuery {
    emoji: String,
}

pub(super) async fn add_reaction(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, cid, mid)): Path<(Uuid, Uuid, Uuid)>,
    Json(x): Json<ReactionInput>,
) -> Result<Json<Value>, Error> {
    let emoji = normalize_emoji(&x.emoji)?;
    let (mut tx, uid) = auth(&a, &h).await?;
    let ctx = load_channel(&mut tx, sid, cid, uid).await?;
    if ctx.archived {
        return Err(conflict("보관된 프로젝트에서는 반응을 추가할 수 없습니다."));
    }

    let meta = load_message_meta(&mut tx, sid, cid, mid).await?;
    if meta.deleted {
        return Err(conflict("삭제된 메시지에는 반응할 수 없습니다."));
    }

    let exists = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (
           SELECT 1 FROM app.team_message_reactions
            WHERE message_id = $1 AND user_id = $2 AND emoji = $3
         )",
    )
    .bind(mid)
    .bind(uid)
    .bind(&emoji)
    .fetch_one(&mut *tx)
    .await?;

    if !exists {
        let user_count = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*)
               FROM app.team_message_reactions
              WHERE message_id = $1 AND user_id = $2",
        )
        .bind(mid)
        .bind(uid)
        .fetch_one(&mut *tx)
        .await?;

        if user_count >= 20 {
            return Err(bad("메시지당 최대 20개의 반응만 추가할 수 있습니다."));
        }

        let inserted = sqlx::query_scalar::<_, String>(
            "INSERT INTO app.team_message_reactions (server_id, channel_id, message_id, user_id, emoji)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (message_id, user_id, emoji) DO NOTHING
             RETURNING emoji",
        )
        .bind(sid)
        .bind(cid)
        .bind(mid)
        .bind(uid)
        .bind(&emoji)
        .fetch_optional(&mut *tx)
        .await?;

        if inserted.is_some() {
            write_audit(&mut tx, uid, "team_reaction_add", mid).await?;
        }
    }

    let res = load_thread_json(&mut tx, sid, cid, mid, &ctx, uid).await?;
    tx.commit().await?;
    Ok(Json(res))
}

pub(super) async fn remove_reaction(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, cid, mid)): Path<(Uuid, Uuid, Uuid)>,
    Query(q): Query<ReactionQuery>,
) -> Result<Json<Value>, Error> {
    let emoji = normalize_emoji(&q.emoji)?;
    let (mut tx, uid) = auth(&a, &h).await?;
    let ctx = load_channel(&mut tx, sid, cid, uid).await?;
    if ctx.archived {
        return Err(conflict("보관된 프로젝트에서는 반응을 제거할 수 없습니다."));
    }

    let _meta = load_message_meta(&mut tx, sid, cid, mid).await?;

    let removed = sqlx::query_scalar::<_, String>(
        "DELETE FROM app.team_message_reactions
          WHERE message_id = $1
            AND channel_id = $2
            AND server_id = $3
            AND user_id = $4
            AND emoji = $5
          RETURNING emoji",
    )
    .bind(mid)
    .bind(cid)
    .bind(sid)
    .bind(uid)
    .bind(&emoji)
    .fetch_optional(&mut *tx)
    .await?;

    if removed.is_some() {
        write_audit(&mut tx, uid, "team_reaction_remove", mid).await?;
    }

    let res = load_thread_json(&mut tx, sid, cid, mid, &ctx, uid).await?;
    tx.commit().await?;
    Ok(Json(res))
}
