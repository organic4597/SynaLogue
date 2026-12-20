use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, conflict, forbidden};

use super::read::load_thread_json;
use super::{load_channel, load_message_meta, validate_body, write_audit};

#[derive(Deserialize)]
pub(super) struct EditInput {
    body: String,
}

pub(super) async fn edit_message(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, cid, mid)): Path<(Uuid, Uuid, Uuid)>,
    Json(x): Json<EditInput>,
) -> Result<Json<Value>, Error> {
    let new_body = validate_body(&x.body)?;
    let (mut tx, uid) = auth(&a, &h).await?;
    let ctx = load_channel(&mut tx, sid, cid, uid).await?;
    if ctx.archived {
        return Err(conflict(
            "보관된 프로젝트에서는 메시지를 수정할 수 없습니다.",
        ));
    }

    let meta = load_message_meta(&mut tx, sid, cid, mid).await?;
    if meta.deleted {
        return Err(conflict("이미 삭제된 메시지입니다."));
    }
    if meta.author_id != uid {
        return Err(forbidden());
    }
    if meta.body == new_body {
        return Err(bad("변경된 내용이 없습니다."));
    }

    sqlx::query(
        "INSERT INTO app.team_message_edits (server_id, channel_id, message_id, editor_id, previous_body)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(sid)
    .bind(cid)
    .bind(mid)
    .bind(uid)
    .bind(&meta.body)
    .execute(&mut *tx)
    .await?;

    let updated = sqlx::query_scalar::<_, Uuid>(
        "UPDATE app.team_messages
            SET body = $4,
                edited_at = now(),
                edit_count = edit_count + 1
          WHERE id = $1 AND channel_id = $2 AND server_id = $3 AND deleted_at IS NULL
          RETURNING id",
    )
    .bind(mid)
    .bind(cid)
    .bind(sid)
    .bind(new_body)
    .fetch_optional(&mut *tx)
    .await?;

    if updated.is_none() {
        return Err(conflict("이미 삭제된 메시지입니다."));
    }

    write_audit(&mut tx, uid, "team_message_edit", mid).await?;
    let res = load_thread_json(&mut tx, sid, cid, mid, &ctx, uid).await?;
    tx.commit().await?;
    Ok(Json(res))
}

pub(super) async fn delete_message(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, cid, mid)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let ctx = load_channel(&mut tx, sid, cid, uid).await?;
    if ctx.archived {
        return Err(conflict(
            "보관된 프로젝트에서는 메시지를 삭제할 수 없습니다.",
        ));
    }

    let meta = load_message_meta(&mut tx, sid, cid, mid).await?;
    if meta.deleted {
        return Err(conflict("이미 삭제된 메시지입니다."));
    }
    if meta.author_id != uid && !ctx.is_owner {
        return Err(forbidden());
    }

    sqlx::query(
        "DELETE FROM app.team_message_edits
          WHERE message_id = $1 AND channel_id = $2 AND server_id = $3",
    )
    .bind(mid)
    .bind(cid)
    .bind(sid)
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        "DELETE FROM app.team_message_pins
          WHERE message_id = $1 AND channel_id = $2 AND server_id = $3",
    )
    .bind(mid)
    .bind(cid)
    .bind(sid)
    .execute(&mut *tx)
    .await?;

    let deleted = sqlx::query_scalar::<_, Uuid>(
        "UPDATE app.team_messages
            SET body = '[삭제된 메시지]',
                deleted_at = now(),
                deleted_by = $4
          WHERE id = $1 AND channel_id = $2 AND server_id = $3 AND deleted_at IS NULL
          RETURNING id",
    )
    .bind(mid)
    .bind(cid)
    .bind(sid)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?;

    if deleted.is_none() {
        return Err(conflict("이미 삭제된 메시지입니다."));
    }

    write_audit(&mut tx, uid, "team_message_delete", mid).await?;
    let res = load_thread_json(&mut tx, sid, cid, mid, &ctx, uid).await?;
    tx.commit().await?;
    Ok(Json(res))
}
