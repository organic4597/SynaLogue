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

use crate::platform::{AgentContext, App, Error, Tx, auth_agent, forbidden};

/// Events about a channel are delivered only while the agent may see it: the
/// channel must be visible to the owner (RLS of the current transaction) and
/// inside the agent project restriction ($2).
macro_rules! visible_event {
    () => {
        "(payload->>'channel_id' IS NULL OR EXISTS (
            SELECT 1 FROM app.team_channels c
             WHERE c.id = (payload->>'channel_id')::uuid
               AND ($2::uuid[] IS NULL OR c.project_id IS NULL OR c.project_id = ANY($2))
         ))"
    };
}

/// Whether the owner of an agent can currently see a channel of `project_id`
/// (`None` = server-wide channel). Used when the acting user is someone else.
pub(crate) async fn owner_sees_project(
    tx: &mut Tx,
    agent_session_id: Uuid,
    project_id: Option<Uuid>,
) -> Result<bool, Error> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (
           SELECT 1
             FROM app.agent_sessions s
             JOIN app.team_server_roster r
               ON r.server_id = s.server_id AND r.user_id = s.owner_user_id AND r.active
            WHERE s.id = $1
              AND ($2::uuid IS NULL OR EXISTS (
                SELECT 1
                  FROM app.team_projects p
                 WHERE p.id = $2 AND p.server_id = s.server_id
                   AND (
                     p.visibility = 'server_all'
                     OR EXISTS (SELECT 1 FROM app.team_servers t
                                 WHERE t.id = p.server_id AND t.owner_id = s.owner_user_id)
                     OR EXISTS (SELECT 1 FROM app.team_project_roster pr
                                 WHERE pr.project_id = p.id AND pr.user_id = s.owner_user_id)
                   )
              ))
         )",
    )
    .bind(agent_session_id)
    .bind(project_id)
    .fetch_one(&mut **tx)
    .await?)
}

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
            if !owner_sees_project(tx, aid, project_id).await? {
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
            if !owner_sees_project(tx, aid, project_id).await? {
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
    agent: &AgentContext,
    limit: i64,
) -> Result<Value, Error> {
    let clamped = limit.clamp(1, 50);
    // `excerpt` is a message body: it needs chat:read and a message that still exists.
    let items = sqlx::query_scalar::<_, Value>(concat!(
        "WITH picked AS (
           SELECT seq
           FROM app.agent_inbox_events
           WHERE agent_session_id = $1
             AND acked_at IS NULL
             AND expires_at > now()
             AND ",
        visible_event!(),
        "
           ORDER BY seq ASC
           LIMIT $3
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
               'payload', CASE
                 WHEN NOT $4 OR EXISTS (
                   SELECT 1 FROM app.team_messages m
                    WHERE m.id = (payload->>'message_id')::uuid AND m.deleted_at IS NOT NULL
                 ) THEN payload - 'excerpt'
                 ELSE payload
               END,
               'delivery_attempts', delivery_attempts,
               'created_at', created_at
             )
             ORDER BY seq ASC
           ),
           '[]'::jsonb
         )
         FROM updated"
    ))
    .bind(agent.session_id)
    .bind(&agent.allowed_project_ids)
    .bind(clamped)
    .bind(agent.has_scope("chat:read"))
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
    let items = poll_queue_inner(&mut tx, agent, q.limit.unwrap_or(20)).await?;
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
        let mut recheck = crate::modules::delivery::events::recheck_timer();
        loop {
            let target = tokio::select! {
                _ = recheck.tick() => {
                    if auth_agent(&a, &h).await.is_err() {
                        break;
                    }
                    continue;
                },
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
            // Count only what poll would return, or hidden rows would wake it forever.
            let pending: i64 = sqlx::query_scalar(concat!(
                "SELECT count(*) FROM app.agent_inbox_events
                 WHERE agent_session_id = $1 AND acked_at IS NULL AND expires_at > now()
                   AND ",
                visible_event!()
            ))
            .bind(agent_id)
            .bind(cur_actor.agent.and_then(|a| a.allowed_project_ids))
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
