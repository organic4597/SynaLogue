//! Personal 문서함 static files (`/files`): upload, list, download, rename, trash.
//! Invariant: every query runs in the caller's RLS transaction, and each stored
//! byte is counted in `app.user_storage_quotas`.

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Multipart, Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, header};
use axum::response::Response;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::attachments::{
    build_content_disposition, fetch_quota_json, over_quota, quota_row, require_synalogue_header,
};
use super::catalog::validate_vault_rel_path;
use crate::platform::{App, Error, Tx, auth, bad, conflict, missing};

mod filetype;

// Cloudflare refuses request bodies over 100 MB; leave room for the multipart framing.
const MAX_FILE_BYTES: usize = 95 * 1024 * 1024;
const MULTIPART_OVERHEAD_BYTES: usize = 2 * 1024 * 1024;
const DUPLICATE: &str = "같은 폴더에 같은 이름의 파일이 이미 있습니다.";
const UNSUPPORTED: &str = "지원하지 않는 파일이거나 내용이 확장자와 다릅니다.";

macro_rules! file_json {
    () => {
        "jsonb_build_object('id', id, 'folder', folder, 'name', name, 'size', size_bytes, \
         'content_type', content_type, 'created_at', created_at, 'updated_at', updated_at, \
         'trashed', trashed_at IS NOT NULL)"
    };
}

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route(
            "/files",
            get(list_files)
                .post(upload_file)
                .layer(DefaultBodyLimit::max(
                    MAX_FILE_BYTES + MULTIPART_OVERHEAD_BYTES,
                )),
        )
        .route("/files/{id}", patch(update_file).delete(delete_file))
        .route("/files/{id}/content", get(download_file))
        .route("/files/{id}/trash", post(trash_file))
        .route("/files/{id}/restore", post(restore_file))
}

fn file_name(raw: &str) -> Result<(String, String), Error> {
    let hidden_control = |c: char| matches!(c, '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{061C}' | '\u{FEFF}');
    if raw.trim() != raw
        || raw.starts_with('.')
        || raw.chars().any(hidden_control)
        || synalogue_vault_core::validate_name(raw).is_err()
    {
        return Err(bad("올바른 파일 이름이 아닙니다."));
    }
    let ext = filetype::extension(raw)
        .filter(|ext| filetype::content_type_for(ext).is_some())
        .ok_or_else(|| bad(UNSUPPORTED))?;
    Ok((raw.to_string(), ext))
}

fn duplicate(error: sqlx::Error) -> Error {
    match error.as_database_error() {
        Some(d) if d.is_unique_violation() => conflict(DUPLICATE),
        _ => error.into(),
    }
}

async fn name_taken(tx: &mut Tx, folder: &str, name: &str, except: Uuid) -> Result<bool, Error> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM app.library_files WHERE trashed_at IS NULL \
         AND lower(folder) = lower($1) AND lower(name) = lower($2) AND id <> $3)",
    )
    .bind(folder)
    .bind(name)
    .bind(except)
    .fetch_one(&mut **tx)
    .await?)
}

async fn fetch_file(tx: &mut Tx, id: Uuid) -> Result<Value, Error> {
    sqlx::query_scalar(concat!(
        "SELECT ",
        file_json!(),
        " FROM app.library_files WHERE id = $1"
    ))
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(missing)
}

