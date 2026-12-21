use axum::Json;
use axum::extract::{
    Path, Query, State,
    ws::{Message, WebSocketUpgrade},
};
use axum::http::HeaderMap;
use axum::response::Response;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::platform::{App, Error, Tx, auth_agent, forbidden};

#[derive(Deserialize)]
pub(super) struct PollQuery {
    #[serde(default)]
    limit: Option<i64>,
}

pub(crate) async fn enqueue_event(
    tx: &mut Tx,
    server_id: Uuid,
    agent_session_id: Uuid,
    kind: &str,
    payload: Value,
) -> Result<Uuid, Error> {
    let delivery_id: Uuid = sqlx::query_scalar(
        "INSERT INTO app.agent_inbox_events (server_id, agent_session_id, kind, payload)
         VALUES ($1, $2, $3, $4)
         RETURNING delivery_id",
    )
    .bind(server_id)
    .bind(agent_session_id)
    .bind(kind)
    .bind(payload)
    .fetch_one(&mut **tx)
    .await?;
    Ok(delivery_id)
}

/// Extract lowercase `@slug` tokens from a message body (excluding self)
fn extract_mentions(body: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut chars = body.char_indices().peekable();
    while let Some((idx, ch)) = chars.next() {
        if ch != '@' {
            continue;
        }
        if idx > 0 {
            let prev = body[..idx].chars().next_back().unwrap_or(' ');
            if prev.is_ascii_alphanumeric() || matches!(prev, '_' | '-' | '.') {
                continue;
            }
        }
        let start = idx + 1;
        let mut end = start;
        while let Some(&(i, c)) = chars.peek() {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.') {
                end = i + c.len_utf8();
                chars.next();
            } else {
                break;
            }
        }
        if end > start {
            let slug = body[start..end].to_ascii_lowercase();
            if !out.contains(&slug) {
                out.push(slug);
            }
        }
    }
    out
}

/// Enqueue durable mention & participated-thread reply events for matching active agents
#[allow(clippy::too_many_arguments)]
pub(crate) async fn enqueue_message_events(
    tx: &mut Tx,
    server_id: Uuid,
    channel_id: Uuid,
    message_id: Uuid,
    reply_to: Option<Uuid>,
    author_user_id: Uuid,
    sender_agent_id: Option<Uuid>,
    body: &str,
) -> Result<Vec<Uuid>, Error> {
    let mut notified_agents = Vec::new();
    let mentions = extract_mentions(body);
    let project_id: Option<Uuid> = sqlx::query_scalar(
        "SELECT project_id FROM app.team_channels WHERE id = $1 AND server_id = $2",
    )
    .bind(channel_id)
    .bind(server_id)
    .fetch_optional(&mut **tx)
    .await?
    .flatten();

    // 1. Direct @agent_slug mentions
    if !mentions.is_empty() {
        let matched: Vec<(Uuid, Option<Vec<Uuid>>)> = sqlx::query_as(
            "SELECT id, allowed_project_ids
             FROM app.agent_sessions
             WHERE server_id = $1
               AND revoked_at IS NULL
               AND slug = ANY($2)",
        )
        .bind(server_id)
        .bind(&mentions)
        .fetch_all(&mut **tx)
        .await?;

        for (aid, allowed_projects) in matched {
            if Some(aid) == sender_agent_id {
                continue;
            }
            if let (Some(allowed), Some(pid)) = (allowed_projects, project_id)
                && !allowed.contains(&pid)
            {
                continue;
            }
            enqueue_event(
                tx,
                server_id,
                aid,
                "mention",
                json!({
                    "server_id": server_id,
                    "channel_id": channel_id,
                    "message_id": message_id,
                    "reply_to": reply_to,
                    "author_user_id": author_user_id,
                    "sender_agent_id": sender_agent_id,
                    "excerpt": body.chars().take(400).collect::<String>(),
                    "link": format!("#서버/{server_id}/{channel_id}"),
                }),
            )
            .await?;
            notified_agents.push(aid);
        }
    }

    // 2. Replies to threads where another active agent participated
    if let Some(root_id) = reply_to {
        let thread_agents: Vec<(Uuid, Option<Vec<Uuid>>)> = sqlx::query_as(
            "SELECT DISTINCT s.id, s.allowed_project_ids
             FROM app.team_messages m
             JOIN app.agent_sessions s ON s.id = m.agent_session_id
             WHERE m.server_id = $1
               AND m.channel_id = $2
               AND (m.id = $3 OR m.reply_to = $3)
               AND s.revoked_at IS NULL
               AND s.wake_policy <> 'manual'",
        )
        .bind(server_id)
        .bind(channel_id)
        .bind(root_id)
        .fetch_all(&mut **tx)
        .await?;

        for (aid, allowed_projects) in thread_agents {
            if Some(aid) == sender_agent_id || notified_agents.contains(&aid) {
                continue;
            }
            if let (Some(allowed), Some(pid)) = (allowed_projects, project_id)
                && !allowed.contains(&pid)
            {
                continue;
            }
            enqueue_event(
                tx,
                server_id,
                aid,
                "thread_reply",
                json!({
                    "server_id": server_id,
                    "channel_id": channel_id,
                    "message_id": message_id,
                    "reply_to": root_id,
                    "author_user_id": author_user_id,
                    "sender_agent_id": sender_agent_id,
                    "excerpt": body.chars().take(400).collect::<String>(),
                    "link": format!("#서버/{server_id}/{channel_id}"),
                }),
            )
            .await?;
            notified_agents.push(aid);
        }
    }

    Ok(notified_agents)
}

