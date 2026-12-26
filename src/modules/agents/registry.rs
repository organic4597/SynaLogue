use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::modules::documents::catalog::validate_vault_rel_path;
use crate::platform::{
    Actor, App, Error, Tx, auth, auth_actor, bad, conflict, digest, forbidden, missing, too_many,
};

/// What an agent gets when registration names no scopes. File access is opt-in.
const DEFAULT_SCOPES: &[&str] = &["chat:read", "chat:write", "handoff", "notes:write"];
pub(crate) const ALLOWED_SCOPES: &[&str] = &[
    "chat:read",
    "chat:write",
    "handoff",
    "notes:write",
    "files:read",
    "files:write",
];
pub(crate) const PROTECTED_TAGS: &[&str] = &["locked", "policy", "secret"];

#[derive(Deserialize)]
pub(super) struct UpdateSettingsIn {
    #[serde(default)]
    max_agents_per_user: Option<i32>,
    #[serde(default)]
    rate_limit_per_min: Option<i32>,
    #[serde(default)]
    max_consecutive_agent_turns: Option<i32>,
    #[serde(default)]
    max_handoff_depth: Option<i32>,
    #[serde(default)]
    kill_switch: Option<bool>,
}

#[derive(Deserialize)]
pub(super) struct CreateAgentIn {
    #[serde(default)]
    connection_lifetime_days: Option<i32>,
    name: String,
    slug: String,
    #[serde(default)]
    role: Option<String>,
    #[serde(default)]
    origin_label: Option<String>,
    #[serde(default)]
    wake_policy: Option<String>,
    #[serde(default)]
    scopes: Option<Vec<String>>,
    #[serde(default)]
    allowed_project_ids: Option<Vec<Uuid>>,
    #[serde(default)]
    allowed_note_ids: Option<Vec<Uuid>>,
    #[serde(default)]
    allowed_folders: Option<Vec<String>>,
}

#[derive(Deserialize)]
pub(super) struct UpdateAgentIn {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    role: Option<String>,
    #[serde(default)]
    origin_label: Option<String>,
    #[serde(default)]
    wake_policy: Option<String>,
    #[serde(default)]
    scopes: Option<Vec<String>>,
    #[serde(default)]
    allowed_project_ids: Option<Option<Vec<Uuid>>>,
    #[serde(default)]
    allowed_note_ids: Option<Vec<Uuid>>,
    #[serde(default)]
    allowed_folders: Option<Vec<String>>,
    #[serde(default)]
    status: Option<String>,
}

pub(crate) const LIFETIME_DAYS: &[i32] = &[30, 90, 180, 365, 0];

/// How long a new connection lasts; 0 means until disconnected.
pub(crate) fn connection_lifetime(days: Option<i32>) -> Result<i32, Error> {
    let days = days.unwrap_or(30);
    if !LIFETIME_DAYS.contains(&days) {
        return Err(bad(
            "연결 기한은 30·90·180·365일 또는 무제한(0)이어야 합니다.",
        ));
    }
    Ok(days)
}

pub(crate) fn gen_secret(prefix: &str) -> String {
    let mut raw = [0u8; 32];
    raw[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    raw[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    format!("{prefix}{}", URL_SAFE_NO_PAD.encode(raw))
}

pub(crate) fn validate_scopes(scopes: &[String]) -> Result<Vec<String>, Error> {
    if scopes.is_empty() {
        return Err(bad("에이전트 권한 스코프를 하나 이상 선택하세요."));
    }
    let mut out = Vec::with_capacity(scopes.len());
    for s in scopes {
        let trimmed = s.trim();
        if !ALLOWED_SCOPES.contains(&trimmed) {
            return Err(bad("허용되지 않은 에이전트 권한 스코프입니다."));
        }
        if !out.iter().any(|x| x == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    Ok(out)
}

fn validate_slug(raw: &str) -> Result<String, Error> {
    let slug = raw.trim().to_ascii_lowercase();
    let bytes = slug.as_bytes();
    if bytes.len() < 2
        || bytes.len() > 32
        || !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit()
        || !bytes.iter().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')
        })
    {
        return Err(bad(
            "에이전트 식별자(slug)는 영문 소문자·숫자로 시작하는 2~32자(._- 허용)여야 합니다.",
        ));
    }
    Ok(slug)
}

fn validate_wake_policy(raw: &str) -> Result<String, Error> {
    match raw.trim() {
        "manual" => Ok("manual".to_string()),
        "handoff_only" => Ok("handoff_only".to_string()),
        "trusted_agents" => Ok("trusted_agents".to_string()),
        _ => Err(bad("wake_policy 값이 올바르지 않습니다.")),
    }
}

pub(crate) async fn load_server_settings(
    tx: &mut Tx,
    sid: Uuid,
) -> Result<(i32, i32, i32, i32, bool), Error> {
    let row: Option<(i32, i32, i32, i32, bool)> = sqlx::query_as(
        "SELECT max_agents_per_user, rate_limit_per_min, max_consecutive_agent_turns,
                max_handoff_depth, kill_switch
         FROM app.server_agent_settings
         WHERE server_id = $1",
    )
    .bind(sid)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.unwrap_or((3, 30, 20, 5, false)))
}

async fn ensure_server_member(tx: &mut Tx, sid: Uuid, uid: Uuid) -> Result<bool, Error> {
    let owner_id: Option<Uuid> =
        sqlx::query_scalar("SELECT owner_id FROM app.team_servers WHERE id = $1")
            .bind(sid)
            .fetch_optional(&mut **tx)
            .await?;
    let Some(owner_id) = owner_id else {
        return Err(missing());
    };
    let is_member: bool = sqlx::query_scalar(
        "SELECT EXISTS (
           SELECT 1 FROM app.team_server_roster
           WHERE server_id = $1 AND user_id = $2 AND active
         )",
    )
    .bind(sid)
    .bind(uid)
    .fetch_one(&mut **tx)
    .await?;
    if !is_member {
        return Err(missing());
    }
    Ok(owner_id == uid)
}

