use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashSet;
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, conflict, missing};

use super::context::{audit, fetch_project_json, parse_uuid, require_owner};

#[derive(Deserialize)]
pub(super) struct CreateProjectIn {
    name: String,
    visibility: String,
    quota: i64,
}

#[derive(Deserialize)]
pub(super) struct UpdateProjectIn {
    #[serde(default)]
    member_ids: Option<Vec<String>>,
    #[serde(default)]
    archived: Option<bool>,
}

pub(super) async fn create_project(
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

pub(super) async fn update_project(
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
