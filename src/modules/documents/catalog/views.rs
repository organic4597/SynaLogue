use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, conflict, missing};

use super::items::{
    de_opt_field, ensure_owned_note, validate_due_filter, validate_sort, validate_status,
};

#[derive(Deserialize)]
pub(super) struct SavedViewCreateInput {
    name: String,
    #[serde(default)]
    query_text: String,
    status_filter: Option<String>,
    tag_filter: Option<String>,
    due_filter: Option<String>,
    parent_note_id: Option<Uuid>,
    #[serde(default)]
    include_trashed: bool,
    sort_by: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct SavedViewUpdateInput {
    name: Option<String>,
    query_text: Option<String>,
    #[serde(default, deserialize_with = "de_opt_field")]
    status_filter: Option<Option<String>>,
    #[serde(default, deserialize_with = "de_opt_field")]
    tag_filter: Option<Option<String>>,
    due_filter: Option<String>,
    #[serde(default, deserialize_with = "de_opt_field")]
    parent_note_id: Option<Option<Uuid>>,
    include_trashed: Option<bool>,
    sort_by: Option<String>,
}

fn validate_view_name(raw: &str) -> Result<String, Error> {
    let s = raw.trim();
    let len = s.chars().count();
    if len == 0 || len > 80 {
        return Err(bad("저장된 보기 이름은 1~80자여야 합니다."));
    }
    Ok(s.to_string())
}

pub(super) async fn list_views(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let views: Vec<Value> = sqlx::query_scalar::<_, Value>(
        "SELECT jsonb_build_object(
             'id', v.id,
             'name', v.name,
             'query_text', v.query_text,
             'status_filter', v.status_filter,
             'tag_filter', v.tag_filter,
             'due_filter', v.due_filter,
             'parent_note_id', v.parent_note_id,
             'include_trashed', v.include_trashed,
             'sort_by', v.sort_by,
             'created_at', to_jsonb(v.created_at),
             'updated_at', to_jsonb(v.updated_at)
         )
         FROM app.catalog_saved_views v
         WHERE v.owner_id = $1
         ORDER BY v.updated_at DESC, v.id DESC",
    )
    .bind(uid)
    .fetch_all(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!({ "views": views })))
}

pub(super) async fn create_view(
    State(a): State<App>,
    h: HeaderMap,
    Json(input): Json<SavedViewCreateInput>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let name = validate_view_name(&input.name)?;
    let query_text = input.query_text.trim().to_string();
    if query_text.chars().count() > 200 {
        return Err(bad("검색어는 200자 이하여야 합니다."));
    }
    let status_filter = match input.status_filter.as_deref().map(str::trim) {
        None | Some("") | Some("all") => None,
        Some(s) => Some(validate_status(s)?.to_string()),
    };
    let tag_filter = match input.tag_filter.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(t) if t.chars().count() <= 40 => Some(t.to_string()),
        Some(_) => return Err(bad("태그 필터는 40자 이하여야 합니다.")),
    };
    let due_filter = validate_due_filter(input.due_filter.as_deref().unwrap_or("all"))?;
    let (sort_by, _) = validate_sort(input.sort_by.as_deref().unwrap_or("updated_desc"))?;

    if let Some(pid) = input.parent_note_id {
        let _ = ensure_owned_note(&mut tx, pid, uid).await?;
    }

    let dup: bool = sqlx::query_scalar(
        "SELECT EXISTS (
             SELECT 1 FROM app.catalog_saved_views
             WHERE owner_id = $1 AND name = $2
         )",
    )
    .bind(uid)
    .bind(&name)
    .fetch_one(&mut *tx)
    .await?;
    if dup {
        return Err(conflict("같은 이름의 저장된 보기가 이미 존재합니다."));
    }

    let view: Value = sqlx::query_scalar::<_, Value>(
        "INSERT INTO app.catalog_saved_views (
             owner_id, name, query_text, status_filter, tag_filter,
             due_filter, parent_note_id, include_trashed, sort_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING jsonb_build_object(
             'id', id,
             'name', name,
             'query_text', query_text,
             'status_filter', status_filter,
             'tag_filter', tag_filter,
             'due_filter', due_filter,
             'parent_note_id', parent_note_id,
             'include_trashed', include_trashed,
             'sort_by', sort_by,
             'created_at', to_jsonb(created_at),
             'updated_at', to_jsonb(updated_at)
         )",
    )
    .bind(uid)
    .bind(name)
    .bind(query_text)
    .bind(status_filter)
    .bind(tag_filter)
    .bind(due_filter)
    .bind(input.parent_note_id)
    .bind(input.include_trashed)
    .bind(sort_by)
    .fetch_one(&mut *tx)
    .await?;

    if let Some(id_str) = view.get("id").and_then(Value::as_str)
        && let Ok(view_id) = Uuid::parse_str(id_str)
    {
        sqlx::query(
            "INSERT INTO app.audit_logs (actor_id, action, target_id)
             VALUES ($1, 'catalog.view.create', $2)",
        )
        .bind(uid)
        .bind(view_id)
        .execute(&mut *tx)
        .await?;
    }

    tx.commit().await?;
    Ok(Json(view))
}