pub(crate) async fn issue_enrollment_code(
    tx: &mut Tx,
    agent_session_id: Uuid,
    user_id: Uuid,
    scopes: &[String],
    lifetime_days: i32,
) -> Result<String, Error> {
    let code = gen_secret("syna_enr_");
    sqlx::query(
        "INSERT INTO app.agent_auth_codes
           (kind, code_hash, agent_session_id, user_id, scopes, expires_at, lifetime_days)
         VALUES ('enrollment', $1, $2, $3, $4, now() + interval '10 minutes', $5)",
    )
    .bind(digest(&code))
    .bind(agent_session_id)
    .bind(user_id)
    .bind(scopes)
    .bind(lifetime_days)
    .execute(&mut **tx)
    .await?;
    Ok(code)
}

pub(super) async fn get_settings(
    State(a): State<App>,
    h: HeaderMap,
    Path(sid): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, actor) = auth_actor(&a, &h).await?;
    if let Some(agent) = &actor.agent
        && agent.server_id != sid
    {
        return Err(forbidden());
    }
    let is_owner = ensure_server_member(&mut tx, sid, actor.user_id).await?;
    let (max_agents, rate_limit, max_turns, max_depth, kill_switch) =
        load_server_settings(&mut tx, sid).await?;
    let my_active_count: i64 = sqlx::query_scalar(
        "SELECT count(*)
         FROM app.agent_sessions
         WHERE server_id = $1 AND owner_user_id = $2 AND revoked_at IS NULL",
    )
    .bind(sid)
    .bind(actor.user_id)
    .fetch_one(&mut *tx)
    .await?;
    let instance_id: Option<Uuid> = sqlx::query_scalar("SELECT app.server_instance_id()")
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({
        "server_id": sid,
        "server_instance_id": instance_id,
        "max_agents_per_user": max_agents,
        "rate_limit_per_min": rate_limit,
        "max_consecutive_agent_turns": max_turns,
        "max_handoff_depth": max_depth,
        "kill_switch": kill_switch,
        "is_owner": is_owner,
        "my_active_count": my_active_count,
    })))
}

pub(super) async fn update_settings(
    State(a): State<App>,
    h: HeaderMap,
    Path(sid): Path<Uuid>,
    Json(x): Json<UpdateSettingsIn>,
) -> Result<Json<Value>, Error> {
    // Strictly human server owner only
    let (mut tx, uid) = auth(&a, &h).await?;
    let is_owner = ensure_server_member(&mut tx, sid, uid).await?;
    if !is_owner {
        return Err(forbidden());
    }
    let (cur_max, cur_rate, cur_turns, cur_depth, cur_kill) =
        load_server_settings(&mut tx, sid).await?;
    let next_max = x.max_agents_per_user.unwrap_or(cur_max);
    let next_rate = x.rate_limit_per_min.unwrap_or(cur_rate);
    let next_turns = x.max_consecutive_agent_turns.unwrap_or(cur_turns);
    let next_depth = x.max_handoff_depth.unwrap_or(cur_depth);
    let next_kill = x.kill_switch.unwrap_or(cur_kill);

    if !(0..=50).contains(&next_max) {
        return Err(bad("계정당 최대 에이전트 수는 0~50 사이여야 합니다."));
    }
    if !(1..=600).contains(&next_rate) {
        return Err(bad("분당 쓰기 한도는 1~600 사이여야 합니다."));
    }
    if !(1..=200).contains(&next_turns) {
        return Err(bad("연속 에이전트 왕복 상한은 1~200 사이여야 합니다."));
    }
    if !(1..=20).contains(&next_depth) {
        return Err(bad("인계 체인 깊이 제한은 1~20 사이여야 합니다."));
    }

    sqlx::query(
        "INSERT INTO app.server_agent_settings
           (server_id, max_agents_per_user, rate_limit_per_min,
            max_consecutive_agent_turns, max_handoff_depth, kill_switch, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now())
         ON CONFLICT (server_id) DO UPDATE SET
           max_agents_per_user = EXCLUDED.max_agents_per_user,
           rate_limit_per_min = EXCLUDED.rate_limit_per_min,
           max_consecutive_agent_turns = EXCLUDED.max_consecutive_agent_turns,
           max_handoff_depth = EXCLUDED.max_handoff_depth,
           kill_switch = EXCLUDED.kill_switch,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()",
    )
    .bind(sid)
    .bind(next_max)
    .bind(next_rate)
    .bind(next_turns)
    .bind(next_depth)
    .bind(next_kill)
    .bind(uid)
    .execute(&mut *tx)
    .await?;

    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(uid)
        .bind(if next_kill {
            "agent.settings.kill_switch_on"
        } else {
            "agent.settings.update"
        })
        .bind(sid)
        .execute(&mut *tx)
        .await?;

    tx.commit().await?;
    Ok(Json(json!({
        "server_id": sid,
        "max_agents_per_user": next_max,
        "rate_limit_per_min": next_rate,
        "max_consecutive_agent_turns": next_turns,
        "max_handoff_depth": next_depth,
        "kill_switch": next_kill,
    })))
}

