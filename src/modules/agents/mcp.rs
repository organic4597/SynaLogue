use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::platform::{
    Actor, App, Error, Tx, auth_agent, bad, conflict, forbidden, missing, resolve_public_origin,
};

use super::documents;
use super::handoffs::{
    accept_handoff_inner, complete_handoff_inner, create_handoff_inner, heartbeat_handoff_inner,
    list_handoffs_inner, patch_handoff_inner,
};
use super::queue::{ack_queue_inner, enqueue_message_events, poll_queue_inner};
use super::registry::{
    enforce_agent_channel_scope, enforce_agent_note_scope, enforce_agent_rate_limit,
    enforce_agent_turn_limit, is_protected_note_body, require_note_scope,
};

#[derive(Deserialize)]
pub(super) struct JsonRpcReq {
    #[allow(dead_code)]
    jsonrpc: Option<String>,
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

fn rpc_ok(id: Value, result: Value) -> Response {
    (
        StatusCode::OK,
        Json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        })),
    )
        .into_response()
}

fn rpc_err(id: Value, code: i32, message: &str) -> Response {
    (
        StatusCode::OK,
        Json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": code,
                "message": message,
            }
        })),
    )
        .into_response()
}

fn tool_ok(data: Value) -> Value {
    let text = serde_json::to_string(&data).unwrap_or_else(|_| "{}".to_string());
    json!({
        "content": [{ "type": "text", "text": text }],
        "structuredContent": data,
        "isError": false,
    })
}

fn tool_err(msg: &str) -> Value {
    json!({
        "content": [{ "type": "text", "text": msg }],
        "isError": true,
    })
}

