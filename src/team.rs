use crate::platform::{App, Error, auth, bad, conflict, forbidden, missing};
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use sqlx::{Postgres, Transaction};
use std::collections::HashSet;
use uuid::Uuid;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/servers", get(list_servers).post(create_server))
        .route("/servers/join", post(join_server))
        .route("/servers/{sid}", get(get_server))
        .route("/servers/{sid}/invites", post(create_invite))
        .route("/servers/{sid}/projects", post(create_project))
        .route("/servers/{sid}/projects/{pid}", patch(update_project))
        .route("/servers/{sid}/channels", post(create_channel))
        .route(
            "/servers/{sid}/channels/{cid}/messages",
            get(list_messages).post(create_message),
        )
        .route("/servers/{sid}/channels/{cid}/read", post(mark_read))
        .route("/servers/{sid}/tasks", post(create_task))
        .route("/servers/{sid}/tasks/{tid}", patch(update_task))
}

#[derive(Deserialize)]
struct CreateServerIn {
    name: String,
}

#[derive(Deserialize)]
struct JoinServerIn {
    code: String,
}

#[derive(Deserialize)]
struct CreateProjectIn {
    name: String,
    visibility: String,
    quota: i64,
}

#[derive(Deserialize)]
struct UpdateProjectIn {
    #[serde(default)]
    member_ids: Option<Vec<String>>,
    #[serde(default)]
    archived: Option<bool>,
}

#[derive(Deserialize)]
struct CreateChannelIn {
    name: String,
    #[serde(default)]
    project_id: Option<String>,
}

#[derive(Deserialize)]
struct MessagesQuery {
    #[serde(default)]
    q: Option<String>,
}

#[derive(Deserialize)]
struct CreateMessageIn {
    body: String,
    #[serde(default)]
    reply_to: Option<String>,
    client_id: String,
}

#[derive(Deserialize)]
struct MarkReadIn {
    seq: i64,
}

#[derive(Deserialize)]
struct CreateTaskIn {
    title: String,
    channel_id: String,
    message_id: String,
    #[serde(default)]
    assignee_id: Option<String>,
    #[serde(default)]
    due: Option<String>,
    #[serde(default)]
    decision: bool,
}

#[derive(Deserialize)]
struct UpdateTaskIn {
    status: String,
}

fn parse_uuid(raw: &str, msg: &'static str) -> Result<Uuid, Error> {
    Uuid::parse_str(raw.trim()).map_err(|_| bad(msg))
}

fn parse_opt_uuid(raw: Option<String>, msg: &'static str) -> Result<Option<Uuid>, Error> {
    match raw {
        None => Ok(None),
        Some(s) if s.trim().is_empty() => Ok(None),
        Some(s) => Ok(Some(parse_uuid(&s, msg)?)),
    }
}

fn parse_due(raw: Option<String>) -> Result<Option<String>, Error> {
    let Some(s) = raw else { return Ok(None) };
    let s = s.trim();
    if s.is_empty() {
        return Ok(None);
    }
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return Err(bad("마감일은 YYYY-MM-DD 형식이어야 합니다."));
    }
    let y: i32 = s[0..4]
        .parse()
        .map_err(|_| bad("마감일은 YYYY-MM-DD 형식이어야 합니다."))?;
    let m: u32 = s[5..7]
        .parse()
        .map_err(|_| bad("마감일은 YYYY-MM-DD 형식이어야 합니다."))?;
    let d: u32 = s[8..10]
        .parse()
        .map_err(|_| bad("마감일은 YYYY-MM-DD 형식이어야 합니다."))?;
    if !(1..=9999).contains(&y) || !(1..=12).contains(&m) {
        return Err(bad("유효하지 않은 마감일입니다."));
    }
    let leap = (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0);
    let max_d = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if leap {
                29
            } else {
                28
            }
        }
        _ => 0,
    };
    if d < 1 || d > max_d {
        return Err(bad("유효하지 않은 마감일입니다."));
    }
    Ok(Some(s.to_string()))
}

