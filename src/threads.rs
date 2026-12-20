use crate::platform::{App, Error, auth, bad, conflict, forbidden, missing};
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::{get, patch, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

#[derive(Deserialize)]
struct EditInput {
    body: String,
}

#[derive(Deserialize)]
struct ReactionInput {
    emoji: String,
}

#[derive(Deserialize)]
struct ReactionQuery {
    emoji: String,
}

#[derive(Deserialize)]
struct ResolveInput {
    #[serde(default)]
    note: Option<String>,
}

#[derive(Deserialize)]
struct TopicListQuery {
    #[serde(default)]
    status: Option<String>,
}

struct ChannelCtx {
    archived: bool,
    is_owner: bool,
}

struct MessageMeta {
    author_id: Uuid,
    body: String,
    deleted: bool,
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/servers/{sid}/channels/{cid}/pins", get(list_pins))
        .route("/servers/{sid}/channels/{cid}/topics", get(list_topics))
        .route(
            "/servers/{sid}/channels/{cid}/messages/{mid}/thread",
            get(get_thread),
        )
        .route(
            "/servers/{sid}/channels/{cid}/messages/{mid}",
            patch(edit_message).delete(delete_message),
        )
        .route(
            "/servers/{sid}/channels/{cid}/messages/{mid}/reactions",
            post(add_reaction).delete(remove_reaction),
        )
        .route(
            "/servers/{sid}/channels/{cid}/messages/{mid}/pin",
            put(pin_message).delete(unpin_message),
        )
        .route(
            "/servers/{sid}/channels/{cid}/messages/{mid}/topic/resolve",
            post(resolve_topic),
        )
        .route(
            "/servers/{sid}/channels/{cid}/messages/{mid}/topic/reopen",
            post(reopen_topic),
        )
}

async fn load_channel(
    tx: &mut Transaction<'static, Postgres>,
    sid: Uuid,
    cid: Uuid,
    uid: Uuid,
) -> Result<ChannelCtx, Error> {
    let row = sqlx::query_as::<_, (bool, bool)>(
        "SELECT
            COALESCE(p.archived, false),
            EXISTS (
              SELECT 1 FROM app.team_server_owners o
               WHERE o.server_id = c.server_id AND o.owner_id = $3
            )
           FROM app.team_channels c
           LEFT JOIN app.team_projects p
             ON p.id = c.project_id AND p.server_id = c.server_id
          WHERE c.id = $1 AND c.server_id = $2",
    )
    .bind(cid)
    .bind(sid)
    .bind(uid)
    .fetch_optional(&mut **tx)
    .await?;

    let Some((archived, is_owner)) = row else {
        return Err(missing());
    };
    Ok(ChannelCtx { archived, is_owner })
}

async fn load_message_meta(
    tx: &mut Transaction<'static, Postgres>,
    sid: Uuid,
    cid: Uuid,
    mid: Uuid,
) -> Result<MessageMeta, Error> {
    let row = sqlx::query_as::<_, (Uuid, String, bool)>(
        "SELECT author_id, body, (deleted_at IS NOT NULL)
           FROM app.team_messages
          WHERE id = $1 AND channel_id = $2 AND server_id = $3",
    )
    .bind(mid)
    .bind(cid)
    .bind(sid)
    .fetch_optional(&mut **tx)
    .await?;

    let Some((author_id, body, deleted)) = row else {
        return Err(missing());
    };
    Ok(MessageMeta {
        author_id,
        body,
        deleted,
    })
}

async fn write_audit(
    tx: &mut Transaction<'static, Postgres>,
    actor_id: Uuid,
    action: &str,
    target_id: Uuid,
) -> Result<(), Error> {
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(actor_id)
        .bind(action)
        .bind(target_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

fn validate_body(raw: &str) -> Result<&str, Error> {
    if raw.trim().is_empty() || raw.chars().count() > 10_000 {
        return Err(bad("메시지는 1자 이상 10,000자 이하로 입력하세요."));
    }
    Ok(raw)
}

fn normalize_emoji(raw: &str) -> Result<String, Error> {
    let s = raw.trim();
    let count = s.chars().count();
    if count == 0 || count > 32 || s.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(bad("유효한 이모지를 입력하세요."));
    }
    Ok(s.to_owned())
}

fn normalize_note(raw: Option<String>) -> Result<Option<String>, Error> {
    let Some(v) = raw else {
        return Ok(None);
    };
    let trimmed = v.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > 500 {
        return Err(bad("해결 메모는 500자 이하로 입력하세요."));
    }
    Ok(Some(trimmed.to_owned()))
}

async fn load_thread_json(
    tx: &mut Transaction<'static, Postgres>,
    sid: Uuid,
    cid: Uuid,
    mid: Uuid,
    ctx: &ChannelCtx,
    uid: Uuid,
) -> Result<Value, Error> {
    let data = sqlx::query_scalar::<_, Value>(
        "SELECT jsonb_build_object(
           'message', jsonb_build_object(
             'id', m.id,
             'server_id', m.server_id,
             'channel_id', m.channel_id,
             'author_id', m.author_id,
             'author_username', COALESCE(ap.username, ''),
             'author_display_name', COALESCE(ap.display_name, '알 수 없음'),
             'body', m.body,
             'reply_to', m.reply_to,
             'seq', m.seq,
             'created_at', m.created_at,
             'edited_at', m.edited_at,
             'edit_count', m.edit_count,
             'deleted', (m.deleted_at IS NOT NULL),
             'deleted_at', m.deleted_at,
             'deleted_by', m.deleted_by
           ),
           'permissions', jsonb_build_object(
             'archived', $4::boolean,
             'is_owner', $5::boolean,
             'can_edit', (NOT $4::boolean AND m.deleted_at IS NULL AND m.author_id = $6),
             'can_delete', (NOT $4::boolean AND m.deleted_at IS NULL AND (m.author_id = $6 OR $5::boolean)),
             'can_react', (NOT $4::boolean AND m.deleted_at IS NULL),
             'can_pin', (NOT $4::boolean AND m.deleted_at IS NULL),
             'can_manage_topic', (NOT $4::boolean AND m.deleted_at IS NULL)
           ),
           'edits', COALESCE((
             SELECT jsonb_agg(
               jsonb_build_object(
                 'id', e.id,
                 'editor_id', e.editor_id,
                 'editor_display_name', COALESCE(ep.display_name, '알 수 없음'),
                 'previous_body', e.previous_body,
                 'edited_at', e.edited_at
               ) ORDER BY e.edited_at DESC
             )
               FROM app.team_message_edits e
               LEFT JOIN app.user_profiles ep ON ep.user_id = e.editor_id
              WHERE e.message_id = m.id
                AND e.channel_id = m.channel_id
                AND e.server_id = m.server_id
           ), '[]'::jsonb),
           'reactions', COALESCE((
             SELECT jsonb_agg(rg.item ORDER BY rg.first_at ASC, rg.emoji ASC)
               FROM (
                 SELECT
                   r.emoji,
                   MIN(r.created_at) AS first_at,
                   jsonb_build_object(
                     'emoji', r.emoji,
                     'count', COUNT(*),
                     'reacted', BOOL_OR(r.user_id = $6),
                     'users', jsonb_agg(
                       jsonb_build_object(
                         'user_id', r.user_id,
                         'username', COALESCE(rp.username, ''),
                         'display_name', COALESCE(rp.display_name, '알 수 없음')
                       ) ORDER BY r.created_at ASC
                     )
                   ) AS item
                   FROM app.team_message_reactions r
                   LEFT JOIN app.user_profiles rp ON rp.user_id = r.user_id
                  WHERE r.message_id = m.id
                    AND r.channel_id = m.channel_id
                    AND r.server_id = m.server_id
                  GROUP BY r.emoji
               ) rg
           ), '[]'::jsonb),
           'pin', (
             SELECT jsonb_build_object(
               'message_id', pn.message_id,
               'pinned_by', pn.pinned_by,
               'pinned_by_name', COALESCE(pp.display_name, '알 수 없음'),
               'pinned_at', pn.pinned_at
             )
               FROM app.team_message_pins pn
               LEFT JOIN app.user_profiles pp ON pp.user_id = pn.pinned_by
              WHERE pn.message_id = m.id
                AND pn.channel_id = m.channel_id
                AND pn.server_id = m.server_id
           ),
           'topic', COALESCE((
             SELECT jsonb_build_object(
               'status', t.status,
               'resolution_note', t.resolution_note,
               'resolved_by', t.resolved_by,
               'resolved_by_name', rbp.display_name,
               'resolved_at', t.resolved_at,
               'reopened_by', t.reopened_by,
               'reopened_by_name', robp.display_name,
               'reopened_at', t.reopened_at,
               'updated_at', t.updated_at
             )
               FROM app.team_message_topics t
               LEFT JOIN app.user_profiles rbp ON rbp.user_id = t.resolved_by
               LEFT JOIN app.user_profiles robp ON robp.user_id = t.reopened_by
              WHERE t.message_id = m.id
                AND t.channel_id = m.channel_id
                AND t.server_id = m.server_id
           ), jsonb_build_object(
             'status', 'open',
             'resolution_note', NULL,
             'resolved_by', NULL,
             'resolved_by_name', NULL,
             'resolved_at', NULL,
             'reopened_by', NULL,
             'reopened_by_name', NULL,
             'reopened_at', NULL,
             'updated_at', NULL
           )),
           'replies', COALESCE((
             SELECT jsonb_agg(
               jsonb_build_object(
                 'id', rm.id,
                 'author_id', rm.author_id,
                 'author_username', COALESCE(rmp.username, ''),
                 'author_display_name', COALESCE(rmp.display_name, '알 수 없음'),
                 'body', rm.body,
                 'seq', rm.seq,
                 'created_at', rm.created_at,
                 'edited_at', rm.edited_at,
                 'deleted', (rm.deleted_at IS NOT NULL)
               ) ORDER BY rm.seq ASC
             )
               FROM app.team_messages rm
               LEFT JOIN app.user_profiles rmp ON rmp.user_id = rm.author_id
              WHERE rm.reply_to = m.id
                AND rm.channel_id = m.channel_id
                AND rm.server_id = m.server_id
           ), '[]'::jsonb),
           'task_count', (
             SELECT COUNT(*)
               FROM app.team_tasks tk
              WHERE tk.message_id = m.id
                AND tk.channel_id = m.channel_id
                AND tk.server_id = m.server_id
           )
         )
         FROM app.team_messages m
         LEFT JOIN app.user_profiles ap ON ap.user_id = m.author_id
        WHERE m.id = $1 AND m.channel_id = $2 AND m.server_id = $3",
    )
    .bind(mid)
    .bind(cid)
    .bind(sid)
    .bind(ctx.archived)
    .bind(ctx.is_owner)
    .bind(uid)
    .fetch_optional(&mut **tx)
    .await?;

    data.ok_or_else(missing)
}

async fn get_thread(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, cid, mid)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let ctx = load_channel(&mut tx, sid, cid, uid).await?;
    let res = load_thread_json(&mut tx, sid, cid, mid, &ctx, uid).await?;
    tx.commit().await?;
    Ok(Json(res))
}