async fn audit(tx: &mut Tx, uid: Uuid, action: &str, id: Uuid) -> Result<(), Error> {
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(uid)
        .bind(action)
        .bind(id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// The shared quota view, with this endpoint's own per-file cap.
async fn file_quota(tx: &mut Tx, uid: Uuid) -> Result<Option<Value>, Error> {
    let mut quota = fetch_quota_json(tx, uid).await?;
    if let Some(quota) = quota.as_mut() {
        quota["max_file_bytes"] = json!(MAX_FILE_BYTES);
    }
    Ok(quota)
}

#[derive(Deserialize)]
struct ListQuery {
    #[serde(default)]
    trashed: bool,
}

async fn list_files(
    State(a): State<App>,
    h: HeaderMap,
    Query(query): Query<ListQuery>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let files: Value = sqlx::query_scalar(concat!(
        "SELECT COALESCE(jsonb_agg(",
        file_json!(),
        " ORDER BY created_at DESC, id DESC), '[]'::jsonb) FROM app.library_files \
         WHERE (trashed_at IS NOT NULL) = $1"
    ))
    .bind(query.trashed)
    .fetch_one(&mut *tx)
    .await?;
    let quota = file_quota(&mut tx, uid).await?;
    tx.commit().await?;
    Ok(Json(json!({"files": files, "quota": quota})))
}

async fn upload_file(
    State(a): State<App>,
    h: HeaderMap,
    mut mp: Multipart,
) -> Result<Json<Value>, Error> {
    require_synalogue_header(&h)?;
    // Refuse early so that no transaction stays open while the body streams in.
    {
        let (mut tx, uid) = auth(&a, &h).await?;
        if over_quota(quota_row(&mut tx, uid, false).await?, 0) {
            return Err(conflict("저장 용량 한도를 초과했습니다."));
        }
        tx.commit().await?;
    }

    let broken = |_| bad("멀티파트 파일 요청을 해석하지 못했습니다.");
    let mut folder: Option<String> = None;
    let mut file: Option<(String, String, Vec<u8>)> = None;
    while let Some(mut field) = mp.next_field().await.map_err(broken)? {
        match field.name() {
            Some("folder") if folder.is_none() && file.is_none() => {
                let mut raw = Vec::new();
                while let Some(chunk) = field.chunk().await.map_err(broken)? {
                    if raw.len() + chunk.len() > 4096 {
                        return Err(bad("경로 길이가 허용 한도(1024바이트)를 초과했습니다."));
                    }
                    raw.extend_from_slice(&chunk);
                }
                let raw =
                    String::from_utf8(raw).map_err(|_| bad("올바른 폴더 경로가 아닙니다."))?;
                folder = Some(validate_vault_rel_path(&raw, true)?);
            }
            Some("file") if file.is_none() => {
                // Name and extension are checked before the bytes are read.
                let (name, ext) = file_name(field.file_name().unwrap_or(""))?;
                let mut data = Vec::new();
                while let Some(chunk) = field.chunk().await.map_err(broken)? {
                    if data.len().saturating_add(chunk.len()) > MAX_FILE_BYTES {
                        return Err(bad("파일 크기는 최대 95MiB까지 업로드할 수 있습니다."));
                    }
                    data.extend_from_slice(&chunk);
                }
                file = Some((name, ext, data));
            }
            _ => return Err(bad("'folder' 다음에 'file' 하나만 전송할 수 있습니다.")),
        }
    }
    let folder = folder.unwrap_or_default();
    let Some((name, ext, data)) = file else {
        return Err(bad("업로드할 파일('file' 필드)이 필요합니다."));
    };
    let content_type = filetype::content_type_for(&ext).ok_or_else(|| bad(UNSUPPORTED))?;
    let size = i64::try_from(data.len()).map_err(|_| bad(UNSUPPORTED))?;
    // Inflating a container is CPU work; keep it off the async workers.
    let (matches, data) =
        tokio::task::spawn_blocking(move || (filetype::content_matches(&ext, &data), data))
            .await
            .map_err(|_| bad(UNSUPPORTED))?;
    if !matches {
        return Err(bad(UNSUPPORTED));
    }

    let (mut tx, uid) = auth(&a, &h).await?;
    if over_quota(quota_row(&mut tx, uid, true).await?, size) {
        return Err(conflict("저장 용량 한도를 초과했습니다."));
    }
    if name_taken(&mut tx, &folder, &name, Uuid::nil()).await? {
        return Err(conflict(DUPLICATE));
    }
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO app.library_files (owner_id, folder, name, content_type, size_bytes, data) \
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
    )
    .bind(uid)
    .bind(&folder)
    .bind(&name)
    .bind(content_type)
    .bind(size)
    .bind(data.as_slice())
    .fetch_one(&mut *tx)
    .await
    .map_err(duplicate)?;
    sqlx::query(
        "UPDATE app.user_storage_quotas SET used_bytes = used_bytes + $2 WHERE user_id = $1",
    )
    .bind(uid)
    .bind(size)
    .execute(&mut *tx)
    .await?;
    audit(&mut tx, uid, "file.upload", id).await?;
    let saved = fetch_file(&mut tx, id).await?;
    tx.commit().await?;
    Ok(Json(saved))
}

async fn download_file(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Response, Error> {
    let (mut tx, _) = auth(&a, &h).await?;
    let (name, content_type, data): (String, String, Vec<u8>) =
        sqlx::query_as("SELECT name, content_type, data FROM app.library_files WHERE id = $1")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(missing)?;
    tx.commit().await?;

    let length = data.len();
    let mut res = Response::new(Body::from(data));
    let headers = res.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(&content_type)
            .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        build_content_disposition(&name),
    );
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(length));
    for (key, value) in [
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::CACHE_CONTROL, "private, no-store"),
        (
            header::CONTENT_SECURITY_POLICY,
            "default-src 'none'; sandbox",
        ),
        (header::REFERRER_POLICY, "no-referrer"),
    ] {
        headers.insert(key, HeaderValue::from_static(value));
    }
    Ok(res)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateInput {
    folder: Option<String>,
    name: Option<String>,
}