fn tool_definitions() -> Value {
    json!([
        {
            "name": "list_channels",
            "description": "List accessible channels and projects in the agent's bound SynaLogue server.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "list_agents",
            "description": "List active agents in the server (id, name, slug, role, status) to mention or hand off tasks.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "read_messages",
            "description": "Read recent messages from a channel.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "channel_id": { "type": "string", "description": "Channel UUID" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100 }
                },
                "required": ["channel_id"]
            }
        },
        {
            "name": "read_thread",
            "description": "Read a root message and all replies in a thread.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "channel_id": { "type": "string" },
                    "thread_message_id": { "type": "string" }
                },
                "required": ["channel_id", "thread_message_id"]
            }
        },
        {
            "name": "post_message",
            "description": "Post a message or thread reply to a channel. Mention another agent with @slug to enqueue it.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "channel_id": { "type": "string" },
                    "body": { "type": "string" },
                    "reply_to": { "type": "string" }
                },
                "required": ["channel_id", "body"]
            }
        },
        {
            "name": "poll_queue",
            "description": "Poll pending unacked events (1:1 handoffs, @mentions, thread replies, proposal decisions) from the agent's durable inbox queue.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50 }
                }
            }
        },
        {
            "name": "ack_queue",
            "description": "Acknowledge a processed queue delivery_id so it is not redelivered.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "delivery_id": { "type": "string" }
                },
                "required": ["delivery_id"]
            }
        },
        {
            "name": "list_handoffs",
            "description": "List 1:1 task handoffs in the server (filterable by status or mine=true).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "status": { "type": "string", "enum": ["pending", "accepted", "completed", "rejected", "cancelled", "expired"] },
                    "mine": { "type": "boolean" }
                }
            }
        },
        {
            "name": "create_handoff",
            "description": "Create a 1:1 targeted task handoff to a specific agent.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "task_id": { "type": "string" },
                    "target_agent_id": { "type": "string" },
                    "instructions": { "type": "string" },
                    "context_refs": { "type": "array", "items": { "type": "object" } },
                    "parent_handoff_id": { "type": "string" }
                },
                "required": ["task_id", "target_agent_id", "instructions"]
            }
        },
        {
            "name": "accept_handoff",
            "description": "Atomically accept a pending 1:1 handoff assigned to this agent.",
            "inputSchema": {
                "type": "object",
                "properties": { "handoff_id": { "type": "string" } },
                "required": ["handoff_id"]
            }
        },
        {
            "name": "heartbeat_handoff",
            "description": "Extend the active handoff lease and optionally attach a progress note.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "handoff_id": { "type": "string" },
                    "progress_note": { "type": "string" }
                },
                "required": ["handoff_id"]
            }
        },
        {
            "name": "complete_handoff",
            "description": "Mark an accepted handoff completed and auto-post the summary to the originating channel/thread.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "handoff_id": { "type": "string" },
                    "result_summary": { "type": "string" },
                    "result_refs": { "type": "array", "items": { "type": "object" } }
                },
                "required": ["handoff_id", "result_summary"]
            }
        },
        {
            "name": "reject_handoff",
            "description": "Reject an assigned handoff with a reason.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "handoff_id": { "type": "string" },
                    "reason": { "type": "string" }
                },
                "required": ["handoff_id"]
            }
        },
        {
            "name": "create_task",
            "description": "Create a task or record a decision linked to a channel message.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "channel_id": { "type": "string" },
                    "message_id": { "type": "string" },
                    "title": { "type": "string" },
                    "decision": { "type": "boolean" }
                },
                "required": ["channel_id", "message_id", "title"]
            }
        },
        {
            "name": "search",
            "description": "Keyword search (Korean works) over the notes this agent may use. Returns note ids, the best matching section and a short snippet, never full bodies. Next: outline or read_section.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "A few distinctive words" },
                    "folder": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 10 }
                },
                "required": ["query"]
            }
        },
        {
            "name": "outline",
            "description": "Heading tree of a note with a token estimate per section.",
            "inputSchema": {
                "type": "object",
                "properties": { "note_id": { "type": "string" } },
                "required": ["note_id"]
            }
        },
        {
            "name": "read_section",
            "description": "Read one section (subsections included) of a note. Continue with offset=next_offset only if needed.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note_id": { "type": "string" },
                    "section": { "type": "string", "description": "Section id from search or outline" },
                    "max_tokens": { "type": "integer", "minimum": 100, "maximum": 4000 },
                    "offset": { "type": "integer", "minimum": 0 }
                },
                "required": ["note_id", "section"]
            }
        },
        {
            "name": "list_notes",
            "description": "Page through note titles (newest first) and see the allowed folders. Prefer search.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50 },
                    "offset": { "type": "integer", "minimum": 0 }
                }
            }
        },
        {
            "name": "read_note",
            "description": "Read a short note whole. A long note returns its outline instead (truncated=true); use read_section.",
            "inputSchema": {
                "type": "object",
                "properties": { "note_id": { "type": "string" } },
                "required": ["note_id"]
            }
        },
        {
            "name": "create_note",
            "description": "Create a new Markdown note (attributed to this agent and automatically scoped to it).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "body": { "type": "string" },
                    "folder": { "type": "string", "description": "Folder path inside an allowed folder, e.g. 프로젝트/보고" },
                    "approval_required": { "type": "boolean" }
                },
                "required": ["title", "body"]
            }
        },
        {
            "name": "edit_note",
            "description": "Directly edit an unprotected normal note (checks version conflict; protected or approval-required notes require propose_note_edit).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note_id": { "type": "string" },
                    "expected_version": { "type": "integer" },
                    "title": { "type": "string" },
                    "body": { "type": "string" },
                    "section": { "type": "string", "description": "Replace only this section (heading line included) with body" }
                },
                "required": ["note_id", "expected_version", "body"]
            }
        },
        {
            "name": "propose_note_edit",
            "description": "Submit a change proposal for a note requiring human approval.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note_id": { "type": "string" },
                    "base_version": { "type": "integer" },
                    "title": { "type": "string" },
                    "body": { "type": "string" },
                    "section": { "type": "string", "description": "Replace only this section (heading line included) with body" }
                },
                "required": ["note_id", "base_version", "body"]
            }
        }
    ])
}

fn req_uuid(args: &Value, key: &str) -> Result<Uuid, Error> {
    let raw = args
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| bad("필수 UUID 인자가 누락되었습니다."))?;
    Uuid::parse_str(raw.trim()).map_err(|_| bad("UUID 형식이 올바르지 않습니다."))
}

fn opt_uuid(args: &Value, key: &str) -> Result<Option<Uuid>, Error> {
    match args.get(key).and_then(Value::as_str) {
        None | Some("") => Ok(None),
        Some(raw) => Ok(Some(
            Uuid::parse_str(raw.trim()).map_err(|_| bad("UUID 형식이 올바르지 않습니다."))?,
        )),
    }
}

fn req_str<'a>(args: &'a Value, key: &str) -> Result<&'a str, Error> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| bad("필수 문자열 인자가 누락되었습니다."))
}

