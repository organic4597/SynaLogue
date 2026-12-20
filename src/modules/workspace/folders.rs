use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, missing};

use super::{audit, clean_text, fetch_folder, fetch_folders, resolve_workspace};

#[derive(Deserialize)]
pub(super) struct CreateFolder {
    workspace_id: Option<Uuid>,
    name: String,
    collapsed: Option<bool>,
}
#[derive(Deserialize)]
pub(super) struct UpdateFolder {
    workspace_id: Option<Uuid>,
    name: Option<String>,
    collapsed: Option<bool>,
    sort_key: Option<i32>,
}
#[derive(Deserialize)]
pub(super) struct ReorderFolders {
    folder_ids: Vec<Uuid>,
}
#[derive(Deserialize)]
pub(super) struct AssignServer {
    server_id: Uuid,
}

pub(super) async fn list_folders(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, _) = auth(&a, &h).await?;
    let folders = fetch_folders(&mut tx).await?;
    tx.commit().await?;
    Ok(Json(json!({ "folders": folders })))
}

pub(super) async fn create_folder(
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

pub(super) async fn update_folder(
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

pub(super) async fn delete_folder(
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

pub(super) async fn reorder_folders(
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

pub(super) async fn assign_server(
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

pub(super) async fn unassign_server(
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
