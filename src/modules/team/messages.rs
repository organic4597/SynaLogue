use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::modules::agents::{
    enforce_agent_channel_scope, enforce_agent_rate_limit, enforce_agent_turn_limit,
    enqueue_message_events,
};
use crate::platform::{App, Error, auth_actor, bad, conflict, missing};

use super::context::{escape_like, parse_opt_uuid, parse_uuid};

#[derive(Deserialize)]
pub(super) struct MessagesQuery {
    #[serde(default)]
    q: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct CreateMessageIn {
    body: String,
    #[serde(default)]
    reply_to: Option<String>,
    client_id: String,
}

#[derive(Deserialize)]
pub(super) struct MarkReadIn {
    seq: i64,
}

pub(super) async fn list_messages(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid_raw, cid_raw)): Path<(String, String)>,
    Query(q): Query<MessagesQuery>,
) -> Result<Json<Value>, Error> {
    let sid = parse_uuid(&sid_raw, "서버 ID 형식이 올바르지 않습니다.")?;
    let cid = parse_uuid(&cid_raw, "채널 ID 형식이 올바르지 않습니다.")?;
    let pattern =
        q.q.as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(escape_like);

    let (mut tx, actor) = auth_actor(&a, &h).await?;
    enforce_agent_channel_scope(&mut tx, &actor, sid, cid, "chat:read").await?;

    let exists: Option<Uuid> =
        sqlx::query_scalar("SELECT id FROM app.team_channels WHERE id = $1 AND server_id = $2")
            .bind(cid)
            .bind(sid)
            .fetch_optional(&mut *tx)
            .await?;
    if exists.is_none() {
        return Err(missing());
    }

    let msgs = sqlx::query_scalar::<_, Value>(
        "SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'id', m.id,
               'author_id', m.author_id,
               'agent_session_id', m.agent_session_id,
               'agent', CASE WHEN ag.id IS NOT NULL THEN jsonb_build_object(
                 'id', ag.id,
                 'name', ag.name,
                 'slug', ag.slug,
                 'role', ag.role,
                 'origin_label', ag.origin_label
               ) ELSE NULL END,
               'body', m.body,
               'reply_to', m.reply_to,
               'created_at', m.created_at,
               'seq', m.seq
             )
             ORDER BY m.seq ASC
           ),
           '[]'::jsonb
         )
         FROM (
           SELECT id, author_id, agent_session_id, body, reply_to, created_at, seq
           FROM app.team_messages
           WHERE server_id = $1
             AND channel_id = $2
             AND ($3::text IS NULL OR body ILIKE $3::text ESCAPE '\')
           ORDER BY seq DESC
           LIMIT 200
         ) m
         LEFT JOIN app.agent_sessions ag ON ag.id = m.agent_session_id",
    )
    .bind(sid)
    .bind(cid)
    .bind(pattern)
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(msgs))
}