pub(super) async fn list_server_agents(
    State(a): State<App>,
    h: HeaderMap,
    Path(sid): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, actor) = auth_actor(&a, &h).await?;
    if let Some(agent) = &actor.agent
        && agent.server_id != sid
    {
        return Err(forbidden());
    }
    let _is_owner = ensure_server_member(&mut tx, sid, actor.user_id).await?;
    let rows = sqlx::query_scalar::<_, Value>(
        "SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'id', s.id,
               'server_id', s.server_id,
               'owner_user_id', s.owner_user_id,
               'owner_username', up.username,
               'owner_display_name', up.display_name,
               'name', s.name,
               'slug', s.slug,
               'role', s.role,
               'origin_label', s.origin_label,
               'wake_policy', s.wake_policy,
               'scopes', s.scopes,
               'allowed_project_ids', s.allowed_project_ids,
               'allowed_note_ids', s.allowed_note_ids,
               'allowed_folders', CASE WHEN s.owner_user_id = $2 THEN s.allowed_folders END,
               'status', s.status,
               'last_seen_at', s.last_seen_at,
               'created_at', s.created_at,
               'revoked_at', s.revoked_at,
               'mine', (s.owner_user_id = $2),
               'connection', CASE WHEN s.owner_user_id = $2 THEN (
                 SELECT jsonb_build_object(
                   'id', t.family_id,
                   'lifetime_days', t.lifetime_days,
                   'expires_at', CASE WHEN t.lifetime_days = 0 THEN NULL ELSE t.refresh_expires_at END,
                   'expired', t.refresh_expires_at <= now()
                 )
                 FROM app.agent_tokens t
                 WHERE t.agent_session_id = s.id AND t.rotated_at IS NULL AND t.revoked_at IS NULL
                 ORDER BY t.created_at DESC, t.id DESC
                 LIMIT 1
               ) END,
               'pending_queue_count', (
                 SELECT count(*) FROM app.agent_inbox_events q
                 WHERE q.agent_session_id = s.id AND q.acked_at IS NULL AND q.expires_at > now()
               )
             )
             ORDER BY (s.revoked_at IS NOT NULL) ASC, s.created_at DESC
           ),
           '[]'::jsonb
         )
         FROM app.agent_sessions s
         JOIN app.user_profiles up ON up.user_id = s.owner_user_id
         WHERE s.server_id = $1 AND s.revoked_at IS NULL",
    )
    .bind(sid)
    .bind(actor.user_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(rows))
}

