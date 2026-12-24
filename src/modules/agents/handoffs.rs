use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::platform::{
    Actor, App, Error, Tx, auth_actor, auth_agent, bad, conflict, forbidden, missing,
};

use super::queue::{enqueue_event, owner_sees_project};
use super::registry::{
    enforce_agent_channel_scope, enforce_agent_rate_limit, load_server_settings,
};

#[derive(Deserialize)]
pub(super) struct ListHandoffsQuery {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    task_id: Option<Uuid>,
    #[serde(default)]
    mine: Option<bool>,
}

#[derive(Deserialize)]
pub(super) struct CreateHandoffIn {
    target_agent_id: Uuid,
    instructions: String,
    #[serde(default)]
    context_refs: Option<Value>,
    #[serde(default)]
    accept_timeout_seconds: Option<i32>,
    #[serde(default)]
    lease_ttl_seconds: Option<i32>,
    #[serde(default)]
    parent_handoff_id: Option<Uuid>,
}

#[derive(Deserialize)]
pub(super) struct HeartbeatIn {
    #[serde(default)]
    progress_note: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct CompleteHandoffIn {
    result_summary: String,
    #[serde(default)]
    result_refs: Option<Value>,
}

#[derive(Deserialize)]
pub(super) struct PatchHandoffIn {
    action: String,
    #[serde(default)]
    reason: Option<String>,
}

/// Lazily expire overdue pending/accepted handoffs in a server and notify requesters
pub(crate) async fn expire_overdue_handoffs(
    tx: &mut Tx,
    server_id: Uuid,
) -> Result<Vec<Uuid>, Error> {
    let expired: Vec<(Uuid, Uuid, Option<Uuid>, Uuid, Uuid)> = sqlx::query_as(
        "UPDATE app.agent_handoffs
            SET status = 'expired',
                updated_at = now()
          WHERE server_id = $1
            AND (
              (status = 'pending' AND accept_expires_at <= now())
              OR (status = 'accepted' AND lease_until IS NOT NULL AND lease_until <= now())
            )
         RETURNING id, task_id, from_agent_id, target_agent_id, channel_id",
    )
    .bind(server_id)
    .fetch_all(&mut **tx)
    .await?;

    let mut notified = Vec::new();
    for (hid, task_id, from_agent_id, target_agent_id, channel_id) in expired {
        sqlx::query(
            "UPDATE app.agent_sessions SET status = 'online' WHERE id = $1 AND status = 'busy'",
        )
        .bind(target_agent_id)
        .execute(&mut **tx)
        .await?;

        if let Some(requester_aid) = from_agent_id {
            enqueue_event(
                tx,
                server_id,
                requester_aid,
                "handoff_expired",
                json!({
                    "handoff_id": hid,
                    "task_id": task_id,
                    "target_agent_id": target_agent_id,
                    "channel_id": channel_id,
                    "link": format!("#서버/{server_id}/{channel_id}"),
                }),
            )
            .await?;
            notified.push(requester_aid);
        }
    }
    Ok(notified)
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn create_handoff_inner(
    tx: &mut Tx,
    actor: &Actor,
    server_id: Uuid,
    task_id: Uuid,
    target_agent_id: Uuid,
    instructions: &str,
    context_refs: Value,
    accept_timeout_seconds: i32,
    lease_ttl_seconds: i32,
    parent_handoff_id: Option<Uuid>,
) -> Result<(Value, Uuid), Error> {
    let inst = instructions.trim();
    if inst.is_empty() || inst.chars().count() > 8000 {
        return Err(bad("인계 지시사항은 1~8000자여야 합니다."));
    }
    if !(60..=86_400).contains(&accept_timeout_seconds) {
        return Err(bad("수락 제한 시간은 60~86400초 사이여야 합니다."));
    }
    if !(60..=7200).contains(&lease_ttl_seconds) {
        return Err(bad("작업 임대 시간은 60~7200초 사이여야 합니다."));
    }
    if !context_refs.is_array() {
        return Err(bad("context_refs는 배열이어야 합니다."));
    }

    if let Some(agent) = &actor.agent {
        if agent.server_id != server_id || !agent.has_scope("handoff") {
            return Err(forbidden());
        }
        if agent.session_id == target_agent_id {
            return Err(bad("자기 자신에게는 작업을 인계할 수 없습니다."));
        }
        enforce_agent_rate_limit(tx, actor).await?;
    }

    // Load originating task & check channel scope
    let task_row: Option<(Uuid, Uuid, String)> = sqlx::query_as(
        "SELECT channel_id, message_id, title
         FROM app.team_tasks
         WHERE id = $1 AND server_id = $2",
    )
    .bind(task_id)
    .bind(server_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((channel_id, message_id, task_title)) = task_row else {
        return Err(missing());
    };
    enforce_agent_channel_scope(tx, actor, server_id, channel_id, "handoff").await?;

    // Ensure target agent exists, is active in same server, and can access channel's project
    let target_row: Option<(String, String, Option<Vec<Uuid>>)> = sqlx::query_as(
        "SELECT name, slug, allowed_project_ids
         FROM app.agent_sessions
         WHERE id = $1 AND server_id = $2 AND revoked_at IS NULL",
    )
    .bind(target_agent_id)
    .bind(server_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((target_name, target_slug, target_projects)) = target_row else {
        return Err(bad("대상 에이전트를 찾을 수 없거나 회수된 상태입니다."));
    };
    let channel_project_id: Option<Uuid> = sqlx::query_scalar(
        "SELECT project_id FROM app.team_channels WHERE id = $1 AND server_id = $2",
    )
    .bind(channel_id)
    .bind(server_id)
    .fetch_optional(&mut **tx)
    .await?
    .flatten();
    if let (Some(allowed), Some(pid)) = (target_projects, channel_project_id)
        && !allowed.contains(&pid)
    {
        return Err(forbidden());
    }
    if !owner_sees_project(tx, target_agent_id, channel_project_id).await? {
        return Err(forbidden());
    }

    // Check handoff chain depth guardrail
    let (_, _, _, max_depth, _) = load_server_settings(tx, server_id).await?;
    let chain_depth = if let Some(parent_id) = parent_handoff_id {
        let parent_depth: Option<i32> = sqlx::query_scalar(
            "SELECT chain_depth FROM app.agent_handoffs WHERE id = $1 AND server_id = $2",
        )
        .bind(parent_id)
        .bind(server_id)
        .fetch_optional(&mut **tx)
        .await?;
        let Some(d) = parent_depth else {
            return Err(bad("상위 인계 ID를 찾을 수 없습니다."));
        };
        d + 1
    } else {
        1
    };
    if chain_depth > max_depth {
        return Err(conflict(
            "인계 체인 최대 깊이를 초과했습니다. 사람이 확인한 뒤 새 작업을 생성하세요.",
        ));
    }

    let created = sqlx::query_scalar::<_, Value>(
        "INSERT INTO app.agent_handoffs
           (server_id, task_id, channel_id, message_id, from_user_id, from_agent_id,
            target_agent_id, parent_handoff_id, chain_depth, instructions, context_refs,
            accept_expires_at, lease_ttl_seconds)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
                 now() + make_interval(secs => $12), $13)
         RETURNING jsonb_build_object(
           'id', id,
           'server_id', server_id,
           'task_id', task_id,
           'channel_id', channel_id,
           'message_id', message_id,
           'from_user_id', from_user_id,
           'from_agent_id', from_agent_id,
           'target_agent_id', target_agent_id,
           'chain_depth', chain_depth,
           'instructions', instructions,
           'context_refs', context_refs,
           'status', status,
           'accept_expires_at', accept_expires_at,
           'lease_ttl_seconds', lease_ttl_seconds,
           'created_at', created_at
         )",
    )
    .bind(server_id)
    .bind(task_id)
    .bind(channel_id)
    .bind(message_id)
    .bind(actor.user_id)
    .bind(actor.agent_id())
    .bind(target_agent_id)
    .bind(parent_handoff_id)
    .bind(chain_depth)
    .bind(inst)
    .bind(&context_refs)
    .bind(accept_timeout_seconds)
    .bind(lease_ttl_seconds)
    .fetch_one(&mut **tx)
    .await?;

    let handoff_id = created
        .get("id")
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
        .unwrap_or_else(Uuid::now_v7);

    enqueue_event(
        tx,
        server_id,
        target_agent_id,
        "handoff",
        json!({
            "handoff_id": handoff_id,
            "server_id": server_id,
            "task_id": task_id,
            "task_title": task_title,
            "channel_id": channel_id,
            "message_id": message_id,
            "from_user_id": actor.user_id,
            "from_agent_id": actor.agent_id(),
            "target_agent_name": target_name,
            "target_agent_slug": target_slug,
            "instructions": inst,
            "context_refs": context_refs,
            "chain_depth": chain_depth,
            "link": format!("#서버/{server_id}/{channel_id}"),
        }),
    )
    .await?;

    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(actor.user_id)
        .bind("agent.handoff.create")
        .bind(handoff_id)
        .execute(&mut **tx)
        .await?;

    Ok((created, target_agent_id))
}

pub(super) async fn create_handoff(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, tid)): Path<(Uuid, Uuid)>,
    Json(x): Json<CreateHandoffIn>,
) -> Result<Json<Value>, Error> {
    let (mut tx, actor) = auth_actor(&a, &h).await?;
    let (created, target_id) = create_handoff_inner(
        &mut tx,
        &actor,
        sid,
        tid,
        x.target_agent_id,
        &x.instructions,
        x.context_refs.unwrap_or_else(|| json!([])),
        x.accept_timeout_seconds.unwrap_or(1800),
        x.lease_ttl_seconds.unwrap_or(900),
        x.parent_handoff_id,
    )
    .await?;
    tx.commit().await?;
    let _ = a.updates.send(target_id);
    Ok(Json(created))
}

pub(crate) async fn list_handoffs_inner(
    tx: &mut Tx,
    actor: &Actor,
    server_id: Uuid,
    status: Option<&str>,
    task_id: Option<Uuid>,
    mine_only: bool,
) -> Result<Value, Error> {
    let _ = expire_overdue_handoffs(tx, server_id).await?;
    let my_agent = actor.agent_id();
    let rows = sqlx::query_scalar::<_, Value>(
        "SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'id', h.id,
               'server_id', h.server_id,
               'task_id', h.task_id,
               'task_title', t.title,
               'channel_id', h.channel_id,
               'message_id', h.message_id,
               'from_user_id', h.from_user_id,
               'from_agent_id', h.from_agent_id,
               'from_agent_name', fa.name,
               'target_agent_id', h.target_agent_id,
               'target_agent_name', ta.name,
               'target_agent_slug', ta.slug,
               'chain_depth', h.chain_depth,
               'instructions', h.instructions,
               'context_refs', h.context_refs,
               'status', h.status,
               'accept_expires_at', h.accept_expires_at,
               'lease_ttl_seconds', h.lease_ttl_seconds,
               'lease_until', h.lease_until,
               'progress_note', h.progress_note,
               'result_summary', h.result_summary,
               'result_refs', h.result_refs,
               'accepted_at', h.accepted_at,
               'completed_at', h.completed_at,
               'created_at', h.created_at
             )
             ORDER BY h.created_at DESC
           ),
           '[]'::jsonb
         )
         FROM app.agent_handoffs h
         JOIN app.team_tasks t ON t.id = h.task_id
         JOIN app.agent_sessions ta ON ta.id = h.target_agent_id
         LEFT JOIN app.agent_sessions fa ON fa.id = h.from_agent_id
         WHERE h.server_id = $1
           AND ($2::text IS NULL OR h.status = $2::text)
           AND ($3::uuid IS NULL OR h.task_id = $3::uuid)
           AND (
             NOT $4::boolean
             OR ($5::uuid IS NOT NULL AND h.target_agent_id = $5::uuid)
             OR ($5::uuid IS NULL AND h.from_user_id = $6::uuid)
           )",
    )
    .bind(server_id)
    .bind(status)
    .bind(task_id)
    .bind(mine_only)
    .bind(my_agent)
    .bind(actor.user_id)
    .fetch_one(&mut **tx)
    .await?;
    Ok(rows)
}