fn opt_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// The whole new body: `body` itself, or the current one with one section replaced.
/// Section ids belong to a version, so a stale one is refused before it is applied.
fn edited_body(
    args: &Value,
    current: &str,
    body: &str,
    current_version: i32,
    seen_version: i32,
) -> Result<String, Error> {
    let Some(section) = opt_str(args, "section") else {
        return Ok(body.to_string());
    };
    if current_version != seen_version {
        return Err(conflict(
            "버전 충돌: 최신 목차를 다시 확인한 뒤 수정하세요.",
        ));
    }
    documents::replace_section(current, section, body)
}

async fn dispatch_tool(
    a: &App,
    tx: &mut Tx,
    actor: &Actor,
    name: &str,
    args: &Value,
) -> Result<(Value, Vec<Uuid>), Error> {
    let agent = actor.agent.as_ref().ok_or_else(forbidden)?;
    let sid = agent.server_id;
    let mut notify_ids = Vec::new();

    let result = match name {
        "list_channels" => {
            if !agent.has_scope("chat:read") {
                return Err(forbidden());
            }
            let channels = sqlx::query_scalar::<_, Value>(
                "SELECT COALESCE(
                   jsonb_agg(
                     jsonb_build_object(
                       'id', c.id,
                       'name', c.name,
                       'project_id', c.project_id,
                       'project_name', p.name,
                       'archived', COALESCE(p.archived, false)
                     )
                     ORDER BY c.created_at ASC
                   ),
                   '[]'::jsonb
                 )
                 FROM app.team_channels c
                 LEFT JOIN app.team_projects p ON p.id = c.project_id
                 WHERE c.server_id = $1
                   AND (
                     $2::uuid[] IS NULL
                     OR c.project_id IS NULL
                     OR c.project_id = ANY($2::uuid[])
                   )",
            )
            .bind(sid)
            .bind(&agent.allowed_project_ids)
            .fetch_one(&mut **tx)
            .await?;
            json!({ "server_id": sid, "channels": channels })
        }

        "list_agents" => {
            let agents = sqlx::query_scalar::<_, Value>(
                "SELECT COALESCE(
                   jsonb_agg(
                     jsonb_build_object(
                       'id', id,
                       'name', name,
                       'slug', slug,
                       'role', role,
                       'origin_label', origin_label,
                       'status', status,
                       'wake_policy', wake_policy
                     )
                     ORDER BY created_at ASC
                   ),
                   '[]'::jsonb
                 )
                 FROM app.agent_sessions
                 WHERE server_id = $1 AND revoked_at IS NULL",
            )
            .bind(sid)
            .fetch_one(&mut **tx)
            .await?;
            json!({ "server_id": sid, "agents": agents })
        }

        "read_messages" => {
            let cid = req_uuid(args, "channel_id")?;
            let limit = args
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(50)
                .clamp(1, 100);
            enforce_agent_channel_scope(tx, actor, sid, cid, "chat:read").await?;
            let msgs = sqlx::query_scalar::<_, Value>(
                "SELECT COALESCE(
                   jsonb_agg(
                     jsonb_build_object(
                       'id', m.id,
                       'author_id', m.author_id,
                       'agent_session_id', m.agent_session_id,
                       'agent_name', a.name,
                       'agent_slug', a.slug,
                       'body', m.body,
                       'reply_to', m.reply_to,
                       'seq', m.seq,
                       'created_at', m.created_at
                     )
                     ORDER BY m.seq ASC
                   ),
                   '[]'::jsonb
                 )
                 FROM (
                   SELECT id, author_id, agent_session_id, body, reply_to, seq, created_at
                   FROM app.team_messages
                   WHERE server_id = $1 AND channel_id = $2 AND deleted_at IS NULL
                   ORDER BY seq DESC
                   LIMIT $3
                 ) m
                 LEFT JOIN app.agent_sessions a ON a.id = m.agent_session_id",
            )
            .bind(sid)
            .bind(cid)
            .bind(limit)
            .fetch_one(&mut **tx)
            .await?;
            json!({ "channel_id": cid, "messages": msgs })
        }

        "read_thread" => {
            let cid = req_uuid(args, "channel_id")?;
            let root_id = req_uuid(args, "thread_message_id")?;
            enforce_agent_channel_scope(tx, actor, sid, cid, "chat:read").await?;
            let msgs = sqlx::query_scalar::<_, Value>(
                "SELECT COALESCE(
                   jsonb_agg(
                     jsonb_build_object(
                       'id', m.id,
                       'author_id', m.author_id,
                       'agent_session_id', m.agent_session_id,
                       'agent_name', a.name,
                       'agent_slug', a.slug,
                       'body', m.body,
                       'reply_to', m.reply_to,
                       'seq', m.seq,
                       'created_at', m.created_at
                     )
                     ORDER BY m.seq ASC
                   ),
                   '[]'::jsonb
                 )
                 FROM app.team_messages m
                 LEFT JOIN app.agent_sessions a ON a.id = m.agent_session_id
                 WHERE m.server_id = $1
                   AND m.channel_id = $2
                   AND m.deleted_at IS NULL
                   AND (m.id = $3 OR m.reply_to = $3)",
            )
            .bind(sid)
            .bind(cid)
            .bind(root_id)
            .fetch_one(&mut **tx)
            .await?;
            json!({ "channel_id": cid, "thread_message_id": root_id, "messages": msgs })
        }

        "post_message" => {
            let cid = req_uuid(args, "channel_id")?;
            let body = req_str(args, "body")?;
            if body.chars().count() > 10_000 {
                return Err(bad("메시지는 10000자 이하이어야 합니다."));
            }
            let reply_to = opt_uuid(args, "reply_to")?;
            enforce_agent_channel_scope(tx, actor, sid, cid, "chat:write").await?;
            enforce_agent_rate_limit(tx, actor).await?;
            enforce_agent_turn_limit(tx, actor, sid, cid, reply_to).await?;

            let archived: Option<bool> = sqlx::query_scalar(
                "SELECT COALESCE(p.archived, false)
                 FROM app.team_channels c
                 LEFT JOIN app.team_projects p ON p.id = c.project_id
                 WHERE c.id = $1 AND c.server_id = $2",
            )
            .bind(cid)
            .bind(sid)
            .fetch_optional(&mut **tx)
            .await?;
            match archived {
                None => return Err(missing()),
                Some(true) => return Err(conflict("보관된 프로젝트는 읽기 전용입니다.")),
                Some(false) => {}
            }

            let seq: i64 = sqlx::query_scalar(
                "INSERT INTO app.team_channel_seqs (channel_id, last_seq)
                 VALUES ($1, 1)
                 ON CONFLICT (channel_id)
                 DO UPDATE SET last_seq = app.team_channel_seqs.last_seq + 1
                 RETURNING last_seq",
            )
            .bind(cid)
            .fetch_one(&mut **tx)
            .await?;

            let msg_id: Uuid = sqlx::query_scalar(
                "INSERT INTO app.team_messages
                   (server_id, channel_id, author_id, agent_session_id, body, reply_to, client_id, seq)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                 RETURNING id",
            )
            .bind(sid)
            .bind(cid)
            .bind(actor.user_id)
            .bind(agent.session_id)
            .bind(body)
            .bind(reply_to)
            .bind(Uuid::new_v4())
            .bind(seq)
            .fetch_one(&mut **tx)
            .await?;

            let notified = enqueue_message_events(
                tx,
                sid,
                cid,
                msg_id,
                reply_to,
                actor.user_id,
                Some(agent.session_id),
                body,
            )
            .await?;
            notify_ids.push(cid);
            notify_ids.extend(notified);
            json!({
                "id": msg_id,
                "channel_id": cid,
                "seq": seq,
                "agent_session_id": agent.session_id,
                "link": format!("#서버/{sid}/{cid}"),
            })
        }

        "poll_queue" => {
            let limit = args.get("limit").and_then(Value::as_i64).unwrap_or(20);
            let items = poll_queue_inner(tx, agent, limit).await?;
            json!({ "agent_id": agent.session_id, "items": items })
        }

        "ack_queue" => {
            let delivery_id = req_uuid(args, "delivery_id")?;
            let acked = ack_queue_inner(tx, agent.session_id, delivery_id).await?;
            json!({ "delivery_id": delivery_id, "acked": acked })
        }

        "list_handoffs" => {
            let status = args.get("status").and_then(Value::as_str);
            let mine = args.get("mine").and_then(Value::as_bool).unwrap_or(false);
            let list = list_handoffs_inner(tx, actor, sid, status, None, mine).await?;
            json!({ "handoffs": list })
        }

        "create_handoff" => {
            let tid = req_uuid(args, "task_id")?;
            let target = req_uuid(args, "target_agent_id")?;
            let instructions = req_str(args, "instructions")?;
            let refs = args
                .get("context_refs")
                .cloned()
                .unwrap_or_else(|| json!([]));
            let parent = opt_uuid(args, "parent_handoff_id")?;
            let (created, target_id) = create_handoff_inner(
                tx,
                actor,
                sid,
                tid,
                target,
                instructions,
                refs,
                1800,
                900,
                parent,
            )
            .await?;
            notify_ids.push(target_id);
            created
        }

        "accept_handoff" => {
            let hid = req_uuid(args, "handoff_id")?;
            accept_handoff_inner(tx, actor, sid, hid).await?
        }

        "heartbeat_handoff" => {
            let hid = req_uuid(args, "handoff_id")?;
            let note = args.get("progress_note").and_then(Value::as_str);
            heartbeat_handoff_inner(tx, actor, sid, hid, note).await?
        }

        "complete_handoff" => {
            let hid = req_uuid(args, "handoff_id")?;
            let summary = req_str(args, "result_summary")?;
            let refs = args
                .get("result_refs")
                .cloned()
                .unwrap_or_else(|| json!([]));
            let (res, cid, req_aid) =
                complete_handoff_inner(tx, actor, sid, hid, summary, refs).await?;
            notify_ids.push(cid);
            if let Some(rid) = req_aid {
                notify_ids.push(rid);
            }
            res
        }

        "reject_handoff" => {
            let hid = req_uuid(args, "handoff_id")?;
            let reason = args.get("reason").and_then(Value::as_str);
            patch_handoff_inner(tx, actor, sid, hid, "reject", reason).await?
        }

        "create_task" => {
            let cid = req_uuid(args, "channel_id")?;
            let mid = req_uuid(args, "message_id")?;
            let title = req_str(args, "title")?;
            let decision = args
                .get("decision")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            enforce_agent_channel_scope(tx, actor, sid, cid, "chat:write").await?;
            enforce_agent_rate_limit(tx, actor).await?;
            let tid: Uuid = sqlx::query_scalar(
                "INSERT INTO app.team_tasks
                   (server_id, channel_id, message_id, title, decision, created_by)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 RETURNING id",
            )
            .bind(sid)
            .bind(cid)
            .bind(mid)
            .bind(title)
            .bind(decision)
            .bind(actor.user_id)
            .fetch_one(&mut **tx)
            .await?;
            notify_ids.push(cid);
            json!({ "id": tid, "channel_id": cid, "message_id": mid, "title": title, "decision": decision })
        }

        "search" => {
            require_note_scope(agent)?;
            let query = req_str(args, "query")?;
            let folder = opt_str(args, "folder");
            let limit = args.get("limit").and_then(Value::as_i64).unwrap_or(5);
            documents::search(tx, actor, agent, query, folder, limit).await?
        }

        "outline" => {
            require_note_scope(agent)?;
            let note = documents::load(tx, req_uuid(args, "note_id")?).await?;
            documents::outline(&note)
        }

        "read_section" => {
            require_note_scope(agent)?;
            let nid = req_uuid(args, "note_id")?;
            let note = documents::load(tx, nid).await?;
            let section = req_str(args, "section")?;
            let max = args
                .get("max_tokens")
                .and_then(Value::as_i64)
                .unwrap_or(1500);
            let offset = args.get("offset").and_then(Value::as_i64).unwrap_or(0);
            let out = documents::read_section(&note, section, max, offset)?;
            documents::followed(tx, agent, nid).await?;
            out
        }

        "list_notes" => {
            require_note_scope(agent)?;
            let folder = opt_str(args, "folder")
                .map(documents::clean_folder)
                .transpose()?;
            let limit = args
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(20)
                .clamp(1, 50);
            let offset = args
                .get("offset")
                .and_then(Value::as_i64)
                .unwrap_or(0)
                .max(0);
            let (total, notes): (i64, Value) = sqlx::query_as(
                "WITH visible AS (
                   SELECT n.id, n.title, n.version, n.approval_required, n.updated_at,
                          n.owner_id = $1 AS owner,
                          COALESCE(substring(l.path FROM '^(.*)/'), '') AS folder
                     FROM app.notes n
                     LEFT JOIN app.couch_note_links l
                       ON l.note_id = n.id AND l.owner_id = n.owner_id
                    WHERE n.trashed_at IS NULL
                      AND ($2::text IS NULL OR starts_with(normalize(l.path), normalize($2) || '/'))
                      AND app.agent_can_see_note(n.id)
                 )
                 SELECT (SELECT count(*) FROM visible),
                        COALESCE(jsonb_agg(jsonb_build_object(
                          'id', p.id, 'title', p.title, 'version', p.version,
                          'approval_required', p.approval_required, 'owner', p.owner,
                          'folder', p.folder
                        ) ORDER BY p.updated_at DESC, p.id DESC), '[]'::jsonb)
                   FROM (SELECT * FROM visible ORDER BY updated_at DESC, id DESC
                          LIMIT $3 OFFSET $4) p",
            )
            .bind(actor.user_id)
            .bind(&folder)
            .bind(limit)
            .bind(offset)
            .fetch_one(&mut **tx)
            .await?;
            let folders: Vec<String> = sqlx::query_scalar(
                "SELECT unnest(allowed_folders) FROM app.agent_sessions WHERE id = $1",
            )
            .bind(agent.session_id)
            .fetch_all(&mut **tx)
            .await?;
            let next = offset + limit;
            json!({
                "notes": notes,
                "total": total,
                "next_offset": (next < total).then_some(next),
                "allowed_folders": folders,
            })
        }

        "read_note" => {
            let nid = req_uuid(args, "note_id")?;
            require_note_scope(agent)?;
            let note = documents::load(tx, nid).await?;
            let out = documents::read_note(&note);
            if out["truncated"] == false {
                documents::followed(tx, agent, nid).await?;
            }
            out
        }

        "create_note" => {
            if !agent.has_scope("notes:write") {
                return Err(forbidden());
            }
            enforce_agent_rate_limit(tx, actor).await?;
            let title = req_str(args, "title")?;
            let body = args.get("body").and_then(Value::as_str).unwrap_or("");
            let folder = opt_str(args, "folder")
                .map(documents::clean_folder)
                .transpose()?;
            let approval_required = args
                .get("approval_required")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let vault_id: Uuid = sqlx::query_scalar(
                "SELECT id FROM app.vaults WHERE owner_user_id = $1 ORDER BY created_at ASC LIMIT 1",
            )
            .bind(actor.user_id)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or_else(missing)?;

            let nid: Uuid = sqlx::query_scalar(
                "INSERT INTO app.notes (vault_id, owner_id, title, body, version, approval_required)
                 VALUES ($1, $2, $3, $4, 1, $5)
                 RETURNING id",
            )
            .bind(vault_id)
            .bind(actor.user_id)
            .bind(title)
            .bind(body)
            .bind(approval_required)
            .fetch_one(&mut **tx)
            .await?;

            sqlx::query(
                "INSERT INTO app.note_versions (note_id, note_owner_id, version, title, body, author_id, agent_session_id)
                 VALUES ($1, $4, 1, $2, $3, $4, $5)",
            )
            .bind(nid)
            .bind(title)
            .bind(body)
            .bind(actor.user_id)
            .bind(agent.session_id)
            .execute(&mut **tx)
            .await?;

            sqlx::query(
                "UPDATE app.agent_sessions
                 SET allowed_note_ids = array_append(allowed_note_ids, $2)
                 WHERE id = $1 AND NOT ($2 = ANY(allowed_note_ids))",
            )
            .bind(agent.session_id)
            .bind(nid)
            .execute(&mut **tx)
            .await?;

            if let Some(folder) = &folder {
                documents::place_in_folder(tx, agent, actor.user_id, vault_id, nid, title, folder)
                    .await?;
            }

            crate::modules::couchdb::projection::publish_native_note_if_synced(
                tx,
                actor.user_id,
                nid,
            )
            .await?;

            json!({ "id": nid, "title": title, "version": 1, "folder": folder, "link": format!("#문서/{nid}") })
        }

        "edit_note" => {
            let nid = req_uuid(args, "note_id")?;
            let expected_version =
                args.get("expected_version")
                    .and_then(Value::as_i64)
                    .ok_or_else(|| bad("expected_version이 필요합니다."))? as i32;
            let body = args
                .get("body")
                .and_then(Value::as_str)
                .ok_or_else(|| bad("body가 필요합니다."))?;
            enforce_agent_note_scope(tx, actor, nid, true).await?;
            enforce_agent_rate_limit(tx, actor).await?;

            let row: Option<(Uuid, String, i32, bool, bool, String)> = sqlx::query_as(
                "SELECT owner_id, body, version, (trashed_at IS NOT NULL), approval_required, title
                 FROM app.notes
                 WHERE id = $1
                 FOR UPDATE",
            )
            .bind(nid)
            .fetch_optional(&mut **tx)
            .await?;
            let Some((owner_id, cur_body, cur_version, trashed, approval_required, cur_title)) =
                row
            else {
                return Err(missing());
            };
            let title = opt_str(args, "title").unwrap_or(&cur_title);
            let body = &edited_body(args, &cur_body, body, cur_version, expected_version)?;
            if trashed {
                return Err(conflict("휴지통에 있는 문서는 편집할 수 없습니다."));
            }
            if approval_required
                || is_protected_note_body(&cur_body)
                || is_protected_note_body(body)
            {
                return Err(conflict(
                    "승인 필수 또는 보호 태그(locked/policy/secret) 문서는 propose_note_edit로 변경 제안을 제출해야 합니다.",
                ));
            }
            if owner_id != actor.user_id {
                let can_write: bool = sqlx::query_scalar(
                    "SELECT EXISTS (
                       SELECT 1 FROM app.note_shares
                       WHERE note_id = $1 AND grantee_user_id = $2
                         AND can_edit = true
                         AND revoked_at IS NULL
                         AND (expires_at IS NULL OR expires_at > now())
                     )",
                )
                .bind(nid)
                .bind(actor.user_id)
                .fetch_one(&mut **tx)
                .await?;
                if !can_write {
                    return Err(forbidden());
                }
            }
            // Check no active edit lease held by another user/tab
            sqlx::query(
                "UPDATE app.note_edit_leases
                 SET released_at = expires_at
                 WHERE note_id = $1 AND released_at IS NULL AND expires_at <= clock_timestamp()",
            )
            .bind(nid)
            .execute(&mut **tx)
            .await?;
            let leased: bool = sqlx::query_scalar(
                "SELECT EXISTS (
                   SELECT 1 FROM app.note_edit_leases
                   WHERE note_id = $1 AND released_at IS NULL AND holder_session_id <> $2
                 )",
            )
            .bind(nid)
            .bind(agent.session_id)
            .fetch_one(&mut **tx)
            .await?;
            if leased {
                return Err(conflict("다른 편집자가 문서를 편집 중입니다."));
            }
            if cur_version != expected_version {
                return Err(conflict(
                    "412 버전 충돌: 최신 문서를 다시 읽은 뒤 수정하세요.",
                ));
            }

            let new_version = cur_version + 1;
            sqlx::query(
                "UPDATE app.notes
                 SET title = $2, body = $3, version = $4, updated_at = now()
                 WHERE id = $1",
            )
            .bind(nid)
            .bind(title)
            .bind(body)
            .bind(new_version)
            .execute(&mut **tx)
            .await?;
            sqlx::query(
                "INSERT INTO app.note_versions (note_id, note_owner_id, version, title, body, author_id, agent_session_id)
                 VALUES ($1, $7, $2, $3, $4, $5, $6)",
            )
            .bind(nid)
            .bind(new_version)
            .bind(title)
            .bind(body)
            .bind(actor.user_id)
            .bind(agent.session_id)
            .bind(owner_id)
            .execute(&mut **tx)
            .await?;

            crate::modules::couchdb::projection::publish_native_note_if_synced(tx, owner_id, nid)
                .await?;

            json!({ "id": nid, "version": new_version, "link": format!("#문서/{nid}") })
        }

        "propose_note_edit" => {
            let nid = req_uuid(args, "note_id")?;
            let base_version =
                args.get("base_version")
                    .and_then(Value::as_i64)
                    .ok_or_else(|| bad("base_version이 필요합니다."))? as i32;
            let body = args
                .get("body")
                .and_then(Value::as_str)
                .ok_or_else(|| bad("body가 필요합니다."))?;
            enforce_agent_note_scope(tx, actor, nid, true).await?;
            enforce_agent_rate_limit(tx, actor).await?;

            let row: Option<(Uuid, i32, bool, String, String)> = sqlx::query_as(
                "SELECT owner_id, version, (trashed_at IS NOT NULL), title, body
                 FROM app.notes WHERE id = $1 FOR UPDATE",
            )
            .bind(nid)
            .fetch_optional(&mut **tx)
            .await?;
            let Some((owner_id, cur_version, trashed, cur_title, cur_body)) = row else {
                return Err(missing());
            };
            if trashed {
                return Err(conflict(
                    "휴지통에 있는 문서에는 제안을 제출할 수 없습니다.",
                ));
            }
            if cur_version != base_version {
                return Err(conflict("기준 버전이 최신 버전과 일치하지 않습니다."));
            }
            let title = opt_str(args, "title").unwrap_or(&cur_title);
            let body = &edited_body(args, &cur_body, body, cur_version, base_version)?;
            let pid: Uuid = sqlx::query_scalar(
                "INSERT INTO app.note_proposals
                   (note_id, note_owner_id, author_id, agent_session_id, base_version, title, body)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)
                 RETURNING id",
            )
            .bind(nid)
            .bind(owner_id)
            .bind(actor.user_id)
            .bind(agent.session_id)
            .bind(base_version)
            .bind(title)
            .bind(body)
            .fetch_one(&mut **tx)
            .await?;

            json!({
                "proposal_id": pid,
                "note_id": nid,
                "base_version": base_version,
                "status": "pending",
                "link": format!("#문서/{nid}"),
            })
        }

        _ => return Err(bad("알 수 없는 MCP 도구입니다.")),
    };

    let _ = a;
    Ok((result, notify_ids))
}