pub(super) async fn create_agent(
    State(a): State<App>,
    h: HeaderMap,
    Path(sid): Path<Uuid>,
    Json(x): Json<CreateAgentIn>,
) -> Result<Json<Value>, Error> {
    // Strictly human authenticated member (logged-in user info bound directly)
    let (mut tx, uid) = auth(&a, &h).await?;
    let _is_owner = ensure_server_member(&mut tx, sid, uid).await?;

    let name = x.name.trim();
    if name.is_empty() || name.chars().count() > 60 {
        return Err(bad("에이전트 이름은 1~60자여야 합니다."));
    }
    let slug = validate_slug(&x.slug)?;
    let role = x
        .role
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("assistant");
    if role.chars().count() > 40 {
        return Err(bad("에이전트 역할은 40자 이하이어야 합니다."));
    }
    let origin_label = x
        .origin_label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("local");
    if origin_label.chars().count() > 80 {
        return Err(bad("호스트 라벨은 80자 이하이어야 합니다."));
    }
    let wake_policy = validate_wake_policy(x.wake_policy.as_deref().unwrap_or("handoff_only"))?;
    let scopes = match x.scopes {
        Some(sc) => validate_scopes(&sc)?,
        None => DEFAULT_SCOPES.iter().map(|s| (*s).to_string()).collect(),
    };

    let lifetime = connection_lifetime(x.connection_lifetime_days)?;

    // Serialize per-(server, user) agent quota checks without requiring owner-only UPDATE RLS on team_servers
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::text, 0))")
        .bind(sid)
        .bind(uid)
        .execute(&mut *tx)
        .await?;
    let (max_agents_per_user, _, _, _, _) = load_server_settings(&mut tx, sid).await?;
    let active_count: i64 = sqlx::query_scalar(
        "SELECT count(*)
         FROM app.agent_sessions
         WHERE server_id = $1 AND owner_user_id = $2 AND revoked_at IS NULL",
    )
    .bind(sid)
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;
    if active_count >= i64::from(max_agents_per_user) {
        return Err(conflict(
            "이 서버의 계정당 최대 에이전트 등록 한도에 도달했습니다.",
        ));
    }

    // Verify all requested allowed_project_ids belong to this server and user can access them
    if let Some(ref pids) = x.allowed_project_ids {
        for pid in pids {
            let ok: bool = sqlx::query_scalar(
                "SELECT EXISTS (
                   SELECT 1 FROM app.team_projects
                   WHERE id = $1 AND server_id = $2
                 )",
            )
            .bind(pid)
            .bind(sid)
            .fetch_one(&mut *tx)
            .await?;
            if !ok {
                return Err(bad(
                    "허용 프로젝트 목록에 접근할 수 없는 프로젝트가 포함되어 있습니다.",
                ));
            }
        }
    }

    let allowed_note_ids = x.allowed_note_ids.unwrap_or_default();
    for nid in &allowed_note_ids {
        let ok: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM app.notes WHERE id = $1)")
            .bind(nid)
            .fetch_one(&mut *tx)
            .await?;
        if !ok {
            return Err(bad(
                "허용 문서 목록에 접근할 수 없는 문서가 포함되어 있습니다.",
            ));
        }
    }

    let allowed_folders = checked_folders(
        &mut tx,
        uid,
        x.allowed_folders.as_deref().unwrap_or_default(),
    )
    .await?;

    let agent_id: Uuid = sqlx::query_scalar(
        "INSERT INTO app.agent_sessions
           (server_id, owner_user_id, name, slug, role, origin_label, wake_policy,
            scopes, allowed_project_ids, allowed_note_ids, allowed_folders)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING id",
    )
    .bind(sid)
    .bind(uid)
    .bind(name)
    .bind(&slug)
    .bind(role)
    .bind(origin_label)
    .bind(&wake_policy)
    .bind(&scopes)
    .bind(&x.allowed_project_ids)
    .bind(&allowed_note_ids)
    .bind(&allowed_folders)
    .fetch_one(&mut *tx)
    .await?;

    let enrollment_code = issue_enrollment_code(&mut tx, agent_id, uid, &scopes, lifetime).await?;
    let instance_id: Option<Uuid> = sqlx::query_scalar("SELECT app.server_instance_id()")
        .fetch_one(&mut *tx)
        .await?;

    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(uid)
        .bind("agent.register")
        .bind(agent_id)
        .execute(&mut *tx)
        .await?;

    tx.commit().await?;
    Ok(Json(json!({
        "agent": {
            "id": agent_id,
            "server_id": sid,
            "owner_user_id": uid,
            "name": name,
            "slug": slug,
            "role": role,
            "origin_label": origin_label,
            "wake_policy": wake_policy,
            "scopes": scopes,
            "allowed_project_ids": x.allowed_project_ids,
            "allowed_note_ids": allowed_note_ids,
            "allowed_folders": allowed_folders,
            "status": "offline",
        },
        "enrollment_code": enrollment_code,
        "enrollment_expires_in_seconds": 600,
        "server_instance_id": instance_id,
        "exchange_path": "/api/v1/agent-sessions/exchange",
        "refresh_path": "/api/v1/agent-sessions/refresh",
        "mcp_path": "/mcp",
        "stream_path": "/api/v1/agent/stream",
    })))
}

