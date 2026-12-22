use axum::extract::{Path, Query, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, conflict};

pub(super) mod content;
pub(super) mod lifecycle;
pub(super) mod store;

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/vault/entries", get(list_entries).post(create_entry))
        .route("/vault/entries/{id}", get(get_entry))
        .route(
            "/vault/entries/{id}/content",
            get(content::download).put(content::upload),
        )
        .route("/vault/entries/{id}/move", patch(lifecycle::move_entry))
        .route("/vault/entries/{id}/trash", post(lifecycle::trash_entry))
        .route(
            "/vault/entries/{id}/restore",
            post(lifecycle::restore_entry),
        )
        .route("/vault/entries/{id}/purge", post(lifecycle::purge_entry))
}

#[derive(Deserialize)]
struct ListQuery {
    limit: Option<i64>,
    after: Option<String>,
    parent_id: Option<String>,
}

#[derive(Deserialize)]
struct CreateEntryInput {
    parent_id: Option<String>,
    name: String,
    kind: String,
}

async fn list_entries(
    State(a): State<App>,
    h: axum::http::HeaderMap,
    Query(query): Query<ListQuery>,
) -> Result<Json<Value>, Error> {
    let limit = query.limit.unwrap_or(100);
    if !(1..=500).contains(&limit) {
        return Err(bad("limit 값은 1 이상 500 이하여야 합니다."));
    }
    let after = query
        .after
        .as_deref()
        .map(|raw| Uuid::parse_str(raw).map_err(|_| bad("after 커서가 올바르지 않습니다.")))
        .transpose()?;
    let parent_id = query
        .parent_id
        .as_deref()
        .map(|raw| Uuid::parse_str(raw).map_err(|_| bad("parent_id 값이 올바르지 않습니다.")))
        .transpose()?;

    let (mut tx, uid) = auth(&a, &h).await?;
    let vault_id = store::personal_vault(&mut tx, uid).await?;
    if let Some(parent_id) = parent_id {
        store::ensure_parent(&mut tx, vault_id, uid, parent_id).await?;
    }
    let mut entries = store::list(&mut tx, vault_id, parent_id, after, limit + 1).await?;
    let next_cursor = if entries.len() as i64 > limit {
        entries.pop();
        entries
            .last()
            .and_then(|entry| entry.get("id"))
            .and_then(Value::as_str)
            .map(str::to_owned)
    } else {
        None
    };
    tx.commit().await?;
    Ok(Json(
        json!({"entries": entries, "next_cursor": next_cursor}),
    ))
}

async fn create_entry(
    State(a): State<App>,
    h: axum::http::HeaderMap,
    Json(input): Json<CreateEntryInput>,
) -> Result<Response, Error> {
    if input.kind != "folder" && input.kind != "file" {
        return Err(bad("kind는 folder 또는 file이어야 합니다."));
    }
    let parent_id = input
        .parent_id
        .as_deref()
        .map(|raw| Uuid::parse_str(raw).map_err(|_| bad("parent_id 값이 올바르지 않습니다.")))
        .transpose()?;
    let (mut tx, uid) = auth(&a, &h).await?;
    let vault_id = store::personal_vault(&mut tx, uid).await?;
    let entry = store::create(&mut tx, uid, vault_id, parent_id, &input.name, &input.kind).await?;
    tx.commit().await?;

    let id = entry
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| conflict("생성된 항목 ID를 확인할 수 없습니다."))?;
    let location = format!("/api/v1/vault/entries/{id}");
    let mut response = (StatusCode::CREATED, Json(entry)).into_response();
    response.headers_mut().insert(
        header::LOCATION,
        HeaderValue::from_str(&location).map_err(|_| conflict("Location을 만들 수 없습니다."))?,
    );
    response
        .headers_mut()
        .insert(header::ETAG, HeaderValue::from_static("\"1\""));
    Ok(response)
}

async fn get_entry(
    State(a): State<App>,
    h: axum::http::HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    store::personal_vault(&mut tx, uid).await?;
    let entry = store::get(&mut tx, id).await?;
    tx.commit().await?;
    Ok(Json(entry))
}