pub(super) async fn list_handoffs(
    State(a): State<App>,
    h: HeaderMap,
    Path(sid): Path<Uuid>,
    Query(q): Query<ListHandoffsQuery>,
) -> Result<Json<Value>, Error> {
    let (mut tx, actor) = auth_actor(&a, &h).await?;
    if let Some(agent) = &actor.agent
        && agent.server_id != sid
    {
        return Err(forbidden());
    }
    let rows = list_handoffs_inner(
        &mut tx,
        &actor,
        sid,
        q.status.as_deref(),
        q.task_id,
        q.mine.unwrap_or(false),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(rows))
}

pub(crate) async fn accept_handoff_inner(
    tx: &mut Tx,
    actor: &Actor,
    server_id: Uuid,
    handoff_id: Uuid,
) -> Result<Value, Error> {
    let agent = actor.agent.as_ref().ok_or_else(forbidden)?;
    if agent.server_id != server_id || !agent.has_scope("handoff") {
        return Err(forbidden());
    }
    let _ = expire_overdue_handoffs(tx, server_id).await?;
    // Atomic 1:1 claim preventing duplicate acceptance
    let claimed = sqlx::query_scalar::<_, Value>(
        "UPDATE app.agent_handoffs
            SET status = 'accepted',
                accepted_at = now(),
                lease_until = now() + make_interval(secs => lease_ttl_seconds),
                updated_at = now()
          WHERE id = $1
            AND server_id = $2
            AND target_agent_id = $3
            AND status = 'pending'
            AND accept_expires_at > now()
         RETURNING jsonb_build_object(
           'id', id,
           'task_id', task_id,
           'channel_id', channel_id,
           'status', status,
           'accepted_at', accepted_at,
           'lease_until', lease_until
         )",
    )
    .bind(handoff_id)
    .bind(server_id)
    .bind(agent.session_id)
    .fetch_optional(&mut **tx)
    .await?;

    let Some(v) = claimed else {
        return Err(conflict(
            "인계를 수락할 수 없습니다. 이미 수락·만료되었거나 대상 에이전트가 아닙니다.",
        ));
    };

    sqlx::query("UPDATE app.agent_sessions SET status = 'busy' WHERE id = $1")
        .bind(agent.session_id)
        .execute(&mut **tx)
        .await?;
    Ok(v)
}