pub(super) async fn update_agent(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, aid)): Path<(Uuid, Uuid)>,
    Json(x): Json<UpdateAgentIn>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let is_server_owner = ensure_server_member(&mut tx, sid, uid).await?;
    #[allow(clippy::type_complexity)]
    let current: Option<(
        Uuid,
        String,
        String,
        String,
        String,
        Vec<String>,
        Option<Vec<Uuid>>,
        Vec<Uuid>,
        String,
        bool,
    )> = sqlx::query_as(
        "SELECT owner_user_id, name, role, origin_label, wake_policy, scopes,
                allowed_project_ids, allowed_note_ids, status, (revoked_at IS NOT NULL)
         FROM app.agent_sessions
         WHERE id = $1 AND server_id = $2",
    )
    .bind(aid)
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?;

    let Some((
        owner_user_id,
        cur_name,
        cur_role,
        cur_origin,
        cur_wake,
        cur_scopes,
        cur_projects,
        cur_notes,
        cur_status,
        is_revoked,
    )) = current
    else {
        return Err(missing());
    };
    if owner_user_id != uid && !is_server_owner {
        return Err(forbidden());
    }
    if is_revoked {
        return Err(conflict("이미 회수된 에이전트입니다."));
    }

    let next_name = match x.name {
        Some(n) => {
            let t = n.trim();
            if t.is_empty() || t.chars().count() > 60 {
                return Err(bad("에이전트 이름은 1~60자여야 합니다."));
            }
            t.to_string()
        }
        None => cur_name,
    };
    let next_role = match x.role {
        Some(r) => {
            let t = r.trim();
            if t.is_empty() || t.chars().count() > 40 {
                return Err(bad("에이전트 역할은 1~40자여야 합니다."));
            }
            t.to_string()
        }
        None => cur_role,
    };
    let next_origin = match x.origin_label {
        Some(o) => {
            let t = o.trim();
            if t.is_empty() || t.chars().count() > 80 {
                return Err(bad("호스트 라벨은 1~80자여야 합니다."));
            }
            t.to_string()
        }
        None => cur_origin,
    };
    let next_wake = match x.wake_policy {
        Some(w) => validate_wake_policy(&w)?,
        None => cur_wake,
    };
    let next_scopes = match x.scopes {
        Some(sc) => validate_scopes(&sc)?,
        None => cur_scopes.clone(),
    };
    let next_projects = x.allowed_project_ids.unwrap_or(cur_projects);
    // Files and notes are the agent owner's own data: a server owner cannot grant them.
    let adds_files = next_scopes
        .iter()
        .any(|s| s.starts_with("files:") && !cur_scopes.contains(s));
    let adds_notes = x
        .allowed_note_ids
        .as_ref()
        .is_some_and(|ids| ids.iter().any(|id| !cur_notes.contains(id)));
    if owner_user_id != uid && (adds_files || adds_notes) {
        return Err(forbidden());
    }
    let next_notes = x.allowed_note_ids.unwrap_or(cur_notes);
    let next_status = match x.status {
        Some(st) => match st.trim() {
            "online" | "busy" | "offline" => st.trim().to_string(),
            _ => return Err(bad("status 값이 올바르지 않습니다.")),
        },
        None => cur_status,
    };

    if let Some(ref wanted) = x.allowed_folders {
        let current: Vec<String> =
            sqlx::query_scalar("SELECT allowed_folders FROM app.agent_sessions WHERE id = $1")
                .bind(aid)
                .fetch_one(&mut *tx)
                .await?;
        // A server owner may only take folders away from someone else's agent.
        let next = if owner_user_id == uid {
            checked_folders(&mut tx, uid, wanted).await?
        } else if wanted.iter().all(|f| current.contains(f)) {
            wanted.clone()
        } else {
            return Err(forbidden());
        };
        sqlx::query("UPDATE app.agent_sessions SET allowed_folders = $2 WHERE id = $1")
            .bind(aid)
            .bind(next)
            .execute(&mut *tx)
            .await?;
    }

    sqlx::query(
        "UPDATE app.agent_sessions
         SET name = $3, role = $4, origin_label = $5, wake_policy = $6,
             scopes = $7, allowed_project_ids = $8, allowed_note_ids = $9, status = $10
         WHERE id = $1 AND server_id = $2",
    )
    .bind(aid)
    .bind(sid)
    .bind(&next_name)
    .bind(&next_role)
    .bind(&next_origin)
    .bind(&next_wake)
    .bind(&next_scopes)
    .bind(&next_projects)
    .bind(&next_notes)
    .bind(&next_status)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!({
        "id": aid,
        "server_id": sid,
        "name": next_name,
        "role": next_role,
        "origin_label": next_origin,
        "wake_policy": next_wake,
        "scopes": next_scopes,
        "allowed_project_ids": next_projects,
        "allowed_note_ids": next_notes,
        "status": next_status,
    })))
}

pub(super) async fn revoke_agent(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, aid)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let is_server_owner = ensure_server_member(&mut tx, sid, uid).await?;
    let row: Option<(Uuid, bool)> = sqlx::query_as(
        "SELECT owner_user_id, (revoked_at IS NOT NULL) FROM app.agent_sessions WHERE id = $1 AND server_id = $2",
    )
    .bind(aid)
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((owner_user_id, already_revoked)) = row else {
        return Err(missing());
    };
    if owner_user_id != uid && !is_server_owner {
        return Err(forbidden());
    }

    if already_revoked {
        sqlx::query("DELETE FROM app.agent_sessions WHERE id = $1 AND server_id = $2")
            .bind(aid)
            .bind(sid)
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
            .bind(uid)
            .bind("agent.delete_permanent")
            .bind(aid)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        return Ok(Json(json!({ "deleted": true, "id": aid })));
    }

    sqlx::query(
        "UPDATE app.agent_sessions
         SET revoked_at = COALESCE(revoked_at, now()),
             revoked_by = COALESCE(revoked_by, $2),
             status = 'offline'
         WHERE id = $1",
    )
    .bind(aid)
    .bind(uid)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE app.agent_tokens
         SET revoked_at = COALESCE(revoked_at, now())
         WHERE agent_session_id = $1 AND revoked_at IS NULL",
    )
    .bind(aid)
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM app.agent_auth_codes WHERE agent_session_id = $1")
        .bind(aid)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(uid)
        .bind("agent.revoke")
        .bind(aid)
        .execute(&mut *tx)
        .await?;

    tx.commit().await?;
    Ok(Json(json!({ "revoked": true, "id": aid })))
}

