use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, conflict, missing};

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