async fn edit_message(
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

async fn delete_message(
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

async fn add_reaction(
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

async fn remove_reaction(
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

async fn pin_message(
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

async fn unpin_message(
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

async fn resolve_topic(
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

async fn reopen_topic(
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

async fn list_pins(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, cid)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let ctx = load_channel(&mut tx, sid, cid, uid).await?;

    let pins = sqlx::query_scalar::<_, Value>(
        "SELECT COALESCE(jsonb_agg(
           jsonb_build_object(
             'message_id', pn.message_id,
             'pinned_by', pn.pinned_by,
             'pinned_by_name', COALESCE(pp.display_name, '알 수 없음'),
             'pinned_at', pn.pinned_at,
             'body', m.body,
             'author_id', m.author_id,
             'author_display_name', COALESCE(ap.display_name, '알 수 없음'),
             'seq', m.seq,
             'created_at', m.created_at
           ) ORDER BY pn.pinned_at DESC
         ), '[]'::jsonb)
           FROM app.team_message_pins pn
           JOIN app.team_messages m
             ON m.id = pn.message_id AND m.channel_id = pn.channel_id AND m.server_id = pn.server_id
           LEFT JOIN app.user_profiles pp ON pp.user_id = pn.pinned_by
           LEFT JOIN app.user_profiles ap ON ap.user_id = m.author_id
          WHERE pn.channel_id = $1 AND pn.server_id = $2 AND m.deleted_at IS NULL",
    )
    .bind(cid)
    .bind(sid)
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!({ "archived": ctx.archived, "pins": pins })))
}

async fn list_topics(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, cid)): Path<(Uuid, Uuid)>,
    Query(q): Query<TopicListQuery>,
) -> Result<Json<Value>, Error> {
    let status_filter = match q.status.as_deref() {
        None | Some("") => None,
        Some("open") => Some("open"),
        Some("resolved") => Some("resolved"),
        Some(_) => return Err(bad("토픽 상태는 open 또는 resolved여야 합니다.")),
    };

    let (mut tx, uid) = auth(&a, &h).await?;
    let ctx = load_channel(&mut tx, sid, cid, uid).await?;

    let topics = sqlx::query_scalar::<_, Value>(
        "SELECT COALESCE(jsonb_agg(
           jsonb_build_object(
             'message_id', t.message_id,
             'status', t.status,
             'resolution_note', t.resolution_note,
             'resolved_by', t.resolved_by,
             'resolved_by_name', rbp.display_name,
             'resolved_at', t.resolved_at,
             'reopened_by', t.reopened_by,
             'reopened_by_name', robp.display_name,
             'reopened_at', t.reopened_at,
             'updated_at', t.updated_at,
             'body', m.body,
             'deleted', (m.deleted_at IS NOT NULL),
             'seq', m.seq
           ) ORDER BY t.updated_at DESC
         ), '[]'::jsonb)
           FROM app.team_message_topics t
           JOIN app.team_messages m
             ON m.id = t.message_id AND m.channel_id = t.channel_id AND m.server_id = t.server_id
           LEFT JOIN app.user_profiles rbp ON rbp.user_id = t.resolved_by
           LEFT JOIN app.user_profiles robp ON robp.user_id = t.reopened_by
          WHERE t.channel_id = $1
            AND t.server_id = $2
            AND ($3::text IS NULL OR t.status = $3)",
    )
    .bind(cid)
    .bind(sid)
    .bind(status_filter)
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!({ "archived": ctx.archived, "topics": topics })))
}