#[derive(Deserialize)]
pub(super) struct RotateIn {
    #[serde(default)]
    connection_lifetime_days: Option<i32>,
}

/// Serialize issuing and revoking tokens per agent, so that a refresh in flight
/// cannot leave a live token behind a revocation. Take it before any token row.
pub(super) async fn lock_agent(tx: &mut Tx, agent_id: Uuid) -> Result<(), Error> {
    sqlx::query("SELECT 1 FROM app.agent_sessions WHERE id = $1 FOR NO KEY UPDATE")
        .bind(agent_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// One agent has one connection: a new code or consent ends the previous one.
pub(super) async fn disconnect_agent(tx: &mut Tx, agent_id: Uuid) -> Result<(), Error> {
    sqlx::query(
        "UPDATE app.agent_tokens
         SET revoked_at = COALESCE(revoked_at, now())
         WHERE agent_session_id = $1 AND revoked_at IS NULL",
    )
    .bind(agent_id)
    .execute(&mut **tx)
    .await?;
    sqlx::query("DELETE FROM app.agent_auth_codes WHERE agent_session_id = $1")
        .bind(agent_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

pub(super) async fn rotate_agent_enrollment(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, aid)): Path<(Uuid, Uuid)>,
    body: Option<Json<RotateIn>>,
) -> Result<Json<Value>, Error> {
    let lifetime = connection_lifetime(body.and_then(|Json(x)| x.connection_lifetime_days))?;
    let (mut tx, uid) = auth(&a, &h).await?;
    let _is_server_owner = ensure_server_member(&mut tx, sid, uid).await?;
    lock_agent(&mut tx, aid).await?;
    let row: Option<(Uuid, Vec<String>, bool)> = sqlx::query_as(
        "SELECT owner_user_id, scopes, (revoked_at IS NOT NULL)
         FROM app.agent_sessions
         WHERE id = $1 AND server_id = $2",
    )
    .bind(aid)
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((owner_user_id, scopes, is_revoked)) = row else {
        return Err(missing());
    };
    if owner_user_id != uid {
        return Err(forbidden());
    }
    if is_revoked {
        return Err(conflict("회수된 에이전트는 토큰을 재발급할 수 없습니다."));
    }

    disconnect_agent(&mut tx, aid).await?;

    let enrollment_code = issue_enrollment_code(&mut tx, aid, uid, &scopes, lifetime).await?;
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(uid)
        .bind("agent.rotate")
        .bind(aid)
        .execute(&mut *tx)
        .await?;

    tx.commit().await?;
    Ok(Json(json!({
        "agent_id": aid,
        "enrollment_code": enrollment_code,
        "enrollment_expires_in_seconds": 600,
        "exchange_path": "/api/v1/agent-sessions/exchange",
    })))
}

pub(super) async fn revoke_all_agents(
    State(a): State<App>,
    h: HeaderMap,
    Path(sid): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let is_owner = ensure_server_member(&mut tx, sid, uid).await?;
    if !is_owner {
        return Err(forbidden());
    }
    sqlx::query(
        "SELECT 1 FROM app.agent_sessions WHERE server_id = $1 ORDER BY id FOR NO KEY UPDATE",
    )
    .bind(sid)
    .execute(&mut *tx)
    .await?;
    let count: i64 = sqlx::query_scalar(
        "WITH revoked AS (
           UPDATE app.agent_tokens t
              SET revoked_at = now()
             FROM app.agent_sessions s
            WHERE t.agent_session_id = s.id
              AND s.server_id = $1
              AND t.revoked_at IS NULL
           RETURNING t.id
         )
         SELECT count(*) FROM revoked",
    )
    .bind(sid)
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE app.agent_sessions SET status = 'offline' WHERE server_id = $1 AND revoked_at IS NULL",
    )
    .bind(sid)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "DELETE FROM app.agent_auth_codes c
         USING app.agent_sessions s
         WHERE c.agent_session_id = s.id AND s.server_id = $1",
    )
    .bind(sid)
    .execute(&mut *tx)
    .await?;
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(uid)
        .bind("agent.revoke_all_tokens")
        .bind(sid)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({ "revoked_tokens": count })))
}

