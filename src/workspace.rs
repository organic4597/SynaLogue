use crate::platform::{App, Error, auth, bad, missing};
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{Postgres, Transaction};
use std::collections::HashSet;
use uuid::Uuid;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/workspace", get(get_workspace))
        .route("/workspace/folders", get(list_folders).post(create_folder))
        .route("/workspace/folders/reorder", put(reorder_folders))
        .route(
            "/workspace/folders/{id}",
            patch(update_folder).delete(delete_folder),
        )
        .route("/workspace/folders/{id}/servers", post(assign_server))
        .route(
            "/workspace/folders/{id}/servers/{server_id}",
            delete(unassign_server),
        )
        .route("/workspace/tasks", get(list_tasks).post(create_task))
        .route(
            "/workspace/tasks/{id}",
            patch(update_task).delete(delete_task),
        )
}

#[derive(Deserialize)]
struct CreateFolder {
    workspace_id: Option<Uuid>,
    name: String,
    collapsed: Option<bool>,
}
#[derive(Deserialize)]
struct UpdateFolder {
    workspace_id: Option<Uuid>,
    name: Option<String>,
    collapsed: Option<bool>,
    sort_key: Option<i32>,
}
#[derive(Deserialize)]
struct ReorderFolders {
    folder_ids: Vec<Uuid>,
}
#[derive(Deserialize)]
struct AssignServer {
    server_id: Uuid,
}
#[derive(Deserialize)]
struct CreateTask {
    title: String,
    due: Option<String>,
}
#[derive(Deserialize)]
struct UpdateTask {
    title: Option<String>,
    done: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    due: Option<Value>,
    sort_key: Option<i32>,
}

fn clean_text(raw: &str, max: usize, msg: &'static str) -> Result<String, Error> {
    let s = raw.trim();
    let n = s.chars().count();
    if n == 0 || n > max {
        return Err(bad(msg));
    }
    Ok(s.to_owned())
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

async fn resolve_workspace(
    tx: &mut Transaction<'static, Postgres>,
    uid: Uuid,
    ws_id: Option<Uuid>,
) -> Result<Uuid, Error> {
    if let Some(id) = ws_id {
        let ok: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM app.user_workspaces WHERE id = $1)")
                .bind(id)
                .fetch_one(&mut **tx)
                .await?;
        return if ok { Ok(id) } else { Err(missing()) };
    }
    if let Some(id) = sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM app.user_workspaces ORDER BY sort_key, id LIMIT 1",
    )
    .fetch_optional(&mut **tx)
    .await?
    {
        return Ok(id);
    }
    Ok(sqlx::query_scalar::<_, Uuid>("INSERT INTO app.user_workspaces (owner_user_id, name, sort_key) VALUES ($1, '기본 워크스페이스', 0) RETURNING id").bind(uid).fetch_one(&mut **tx).await?)
}

async fn fetch_workspaces(tx: &mut Transaction<'static, Postgres>) -> Result<Value, Error> {
    Ok(sqlx::query_scalar::<_, Value>("SELECT COALESCE(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'sort_key', sort_key) ORDER BY sort_key, id), '[]'::jsonb) FROM app.user_workspaces").fetch_one(&mut **tx).await?)
}

async fn fetch_folders(tx: &mut Transaction<'static, Postgres>) -> Result<Value, Error> {
    Ok(sqlx::query_scalar::<_, Value>(
        "SELECT COALESCE(jsonb_agg(row_obj ORDER BY sort_key, id), '[]'::jsonb) FROM (\
            SELECT f.sort_key, f.id, jsonb_build_object(\
                'id', f.id, 'workspace_id', f.workspace_id, 'name', f.name, 'sort_key', f.sort_key, 'collapsed', f.collapsed,\
                'server_ids', COALESCE((SELECT jsonb_agg(s.server_id ORDER BY s.sort_key, s.created_at, s.server_id) FROM app.workspace_folder_servers s WHERE s.folder_id = f.id), '[]'::jsonb)\
            ) AS row_obj FROM app.workspace_folders f\
        ) q"
    ).fetch_one(&mut **tx).await?)
}