/// Notify proposing agent when a human approves or rejects its note proposal
pub(crate) async fn enqueue_proposal_decision(
    tx: &mut Tx,
    agent_session_id: Uuid,
    note_id: Uuid,
    proposal_id: Uuid,
    approved: bool,
    reviewer_id: Uuid,
) -> Result<(), Error> {
    let server_id: Option<Uuid> = sqlx::query_scalar(
        "SELECT server_id FROM app.agent_sessions WHERE id = $1 AND revoked_at IS NULL",
    )
    .bind(agent_session_id)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some(sid) = server_id {
        enqueue_event(
            tx,
            sid,
            agent_session_id,
            "proposal_decision",
            json!({
                "note_id": note_id,
                "proposal_id": proposal_id,
                "approved": approved,
                "reviewer_id": reviewer_id,
                "link": format!("#문서/{note_id}"),
            }),
        )
        .await?;
    }
    Ok(())
}

pub(crate) async fn poll_queue_inner(
    tx: &mut Tx,
    agent_id: Uuid,
    limit: i64,
) -> Result<Value, Error> {
    let clamped = limit.clamp(1, 50);
    let items = sqlx::query_scalar::<_, Value>(
        "WITH picked AS (
           SELECT seq
           FROM app.agent_inbox_events
           WHERE agent_session_id = $1
             AND acked_at IS NULL
             AND expires_at > now()
           ORDER BY seq ASC
           LIMIT $2
           FOR UPDATE SKIP LOCKED
         ),
         updated AS (
           UPDATE app.agent_inbox_events e
              SET delivery_attempts = e.delivery_attempts + 1,
                  last_delivered_at = now()
             FROM picked p
            WHERE e.seq = p.seq
           RETURNING e.seq, e.delivery_id, e.kind, e.payload, e.delivery_attempts, e.created_at
         )
         SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'seq', seq,
               'delivery_id', delivery_id,
               'kind', kind,
               'payload', payload,
               'delivery_attempts', delivery_attempts,
               'created_at', created_at
             )
             ORDER BY seq ASC
           ),
           '[]'::jsonb
         )
         FROM updated",
    )
    .bind(agent_id)
    .bind(clamped)
    .fetch_one(&mut **tx)
    .await?;
    Ok(items)
}

pub(super) async fn poll_queue(
    State(a): State<App>,
    h: HeaderMap,
    Query(q): Query<PollQuery>,
) -> Result<Json<Value>, Error> {
    let (mut tx, actor) = auth_agent(&a, &h).await?;
    let agent = actor.agent.as_ref().ok_or_else(forbidden)?;
    let items = poll_queue_inner(&mut tx, agent.session_id, q.limit.unwrap_or(20)).await?;
    tx.commit().await?;
    Ok(Json(json!({
        "agent_id": agent.session_id,
        "items": items,
    })))
}

pub(crate) async fn ack_queue_inner(
    tx: &mut Tx,
    agent_id: Uuid,
    delivery_id: Uuid,
) -> Result<bool, Error> {
    let hit: Option<Uuid> = sqlx::query_scalar(
        "UPDATE app.agent_inbox_events
            SET acked_at = COALESCE(acked_at, now())
          WHERE agent_session_id = $1 AND delivery_id = $2
         RETURNING delivery_id",
    )
    .bind(agent_id)
    .bind(delivery_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(hit.is_some())
}

pub(super) async fn ack_queue(
    State(a): State<App>,
    h: HeaderMap,
    Path(delivery_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, actor) = auth_agent(&a, &h).await?;
    let agent = actor.agent.as_ref().ok_or_else(forbidden)?;
    let acked = ack_queue_inner(&mut tx, agent.session_id, delivery_id).await?;
    tx.commit().await?;
    Ok(Json(json!({ "delivery_id": delivery_id, "acked": acked })))
}

/// Bearer-authenticated WebSocket stream for local & external agents (no Origin lock needed)
pub(super) async fn agent_stream(
    State(a): State<App>,
    h: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response, Error> {
    let (tx, actor) = auth_agent(&a, &h).await?;
    let agent_id = actor.agent.as_ref().ok_or_else(forbidden)?.session_id;
    tx.commit().await?;
    let mut rx = a.updates.subscribe();
    Ok(ws.on_upgrade(move |mut socket| async move {
        let _ = socket
            .send(Message::Text(
                json!({"type": "connected", "agent_id": agent_id})
                    .to_string()
                    .into(),
            ))
            .await;
        loop {
            let target = tokio::select! {
                msg = socket.recv() => match msg {
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    _ => break,
                },
                ev = rx.recv() => match ev {
                    Ok(id) => id,
                    Err(_) => break,
                }
            };
            // Re-validate token & kill-switch on every event
            let Ok((mut tx, cur_actor)) = auth_agent(&a, &h).await else {
                break;
            };
            let cur_aid = cur_actor.agent_id();
            let pending: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM app.agent_inbox_events
                 WHERE agent_session_id = $1 AND acked_at IS NULL AND expires_at > now()",
            )
            .bind(agent_id)
            .fetch_one(&mut *tx)
            .await
            .unwrap_or(0);
            if tx.commit().await.is_err() {
                break;
            }
            if cur_aid == Some(agent_id) && (target == agent_id || pending > 0) {
                let frame = json!({
                    "type": "queue_ready",
                    "agent_id": agent_id,
                    "pending": pending,
                })
                .to_string();
                if socket.send(Message::Text(frame.into())).await.is_err() {
                    break;
                }
            }
        }
    }))
}
