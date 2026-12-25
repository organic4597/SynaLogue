use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::platform::{App, Error, Tx, auth, bad, conflict, forbidden, missing};

use super::context::{audit, parse_uuid, require_owner};

#[derive(Deserialize)]
pub(super) struct ServerNameIn {
    name: String,
}

#[derive(Deserialize)]
pub(super) struct JoinServerIn {
    code: String,
}

pub(super) async fn list_servers(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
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

fn server_name(raw: &str) -> Result<&str, Error> {
    let name = raw.trim();
    if name.is_empty() {
        return Err(bad("서버 이름을 입력해 주세요."));
    }
    if name.chars().count() > 100 {
        return Err(bad("서버 이름은 100자 이하이어야 합니다."));
    }
    Ok(name)
}

pub(super) async fn rename_server(
    State(a): State<App>,
    h: HeaderMap,
    Path(sid_raw): Path<String>,
    Json(x): Json<ServerNameIn>,
) -> Result<Json<Value>, Error> {
    let sid = parse_uuid(&sid_raw, "서버 ID 형식이 올바르지 않습니다.")?;
    let (mut tx, uid) = auth(&a, &h).await?;
    require_owner(&mut tx, sid, uid).await?;
    let name = server_name(&x.name)?;
    let server = sqlx::query_scalar::<_, Value>(
        "UPDATE app.team_servers SET name = $1 WHERE id = $2 AND owner_id = $3
         RETURNING jsonb_build_object('id', id, 'name', name, 'owner_id', owner_id)",
    )
    .bind(name)
    .bind(sid)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;
    audit(&mut tx, uid, "team.server.rename", sid).await?;
    tx.commit().await?;
    Ok(Json(server))
}

pub(super) async fn create_server(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<ServerNameIn>,
) -> Result<Json<Value>, Error> {
    let name = server_name(&x.name)?;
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

    apply_default_daily_hours(&mut tx, sid, uid, "리드").await?;
    audit(&mut tx, uid, "team.server.create", sid).await?;
    tx.commit().await?;
    Ok(Json(server))
}

pub(super) async fn create_invite(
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

/// 개인 설정의 일일 근무시간을 새 서버 프로필의 시작값으로 쓴다. 기존 프로필은 건드리지 않는다.
async fn apply_default_daily_hours(
    tx: &mut Tx,
    sid: Uuid,
    uid: Uuid,
    role_title: &str,
) -> Result<(), Error> {
    sqlx::query(
        "INSERT INTO app.team_member_profiles (server_id, user_id, role_title, daily_capacity_hours)
         SELECT $1, user_id, $3, default_daily_hours
         FROM app.user_preferences
         WHERE user_id = $2 AND default_daily_hours <> 8.0
         ON CONFLICT (server_id, user_id) DO NOTHING",
    )
    .bind(sid)
    .bind(uid)
    .bind(role_title)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn join_server(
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

    apply_default_daily_hours(&mut tx, sid, uid, "멤버").await?;
    audit(&mut tx, uid, "team.server.join", sid).await?;
    tx.commit().await?;
    Ok(Json(server))
}

pub(super) async fn get_server(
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
                  'display_name', up.display_name,
                  'role_title', COALESCE(mp.role_title, CASE WHEN r.user_id = s.owner_id THEN '리드' ELSE '멤버' END),
                  'daily_capacity_hours', COALESCE(mp.daily_capacity_hours, 8.0)::float8
                )
                ORDER BY r.joined_at ASC, r.user_id ASC
              )
              FROM app.team_server_roster r
              JOIN app.team_servers s ON s.id = r.server_id
              JOIN app.user_profiles up ON up.user_id = r.user_id
              LEFT JOIN app.team_member_profiles mp ON mp.server_id = r.server_id AND mp.user_id = r.user_id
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
                  'color', p.color,
                  'client', p.client,
                  'lead_id', p.lead_id,
                  'start_date', to_char(p.start_date, 'YYYY-MM-DD'),
                  'target_ship_date', to_char(p.target_ship_date, 'YYYY-MM-DD'),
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
                  'project_id', COALESCE(t.project_id, c.project_id),
                  'assignee_id', t.assignee_id,
                  'start_date', to_char(t.start_date, 'YYYY-MM-DD'),
                  'due', to_char(t.due, 'YYYY-MM-DD'),
                  'status', t.status,
                  'priority', t.priority,
                  'weekly_hours', t.weekly_hours::float8,
                  'checklist', t.checklist,
                  'comment_count', t.comment_count,
                  'completed_at', t.completed_at,
                  'decision', t.decision
                )
                ORDER BY t.created_at ASC, t.id ASC
              )
              FROM app.team_tasks t
              LEFT JOIN app.team_channels c ON c.id = t.channel_id AND c.server_id = t.server_id
              WHERE t.server_id = $1),
             '[]'::jsonb
           ),
           'activity', COALESCE(
             (SELECT jsonb_agg(item ORDER BY created_at DESC)
              FROM (
                SELECT jsonb_build_object(
                  'id', a.id,
                  'project_id', a.project_id,
                  'task_id', a.task_id,
                  'actor_id', a.actor_id,
                  'actor_name', COALESCE(up.display_name, up.username, '멤버'),
                  'action', a.action,
                  'summary', a.summary,
                  'created_at', a.created_at
                ) AS item,
                a.created_at
                FROM app.team_activity_logs a
                LEFT JOIN app.user_profiles up ON up.user_id = a.actor_id
                WHERE a.server_id = $1
                ORDER BY a.created_at DESC
                LIMIT 40
              ) recent),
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

/// Leaving (own id) or removing (owner only). `app.remove_server_member`
/// enforces who may do it and revokes everything tied to the membership.
pub(super) async fn remove_member(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid_raw, uid_raw)): Path<(String, String)>,
) -> Result<Json<Value>, Error> {
    let sid = parse_uuid(&sid_raw, "서버 ID 형식이 올바르지 않습니다.")?;
    let target = parse_uuid(&uid_raw, "회원 ID 형식이 올바르지 않습니다.")?;
    let (mut tx, uid) = auth(&a, &h).await?;
    // Written first: after leaving, the server is no longer visible to the actor.
    let action = if target == uid {
        "team.server.leave"
    } else {
        "team.member.remove"
    };
    audit(&mut tx, uid, action, sid).await?;

    if let Err(e) = sqlx::query("SELECT app.remove_server_member($1, $2)")
        .bind(sid)
        .bind(target)
        .execute(&mut *tx)
        .await
    {
        return Err(match e {
            sqlx::Error::Database(ref d) if d.code().as_deref() == Some("P0002") => missing(),
            sqlx::Error::Database(ref d) if d.code().as_deref() == Some("42501") => forbidden(),
            sqlx::Error::Database(ref d) if d.code().as_deref() == Some("P0001") => {
                conflict("서버 소유자는 서버에서 나갈 수 없습니다.")
            }
            e => e.into(),
        });
    }

    tx.commit().await?;
    Ok(Json(json!({ "removed": target })))
}