pub(super) async fn accept_handoff(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, hid)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, Error> {
    let (mut tx, actor) = auth_agent(&a, &h).await?;
    let v = accept_handoff_inner(&mut tx, &actor, sid, hid).await?;
    tx.commit().await?;
    Ok(Json(v))
}

pub(crate) async fn heartbeat_handoff_inner(
    tx: &mut Tx,
    actor: &Actor,
    server_id: Uuid,
    handoff_id: Uuid,
    progress_note: Option<&str>,
) -> Result<Value, Error> {
    let agent = actor.agent.as_ref().ok_or_else(forbidden)?;
    if agent.server_id != server_id || !agent.has_scope("handoff") {
        return Err(forbidden());
    }
    let note = progress_note.map(str::trim).filter(|s| !s.is_empty());
    if let Some(n) = note
        && n.chars().count() > 500
    {
        return Err(bad("진행 메모는 500자 이하이어야 합니다."));
    }
    let updated = sqlx::query_scalar::<_, Value>(
        "UPDATE app.agent_handoffs
            SET lease_until = now() + make_interval(secs => lease_ttl_seconds),
                progress_note = COALESCE($4, progress_note),
                updated_at = now()
          WHERE id = $1
            AND server_id = $2
            AND target_agent_id = $3
            AND status = 'accepted'
            AND (lease_until IS NULL OR lease_until > now())
         RETURNING jsonb_build_object(
           'id', id,
           'status', status,
           'lease_until', lease_until,
           'progress_note', progress_note
         )",
    )
    .bind(handoff_id)
    .bind(server_id)
    .bind(agent.session_id)
    .bind(note)
    .fetch_optional(&mut **tx)
    .await?;

    updated.ok_or_else(|| conflict("임대가 만료되었거나 진행 중인 인계가 아닙니다."))
}