async fn fetch_folder(tx: &mut Transaction<'static, Postgres>, id: Uuid) -> Result<Value, Error> {
    sqlx::query_scalar::<_, Value>(
        "SELECT jsonb_build_object(\
            'id', f.id, 'workspace_id', f.workspace_id, 'name', f.name, 'sort_key', f.sort_key, 'collapsed', f.collapsed,\
            'server_ids', COALESCE((SELECT jsonb_agg(s.server_id ORDER BY s.sort_key, s.created_at, s.server_id) FROM app.workspace_folder_servers s WHERE s.folder_id = f.id), '[]'::jsonb)\
        ) FROM app.workspace_folders f WHERE f.id = $1"
    ).bind(id).fetch_optional(&mut **tx).await?.ok_or_else(missing)
}

async fn fetch_tasks(tx: &mut Transaction<'static, Postgres>) -> Result<Value, Error> {
    Ok(sqlx::query_scalar::<_, Value>(
        "SELECT COALESCE(jsonb_agg(row_obj ORDER BY done ASC, due_date ASC NULLS LAST, sort_key ASC, created_at DESC, id DESC), '[]'::jsonb) FROM (\
            SELECT t.done, t.due_date, t.sort_key, t.created_at, t.id, jsonb_build_object(\
                'id', t.id, 'title', t.title, 'done', t.done, 'due', t.due_date, 'sort_key', t.sort_key, 'created_at', t.created_at, 'updated_at', t.updated_at\
            ) AS row_obj FROM app.personal_tasks t\
        ) q"
    ).fetch_one(&mut **tx).await?)
}

async fn get_workspace(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let _ = resolve_workspace(&mut tx, uid, None).await?;
    let workspaces = fetch_workspaces(&mut tx).await?;
    let folders = fetch_folders(&mut tx).await?;
    let tasks = fetch_tasks(&mut tx).await?;
    tx.commit().await?;
    Ok(Json(
        json!({ "workspaces": workspaces, "folders": folders, "tasks": tasks }),
    ))
}

async fn list_folders(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, _) = auth(&a, &h).await?;
    let folders = fetch_folders(&mut tx).await?;
    tx.commit().await?;
    Ok(Json(json!({ "folders": folders })))
}

async fn create_folder(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<CreateFolder>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let name = clean_text(&x.name, 80, "폴더 이름은 1~80자여야 합니다.")?;
    let ws_id = resolve_workspace(&mut tx, uid, x.workspace_id).await?;
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO app.workspace_folders (workspace_id, owner_user_id, name, sort_key, collapsed) \
         VALUES ($1, $2, $3, COALESCE((SELECT MAX(sort_key) + 1 FROM app.workspace_folders WHERE workspace_id = $1), 0), $4) RETURNING id"
    ).bind(ws_id).bind(uid).bind(&name).bind(x.collapsed.unwrap_or(false)).fetch_one(&mut *tx).await?;
    audit(&mut tx, uid, "workspace.folder.create", id).await?;
    let folder = fetch_folder(&mut tx, id).await?;
    tx.commit().await?;
    Ok(Json(folder))
}

async fn update_folder(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(x): Json<UpdateFolder>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let name = match x.name {
        Some(v) => Some(clean_text(&v, 80, "폴더 이름은 1~80자여야 합니다.")?),
        None => None,
    };
    if let Some(ws) = x.workspace_id {
        let _ = resolve_workspace(&mut tx, uid, Some(ws)).await?;
    }
    let updated: Option<Uuid> = sqlx::query_scalar(
        "UPDATE app.workspace_folders SET name = COALESCE($2, name), collapsed = COALESCE($3, collapsed), \
         sort_key = COALESCE($4, sort_key), workspace_id = COALESCE($5, workspace_id), updated_at = now() WHERE id = $1 RETURNING id"
    ).bind(id).bind(name).bind(x.collapsed).bind(x.sort_key).bind(x.workspace_id).fetch_optional(&mut *tx).await?;
    if updated.is_none() {
        return Err(missing());
    }
    let folder = fetch_folder(&mut tx, id).await?;
    tx.commit().await?;
    Ok(Json(folder))
}

