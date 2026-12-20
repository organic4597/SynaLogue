//! Personal workspace domain: user-scoped server organization folders and personal tasks.
//!
//! Public entry points: `routes`.
//! Invariant: workspaces and folders are personal organizational views only and never grant
//! server or channel authorization.

use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::routing::{delete, get, patch, post, put};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, missing};

mod folders;
mod tasks;

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/workspace", get(get_workspace))
        .route(
            "/workspace/folders",
            get(folders::list_folders).post(folders::create_folder),
        )
        .route("/workspace/folders/reorder", put(folders::reorder_folders))
        .route(
            "/workspace/folders/{id}",
            patch(folders::update_folder).delete(folders::delete_folder),
        )
        .route(
            "/workspace/folders/{id}/servers",
            post(folders::assign_server),
        )
        .route(
            "/workspace/folders/{id}/servers/{server_id}",
            delete(folders::unassign_server),
        )
        .route(
            "/workspace/tasks",
            get(tasks::list_tasks).post(tasks::create_task),
        )
        .route(
            "/workspace/tasks/{id}",
            patch(tasks::update_task).delete(tasks::delete_task),
        )
}

pub(super) fn clean_text(raw: &str, max: usize, msg: &'static str) -> Result<String, Error> {
    let s = raw.trim();
    let n = s.chars().count();
    if n == 0 || n > max {
        return Err(bad(msg));
    }
    Ok(s.to_owned())
}

pub(super) async fn audit(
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

pub(super) async fn resolve_workspace(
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

pub(super) async fn fetch_workspaces(
    tx: &mut Transaction<'static, Postgres>,
) -> Result<Value, Error> {
    Ok(sqlx::query_scalar::<_, Value>("SELECT COALESCE(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'sort_key', sort_key) ORDER BY sort_key, id), '[]'::jsonb) FROM app.user_workspaces").fetch_one(&mut **tx).await?)
}

pub(super) async fn fetch_folders(tx: &mut Transaction<'static, Postgres>) -> Result<Value, Error> {
    Ok(sqlx::query_scalar::<_, Value>(
        "SELECT COALESCE(jsonb_agg(row_obj ORDER BY sort_key, id), '[]'::jsonb) FROM (\
            SELECT f.sort_key, f.id, jsonb_build_object(\
                'id', f.id, 'workspace_id', f.workspace_id, 'name', f.name, 'sort_key', f.sort_key, 'collapsed', f.collapsed,\
                'server_ids', COALESCE((SELECT jsonb_agg(s.server_id ORDER BY s.sort_key, s.created_at, s.server_id) FROM app.workspace_folder_servers s WHERE s.folder_id = f.id), '[]'::jsonb)\
            ) AS row_obj FROM app.workspace_folders f\
        ) q"
    ).fetch_one(&mut **tx).await?)
}

pub(super) async fn fetch_folder(
    tx: &mut Transaction<'static, Postgres>,
    id: Uuid,
) -> Result<Value, Error> {
    sqlx::query_scalar::<_, Value>(
        "SELECT jsonb_build_object(\
            'id', f.id, 'workspace_id', f.workspace_id, 'name', f.name, 'sort_key', f.sort_key, 'collapsed', f.collapsed,\
            'server_ids', COALESCE((SELECT jsonb_agg(s.server_id ORDER BY s.sort_key, s.created_at, s.server_id) FROM app.workspace_folder_servers s WHERE s.folder_id = f.id), '[]'::jsonb)\
        ) FROM app.workspace_folders f WHERE f.id = $1"
    ).bind(id).fetch_optional(&mut **tx).await?.ok_or_else(missing)
}

pub(super) async fn fetch_tasks(tx: &mut Transaction<'static, Postgres>) -> Result<Value, Error> {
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

// PATCH distinguishes an omitted deadline from an explicit null.
pub(super) fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}