#[derive(Deserialize)]
pub(super) struct UpdateMemberProfileIn {
    #[serde(default)]
    role_title: Option<String>,
    #[serde(default)]
    daily_capacity_hours: Option<f64>,
}

pub(super) async fn update_member_profile(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid_raw, target_uid_raw)): Path<(String, String)>,
    Json(x): Json<UpdateMemberProfileIn>,
) -> Result<Json<Value>, Error> {
    let sid = parse_uuid(&sid_raw, "서버 ID 형식이 올바르지 않습니다.")?;
    let target_uid = parse_uuid(&target_uid_raw, "사용자 ID 형식이 올바르지 않습니다.")?;
    if let Some(ref rt) = x.role_title {
        if rt.trim().chars().count() > 60 {
            return Err(bad("직무명은 60자 이하이어야 합니다."));
        }
    }
    if let Some(h_val) = x.daily_capacity_hours {
        if !(0.5..=24.0).contains(&h_val) || !h_val.is_finite() {
            return Err(bad("일일 기준 근무시간은 0.5~24시간 사이여야 합니다."));
        }
    }

    let (mut tx, uid) = auth(&a, &h).await?;
    if uid != target_uid {
        require_owner(&mut tx, sid, uid).await?;
    }

    let active_member: Option<Uuid> = sqlx::query_scalar(
        "SELECT user_id FROM app.team_server_roster WHERE server_id = $1 AND user_id = $2 AND active",
    )
    .bind(sid)
    .bind(target_uid)
    .fetch_optional(&mut *tx)
    .await?;
    if active_member.is_none() {
        return Err(missing());
    }

    let role_title = x.role_title.map(|s| {
        let t = s.trim();
        if t.is_empty() {
            "멤버".to_string()
        } else {
            t.to_string()
        }
    });

    let res = sqlx::query_scalar::<_, Value>(
        "INSERT INTO app.team_member_profiles (server_id, user_id, role_title, daily_capacity_hours, updated_at)
         VALUES ($1, $2, COALESCE($3, '멤버'), COALESCE($4, 8.0), now())
         ON CONFLICT (server_id, user_id) DO UPDATE
           SET role_title = COALESCE($3, app.team_member_profiles.role_title),
               daily_capacity_hours = COALESCE($4, app.team_member_profiles.daily_capacity_hours),
               updated_at = now()
         RETURNING jsonb_build_object(
           'user_id', user_id,
           'role_title', role_title,
           'daily_capacity_hours', daily_capacity_hours::float8
         )",
    )
    .bind(sid)
    .bind(target_uid)
    .bind(role_title)
    .bind(x.daily_capacity_hours)
    .fetch_one(&mut *tx)
    .await?;

    audit(&mut tx, uid, "team.member.profile_update", target_uid).await?;
    tx.commit().await?;
    Ok(Json(res))
}