fn escape_like(q: &str) -> String {
    let mut out = String::with_capacity(q.len() + 2);
    out.push('%');
    for ch in q.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('%');
    out
}

async fn audit(
    tx: &mut Transaction<'static, Postgres>,
    uid: Uuid,
    action: &str,
    target: Uuid,
) -> Result<(), Error> {
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(uid)
        .bind(action)
        .bind(target)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn require_owner(
    tx: &mut Transaction<'static, Postgres>,
    sid: Uuid,
    uid: Uuid,
) -> Result<(), Error> {
    let owner_id: Option<Uuid> =
        sqlx::query_scalar("SELECT owner_id FROM app.team_servers WHERE id = $1")
            .bind(sid)
            .fetch_optional(&mut **tx)
            .await?;
    match owner_id {
        None => Err(missing()),
        Some(oid) if oid != uid => Err(forbidden()),
        Some(_) => Ok(()),
    }
}

async fn fetch_project_json(
    tx: &mut Transaction<'static, Postgres>,
    sid: Uuid,
    pid: Uuid,
) -> Result<Value, Error> {
    sqlx::query_scalar::<_, Value>(
        "SELECT jsonb_build_object(
           'id', p.id,
           'name', p.name,
           'visibility', p.visibility,
           'quota', p.quota_bytes,
           'member_ids', COALESCE(
             (SELECT jsonb_agg(pr.user_id ORDER BY pr.user_id)
                FROM app.team_project_roster pr
               WHERE pr.project_id = p.id),
             '[]'::jsonb
           ),
           'archived', p.archived
         )
         FROM app.team_projects p
         WHERE p.id = $1 AND p.server_id = $2",
    )
    .bind(pid)
    .bind(sid)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(missing)
}

async fn list_servers(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, _uid) = auth(&a, &h).await?;
    let rows = sqlx::query_scalar::<_, Value>(
        "SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object('id', s.id, 'name', s.name, 'owner_id', s.owner_id)
             ORDER BY s.created_at ASC, s.id ASC
           ),
           '[]'::jsonb
         )
         FROM app.team_servers s",
    )
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(rows))
}