pub(super) async fn update_view(
    State(a): State<App>,
    h: HeaderMap,
    Path(view_id): Path<Uuid>,
    Json(input): Json<SavedViewUpdateInput>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let cur = sqlx::query(
        "SELECT name, query_text, status_filter, tag_filter, due_filter,
                parent_note_id, include_trashed, sort_by
         FROM app.catalog_saved_views
         WHERE id = $1 AND owner_id = $2",
    )
    .bind(view_id)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    let next_name = match input.name.as_deref() {
        Some(n) => validate_view_name(n)?,
        None => cur.try_get("name")?,
    };
    let next_query = match input.query_text {
        Some(q) => {
            let trimmed = q.trim().to_string();
            if trimmed.chars().count() > 200 {
                return Err(bad("검색어는 200자 이하여야 합니다."));
            }
            trimmed
        }
        None => cur.try_get("query_text")?,
    };
    let next_status: Option<String> = match input.status_filter {
        Some(None) => None,
        Some(Some(s)) if matches!(s.trim(), "" | "all") => None,
        Some(Some(s)) => Some(validate_status(&s)?.to_string()),
        None => cur.try_get("status_filter")?,
    };
    let next_tag: Option<String> = match input.tag_filter {
        Some(None) => None,
        Some(Some(t)) if t.trim().is_empty() => None,
        Some(Some(t)) if t.trim().chars().count() <= 40 => Some(t.trim().to_string()),
        Some(Some(_)) => return Err(bad("태그 필터는 40자 이하여야 합니다.")),
        None => cur.try_get("tag_filter")?,
    };
    let next_due = match input.due_filter.as_deref() {
        Some(d) => validate_due_filter(d)?.to_string(),
        None => cur.try_get("due_filter")?,
    };
    let next_parent: Option<Uuid> = match input.parent_note_id {
        Some(v) => v,
        None => cur.try_get("parent_note_id")?,
    };
    let next_trashed: bool = match input.include_trashed {
        Some(v) => v,
        None => cur.try_get("include_trashed")?,
    };
    let next_sort = match input.sort_by.as_deref() {
        Some(s) => validate_sort(s)?.0.to_string(),
        None => cur.try_get("sort_by")?,
    };

    if let Some(pid) = next_parent {
        let _ = ensure_owned_note(&mut tx, pid, uid).await?;
    }

    let dup: bool = sqlx::query_scalar(
        "SELECT EXISTS (
             SELECT 1 FROM app.catalog_saved_views
             WHERE owner_id = $1 AND name = $2 AND id <> $3
         )",
    )
    .bind(uid)
    .bind(&next_name)
    .bind(view_id)
    .fetch_one(&mut *tx)
    .await?;
    if dup {
        return Err(conflict("같은 이름의 저장된 보기가 이미 존재합니다."));
    }

    let view: Value = sqlx::query_scalar::<_, Value>(
        "UPDATE app.catalog_saved_views
         SET name = $3,
             query_text = $4,
             status_filter = $5,
             tag_filter = $6,
             due_filter = $7,
             parent_note_id = $8,
             include_trashed = $9,
             sort_by = $10,
             updated_at = now()
         WHERE id = $1 AND owner_id = $2
         RETURNING jsonb_build_object(
             'id', id,
             'name', name,
             'query_text', query_text,
             'status_filter', status_filter,
             'tag_filter', tag_filter,
             'due_filter', due_filter,
             'parent_note_id', parent_note_id,
             'include_trashed', include_trashed,
             'sort_by', sort_by,
             'created_at', to_jsonb(created_at),
             'updated_at', to_jsonb(updated_at)
         )",
    )
    .bind(view_id)
    .bind(uid)
    .bind(next_name)
    .bind(next_query)
    .bind(next_status)
    .bind(next_tag)
    .bind(next_due)
    .bind(next_parent)
    .bind(next_trashed)
    .bind(next_sort)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    sqlx::query(
        "INSERT INTO app.audit_logs (actor_id, action, target_id)
         VALUES ($1, 'catalog.view.update', $2)",
    )
    .bind(uid)
    .bind(view_id)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(view))
}

pub(super) async fn delete_view(
    State(a): State<App>,
    h: HeaderMap,
    Path(view_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let deleted: Option<Uuid> = sqlx::query_scalar(
        "DELETE FROM app.catalog_saved_views
         WHERE id = $1 AND owner_id = $2
         RETURNING id",
    )
    .bind(view_id)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?;

    let Some(id) = deleted else {
        return Err(missing());
    };

    sqlx::query(
        "INSERT INTO app.audit_logs (actor_id, action, target_id)
         VALUES ($1, 'catalog.view.delete', $2)",
    )
    .bind(uid)
    .bind(id)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!({ "ok": true, "id": id })))
}
