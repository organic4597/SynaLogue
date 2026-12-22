use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, conflict, missing};

use super::context::{audit, parse_due, parse_opt_uuid, parse_uuid, record_activity};

#[derive(Deserialize)]
pub(super) struct CreateTaskIn {
    title: String,
    #[serde(default)]
    channel_id: Option<String>,
    #[serde(default)]
    message_id: Option<String>,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    assignee_id: Option<String>,
    #[serde(default)]
    start_date: Option<String>,
    #[serde(default)]
    due: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    priority: Option<String>,
    #[serde(default)]
    weekly_hours: Option<f64>,
    #[serde(default)]
    checklist: Option<Value>,
    #[serde(default)]
    decision: bool,
}

#[derive(Deserialize)]
pub(super) struct UpdateTaskIn {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    project_id: Option<Option<String>>,
    #[serde(default)]
    assignee_id: Option<Option<String>>,
    #[serde(default)]
    start_date: Option<Option<String>>,
    #[serde(default)]
    due: Option<Option<String>>,
    #[serde(default)]
    priority: Option<String>,
    #[serde(default)]
    weekly_hours: Option<f64>,
    #[serde(default)]
    checklist: Option<Value>,
}

const TASK_JSON_SQL: &str = "jsonb_build_object(
  'id', id,
  'title', title,
  'channel_id', channel_id,
  'message_id', message_id,
  'project_id', project_id,
  'assignee_id', assignee_id,
  'start_date', to_char(start_date, 'YYYY-MM-DD'),
  'due', to_char(due, 'YYYY-MM-DD'),
  'status', status,
  'priority', priority,
  'weekly_hours', weekly_hours::float8,
  'checklist', checklist,
  'comment_count', comment_count,
  'completed_at', completed_at,
  'decision', decision
)";