async fn create_server(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<CreateServerIn>,
) -> Result<Json<Value>, Error> {
    let name = x.name.trim();
    if name.is_empty() {
        return Err(bad("서버 이름을 입력해 주세요."));
    }
    if name.chars().count() > 100 {
        return Err(bad("서버 이름은 100자 이하이어야 합니다."));
    }
    let (mut tx, uid) = auth(&a, &h).await?;

    let sid: Uuid = sqlx::query_scalar(
        "INSERT INTO app.team_server_owners (owner_id) VALUES ($1) RETURNING server_id",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;

    let server = sqlx::query_scalar::<_, Value>(
        "INSERT INTO app.team_servers (id, name, owner_id)
         VALUES ($1, $2, $3)
         RETURNING jsonb_build_object('id', id, 'name', name, 'owner_id', owner_id)",
    )
    .bind(sid)
    .bind(name)
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;

    sqlx::query(
        "INSERT INTO app.team_memberships (server_id, user_id, active) VALUES ($1, $2, true)",
    )
    .bind(sid)
    .bind(uid)
    .execute(&mut *tx)
    .await?;

    let cid: Uuid = sqlx::query_scalar(
        "INSERT INTO app.team_channels (server_id, project_id, name)
         VALUES ($1, NULL, '일반')
         RETURNING id",
    )
    .bind(sid)
    .fetch_one(&mut *tx)
    .await?;

    sqlx::query("INSERT INTO app.team_channel_seqs (channel_id, last_seq) VALUES ($1, 0)")
        .bind(cid)
        .execute(&mut *tx)
        .await?;

    audit(&mut tx, uid, "team.server.create", sid).await?;
    tx.commit().await?;
    Ok(Json(server))
}

async fn create_invite(
    State(a): State<App>,
    h: HeaderMap,
    Path(sid_raw): Path<String>,
) -> Result<Json<Value>, Error> {
    let sid = parse_uuid(&sid_raw, "서버 ID 형식이 올바르지 않습니다.")?;
    let (mut tx, uid) = auth(&a, &h).await?;
    require_owner(&mut tx, sid, uid).await?;

    let code: String = sqlx::query_scalar("SELECT replace(gen_random_uuid()::text, '-', '')")
        .fetch_one(&mut *tx)
        .await?;

    let iid: Uuid = sqlx::query_scalar(
        "INSERT INTO app.team_invites (server_id, code_hash, created_by)
         VALUES ($1, encode(sha256(convert_to($2, 'UTF8')), 'hex'), $3)
         RETURNING id",
    )
    .bind(sid)
    .bind(&code)
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;

    audit(&mut tx, uid, "team.invite.create", iid).await?;
    tx.commit().await?;
    Ok(Json(json!({ "code": code })))
}

async fn join_server(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<JoinServerIn>,
) -> Result<Json<Value>, Error> {
    let code = x.code.trim();
    if code.is_empty() {
        return Err(bad("초대 코드를 입력해 주세요."));
    }
    let (mut tx, uid) = auth(&a, &h).await?;

    let sid: Uuid = match sqlx::query_scalar("SELECT app.redeem_server_invite($1)")
        .bind(code)
        .fetch_one(&mut *tx)
        .await
    {
        Ok(id) => id,
        Err(sqlx::Error::Database(ref e)) if e.code().as_deref() == Some("P0002") => {
            return Err(missing());
        }
        Err(sqlx::Error::Database(ref e)) if e.code().as_deref() == Some("23505") => {
            return Err(conflict("이미 사용된 초대 코드입니다."));
        }
        Err(sqlx::Error::Database(ref e)) if e.code().as_deref() == Some("P0001") => {
            return Err(conflict("이미 참여 중인 서버입니다."));
        }
        Err(e) => return Err(e.into()),
    };

    let server = sqlx::query_scalar::<_, Value>(
        "SELECT jsonb_build_object('id', id, 'name', name, 'owner_id', owner_id)
         FROM app.team_servers
         WHERE id = $1",
    )
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    audit(&mut tx, uid, "team.server.join", sid).await?;
    tx.commit().await?;
    Ok(Json(server))
}

async fn get_server(
    State(a): State<App>,
    h: HeaderMap,
    Path(sid_raw): Path<String>,
) -> Result<Json<Value>, Error> {
    let sid = parse_uuid(&sid_raw, "서버 ID 형식이 올바르지 않습니다.")?;
    let (mut tx, _uid) = auth(&a, &h).await?;

    let exists: Option<Uuid> = sqlx::query_scalar("SELECT id FROM app.team_servers WHERE id = $1")
        .bind(sid)
        .fetch_optional(&mut *tx)
        .await?;
    if exists.is_none() {
        return Err(missing());
    }

    let payload = sqlx::query_scalar::<_, Value>(
        "SELECT jsonb_build_object(
           'members', COALESCE(
             (SELECT jsonb_agg(
                jsonb_build_object(
                  'id', r.user_id,
                  'username', up.username,
                  'display_name', up.display_name
                )
                ORDER BY r.joined_at ASC, r.user_id ASC
              )
              FROM app.team_server_roster r
              JOIN app.user_profiles up ON up.user_id = r.user_id
              WHERE r.server_id = $1 AND r.active),
             '[]'::jsonb
           ),
           'projects', COALESCE(
             (SELECT jsonb_agg(
                jsonb_build_object(
                  'id', p.id,
                  'name', p.name,
                  'visibility', p.visibility,
                  'quota', p.quota_bytes,
                  'member_ids', COALESCE(
                    (SELECT jsonb_agg(pr.user_id ORDER BY pr.user_id)
                       FROM app.team_project_roster pr
                      WHERE pr.project_id = p.id),
                    '[]'::jsonb
                  ),
                  'archived', p.archived
                )
                ORDER BY p.created_at ASC, p.id ASC
              )
              FROM app.team_projects p
              WHERE p.server_id = $1),
             '[]'::jsonb
           ),
           'channels', COALESCE(
             (SELECT jsonb_agg(
                jsonb_build_object(
                  'id', c.id,
                  'name', c.name,
                  'project_id', c.project_id
                )
                ORDER BY c.created_at ASC, c.id ASC
              )
              FROM app.team_channels c
              WHERE c.server_id = $1),
             '[]'::jsonb
           ),
           'tasks', COALESCE(
             (SELECT jsonb_agg(
                jsonb_build_object(
                  'id', t.id,
                  'title', t.title,
                  'channel_id', t.channel_id,
                  'message_id', t.message_id,
                  'assignee_id', t.assignee_id,
                  'due', to_char(t.due, 'YYYY-MM-DD'),
                  'status', t.status,
                  'decision', t.decision
                )
                ORDER BY t.created_at ASC, t.id ASC
              )
              FROM app.team_tasks t
              WHERE t.server_id = $1),
             '[]'::jsonb
           )
         )",
    )
    .bind(sid)
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(payload))
}

