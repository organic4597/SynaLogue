use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::Value;
use sqlx::Row;
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, conflict, missing};

use super::context::{audit, parse_due, parse_opt_uuid, parse_uuid};

#[derive(Deserialize)]
pub(super) struct CreateTaskIn {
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
pub(super) struct UpdateTaskIn {
    status: String,
}

pub(super) async fn create_task(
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

pub(super) async fn update_task(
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