fn validate_checklist(val: Option<Value>) -> Result<Value, Error> {
    let Some(v) = val else {
        return Ok(json!([]));
    };
    let Some(arr) = v.as_array() else {
        return Err(bad("체크리스트는 배열 형식이어야 합니다."));
    };
    if arr.len() > 50 {
        return Err(bad("체크리스트 항목은 최대 50개까지 추가할 수 있습니다."));
    }
    Ok(Value::Array(arr.clone()))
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
    let cid = parse_opt_uuid(x.channel_id, "채널 ID 형식이 올바르지 않습니다.")?;
    let mid = parse_opt_uuid(x.message_id, "메시지 ID 형식이 올바르지 않습니다.")?;
    if cid.is_some() != mid.is_some() {
        return Err(bad("채널 ID와 메시지 ID는 함께 지정해야 합니다."));
    }
    let explicit_pid = parse_opt_uuid(x.project_id, "프로젝트 ID 형식이 올바르지 않습니다.")?;
    let assignee_id = parse_opt_uuid(x.assignee_id, "담당자 ID 형식이 올바르지 않습니다.")?;
    let start_date = parse_due(x.start_date)?;
    let due = parse_due(x.due)?;
    let status = x.status.as_deref().unwrap_or("todo");
    if !matches!(status, "todo" | "doing" | "done") {
        return Err(bad("작업 상태는 todo, doing, done 중 하나여야 합니다."));
    }
    let priority = x.priority.as_deref().unwrap_or("medium");
    if !matches!(priority, "high" | "medium" | "low") {
        return Err(bad("우선순위는 high, medium, low 중 하나여야 합니다."));
    }
    let weekly_hours = x.weekly_hours.unwrap_or(8.0);
    if !(0.0..=168.0).contains(&weekly_hours) || !weekly_hours.is_finite() {
        return Err(bad("주간 공수는 0~168시간 사이여야 합니다."));
    }
    let checklist = validate_checklist(x.checklist)?;

    let (mut tx, uid) = auth(&a, &h).await?;

    let (project_id, visibility, archived, owner_id) =
        if let (Some(cid_val), Some(mid_val)) = (cid, mid) {
            let meta = sqlx::query(
                "SELECT c.project_id, p.visibility, COALESCE(p.archived, false), s.owner_id
             FROM app.team_channels c
             JOIN app.team_servers s ON s.id = c.server_id
             LEFT JOIN app.team_projects p ON p.id = c.project_id
             WHERE c.id = $1 AND c.server_id = $2",
            )
            .bind(cid_val)
            .bind(sid)
            .fetch_optional(&mut *tx)
            .await?;
            let Some(meta) = meta else {
                return Err(missing());
            };
            let msg_ok: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM app.team_messages WHERE id = $1 AND channel_id = $2 AND server_id = $3",
        )
        .bind(mid_val)
        .bind(cid_val)
        .bind(sid)
        .fetch_optional(&mut *tx)
        .await?;
            if msg_ok.is_none() {
                return Err(bad("연결할 메시지를 찾을 수 없습니다."));
            }
            (
                meta.try_get::<Option<Uuid>, _>(0)?,
                meta.try_get::<Option<String>, _>(1)?,
                meta.try_get::<bool, _>(2)?,
                meta.try_get::<Uuid, _>(3)?,
            )
        } else if let Some(pid_val) = explicit_pid {
            let meta = sqlx::query(
                "SELECT p.visibility, p.archived, s.owner_id
             FROM app.team_projects p
             JOIN app.team_servers s ON s.id = p.server_id
             WHERE p.id = $1 AND p.server_id = $2",
            )
            .bind(pid_val)
            .bind(sid)
            .fetch_optional(&mut *tx)
            .await?;
            let Some(meta) = meta else {
                return Err(missing());
            };
            (
                Some(pid_val),
                Some(meta.try_get::<String, _>(0)?),
                meta.try_get::<bool, _>(1)?,
                meta.try_get::<Uuid, _>(2)?,
            )
        } else {
            let owner_id: Option<Uuid> =
                sqlx::query_scalar("SELECT owner_id FROM app.team_servers WHERE id = $1")
                    .bind(sid)
                    .fetch_optional(&mut *tx)
                    .await?;
            let Some(owner_id) = owner_id else {
                return Err(missing());
            };
            (None, None, false, owner_id)
        };

    if archived {
        return Err(conflict("보관된 프로젝트는 읽기 전용입니다."));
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

    let sql = format!(
        "INSERT INTO app.team_tasks
           (server_id, channel_id, message_id, project_id, title, assignee_id,
            start_date, due, status, priority, weekly_hours, checklist, completed_at, decision, created_by)
         VALUES ($1, $2, $3, $4, $5, $6,
            ($7::text)::date, ($8::text)::date, $9, $10, $11, $12,
            CASE WHEN $9 = 'done' THEN now() ELSE NULL END, $13, $14)
         RETURNING id, {TASK_JSON_SQL}"
    );
    let row = sqlx::query(&sql)
        .bind(sid)
        .bind(cid)
        .bind(mid)
        .bind(project_id)
        .bind(title)
        .bind(assignee_id)
        .bind(&start_date)
        .bind(&due)
        .bind(status)
        .bind(priority)
        .bind(weekly_hours)
        .bind(&checklist)
        .bind(x.decision)
        .bind(uid)
        .fetch_one(&mut *tx)
        .await?;
    let tid: Uuid = row.try_get(0)?;
    let task: Value = row.try_get(1)?;

    record_activity(
        &mut tx,
        sid,
        project_id,
        Some(tid),
        uid,
        "task.create",
        &format!("\"{title}\" 작업을 추가했습니다"),
    )
    .await?;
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
    if let Some(ref st) = x.status {
        if !matches!(st.as_str(), "todo" | "doing" | "done") {
            return Err(bad("작업 상태는 todo, doing, done 중 하나여야 합니다."));
        }
    }
    if let Some(ref pr) = x.priority {
        if !matches!(pr.as_str(), "high" | "medium" | "low") {
            return Err(bad("우선순위는 high, medium, low 중 하나여야 합니다."));
        }
    }
    if let Some(wh) = x.weekly_hours {
        if !(0.0..=168.0).contains(&wh) || !wh.is_finite() {
            return Err(bad("주간 공수는 0~168시간 사이여야 합니다."));
        }
    }

    let (mut tx, uid) = auth(&a, &h).await?;

    let meta = sqlx::query(
        "SELECT COALESCE(p.archived, p2.archived, false), COALESCE(t.project_id, c.project_id), t.title, t.status
         FROM app.team_tasks t
         LEFT JOIN app.team_channels c ON c.id = t.channel_id AND c.server_id = t.server_id
         LEFT JOIN app.team_projects p ON p.id = c.project_id
         LEFT JOIN app.team_projects p2 ON p2.id = t.project_id
         WHERE t.id = $1 AND t.server_id = $2",
    )
    .bind(tid)
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(meta) = meta else {
        return Err(missing());
    };
    let archived: bool = meta.try_get(0)?;
    let mut cur_pid: Option<Uuid> = meta.try_get(1)?;
    let cur_title: String = meta.try_get(2)?;
    let cur_status: String = meta.try_get(3)?;
    if archived {
        return Err(conflict("보관된 프로젝트는 읽기 전용입니다."));
    }

    if let Some(ref new_title) = x.title {
        let t = new_title.trim();
        if t.is_empty() || t.chars().count() > 200 {
            return Err(bad("작업 제목은 1~200자여야 합니다."));
        }
        sqlx::query("UPDATE app.team_tasks SET title = $1, updated_at = now() WHERE id = $2 AND server_id = $3")
            .bind(t)
            .bind(tid)
            .bind(sid)
            .execute(&mut *tx)
            .await?;
    }

    if let Some(new_pid_opt) = x.project_id {
        let parsed_pid = parse_opt_uuid(new_pid_opt, "프로젝트 ID 형식이 올바르지 않습니다.")?;
        sqlx::query("UPDATE app.team_tasks SET project_id = $1, updated_at = now() WHERE id = $2 AND server_id = $3")
            .bind(parsed_pid)
            .bind(tid)
            .bind(sid)
            .execute(&mut *tx)
            .await?;
        cur_pid = parsed_pid;
    }

    if let Some(new_aid_opt) = x.assignee_id {
        let parsed_aid = parse_opt_uuid(new_aid_opt, "담당자 ID 형식이 올바르지 않습니다.")?;
        sqlx::query("UPDATE app.team_tasks SET assignee_id = $1, updated_at = now() WHERE id = $2 AND server_id = $3")
            .bind(parsed_aid)
            .bind(tid)
            .bind(sid)
            .execute(&mut *tx)
            .await?;
    }

    let mut moved_dates = false;
    if let Some(new_start_opt) = x.start_date {
        let parsed_start = parse_due(new_start_opt)?;
        sqlx::query(
            "UPDATE app.team_tasks SET start_date = ($1::text)::date, updated_at = now() WHERE id = $2 AND server_id = $3",
        )
        .bind(parsed_start)
        .bind(tid)
        .bind(sid)
        .execute(&mut *tx)
        .await?;
        moved_dates = true;
    }

    if let Some(new_due_opt) = x.due {
        let parsed_due = parse_due(new_due_opt)?;
        sqlx::query(
            "UPDATE app.team_tasks SET due = ($1::text)::date, updated_at = now() WHERE id = $2 AND server_id = $3",
        )
        .bind(parsed_due)
        .bind(tid)
        .bind(sid)
        .execute(&mut *tx)
        .await?;
        moved_dates = true;
    }

    if let Some(ref pr) = x.priority {
        sqlx::query("UPDATE app.team_tasks SET priority = $1, updated_at = now() WHERE id = $2 AND server_id = $3")
            .bind(pr)
            .bind(tid)
            .bind(sid)
            .execute(&mut *tx)
            .await?;
    }

    if let Some(wh) = x.weekly_hours {
        sqlx::query("UPDATE app.team_tasks SET weekly_hours = $1, updated_at = now() WHERE id = $2 AND server_id = $3")
            .bind(wh)
            .bind(tid)
            .bind(sid)
            .execute(&mut *tx)
            .await?;
    }

    if let Some(cl) = x.checklist {
        let valid_cl = validate_checklist(Some(cl))?;
        sqlx::query("UPDATE app.team_tasks SET checklist = $1, updated_at = now() WHERE id = $2 AND server_id = $3")
            .bind(valid_cl)
            .bind(tid)
            .bind(sid)
            .execute(&mut *tx)
            .await?;
    }

    if let Some(ref st) = x.status {
        sqlx::query(
            "UPDATE app.team_tasks
             SET status = $1,
                 completed_at = CASE WHEN $1 = 'done' THEN COALESCE(completed_at, now()) ELSE NULL END,
                 updated_at = now()
             WHERE id = $2 AND server_id = $3",
        )
        .bind(st)
        .bind(tid)
        .bind(sid)
        .execute(&mut *tx)
        .await?;
    }

    let select_sql =
        format!("SELECT {TASK_JSON_SQL} FROM app.team_tasks WHERE id = $1 AND server_id = $2");
    let task = sqlx::query_scalar::<_, Value>(&select_sql)
        .bind(tid)
        .bind(sid)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(missing)?;

    if let Some(ref st) = x.status {
        if st != &cur_status {
            let verb = match st.as_str() {
                "doing" => "시작했습니다",
                "done" => "완료했습니다",
                _ => "할 일로 되돌렸습니다",
            };
            record_activity(
                &mut tx,
                sid,
                cur_pid,
                Some(tid),
                uid,
                "task.status",
                &format!("\"{cur_title}\" 작업을 {verb}"),
            )
            .await?;
        }
    } else if moved_dates {
        record_activity(
            &mut tx,
            sid,
            cur_pid,
            Some(tid),
            uid,
            "task.move",
            &format!("\"{cur_title}\" 일정을 조정했습니다"),
        )
        .await?;
    }

    audit(&mut tx, uid, "team.task.update", tid).await?;
    tx.commit().await?;
    Ok(Json(task))
}