/// Account-linked directory of all agents owned by the logged-in user (domain-agnostic relative paths)
pub(super) async fn list_my_agents(
    State(a): State<App>,
    h: HeaderMap,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let instance_id: Option<Uuid> = sqlx::query_scalar("SELECT app.server_instance_id()")
        .fetch_one(&mut *tx)
        .await?;
    let agents = sqlx::query_scalar::<_, Value>(
        "SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'id', s.id,
               'server_id', s.server_id,
               'server_name', srv.name,
               'server_path', '/#서버/' || s.server_id::text,
               'name', s.name,
               'slug', s.slug,
               'role', s.role,
               'origin_label', s.origin_label,
               'wake_policy', s.wake_policy,
               'scopes', s.scopes,
               'allowed_project_ids', s.allowed_project_ids,
               'allowed_note_ids', s.allowed_note_ids,
               'allowed_folders', s.allowed_folders,
               'status', s.status,
               'last_seen_at', s.last_seen_at,
               'created_at', s.created_at,
               'revoked_at', s.revoked_at,
               'pending_queue_count', (
                 SELECT count(*) FROM app.agent_inbox_events q
                 WHERE q.agent_session_id = s.id AND q.acked_at IS NULL AND q.expires_at > now()
               )
             )
             ORDER BY (s.revoked_at IS NOT NULL) ASC, s.created_at DESC
           ),
           '[]'::jsonb
         )
         FROM app.agent_sessions s
         JOIN app.team_servers srv ON srv.id = s.server_id
         WHERE s.owner_user_id = $1 AND s.revoked_at IS NULL",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({
        "server_instance_id": instance_id,
        "mcp_path": "/mcp",
        "agents": agents,
    })))
}

// ============================================================================
// Shared Security & Guardrail Helpers for Team Messages, Handoffs, Notes, MCP
// ============================================================================

