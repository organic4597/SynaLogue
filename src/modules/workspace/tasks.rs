use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, missing};

use super::{audit, clean_text, fetch_tasks};

#[derive(Deserialize)]
pub(super) struct CreateTask {
    title: String,
    due: Option<String>,
}
#[derive(Deserialize)]
pub(super) struct UpdateTask {
    title: Option<String>,
    done: Option<bool>,
    #[serde(default, deserialize_with = "super::present")]
    due: Option<Value>,
    sort_key: Option<i32>,
}

fn parse_due(raw: &str) -> Result<Option<String>, Error> {
    let s = raw.trim();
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
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let max_d = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return Err(bad("유효한 마감일이 아닙니다.")),
    };
    if !(1900..=2999).contains(&y) || d == 0 || d > max_d {
        return Err(bad("유효한 마감일이 아닙니다."));
    }
    Ok(Some(s.to_owned()))
}

pub(super) async fn list_tasks(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, _) = auth(&a, &h).await?;
    let tasks = fetch_tasks(&mut tx).await?;
    tx.commit().await?;
    Ok(Json(json!({ "tasks": tasks })))
}

pub(super) async fn create_task(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<CreateTask>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let title = clean_text(&x.title, 200, "할 일 제목은 1~200자여야 합니다.")?;
    let due = match x.due {
        Some(s) => parse_due(&s)?,
        None => None,
    };
    let task: Value = sqlx::query_scalar(
        "INSERT INTO app.personal_tasks (owner_user_id, title, due_date) VALUES ($1, $2, ($3::text)::date) \
         RETURNING jsonb_build_object('id', id, 'title', title, 'done', done, 'due', due_date, 'sort_key', sort_key, 'created_at', created_at, 'updated_at', updated_at)"
    ).bind(uid).bind(&title).bind(due).fetch_one(&mut *tx).await?;
    if let Some(tid) = task
        .get("id")
        .and_then(|v| v.as_str())
        .and_then(|s| Uuid::parse_str(s).ok())
    {
        audit(&mut tx, uid, "workspace.task.create", tid).await?;
    }
    tx.commit().await?;
    Ok(Json(task))
}

pub(super) async fn update_task(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(x): Json<UpdateTask>,
) -> Result<Json<Value>, Error> {
    let (mut tx, _) = auth(&a, &h).await?;
    let title = match x.title {
        Some(v) => Some(clean_text(&v, 200, "할 일 제목은 1~200자여야 합니다.")?),
        None => None,
    };
    let (set_due, due_val) = match x.due {
        None => (false, None),
        Some(Value::Null) => (true, None),
        Some(Value::String(s)) => (true, parse_due(&s)?),
        Some(_) => return Err(bad("마감일은 YYYY-MM-DD 형식이어야 합니다.")),
    };
    let task: Value = sqlx::query_scalar(
        "UPDATE app.personal_tasks SET title = COALESCE($2, title), done = COALESCE($3, done), \
         completed_at = CASE WHEN $3 IS NULL THEN completed_at WHEN $3 THEN COALESCE(completed_at, now()) ELSE NULL END, \
         due_date = CASE WHEN $4 THEN ($5::text)::date ELSE due_date END, sort_key = COALESCE($6, sort_key), updated_at = now() \
         WHERE id = $1 RETURNING jsonb_build_object('id', id, 'title', title, 'done', done, 'due', due_date, 'sort_key', sort_key, 'created_at', created_at, 'updated_at', updated_at)"
    ).bind(id).bind(title).bind(x.done).bind(set_due).bind(due_val).bind(x.sort_key).fetch_optional(&mut *tx).await?.ok_or_else(missing)?;
    tx.commit().await?;
    Ok(Json(task))
}

pub(super) async fn delete_task(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let removed: Option<Uuid> =
        sqlx::query_scalar("DELETE FROM app.personal_tasks WHERE id = $1 RETURNING id")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
    if removed.is_none() {
        return Err(missing());
    }
    audit(&mut tx, uid, "workspace.task.delete", id).await?;
    tx.commit().await?;
    Ok(Json(json!({ "deleted": true, "id": id })))
}