async fn update_file(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(input): Json<UpdateInput>,
) -> Result<Json<Value>, Error> {
    require_synalogue_header(&h)?;
    let (mut tx, uid) = auth(&a, &h).await?;
    let (old_folder, old_name, trashed): (String, String, bool) = sqlx::query_as(
        "SELECT folder, name, trashed_at IS NOT NULL FROM app.library_files WHERE id = $1 FOR UPDATE",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;
    if trashed {
        return Err(conflict("휴지통에 있는 파일은 변경할 수 없습니다."));
    }
    let folder = match input.folder {
        Some(raw) => validate_vault_rel_path(&raw, true)?,
        None => old_folder,
    };
    let name = match input.name {
        Some(raw) => {
            let (name, ext) = file_name(&raw)?;
            if filetype::extension(&old_name) != Some(ext) {
                return Err(bad("확장자는 바꿀 수 없습니다."));
            }
            name
        }
        None => old_name,
    };
    if name_taken(&mut tx, &folder, &name, id).await? {
        return Err(conflict(DUPLICATE));
    }
    sqlx::query(
        "UPDATE app.library_files SET folder = $2, name = $3, updated_at = now() WHERE id = $1",
    )
    .bind(id)
    .bind(&folder)
    .bind(&name)
    .execute(&mut *tx)
    .await
    .map_err(duplicate)?;
    audit(&mut tx, uid, "file.update", id).await?;
    let saved = fetch_file(&mut tx, id).await?;
    tx.commit().await?;
    Ok(Json(saved))
}

async fn trash_file(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    require_synalogue_header(&h)?;
    let (mut tx, uid) = auth(&a, &h).await?;
    sqlx::query(
        "UPDATE app.library_files SET trashed_at = COALESCE(trashed_at, now()) WHERE id = $1",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?;
    let saved = fetch_file(&mut tx, id).await?;
    audit(&mut tx, uid, "file.trash", id).await?;
    tx.commit().await?;
    Ok(Json(saved))
}

async fn restore_file(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    require_synalogue_header(&h)?;
    let (mut tx, uid) = auth(&a, &h).await?;
    let (folder, name): (String, String) =
        sqlx::query_as("SELECT folder, name FROM app.library_files WHERE id = $1 FOR UPDATE")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(missing)?;
    if name_taken(&mut tx, &folder, &name, id).await? {
        return Err(conflict(DUPLICATE));
    }
    sqlx::query("UPDATE app.library_files SET trashed_at = NULL WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(duplicate)?;
    audit(&mut tx, uid, "file.restore", id).await?;
    let saved = fetch_file(&mut tx, id).await?;
    tx.commit().await?;
    Ok(Json(saved))
}

async fn delete_file(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    require_synalogue_header(&h)?;
    let (mut tx, uid) = auth(&a, &h).await?;
    quota_row(&mut tx, uid, true).await?;
    let size: Option<i64> = sqlx::query_scalar(
        "DELETE FROM app.library_files WHERE id = $1 AND trashed_at IS NOT NULL RETURNING size_bytes",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(size) = size else {
        fetch_file(&mut tx, id).await?;
        return Err(conflict(
            "먼저 휴지통으로 이동한 뒤 영구 삭제할 수 있습니다.",
        ));
    };
    sqlx::query("UPDATE app.user_storage_quotas SET used_bytes = GREATEST(0, used_bytes - $2) WHERE user_id = $1")
        .bind(uid)
        .bind(size)
        .execute(&mut *tx)
        .await?;
    audit(&mut tx, uid, "file.delete", id).await?;
    let quota = file_quota(&mut tx, uid).await?;
    tx.commit().await?;
    Ok(Json(json!({"deleted": true, "id": id, "quota": quota})))
}

/// Moves live and trashed files along with a catalog folder rename, matching
/// the note paths' case-sensitive prefix rule. Returns how many moved.
pub(super) async fn move_folder(tx: &mut Tx, from: &str, to: &str) -> Result<usize, Error> {
    // Shallowest first: moving a folder up can free a name a deeper file needs.
    let rows: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT id, folder FROM app.library_files \
         WHERE folder = $1 OR left(folder, char_length($1) + 1) = $1 || '/' \
         ORDER BY char_length(folder), id FOR UPDATE",
    )
    .bind(from)
    .fetch_all(&mut **tx)
    .await?;
    for (id, folder) in &rows {
        let rest = folder[from.len()..].trim_start_matches('/');
        let moved = [to, rest]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("/");
        if moved.len() > 1024 {
            return Err(bad("경로 길이가 허용 한도(1024바이트)를 초과했습니다."));
        }
        sqlx::query("UPDATE app.library_files SET folder = $2, updated_at = now() WHERE id = $1")
            .bind(id)
            .bind(&moved)
            .execute(&mut **tx)
            .await
            .map_err(duplicate)?;
    }
    Ok(rows.len())
}