async fn delete_folder(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let removed: Option<Uuid> =
        sqlx::query_scalar("DELETE FROM app.workspace_folders WHERE id = $1 RETURNING id")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
    if removed.is_none() {
        return Err(missing());
    }
    audit(&mut tx, uid, "workspace.folder.delete", id).await?;
    tx.commit().await?;
    Ok(Json(json!({ "deleted": true, "id": id })))
}

async fn reorder_folders(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<ReorderFolders>,
) -> Result<Json<Value>, Error> {
    let (mut tx, _) = auth(&a, &h).await?;
    if x.folder_ids.is_empty() {
        return Err(bad("정렬할 폴더 목록이 비어 있습니다."));
    }
    let uniq: HashSet<Uuid> = x.folder_ids.iter().copied().collect();
    if uniq.len() != x.folder_ids.len() {
        return Err(bad("중복된 폴더 ID가 포함되어 있습니다."));
    }
    let cnt: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM app.workspace_folders WHERE id = ANY($1::uuid[])")
            .bind(&x.folder_ids)
            .fetch_one(&mut *tx)
            .await?;
    if cnt as usize != x.folder_ids.len() {
        return Err(missing());
    }
    sqlx::query("UPDATE app.workspace_folders f SET sort_key = (u.ord - 1)::int, updated_at = now() FROM UNNEST($1::uuid[]) WITH ORDINALITY AS u(id, ord) WHERE f.id = u.id")
        .bind(&x.folder_ids).execute(&mut *tx).await?;
    let folders = fetch_folders(&mut tx).await?;
    tx.commit().await?;
    Ok(Json(json!({ "folders": folders })))
}

async fn assign_server(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(x): Json<AssignServer>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let ok: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM app.workspace_folders WHERE id = $1)")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
    if !ok {
        return Err(missing());
    }
    sqlx::query(
        "INSERT INTO app.workspace_folder_servers (folder_id, server_id, owner_user_id, sort_key) \
         VALUES ($1, $2, $3, COALESCE((SELECT MAX(sort_key) + 1 FROM app.workspace_folder_servers WHERE folder_id = $1), 0)) \
         ON CONFLICT (folder_id, server_id) DO NOTHING"
    ).bind(id).bind(x.server_id).bind(uid).execute(&mut *tx).await?;
    let folder = fetch_folder(&mut tx, id).await?;
    tx.commit().await?;
    Ok(Json(folder))
}

async fn unassign_server(
    State(a): State<App>,
    h: HeaderMap,
    Path((id, server_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, Error> {
    let (mut tx, _) = auth(&a, &h).await?;
    let removed: Option<Uuid> = sqlx::query_scalar("DELETE FROM app.workspace_folder_servers WHERE folder_id = $1 AND server_id = $2 RETURNING server_id")
        .bind(id).bind(server_id).fetch_optional(&mut *tx).await?;
    if removed.is_none() {
        return Err(missing());
    }
    let folder = fetch_folder(&mut tx, id).await?;
    tx.commit().await?;
    Ok(Json(folder))
}

async fn list_tasks(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, _) = auth(&a, &h).await?;
    let tasks = fetch_tasks(&mut tx).await?;
    tx.commit().await?;
    Ok(Json(json!({ "tasks": tasks })))
}

async fn create_task(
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

async fn update_task(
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

async fn delete_task(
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

// PATCH distinguishes an omitted deadline from an explicit null.
fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}