pub(super) async fn heartbeat_handoff(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, hid)): Path<(Uuid, Uuid)>,
    Json(x): Json<HeartbeatIn>,
) -> Result<Json<Value>, Error> {
    let (mut tx, actor) = auth_agent(&a, &h).await?;
    let v = heartbeat_handoff_inner(&mut tx, &actor, sid, hid, x.progress_note.as_deref()).await?;
    tx.commit().await?;
    Ok(Json(v))
}

pub(crate) async fn complete_handoff_inner(
    tx: &mut Tx,
    actor: &Actor,
    server_id: Uuid,
    handoff_id: Uuid,
    result_summary: &str,
    result_refs: Value,
) -> Result<(Value, Uuid, Option<Uuid>), Error> {
    let agent = actor.agent.as_ref().ok_or_else(forbidden)?;
    if agent.server_id != server_id || !agent.has_scope("handoff") {
        return Err(forbidden());
    }
    let summary = result_summary.trim();
    if summary.is_empty() || summary.chars().count() > 4000 {
        return Err(bad("완료 요약은 1~4000자여야 합니다."));
    }
    if !result_refs.is_array() {
        return Err(bad("result_refs는 배열이어야 합니다."));
    }

    let row: Option<(Uuid, Uuid, Option<Uuid>, Option<Uuid>)> = sqlx::query_as(
        "UPDATE app.agent_handoffs
            SET status = 'completed',
                result_summary = $4,
                result_refs = $5,
                completed_at = now(),
                updated_at = now()
          WHERE id = $1
            AND server_id = $2
            AND target_agent_id = $3
            AND status = 'accepted'
         RETURNING task_id, channel_id, message_id, from_agent_id",
    )
    .bind(handoff_id)
    .bind(server_id)
    .bind(agent.session_id)
    .bind(summary)
    .bind(&result_refs)
    .fetch_optional(&mut **tx)
    .await?;

    let Some((task_id, channel_id, message_id, from_agent_id)) = row else {
        return Err(conflict("수락된 인계만 완료 처리할 수 있습니다."));
    };

    sqlx::query("UPDATE app.agent_sessions SET status = 'online' WHERE id = $1")
        .bind(agent.session_id)
        .execute(&mut **tx)
        .await?;

    // Auto-post completion summary into originating channel/thread attributed to the agent
    let seq: i64 = sqlx::query_scalar(
        "INSERT INTO app.team_channel_seqs (channel_id, last_seq)
         VALUES ($1, 1)
         ON CONFLICT (channel_id)
         DO UPDATE SET last_seq = app.team_channel_seqs.last_seq + 1
         RETURNING last_seq",
    )
    .bind(channel_id)
    .fetch_one(&mut **tx)
    .await?;

    let post_body = format!("[인계 완료 · {}]\n{}", agent.name, summary);
    let completion_msg_id: Uuid = sqlx::query_scalar(
        "INSERT INTO app.team_messages
           (server_id, channel_id, author_id, agent_session_id, body, reply_to, client_id, seq)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id",
    )
    .bind(server_id)
    .bind(channel_id)
    .bind(actor.user_id)
    .bind(agent.session_id)
    .bind(&post_body)
    .bind(message_id)
    .bind(Uuid::new_v4())
    .bind(seq)
    .fetch_one(&mut **tx)
    .await?;

    // Notify requesting agent if handoff came from another agent
    if let Some(req_aid) = from_agent_id {
        enqueue_event(
            tx,
            server_id,
            req_aid,
            "thread_reply",
            json!({
                "handoff_id": handoff_id,
                "task_id": task_id,
                "channel_id": channel_id,
                "message_id": completion_msg_id,
                "from_agent_id": agent.session_id,
                "result_summary": summary,
                "result_refs": result_refs,
                "link": format!("#서버/{server_id}/{channel_id}"),
            }),
        )
        .await?;
    }

    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(actor.user_id)
        .bind("agent.handoff.complete")
        .bind(handoff_id)
        .execute(&mut **tx)
        .await?;

    Ok((
        json!({
            "id": handoff_id,
            "task_id": task_id,
            "status": "completed",
            "result_summary": summary,
            "result_refs": result_refs,
            "completion_message_id": completion_msg_id,
        }),
        channel_id,
        from_agent_id,
    ))
}

