use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, conflict, missing};

use super::context::{
    audit, fetch_project_json, parse_due, parse_hex_color, parse_opt_uuid, parse_uuid,
    record_activity, require_owner,
};

const PROJECT_PALETTE: [&str; 4] = ["#E86A4A", "#5B8DEF", "#4CC38A", "#E07A9A"];

#[derive(Deserialize)]
pub(super) struct CreateProjectIn {
    name: String,
    visibility: String,
    quota: i64,
    #[serde(default)]
    color: Option<String>,
    #[serde(default)]
    client: Option<String>,
    #[serde(default)]
    lead_id: Option<String>,
    #[serde(default)]
    start_date: Option<String>,
    #[serde(default)]
    target_ship_date: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct UpdateProjectIn {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    color: Option<String>,
    #[serde(default)]
    client: Option<String>,
    #[serde(default)]
    lead_id: Option<String>,
    #[serde(default)]
    start_date: Option<String>,
    #[serde(default)]
    target_ship_date: Option<String>,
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
    let client = x.client.unwrap_or_default().trim().to_string();
    if client.chars().count() > 80 {
        return Err(bad("클라이언트 이름은 80자 이하이어야 합니다."));
    }
    let lead_id_opt = parse_opt_uuid(x.lead_id, "리드 담당자 ID 형식이 올바르지 않습니다.")?;
    let start_date = parse_due(x.start_date)?;
    let target_ship_date = parse_due(x.target_ship_date)?;

    let (mut tx, uid) = auth(&a, &h).await?;
    require_owner(&mut tx, sid, uid).await?;

    let existing_cnt: i64 =
        sqlx::query_scalar("SELECT count(*) FROM app.team_projects WHERE server_id = $1")
            .bind(sid)
            .fetch_one(&mut *tx)
            .await?;
    let default_color = PROJECT_PALETTE[(existing_cnt as usize) % PROJECT_PALETTE.len()];
    let color = parse_hex_color(x.color, default_color)?;
    let lead_id = lead_id_opt.unwrap_or(uid);

    let pid: Uuid = sqlx::query_scalar(
        "INSERT INTO app.team_projects
           (server_id, name, visibility, quota_bytes, color, client, lead_id, start_date, target_ship_date, archived)
         VALUES ($1, $2, $3, $4, $5, $6, $7, ($8::text)::date, ($9::text)::date, false)
         RETURNING id",
    )
    .bind(sid)
    .bind(name)
    .bind(&x.visibility)
    .bind(x.quota)
    .bind(&color)
    .bind(&client)
    .bind(lead_id)
    .bind(&start_date)
    .bind(&target_ship_date)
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
    record_activity(
        &mut tx,
        sid,
        Some(pid),
        None,
        uid,
        "project.create",
        &format!("프로젝트 \"{name}\"을(를) 생성했습니다"),
    )
    .await?;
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

    let has_metadata_edit = x.member_ids.is_some()
        || x.name.is_some()
        || x.color.is_some()
        || x.client.is_some()
        || x.lead_id.is_some()
        || x.start_date.is_some()
        || x.target_ship_date.is_some();
    if was_archived && has_metadata_edit && x.archived != Some(false) {
        return Err(conflict("보관된 프로젝트는 읽기 전용입니다."));
    }

    if let Some(raw_name) = x.name {
        let name = raw_name.trim();
        if name.is_empty() || name.chars().count() > 100 {
            return Err(bad("프로젝트 이름은 1~100자여야 합니다."));
        }
        sqlx::query("UPDATE app.team_projects SET name = $1 WHERE id = $2 AND server_id = $3")
            .bind(name)
            .bind(pid)
            .bind(sid)
            .execute(&mut *tx)
            .await?;
    }

    if let Some(raw_color) = x.color {
        let color = parse_hex_color(Some(raw_color), "#E86A4A")?;
        sqlx::query("UPDATE app.team_projects SET color = $1 WHERE id = $2 AND server_id = $3")
            .bind(color)
            .bind(pid)
            .bind(sid)
            .execute(&mut *tx)
            .await?;
    }

    if let Some(raw_client) = x.client {
        let client = raw_client.trim();
        if client.chars().count() > 80 {
            return Err(bad("클라이언트 이름은 80자 이하이어야 합니다."));
        }
        sqlx::query("UPDATE app.team_projects SET client = $1 WHERE id = $2 AND server_id = $3")
            .bind(client)
            .bind(pid)
            .bind(sid)
            .execute(&mut *tx)
            .await?;
    }

    if let Some(raw_lead) = x.lead_id {
        let lead = parse_opt_uuid(Some(raw_lead), "리드 담당자 ID 형식이 올바르지 않습니다.")?;
        sqlx::query("UPDATE app.team_projects SET lead_id = $1 WHERE id = $2 AND server_id = $3")
            .bind(lead)
            .bind(pid)
            .bind(sid)
            .execute(&mut *tx)
            .await?;
    }

    if let Some(raw_start) = x.start_date {
        let start = parse_due(Some(raw_start))?;
        sqlx::query(
            "UPDATE app.team_projects SET start_date = ($1::text)::date WHERE id = $2 AND server_id = $3",
        )
        .bind(start)
        .bind(pid)
        .bind(sid)
        .execute(&mut *tx)
        .await?;
    }

    if let Some(raw_ship) = x.target_ship_date {
        let ship = parse_due(Some(raw_ship))?;
        sqlx::query(
            "UPDATE app.team_projects SET target_ship_date = ($1::text)::date WHERE id = $2 AND server_id = $3",
        )
        .bind(ship)
        .bind(pid)
        .bind(sid)
        .execute(&mut *tx)
        .await?;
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
    record_activity(
        &mut tx,
        sid,
        Some(pid),
        None,
        uid,
        "project.update",
        "프로젝트 정보를 업데이트했습니다",
    )
    .await?;
    audit(&mut tx, uid, "team.project.update", pid).await?;
    tx.commit().await?;
    Ok(Json(project))
}

pub(super) async fn delete_project(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, pid)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    require_owner(&mut tx, sid, uid).await?;

    let row: Option<(bool,)> = sqlx::query_as(
        "SELECT archived FROM app.team_projects WHERE id = $1 AND server_id = $2 FOR UPDATE",
    )
    .bind(pid)
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((archived,)) = row else {
        return Err(missing());
    };
    if !archived {
        return Err(conflict(
            "먼저 프로젝트를 보관함으로 옮긴 뒤 영구 삭제할 수 있습니다.",
        ));
    }

    let freed_bytes: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(f.size_bytes), 0)::bigint
           FROM app.team_files f
           JOIN app.team_channels c
             ON c.id = f.channel_id AND c.server_id = f.server_id
          WHERE c.project_id = $1 AND c.server_id = $2",
    )
    .bind(pid)
    .bind(sid)
    .fetch_one(&mut *tx)
    .await?;

    let res = sqlx::query(
        "DELETE FROM app.team_projects WHERE id = $1 AND server_id = $2 AND archived = true",
    )
    .bind(pid)
    .bind(sid)
    .execute(&mut *tx)
    .await?;
    if res.rows_affected() == 0 {
        return Err(missing());
    }

    if freed_bytes > 0 {
        sqlx::query(
            "UPDATE app.team_server_quotas
                SET used_bytes = GREATEST(0, used_bytes - $2)
              WHERE server_id = $1",
        )
        .bind(sid)
        .bind(freed_bytes)
        .execute(&mut *tx)
        .await?;
    }

    audit(&mut tx, uid, "team.project.delete", pid).await?;
    tx.commit().await?;
    Ok(Json(json!({ "deleted": true, "id": pid })))
}