async fn create_project(
    State(a): State<App>,
    h: HeaderMap,
    Path(sid_raw): Path<String>,
    Json(x): Json<CreateProjectIn>,
) -> Result<Json<Value>, Error> {
    let sid = parse_uuid(&sid_raw, "서버 ID 형식이 올바르지 않습니다.")?;
    let name = x.name.trim();
    if name.is_empty() {
        return Err(bad("프로젝트 이름을 입력해 주세요."));
    }
    if name.chars().count() > 100 {
        return Err(bad("프로젝트 이름은 100자 이하이어야 합니다."));
    }
    if !matches!(x.visibility.as_str(), "restricted" | "server_all") {
        return Err(bad("공개 범위는 restricted 또는 server_all이어야 합니다."));
    }
    if x.quota <= 0 {
        return Err(bad("저장 한도는 양수여야 합니다."));
    }

    let (mut tx, uid) = auth(&a, &h).await?;
    require_owner(&mut tx, sid, uid).await?;

    let pid: Uuid = sqlx::query_scalar(
        "INSERT INTO app.team_projects (server_id, name, visibility, quota_bytes, archived)
         VALUES ($1, $2, $3, $4, false)
         RETURNING id",
    )
    .bind(sid)
    .bind(name)
    .bind(&x.visibility)
    .bind(x.quota)
    .fetch_one(&mut *tx)
    .await?;

    if x.visibility == "restricted" {
        sqlx::query(
            "INSERT INTO app.team_project_members (project_id, server_id, user_id)
             VALUES ($1, $2, $3)",
        )
        .bind(pid)
        .bind(sid)
        .bind(uid)
        .execute(&mut *tx)
        .await?;
    }

    let cid: Uuid = sqlx::query_scalar(
        "INSERT INTO app.team_channels (server_id, project_id, name)
         VALUES ($1, $2, '일반')
         RETURNING id",
    )
    .bind(sid)
    .bind(pid)
    .fetch_one(&mut *tx)
    .await?;

    sqlx::query("INSERT INTO app.team_channel_seqs (channel_id, last_seq) VALUES ($1, 0)")
        .bind(cid)
        .execute(&mut *tx)
        .await?;

    let project = fetch_project_json(&mut tx, sid, pid).await?;
    audit(&mut tx, uid, "team.project.create", pid).await?;
    tx.commit().await?;
    Ok(Json(project))
}