pub(super) async fn complete_handoff(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, hid)): Path<(Uuid, Uuid)>,
    Json(x): Json<CompleteHandoffIn>,
) -> Result<Json<Value>, Error> {
    let (mut tx, actor) = auth_agent(&a, &h).await?;
    let (res, channel_id, req_aid) = complete_handoff_inner(
        &mut tx,
        &actor,
        sid,
        hid,
        &x.result_summary,
        x.result_refs.unwrap_or_else(|| json!([])),
    )
    .await?;
    tx.commit().await?;
    let _ = a.updates.send(channel_id);
    if let Some(rid) = req_aid {
        let _ = a.updates.send(rid);
    }
    Ok(Json(res))
}

pub(crate) async fn patch_handoff_inner(
    tx: &mut Tx,
    actor: &Actor,
    server_id: Uuid,
    handoff_id: Uuid,
    action: &str,
    reason: Option<&str>,
) -> Result<Value, Error> {
    let next_status = match action.trim() {
        "reject" => "rejected",
        "cancel" => "cancelled",
        _ => return Err(bad("action은 reject 또는 cancel이어야 합니다.")),
    };
    if let Some(agent) = &actor.agent
        && (agent.server_id != server_id || !agent.has_scope("handoff"))
    {
        return Err(forbidden());
    }
    let note = reason.map(str::trim).filter(|s| !s.is_empty());

    let row: Option<(Uuid, Uuid, Option<Uuid>, String)> = sqlx::query_as(
        "SELECT from_user_id, target_agent_id, from_agent_id, status
         FROM app.agent_handoffs
         WHERE id = $1 AND server_id = $2
         FOR UPDATE",
    )
    .bind(handoff_id)
    .bind(server_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((from_user_id, target_agent_id, from_agent_id, cur_status)) = row else {
        return Err(missing());
    };
    if !matches!(cur_status.as_str(), "pending" | "accepted") {
        return Err(conflict("이미 종료된 인계입니다."));
    }

    if next_status == "rejected" {
        if actor.agent_id() != Some(target_agent_id) {
            return Err(forbidden());
        }
    } else {
        // cancel: requester user, requester agent, or server owner
        let is_owner: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM app.team_server_owners WHERE server_id = $1 AND owner_id = $2)",
        )
        .bind(server_id)
        .bind(actor.user_id)
        .fetch_one(&mut **tx)
        .await?;
        // Grant-style on purpose: a human actor and a human-made handoff both have
        // no agent id, and "None != None" must not count as being the requester.
        let is_requesting_agent = actor.agent_id().is_some() && actor.agent_id() == from_agent_id;
        if actor.user_id != from_user_id && !is_requesting_agent && !is_owner {
            return Err(forbidden());
        }
    }

    sqlx::query(
        "UPDATE app.agent_handoffs
            SET status = $3,
                result_summary = COALESCE($4, result_summary),
                updated_at = now()
          WHERE id = $1 AND server_id = $2",
    )
    .bind(handoff_id)
    .bind(server_id)
    .bind(next_status)
    .bind(note)
    .execute(&mut **tx)
    .await?;

    sqlx::query(
        "UPDATE app.agent_sessions SET status = 'online' WHERE id = $1 AND status = 'busy'",
    )
    .bind(target_agent_id)
    .execute(&mut **tx)
    .await?;

    Ok(json!({
        "id": handoff_id,
        "status": next_status,
        "reason": note,
    }))
}

pub(super) async fn patch_handoff(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, hid)): Path<(Uuid, Uuid)>,
    Json(x): Json<PatchHandoffIn>,
) -> Result<Json<Value>, Error> {
    let (mut tx, actor) = auth_actor(&a, &h).await?;
    let v = patch_handoff_inner(&mut tx, &actor, sid, hid, &x.action, x.reason.as_deref()).await?;
    tx.commit().await?;
    Ok(Json(v))
}