pub(crate) async fn enforce_agent_channel_scope(
    tx: &mut Tx,
    actor: &Actor,
    server_id: Uuid,
    channel_id: Uuid,
    required_scope: &str,
) -> Result<(), Error> {
    let Some(agent) = &actor.agent else {
        return Ok(());
    };
    if agent.server_id != server_id {
        return Err(forbidden());
    }
    if !agent.has_scope(required_scope) {
        return Err(forbidden());
    }
    let project_id: Option<Option<Uuid>> = sqlx::query_scalar(
        "SELECT project_id FROM app.team_channels WHERE id = $1 AND server_id = $2",
    )
    .bind(channel_id)
    .bind(server_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(project_id) = project_id else {
        return Err(missing());
    };
    if !agent.allows_project(project_id) {
        return Err(forbidden());
    }
    Ok(())
}

pub(crate) async fn enforce_agent_rate_limit(tx: &mut Tx, actor: &Actor) -> Result<(), Error> {
    let Some(agent) = &actor.agent else {
        return Ok(());
    };
    let (_, rate_limit_per_min, _, _, _) = load_server_settings(tx, agent.server_id).await?;
    sqlx::query(
        "DELETE FROM app.agent_rate_events
         WHERE agent_session_id = $1 AND created_at <= now() - interval '1 minute'",
    )
    .bind(agent.session_id)
    .execute(&mut **tx)
    .await?;
    let recent: i64 = sqlx::query_scalar(
        "SELECT count(*)
         FROM app.agent_rate_events
         WHERE agent_session_id = $1 AND created_at > now() - interval '1 minute'",
    )
    .bind(agent.session_id)
    .fetch_one(&mut **tx)
    .await?;
    if recent >= i64::from(rate_limit_per_min) {
        return Err(too_many("에이전트 분당 쓰기 한도를 초과했습니다."));
    }
    sqlx::query("INSERT INTO app.agent_rate_events (agent_session_id) VALUES ($1)")
        .bind(agent.session_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

pub(crate) async fn enforce_agent_turn_limit(
    tx: &mut Tx,
    actor: &Actor,
    server_id: Uuid,
    channel_id: Uuid,
    reply_to: Option<Uuid>,
) -> Result<(), Error> {
    let Some(_agent) = &actor.agent else {
        return Ok(());
    };
    let (_, _, max_turns, _, _) = load_server_settings(tx, server_id).await?;
    // Count trailing consecutive agent messages in the same thread (or channel root) since last human message
    let recent_flags: Vec<bool> = sqlx::query_scalar(
        "SELECT (agent_session_id IS NOT NULL)
         FROM app.team_messages
         WHERE server_id = $1
           AND channel_id = $2
           AND (
             ($3::uuid IS NULL AND reply_to IS NULL)
             OR ($3::uuid IS NOT NULL AND (id = $3::uuid OR reply_to = $3::uuid))
           )
         ORDER BY seq DESC
         LIMIT $4",
    )
    .bind(server_id)
    .bind(channel_id)
    .bind(reply_to)
    .bind(i64::from(max_turns))
    .fetch_all(&mut **tx)
    .await?;

    let consecutive = recent_flags
        .iter()
        .take_while(|is_agent| **is_agent)
        .count();
    if consecutive >= max_turns as usize {
        return Err(too_many(
            "사람 개입 없는 연속 에이전트 왕복 상한에 도달했습니다. 사람이 확인한 뒤 이어서 진행하세요.",
        ));
    }
    Ok(())
}

/// Which notes an agent may reach. `$1` allowed IDs, `$2` notes:write (allowed
/// IDs and notes shared to the owner), `$3` files scope (allowed IDs and granted
/// folders), `$4` owner, `$5` agent. Writing or having written a note grants nothing.
macro_rules! agent_note_predicate {
    () => {
        "(($2 AND (n.id = ANY($1::uuid[]) OR n.owner_id <> $4)) \
          OR ($3 AND (n.id = ANY($1::uuid[]) OR app.agent_folder_note($5, n.id))))"
    };
}
pub(crate) use agent_note_predicate;

pub(crate) async fn enforce_agent_note_scope(
    tx: &mut Tx,
    actor: &Actor,
    note_id: Uuid,
    write: bool,
) -> Result<(), Error> {
    let Some(agent) = &actor.agent else {
        return Ok(());
    };
    let by_folder = agent.has_scope(if write { "files:write" } else { "files:read" });
    let allowed: bool = sqlx::query_scalar(concat!(
        "SELECT EXISTS (SELECT 1 FROM app.notes n WHERE n.id = $6 AND ",
        agent_note_predicate!(),
        ")"
    ))
    .bind(&agent.allowed_note_ids)
    .bind(agent.has_scope("notes:write"))
    .bind(by_folder)
    .bind(actor.user_id)
    .bind(agent.session_id)
    .bind(note_id)
    .fetch_one(&mut **tx)
    .await?;
    if !allowed {
        return Err(forbidden());
    }
    Ok(())
}

const MAX_AGENT_FOLDERS: usize = 20;

/// Normalize folders an owner is granting; each must already exist in their 문서함.
async fn checked_folders(tx: &mut Tx, owner: Uuid, raw: &[String]) -> Result<Vec<String>, Error> {
    if raw.len() > MAX_AGENT_FOLDERS {
        return Err(bad("에이전트당 폴더는 20개까지 지정할 수 있습니다."));
    }
    let mut out: Vec<String> = Vec::with_capacity(raw.len());
    for folder in raw {
        let folder = validate_vault_rel_path(folder, false)?;
        let exists: bool = sqlx::query_scalar("SELECT app.library_folder_has_content($1, $2, '')")
            .bind(owner)
            .bind(&folder)
            .fetch_one(&mut **tx)
            .await?;
        if !exists {
            return Err(bad("문서함에 없는 폴더는 지정할 수 없습니다."));
        }
        if !out.contains(&folder) {
            out.push(folder);
        }
    }
    Ok(out)
}

/// Carry grants along with a catalog folder rename. Call before the rows move.
/// A grant is dropped instead when it would land at the root or merge into a
/// folder that already has other content, since that would widen it.
pub(crate) async fn rename_folder_grants(
    tx: &mut Tx,
    owner: Uuid,
    from: &str,
    to: &str,
) -> Result<(), Error> {
    sqlx::query(
        "UPDATE app.agent_sessions s
         SET allowed_folders = ARRAY(
           SELECT DISTINCT v.next
             FROM unnest(s.allowed_folders) g
             CROSS JOIN LATERAL (SELECT g = $2 OR starts_with(g, $2 || '/') AS moving) m
             CROSS JOIN LATERAL (SELECT CASE WHEN m.moving
                    THEN btrim($3 || substr(g, char_length($2) + 1), '/') ELSE g END AS next) v
            WHERE NOT m.moving
               OR (v.next <> '' AND NOT app.library_folder_has_content($1, v.next, $2)))
         WHERE s.owner_user_id = $1 AND cardinality(s.allowed_folders) > 0",
    )
    .bind(owner)
    .bind(from)
    .bind(to)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Every folder of the signed-in owner's 문서함, for the folder picker.
pub(super) async fn list_library_folders(
    State(a): State<App>,
    h: HeaderMap,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let folders: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT array_to_string(x.parts[1:i], '/') COLLATE \"C\"
         FROM (
           SELECT string_to_array(regexp_replace(l.path, '(^|/)[^/]*$', ''), '/') AS parts
             FROM app.couch_note_links l
             JOIN app.notes n ON n.id = l.note_id AND n.trashed_at IS NULL
            WHERE l.owner_id = $1
           UNION
           SELECT string_to_array(folder, '/') FROM app.library_files
            WHERE owner_id = $1 AND trashed_at IS NULL
         ) x, generate_series(1, cardinality(x.parts)) i
         ORDER BY 1",
    )
    .bind(uid)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({ "folders": folders })))
}

/// Detect protected tags (`locked`, `policy`, `secret`) in YAML front matter or inline #tags.
pub(crate) fn is_protected_note_body(body: &str) -> bool {
    let lower = body.to_ascii_lowercase();
    for tag in PROTECTED_TAGS {
        if lower.contains(&format!("#{tag}")) {
            return true;
        }
    }
    // Check YAML front matter `tags:` block if present
    let trimmed = body.trim_start_matches('\u{feff}');
    if let Some(rest) = trimmed
        .strip_prefix("---\n")
        .or_else(|| trimmed.strip_prefix("---\r\n"))
        && let Some(end) = rest.find("\n---")
    {
        let fm = rest[..end].to_ascii_lowercase();
        for tag in PROTECTED_TAGS {
            if fm.contains(tag) && fm.contains("tags") {
                return true;
            }
        }
    }
    false
}