pub(super) async fn create_message(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid_raw, cid_raw)): Path<(String, String)>,
    Json(x): Json<CreateMessageIn>,
) -> Result<Json<Value>, Error> {
    let sid = parse_uuid(&sid_raw, "서버 ID 형식이 올바르지 않습니다.")?;
    let cid = parse_uuid(&cid_raw, "채널 ID 형식이 올바르지 않습니다.")?;
    let client_id = parse_uuid(&x.client_id, "클라이언트 ID 형식이 올바르지 않습니다.")?;
    let reply_to = parse_opt_uuid(x.reply_to, "답장 대상 메시지 ID가 올바르지 않습니다.")?;
    if x.body.trim().is_empty() {
        return Err(bad("메시지 내용을 입력해 주세요."));
    }
    if x.body.chars().count() > 10000 {
        return Err(bad("메시지는 10000자 이하이어야 합니다."));
    }

    let (mut tx, actor) = auth_actor(&a, &h).await?;
    let uid = actor.user_id;
    let agent_id = actor.agent_id();
    enforce_agent_channel_scope(&mut tx, &actor, sid, cid, "chat:write").await?;
    enforce_agent_rate_limit(&mut tx, &actor).await?;
    enforce_agent_turn_limit(&mut tx, &actor, sid, cid, reply_to).await?;

    let archived: Option<bool> = sqlx::query_scalar(
        "SELECT COALESCE(p.archived, false)
         FROM app.team_channels c
         LEFT JOIN app.team_projects p ON p.id = c.project_id
         WHERE c.id = $1 AND c.server_id = $2",
    )
    .bind(cid)
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?;
    match archived {
        None => return Err(missing()),
        Some(true) => return Err(conflict("보관된 프로젝트는 읽기 전용입니다.")),
        Some(false) => {}
    }

    if let Some(existing) = sqlx::query_scalar::<_, Value>(
        "SELECT jsonb_build_object(
           'id', id,
           'author_id', author_id,
           'agent_session_id', agent_session_id,
           'body', body,
           'reply_to', reply_to,
           'created_at', created_at,
           'seq', seq
         )
         FROM app.team_messages
         WHERE channel_id = $1 AND author_id = $2 AND client_id = $3",
    )
    .bind(cid)
    .bind(uid)
    .bind(client_id)
    .fetch_optional(&mut *tx)
    .await?
    {
        tx.commit().await?;
        return Ok(Json(existing));
    }

    if let Some(rid) = reply_to {
        let ok: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM app.team_messages
             WHERE id = $1 AND channel_id = $2 AND server_id = $3",
        )
        .bind(rid)
        .bind(cid)
        .bind(sid)
        .fetch_optional(&mut *tx)
        .await?;
        if ok.is_none() {
            return Err(bad("답장할 메시지를 찾을 수 없습니다."));
        }
    }

    let seq: i64 = sqlx::query_scalar(
        "INSERT INTO app.team_channel_seqs (channel_id, last_seq)
         VALUES ($1, 1)
         ON CONFLICT (channel_id)
         DO UPDATE SET last_seq = app.team_channel_seqs.last_seq + 1
         RETURNING last_seq",
    )
    .bind(cid)
    .fetch_one(&mut *tx)
    .await?;

    let inserted = sqlx::query_scalar::<_, Value>(
        "INSERT INTO app.team_messages
           (server_id, channel_id, author_id, agent_session_id, body, reply_to, client_id, seq)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (channel_id, author_id, client_id) DO NOTHING
         RETURNING jsonb_build_object(
           'id', id,
           'author_id', author_id,
           'agent_session_id', agent_session_id,
           'body', body,
           'reply_to', reply_to,
           'created_at', created_at,
           'seq', seq
         )",
    )
    .bind(sid)
    .bind(cid)
    .bind(uid)
    .bind(agent_id)
    .bind(&x.body)
    .bind(reply_to)
    .bind(client_id)
    .bind(seq)
    .fetch_optional(&mut *tx)
    .await?;

    let mut notified_agents = Vec::new();
    let mut msg = match inserted {
        Some(v) => {
            if let Some(mid) = v
                .get("id")
                .and_then(Value::as_str)
                .and_then(|s| Uuid::parse_str(s).ok())
            {
                notified_agents = enqueue_message_events(
                    &mut tx, sid, cid, mid, reply_to, uid, agent_id, &x.body,
                )
                .await?;
            }
            v
        }
        None => {
            sqlx::query_scalar::<_, Value>(
                "SELECT jsonb_build_object(
               'id', id,
               'author_id', author_id,
               'agent_session_id', agent_session_id,
               'body', body,
               'reply_to', reply_to,
               'created_at', created_at,
               'seq', seq
             )
             FROM app.team_messages
             WHERE channel_id = $1 AND author_id = $2 AND client_id = $3",
            )
            .bind(cid)
            .bind(uid)
            .bind(client_id)
            .fetch_one(&mut *tx)
            .await?
        }
    };

    if let Some(obj) = msg.as_object_mut() {
        let agent_val = actor.agent.as_ref().map(|ag| {
            serde_json::json!({
                "id": ag.session_id,
                "name": ag.name,
                "slug": ag.slug,
                "role": ag.role,
                "origin_label": ag.origin_label,
            })
        });
        obj.insert("agent".to_string(), agent_val.unwrap_or(Value::Null));
    }

    tx.commit().await?;
    let _ = a.updates.send(cid);
    for aid in notified_agents {
        let _ = a.updates.send(aid);
    }
    Ok(Json(msg))
}

pub(super) async fn mark_read(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid_raw, cid_raw)): Path<(String, String)>,
    Json(x): Json<MarkReadIn>,
) -> Result<Json<Value>, Error> {
    let sid = parse_uuid(&sid_raw, "서버 ID 형식이 올바르지 않습니다.")?;
    let cid = parse_uuid(&cid_raw, "채널 ID 형식이 올바르지 않습니다.")?;
    if x.seq < 0 {
        return Err(bad("읽음 순번은 0 이상이어야 합니다."));
    }

    let (mut tx, actor) = auth_actor(&a, &h).await?;
    let uid = actor.user_id;
    enforce_agent_channel_scope(&mut tx, &actor, sid, cid, "chat:read").await?;

    let exists: Option<Uuid> =
        sqlx::query_scalar("SELECT id FROM app.team_channels WHERE id = $1 AND server_id = $2")
            .bind(cid)
            .bind(sid)
            .fetch_optional(&mut *tx)
            .await?;
    if exists.is_none() {
        return Err(missing());
    }

    sqlx::query(
        "INSERT INTO app.team_channel_reads (channel_id, server_id, user_id, last_read_seq)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (channel_id, user_id)
         DO UPDATE SET
           last_read_seq = GREATEST(app.team_channel_reads.last_read_seq, EXCLUDED.last_read_seq),
           updated_at = now()",
    )
    .bind(cid)
    .bind(sid)
    .bind(uid)
    .bind(x.seq)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!({})))
}