async fn update_project(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid_raw, pid_raw)): Path<(String, String)>,
    Json(x): Json<UpdateProjectIn>,
) -> Result<Json<Value>, Error> {
    let sid = parse_uuid(&sid_raw, "서버 ID 형식이 올바르지 않습니다.")?;
    let pid = parse_uuid(&pid_raw, "프로젝트 ID 형식이 올바르지 않습니다.")?;
    let (mut tx, uid) = auth(&a, &h).await?;
    require_owner(&mut tx, sid, uid).await?;

    let current_archived: Option<bool> = sqlx::query_scalar(
        "SELECT archived FROM app.team_projects WHERE id = $1 AND server_id = $2",
    )
    .bind(pid)
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(was_archived) = current_archived else {
        return Err(missing());
    };

    if was_archived && x.member_ids.is_some() && x.archived != Some(false) {
        return Err(conflict("보관된 프로젝트는 읽기 전용입니다."));
    }

    if let Some(raw_ids) = x.member_ids {
        let mut seen = HashSet::new();
        let mut ids = Vec::with_capacity(raw_ids.len());
        for raw in raw_ids {
            let id = parse_uuid(&raw, "멤버 ID 형식이 올바르지 않습니다.")?;
            if seen.insert(id) {
                ids.push(id);
            }
        }
        if !ids.is_empty() {
            let active_cnt: i64 = sqlx::query_scalar(
                "SELECT count(*)
                 FROM app.team_memberships
                 WHERE server_id = $1 AND active AND user_id = ANY($2)",
            )
            .bind(sid)
            .bind(&ids)
            .fetch_one(&mut *tx)
            .await?;
            if active_cnt as usize != ids.len() {
                return Err(bad(
                    "서버의 활성 멤버만 프로젝트 멤버로 지정할 수 있습니다.",
                ));
            }
        }

        sqlx::query("DELETE FROM app.team_project_members WHERE project_id = $1")
            .bind(pid)
            .execute(&mut *tx)
            .await?;

        if !ids.is_empty() {
            sqlx::query(
                "INSERT INTO app.team_project_members (project_id, server_id, user_id)
                 SELECT $1, $2, unnest($3::uuid[])",
            )
            .bind(pid)
            .bind(sid)
            .bind(&ids)
            .execute(&mut *tx)
            .await?;
        }
    }

    if let Some(arch) = x.archived {
        sqlx::query("UPDATE app.team_projects SET archived = $1 WHERE id = $2 AND server_id = $3")
            .bind(arch)
            .bind(pid)
            .bind(sid)
            .execute(&mut *tx)
            .await?;
    }

    let project = fetch_project_json(&mut tx, sid, pid).await?;
    audit(&mut tx, uid, "team.project.update", pid).await?;
    tx.commit().await?;
    Ok(Json(project))
}

async fn create_channel(
    State(a): State<App>,
    h: HeaderMap,
    Path(sid_raw): Path<String>,
    Json(x): Json<CreateChannelIn>,
) -> Result<Json<Value>, Error> {
    let sid = parse_uuid(&sid_raw, "서버 ID 형식이 올바르지 않습니다.")?;
    let name = x.name.trim();
    if name.is_empty() {
        return Err(bad("채널 이름을 입력해 주세요."));
    }
    if name.chars().count() > 100 {
        return Err(bad("채널 이름은 100자 이하이어야 합니다."));
    }
    let project_id = parse_opt_uuid(x.project_id, "프로젝트 ID 형식이 올바르지 않습니다.")?;

    let (mut tx, uid) = auth(&a, &h).await?;
    require_owner(&mut tx, sid, uid).await?;

    if let Some(pid) = project_id {
        let archived: Option<bool> = sqlx::query_scalar(
            "SELECT archived FROM app.team_projects WHERE id = $1 AND server_id = $2",
        )
        .bind(pid)
        .bind(sid)
        .fetch_optional(&mut *tx)
        .await?;
        match archived {
            None => return Err(missing()),
            Some(true) => return Err(conflict("보관된 프로젝트는 읽기 전용입니다.")),
            Some(false) => {}
        }
    }

    let row = sqlx::query(
        "INSERT INTO app.team_channels (server_id, project_id, name)
         VALUES ($1, $2, $3)
         RETURNING id, jsonb_build_object('id', id, 'name', name, 'project_id', project_id)",
    )
    .bind(sid)
    .bind(project_id)
    .bind(name)
    .fetch_one(&mut *tx)
    .await?;
    let cid: Uuid = row.try_get(0)?;
    let channel: Value = row.try_get(1)?;

    sqlx::query("INSERT INTO app.team_channel_seqs (channel_id, last_seq) VALUES ($1, 0)")
        .bind(cid)
        .execute(&mut *tx)
        .await?;

    audit(&mut tx, uid, "team.channel.create", cid).await?;
    tx.commit().await?;
    Ok(Json(channel))
}

