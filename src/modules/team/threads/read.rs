use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, missing};

use super::{ChannelCtx, load_channel};

#[derive(Deserialize)]
pub(super) struct TopicListQuery {
    #[serde(default)]
    status: Option<String>,
}

pub(super) async fn load_thread_json(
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

pub(super) async fn get_thread(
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

pub(super) async fn list_pins(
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

pub(super) async fn list_topics(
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
