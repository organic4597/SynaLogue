use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::Value;
use sqlx::Row;
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, conflict, missing};

use super::context::{audit, parse_opt_uuid, parse_uuid, require_owner};

#[derive(Deserialize)]
pub(super) struct CreateChannelIn {
    name: String,
    #[serde(default)]
    project_id: Option<String>,
}

pub(super) async fn create_channel(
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