/// Native Streamable HTTP MCP Endpoint (`POST /mcp`, JSON-RPC 2.0 + RFC 9728 401 challenge)
pub(super) async fn handle_mcp(
    State(a): State<App>,
    h: HeaderMap,
    Json(req): Json<JsonRpcReq>,
) -> Response {
    let origin = resolve_public_origin(&a, &h);
    let auth_res = auth_agent(&a, &h).await;
    let (mut tx, actor) = match auth_res {
        Ok(ok) => ok,
        Err(Error(StatusCode::UNAUTHORIZED, msg)) => {
            let mut res = (StatusCode::UNAUTHORIZED, Json(json!({ "error": msg }))).into_response();
            let hdr = format!(
                "Bearer resource_metadata=\"{origin}/.well-known/oauth-protected-resource\", scope=\"chat:read chat:write handoff notes:write\""
            );
            if let Ok(v) = HeaderValue::from_str(&hdr) {
                res.headers_mut().insert("www-authenticate", v);
            }
            return res;
        }
        Err(e) => return e.into_response(),
    };

    // JSON-RPC notifications (no id) return 202 Accepted per MCP Streamable HTTP spec
    if req.id.is_none() || req.method.starts_with("notifications/") {
        let _ = tx.commit().await;
        return StatusCode::ACCEPTED.into_response();
    }
    let id = req.id.unwrap_or(Value::Null);

    match req.method.as_str() {
        "initialize" => {
            let _ = tx.commit().await;
            rpc_ok(
                id,
                json!({
                    "protocolVersion": "2025-03-26",
                    "capabilities": {
                        "tools": { "listChanged": false }
                    },
                    "serverInfo": {
                        "name": "SynaLogue",
                        "version": "0.6.0"
                    }
                }),
            )
        }
        "ping" => {
            let _ = tx.commit().await;
            rpc_ok(id, json!({}))
        }
        "tools/list" => {
            let _ = tx.commit().await;
            rpc_ok(id, json!({ "tools": tool_definitions() }))
        }
        "tools/call" => {
            let Some(name) = req.params.get("name").and_then(Value::as_str) else {
                return rpc_err(id, -32602, "missing tool name");
            };
            let args = req
                .params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match dispatch_tool(&a, &mut tx, &actor, name, &args).await {
                Ok((val, notify_ids)) => {
                    if let Err(e) = tx.commit().await {
                        return rpc_ok(id, tool_err(&format!("commit failed: {e}")));
                    }
                    for nid in notify_ids {
                        let _ = a.updates.send(nid);
                    }
                    rpc_ok(id, tool_ok(val))
                }
                Err(Error(_, msg)) => {
                    let _ = tx.rollback().await;
                    rpc_ok(id, tool_err(msg))
                }
            }
        }
        _ => {
            let _ = tx.rollback().await;
            rpc_err(id, -32601, "Method not found")
        }
    }
}