async fn list_messages(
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

    let (mut tx, _uid) = auth(&a, &h).await?;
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
           SELECT id, author_id, body, reply_to, created_at, seq
           FROM app.team_messages
           WHERE server_id = $1
             AND channel_id = $2
             AND ($3::text IS NULL OR body ILIKE $3::text ESCAPE '\\')
           ORDER BY seq DESC
           LIMIT 200
         ) m",
    )
    .bind(sid)
    .bind(cid)
    .bind(pattern)
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(msgs))
}

async fn create_message(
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

    let (mut tx, uid) = auth(&a, &h).await?;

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
           (server_id, channel_id, author_id, body, reply_to, client_id, seq)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (channel_id, author_id, client_id) DO NOTHING
         RETURNING jsonb_build_object(
           'id', id,
           'author_id', author_id,
           'body', body,
           'reply_to', reply_to,
           'created_at', created_at,
           'seq', seq
         )",
    )
    .bind(sid)
    .bind(cid)
    .bind(uid)
    .bind(&x.body)
    .bind(reply_to)
    .bind(client_id)
    .bind(seq)
    .fetch_optional(&mut *tx)
    .await?;

    let msg = match inserted {
        Some(v) => v,
        None => {
            sqlx::query_scalar::<_, Value>(
                "SELECT jsonb_build_object(
               'id', id,
               'author_id', author_id,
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

    tx.commit().await?;
    let _ = a.updates.send(cid);
    Ok(Json(msg))
}

async fn mark_read(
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

    let (mut tx, uid) = auth(&a, &h).await?;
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

async fn create_task(
    State(a): State<App>,
    h: HeaderMap,
    Path(sid_raw): Path<String>,
    Json(x): Json<CreateTaskIn>,
) -> Result<Json<Value>, Error> {
    let sid = parse_uuid(&sid_raw, "서버 ID 형식이 올바르지 않습니다.")?;
    let title = x.title.trim();
    if title.is_empty() {
        return Err(bad("작업 제목을 입력해 주세요."));
    }
    if title.chars().count() > 200 {
        return Err(bad("작업 제목은 200자 이하이어야 합니다."));
    }
    let cid = parse_uuid(&x.channel_id, "채널 ID 형식이 올바르지 않습니다.")?;
    let mid = parse_uuid(&x.message_id, "메시지 ID 형식이 올바르지 않습니다.")?;
    let assignee_id = parse_opt_uuid(x.assignee_id, "담당자 ID 형식이 올바르지 않습니다.")?;
    let due = parse_due(x.due)?;

    let (mut tx, uid) = auth(&a, &h).await?;

    let meta = sqlx::query(
        "SELECT c.project_id, p.visibility, COALESCE(p.archived, false), s.owner_id
         FROM app.team_channels c
         JOIN app.team_servers s ON s.id = c.server_id
         LEFT JOIN app.team_projects p ON p.id = c.project_id
         WHERE c.id = $1 AND c.server_id = $2",
    )
    .bind(cid)
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(meta) = meta else {
        return Err(missing());
    };
    let project_id: Option<Uuid> = meta.try_get(0)?;
    let visibility: Option<String> = meta.try_get(1)?;
    let archived: bool = meta.try_get(2)?;
    let owner_id: Uuid = meta.try_get(3)?;
    if archived {
        return Err(conflict("보관된 프로젝트는 읽기 전용입니다."));
    }

    let msg_ok: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM app.team_messages WHERE id = $1 AND channel_id = $2 AND server_id = $3",
    )
    .bind(mid)
    .bind(cid)
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?;
    if msg_ok.is_none() {
        return Err(bad("연결할 메시지를 찾을 수 없습니다."));
    }

    if let Some(aid) = assignee_id {
        let in_server: Option<Uuid> = sqlx::query_scalar(
            "SELECT user_id FROM app.team_server_roster
             WHERE server_id = $1 AND user_id = $2 AND active",
        )
        .bind(sid)
        .bind(aid)
        .fetch_optional(&mut *tx)
        .await?;
        if in_server.is_none() {
            return Err(bad("담당자는 서버의 활성 멤버여야 합니다."));
        }
        if let Some(pid) = project_id {
            if visibility.as_deref() == Some("restricted") && aid != owner_id {
                let in_proj: Option<Uuid> = sqlx::query_scalar(
                    "SELECT user_id FROM app.team_project_roster
                     WHERE project_id = $1 AND user_id = $2",
                )
                .bind(pid)
                .bind(aid)
                .fetch_optional(&mut *tx)
                .await?;
                if in_proj.is_none() {
                    return Err(bad("담당자에게 해당 프로젝트 접근 권한이 없습니다."));
                }
            }
        }
    }

    let row = sqlx::query(
        "INSERT INTO app.team_tasks
           (server_id, channel_id, message_id, title, assignee_id, due, status, decision, created_by)
         VALUES ($1, $2, $3, $4, $5, ($6::text)::date, 'todo', $7, $8)
         RETURNING id, jsonb_build_object(
           'id', id,
           'title', title,
           'channel_id', channel_id,
           'message_id', message_id,
           'assignee_id', assignee_id,
           'due', to_char(due, 'YYYY-MM-DD'),
           'status', status,
           'decision', decision
         )",
    )
    .bind(sid)
    .bind(cid)
    .bind(mid)
    .bind(title)
    .bind(assignee_id)
    .bind(due)
    .bind(x.decision)
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;
    let tid: Uuid = row.try_get(0)?;
    let task: Value = row.try_get(1)?;

    audit(&mut tx, uid, "team.task.create", tid).await?;
    tx.commit().await?;
    Ok(Json(task))
}

async fn update_task(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid_raw, tid_raw)): Path<(String, String)>,
    Json(x): Json<UpdateTaskIn>,
) -> Result<Json<Value>, Error> {
    let sid = parse_uuid(&sid_raw, "서버 ID 형식이 올바르지 않습니다.")?;
    let tid = parse_uuid(&tid_raw, "작업 ID 형식이 올바르지 않습니다.")?;
    if !matches!(x.status.as_str(), "todo" | "doing" | "done") {
        return Err(bad("작업 상태는 todo, doing, done 중 하나여야 합니다."));
    }

    let (mut tx, uid) = auth(&a, &h).await?;

    let archived: Option<bool> = sqlx::query_scalar(
        "SELECT COALESCE(p.archived, false)
         FROM app.team_tasks t
         JOIN app.team_channels c ON c.id = t.channel_id AND c.server_id = t.server_id
         LEFT JOIN app.team_projects p ON p.id = c.project_id
         WHERE t.id = $1 AND t.server_id = $2",
    )
    .bind(tid)
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?;
    match archived {
        None => return Err(missing()),
        Some(true) => return Err(conflict("보관된 프로젝트는 읽기 전용입니다.")),
        Some(false) => {}
    }

    let task = sqlx::query_scalar::<_, Value>(
        "UPDATE app.team_tasks
         SET status = $1, updated_at = now()
         WHERE id = $2 AND server_id = $3
         RETURNING jsonb_build_object(
           'id', id,
           'title', title,
           'channel_id', channel_id,
           'message_id', message_id,
           'assignee_id', assignee_id,
           'due', to_char(due, 'YYYY-MM-DD'),
           'status', status,
           'decision', decision
         )",
    )
    .bind(&x.status)
    .bind(tid)
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    audit(&mut tx, uid, "team.task.update", tid).await?;
    tx.commit().await?;
    Ok(Json(task))
}
