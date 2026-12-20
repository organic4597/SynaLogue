use crate::platform::{App, Error, auth, bad, conflict, forbidden, missing};
use axum::body::{Body, Bytes};
use axum::extract::DefaultBodyLimit;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::http::{HeaderValue, header};
use axum::response::Response;
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

const SERVER_QUOTA_BYTES: i64 = 10 * 1024 * 1024 * 1024;
const MAX_FILE_BYTES: i64 = 100 * 1024 * 1024;
const MAX_UPLOAD_BODY_BYTES: usize = 105 * 1024 * 1024;
const MAX_FILES_PER_MESSAGE: i64 = 10;

#[derive(Deserialize)]
struct ListFilesQuery {
    message_id: Option<Uuid>,
}

struct ChannelInfo {
    project_id: Option<Uuid>,
    archived: bool,
    project_quota_bytes: Option<i64>,
}

struct MultipartFile<'a> {
    filename: String,
    content_type: String,
    data: &'a [u8],
}

pub fn routes() -> Router<App> {
    let upload_route = Router::new()
        .route(
            "/servers/{sid}/channels/{cid}/messages/{mid}/files",
            get(list_message_files).post(upload_message_file),
        )
        .layer(DefaultBodyLimit::max(MAX_UPLOAD_BODY_BYTES));

    Router::new()
        .route(
            "/servers/{sid}/channels/{cid}/files",
            get(list_channel_files),
        )
        .route(
            "/servers/{sid}/channels/{cid}/files/{fid}",
            get(download_file).delete(delete_file),
        )
        .route(
            "/servers/{sid}/channels/{cid}/files/{fid}/download",
            get(download_file),
        )
        .merge(upload_route)
}

async fn fetch_channel_info(
    tx: &mut Transaction<'static, Postgres>,
    sid: Uuid,
    cid: Uuid,
) -> Result<ChannelInfo, Error> {
    let row = sqlx::query(
        "SELECT c.project_id, COALESCE(p.archived, false) AS archived, p.quota_bytes
           FROM app.team_channels c
           LEFT JOIN app.team_projects p
             ON p.id = c.project_id AND p.server_id = c.server_id
          WHERE c.id = $1 AND c.server_id = $2",
    )
    .bind(cid)
    .bind(sid)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(missing)?;

    Ok(ChannelInfo {
        project_id: row.try_get("project_id")?,
        archived: row.try_get("archived")?,
        project_quota_bytes: row.try_get("quota_bytes")?,
    })
}

async fn read_quota_usage(
    tx: &mut Transaction<'static, Postgres>,
    sid: Uuid,
    info: &ChannelInfo,
) -> Result<(i64, i64, Option<i64>), Error> {
    let server_row = sqlx::query(
        "SELECT quota_bytes, used_bytes
           FROM app.team_server_quotas
          WHERE server_id = $1",
    )
    .bind(sid)
    .fetch_optional(&mut **tx)
    .await?;

    let (server_quota, server_used) = match server_row {
        Some(r) => (
            r.try_get::<i64, _>("quota_bytes")?,
            r.try_get::<i64, _>("used_bytes")?,
        ),
        None => (SERVER_QUOTA_BYTES, 0),
    };

    let project_used = if let Some(pid) = info.project_id {
        let used = sqlx::query_scalar::<_, i64>(
            "SELECT COALESCE(SUM(f.size_bytes), 0)::bigint
               FROM app.team_files f
               JOIN app.team_channels c
                 ON c.id = f.channel_id AND c.server_id = f.server_id
              WHERE f.server_id = $1 AND c.project_id = $2",
        )
        .bind(sid)
        .bind(pid)
        .fetch_one(&mut **tx)
        .await?;
        Some(used)
    } else {
        None
    };

    Ok((server_quota, server_used, project_used))
}

async fn list_channel_files(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, cid)): Path<(Uuid, Uuid)>,
    Query(q): Query<ListFilesQuery>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let info = fetch_channel_info(&mut tx, sid, cid).await?;

    let files = sqlx::query_scalar::<_, Value>(
        "SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'id', f.id,
               'server_id', f.server_id,
               'channel_id', f.channel_id,
               'message_id', f.message_id,
               'uploader_id', f.uploader_id,
               'uploader_username', COALESCE(u.username, ''),
               'uploader_display_name', COALESCE(u.display_name, ''),
               'filename', f.filename,
               'content_type', f.content_type,
               'size_bytes', f.size_bytes,
               'sha256', f.sha256,
               'created_at', f.created_at,
               'can_delete', (f.uploader_id = $4 AND NOT $5)
             )
             ORDER BY f.created_at DESC, f.id DESC
           ),
           '[]'::jsonb
         )
         FROM app.team_files f
         LEFT JOIN app.user_profiles u ON u.user_id = f.uploader_id
        WHERE f.server_id = $1
          AND f.channel_id = $2
          AND ($3::uuid IS NULL OR f.message_id = $3)",
    )
    .bind(sid)
    .bind(cid)
    .bind(q.message_id)
    .bind(uid)
    .bind(info.archived)
    .fetch_one(&mut *tx)
    .await?;

    let (server_quota, _, project_used) = read_quota_usage(&mut tx, sid, &info).await?;
    let server_used = sqlx::query_scalar::<_,i64>("SELECT COALESCE(SUM(size_bytes),0)::bigint FROM app.team_files WHERE server_id=$1 AND channel_id IS NOT NULL")
        .bind(sid).fetch_one(&mut *tx).await?;
    tx.commit().await?;

    Ok(Json(json!({
        "files": files,
        "archived": info.archived,
        "server_quota_bytes": server_quota,
        "server_used_bytes": server_used,
        "project_quota_bytes": info.project_quota_bytes,
        "project_used_bytes": project_used,
        "max_file_bytes": MAX_FILE_BYTES,
        "max_files_per_message": MAX_FILES_PER_MESSAGE,
    })))
}

async fn list_message_files(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, cid, mid)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let info = fetch_channel_info(&mut tx, sid, cid).await?;

    let msg_author_id = sqlx::query_scalar::<_, Uuid>(
        "SELECT author_id
           FROM app.team_messages
          WHERE id = $1 AND channel_id = $2 AND server_id = $3",
    )
    .bind(mid)
    .bind(cid)
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    let can_upload = msg_author_id == uid && !info.archived;

    let files = sqlx::query_scalar::<_, Value>(
        "SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'id', f.id,
               'server_id', f.server_id,
               'channel_id', f.channel_id,
               'message_id', f.message_id,
               'uploader_id', f.uploader_id,
               'uploader_username', COALESCE(u.username, ''),
               'uploader_display_name', COALESCE(u.display_name, ''),
               'filename', f.filename,
               'content_type', f.content_type,
               'size_bytes', f.size_bytes,
               'sha256', f.sha256,
               'created_at', f.created_at,
               'can_delete', (f.uploader_id = $4 AND NOT $5)
             )
             ORDER BY f.created_at ASC, f.id ASC
           ),
           '[]'::jsonb
         )
         FROM app.team_files f
         LEFT JOIN app.user_profiles u ON u.user_id = f.uploader_id
        WHERE f.server_id = $1
          AND f.channel_id = $2
          AND f.message_id = $3",
    )
    .bind(sid)
    .bind(cid)
    .bind(mid)
    .bind(uid)
    .bind(info.archived)
    .fetch_one(&mut *tx)
    .await?;

    let (server_quota, _, project_used) = read_quota_usage(&mut tx, sid, &info).await?;
    let server_used = sqlx::query_scalar::<_,i64>("SELECT COALESCE(SUM(size_bytes),0)::bigint FROM app.team_files WHERE server_id=$1 AND channel_id IS NOT NULL")
        .bind(sid).fetch_one(&mut *tx).await?;
    tx.commit().await?;

    Ok(Json(json!({
        "files": files,
        "archived": info.archived,
        "can_upload": can_upload,
        "message_author_id": msg_author_id,
        "server_quota_bytes": server_quota,
        "server_used_bytes": server_used,
        "project_quota_bytes": info.project_quota_bytes,
        "project_used_bytes": project_used,
        "max_file_bytes": MAX_FILE_BYTES,
        "max_files_per_message": MAX_FILES_PER_MESSAGE,
    })))
}

async fn upload_message_file(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, cid, mid)): Path<(Uuid, Uuid, Uuid)>,
    body: Bytes,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let part = parse_multipart_file(&h, &body)?;
    if part.data.is_empty() {
        return Err(bad("빈 파일은 업로드할 수 없습니다."));
    }
    let size_bytes = i64::try_from(part.data.len())
        .map_err(|_| bad("파일 크기는 100MB를 초과할 수 없습니다."))?;
    if size_bytes > MAX_FILE_BYTES {
        return Err(bad("파일 크기는 100MB를 초과할 수 없습니다."));
    }

    let filename = sanitize_filename(&part.filename)?;
    let content_type = sanitize_content_type(&part.content_type);

    let info = fetch_channel_info(&mut tx, sid, cid).await?;
    if info.archived {
        return Err(conflict("보관된 프로젝트는 읽기 전용입니다."));
    }
    let msg_author_id = sqlx::query_scalar::<_, Uuid>(
        "SELECT author_id
           FROM app.team_messages
          WHERE id = $1 AND channel_id = $2 AND server_id = $3",
    )
    .bind(mid)
    .bind(cid)
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    if msg_author_id != uid {
        return Err(forbidden());
    }
    if let Some(note_id) = sqlx::query_scalar::<_, Uuid>("SELECT n.id FROM app.notes n JOIN app.vaults v ON v.id=n.vault_id WHERE v.id=$1 AND n.id=$2 AND v.owner_user_id=$3")
        .bind(sid).bind(mid).bind(uid).fetch_optional(&mut *tx).await? {
        let response = insert_file(&mut tx, sid, note_id, mid, uid, &filename, &content_type, size_bytes, part.data, true).await?;
        tx.commit().await?;
        return Ok(response);
    }

    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM app.team_server_quotas WHERE server_id=$1)",
    )
    .bind(sid)
    .fetch_one(&mut *tx)
    .await?
    {
        // Already created by server trigger.
    } else {
        sqlx::query(
            "INSERT INTO app.team_server_quotas (server_id) VALUES ($1) ON CONFLICT DO NOTHING",
        )
        .bind(sid)
        .execute(&mut *tx)
        .await?;
    }

    let quota_row = sqlx::query(
        "SELECT quota_bytes, used_bytes
           FROM app.team_server_quotas
          WHERE server_id = $1",
    )
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    let server_quota: i64 = quota_row.try_get("quota_bytes")?;
    let server_used: i64 = quota_row.try_get("used_bytes")?;

    let msg_count = sqlx::query_scalar::<_, i64>(
        "SELECT count(*)::bigint
           FROM app.team_files
          WHERE message_id = $1 AND channel_id = $2 AND server_id = $3",
    )
    .bind(mid)
    .bind(cid)
    .bind(sid)
    .fetch_one(&mut *tx)
    .await?;

    if msg_count >= MAX_FILES_PER_MESSAGE {
        return Err(conflict("메시지당 최대 10개의 파일만 첨부할 수 있습니다."));
    }

    match server_used.checked_add(size_bytes) {
        Some(total) if total <= server_quota => {}
        _ => return Err(conflict("서버 저장 용량(10GB)을 초과했습니다.")),
    }

    if let (Some(pid), Some(proj_quota)) = (info.project_id, info.project_quota_bytes) {
        let proj_used = sqlx::query_scalar::<_, i64>(
            "SELECT COALESCE(SUM(f.size_bytes), 0)::bigint
               FROM app.team_files f
               JOIN app.team_channels c
                 ON c.id = f.channel_id AND c.server_id = f.server_id
              WHERE f.server_id = $1 AND c.project_id = $2",
        )
        .bind(sid)
        .bind(pid)
        .fetch_one(&mut *tx)
        .await?;

        match proj_used.checked_add(size_bytes) {
            Some(total) if total <= proj_quota => {}
            _ => return Err(conflict("프로젝트 저장 용량을 초과했습니다.")),
        }
    }

    let response = insert_file(
        &mut tx,
        sid,
        cid,
        mid,
        uid,
        &filename,
        &content_type,
        size_bytes,
        part.data,
        false,
    )
    .await?;
    tx.commit().await?;
    Ok(response)
}

#[allow(clippy::too_many_arguments)]
async fn insert_file(
    tx: &mut Transaction<'static, Postgres>,
    sid: Uuid,
    cid: Uuid,
    mid: Uuid,
    uid: Uuid,
    filename: &str,
    content_type: &str,
    size_bytes: i64,
    data: &[u8],
    note_owner: bool,
) -> Result<Json<Value>, Error> {
    let file_id = sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO app.team_files (
           server_id, message_id, uploader_id,
           filename, content_type, size_bytes, sha256, data, channel_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, encode(sha256($7), 'hex'), $7, CASE WHEN $8 THEN NULL ELSE $9 END)
         RETURNING id",
    )
    .bind(sid)
    .bind(mid)
    .bind(uid)
    .bind(filename)
    .bind(content_type)
    .bind(size_bytes)
    .bind(data)
    .bind(note_owner)
    .bind(cid)
    .fetch_one(&mut **tx)
    .await?;
    let created = sqlx::query_scalar::<_, Value>(
        "SELECT jsonb_build_object(
           'id', f.id, 'server_id', f.server_id, 'channel_id', f.channel_id,
           'message_id', f.message_id, 'uploader_id', f.uploader_id,
           'uploader_username', COALESCE(u.username, ''),
           'uploader_display_name', COALESCE(u.display_name, ''),
           'filename', f.filename, 'content_type', f.content_type,
           'size_bytes', f.size_bytes, 'sha256', f.sha256,
           'created_at', f.created_at, 'can_delete', true)
         FROM app.team_files f
         LEFT JOIN app.user_profiles u ON u.user_id = f.uploader_id
         WHERE f.id = $1",
    )
    .bind(file_id)
    .fetch_one(&mut **tx)
    .await?;
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, 'team_file.upload', $2)")
        .bind(uid).bind(file_id).execute(&mut **tx).await?;
    Ok(Json(created))
}

async fn download_file(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, cid, fid)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Response, Error> {
    let (mut tx, _uid) = auth(&a, &h).await?;
    let row = sqlx::query(
        "SELECT filename, content_type, size_bytes, sha256, data
           FROM app.team_files
          WHERE id = $1 AND channel_id = $2 AND server_id = $3",
    )
    .bind(fid)
    .bind(cid)
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    let filename: String = row.try_get("filename")?;
    let content_type: String = row.try_get("content_type")?;
    let size_bytes: i64 = row.try_get("size_bytes")?;
    let sha256: String = row.try_get("sha256")?;
    let data: Vec<u8> = row.try_get("data")?;
    tx.commit().await?;

    let safe_ct = safe_download_content_type(&content_type);
    let disposition = build_content_disposition(&filename);
    let etag = format!("\"{sha256}\"");
    let mut resp = Response::new(Body::from(data));
    *resp.status_mut() = StatusCode::OK;
    let headers = resp.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(&safe_ct)
            .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&disposition)
            .unwrap_or_else(|_| HeaderValue::from_static("attachment; filename=\"download\"")),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    if let Ok(len_val) = HeaderValue::from_str(&size_bytes.to_string()) {
        headers.insert(header::CONTENT_LENGTH, len_val);
    }
    if let Ok(etag_val) = HeaderValue::from_str(&etag) {
        headers.insert(header::ETAG, etag_val);
    }
    Ok(resp)
}

async fn delete_file(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, cid, fid)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let info = fetch_channel_info(&mut tx, sid, cid).await?;
    if info.archived {
        return Err(conflict("보관된 프로젝트는 읽기 전용입니다."));
    }

    sqlx::query(
        "INSERT INTO app.team_server_quotas (server_id)
         VALUES ($1)
         ON CONFLICT (server_id) DO NOTHING",
    )
    .bind(sid)
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        "SELECT server_id
           FROM app.team_server_quotas
          WHERE server_id = $1",
    )
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    let row = sqlx::query(
        "SELECT f.uploader_id, m.author_id
           FROM app.team_files f
           JOIN app.team_messages m
             ON m.id = f.message_id
            AND m.channel_id = f.channel_id
            AND m.server_id = f.server_id
          WHERE f.id = $1 AND f.channel_id = $2 AND f.server_id = $3",
    )
    .bind(fid)
    .bind(cid)
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    let uploader_id: Uuid = row.try_get("uploader_id")?;
    let author_id: Uuid = row.try_get("author_id")?;
    if uploader_id != uid || author_id != uid {
        return Err(forbidden());
    }

    let deleted_id = sqlx::query_scalar::<_, Uuid>(
        "DELETE FROM app.team_files
          WHERE id = $1 AND channel_id = $2 AND server_id = $3
         RETURNING id",
    )
    .bind(fid)
    .bind(cid)
    .bind(sid)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    sqlx::query(
        "INSERT INTO app.audit_logs (actor_id, action, target_id)
         VALUES ($1, 'team_file.delete', $2)",
    )
    .bind(uid)
    .bind(deleted_id)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!({ "deleted": true, "id": deleted_id })))
}

fn extract_boundary(h: &HeaderMap) -> Result<String, Error> {
    let ct = h
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| bad("Content-Type 헤더가 필요합니다."))?;

    let mut parts = ct.split(';');
    let mime = parts.next().unwrap_or("").trim().to_ascii_lowercase();
    if mime != "multipart/form-data" {
        return Err(bad("multipart/form-data 요청만 지원합니다."));
    }

    for param in parts {
        if let Some((k, v)) = param.split_once('=') {
            if k.trim().eq_ignore_ascii_case("boundary") {
                let raw = v.trim();
                let unquoted = raw
                    .strip_prefix('"')
                    .and_then(|s| s.strip_suffix('"'))
                    .unwrap_or(raw);
                if unquoted.is_empty() || unquoted.len() > 200 || !unquoted.is_ascii() {
                    return Err(bad("유효하지 않은 멀티파트 경계입니다."));
                }
                return Ok(unquoted.to_string());
            }
        }
    }

    Err(bad("멀티파트 경계(boundary)가 누락되었습니다."))
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn parse_multipart_file<'a>(h: &HeaderMap, body: &'a [u8]) -> Result<MultipartFile<'a>, Error> {
    let boundary = extract_boundary(h)?;
    let marker = format!("--{boundary}").into_bytes();

    let first =
        find_bytes(body, &marker).ok_or_else(|| bad("멀티파트 본문이 올바르지 않습니다."))?;
    let mut pos = first + marker.len();

    while pos < body.len() {
        if body[pos..].starts_with(b"--") {
            break;
        }
        if body[pos..].starts_with(b"\r\n") {
            pos += 2;
        } else if body[pos..].starts_with(b"\n") {
            pos += 1;
        } else {
            return Err(bad("멀티파트 구분 형식이 올바르지 않습니다."));
        }

        let (hdr_end, sep_len) = if let Some(i) = find_bytes(&body[pos..], b"\r\n\r\n") {
            (pos + i, 4)
        } else if let Some(i) = find_bytes(&body[pos..], b"\n\n") {
            (pos + i, 2)
        } else {
            return Err(bad("멀티파트 헤더가 올바르지 않습니다."));
        };

        let headers_raw = String::from_utf8_lossy(&body[pos..hdr_end]);
        let data_start = hdr_end + sep_len;

        let mut search_from = data_start;
        let (data_end, next_pos) = loop {
            let rel = find_bytes(&body[search_from..], &marker)
                .ok_or_else(|| bad("멀티파트 종료 경계를 찾을 수 없습니다."))?;
            let m_idx = search_from + rel;
            let after = m_idx + marker.len();
            let valid_after = body[after..].is_empty()
                || body[after..].starts_with(b"--")
                || body[after..].starts_with(b"\r\n")
                || body[after..].starts_with(b"\n");

            if valid_after && m_idx >= data_start + 2 && &body[m_idx - 2..m_idx] == b"\r\n" {
                break (m_idx - 2, after);
            }
            if valid_after && m_idx >= data_start + 1 && body[m_idx - 1] == b'\n' {
                break (m_idx - 1, after);
            }
            search_from = m_idx + 1;
            if search_from >= body.len() {
                return Err(bad("멀티파트 종료 경계를 찾을 수 없습니다."));
            }
        };

        let mut filename: Option<String> = None;
        let mut content_type = String::from("application/octet-stream");

        for line in headers_raw.lines() {
            let line = line.trim_end_matches('\r');
            if let Some((k, v)) = line.split_once(':') {
                let key = k.trim().to_ascii_lowercase();
                let val = v.trim();
                if key == "content-disposition" {
                    filename = parse_disposition_filename(val);
                } else if key == "content-type" && !val.is_empty() {
                    content_type = val.to_string();
                }
            }
        }

        if let Some(name) = filename {
            return Ok(MultipartFile {
                filename: name,
                content_type,
                data: &body[data_start..data_end],
            });
        }

        pos = next_pos;
    }

    Err(bad("업로드할 파일 항목이 없습니다."))
}

fn parse_disposition_filename(val: &str) -> Option<String> {
    let mut plain: Option<String> = None;
    let mut ext: Option<String> = None;

    for param in val.split(';').skip(1) {
        let Some((k, v)) = param.split_once('=') else {
            continue;
        };
        let key = k.trim().to_ascii_lowercase();
        let raw = v.trim();
        if key == "filename*" {
            let stripped = raw
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .unwrap_or(raw);
            if let Some(idx) = stripped.find("''") {
                if let Some(decoded) = percent_decode(&stripped[idx + 2..]) {
                    ext = Some(decoded);
                }
            }
        } else if key == "filename" {
            let unquoted =
                if let Some(inner) = raw.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
                    inner.replace("\\\"", "\"").replace("\\\\", "\\")
                } else {
                    raw.to_string()
                };
            plain = Some(unquoted);
        }
    }

    ext.or(plain)
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn sanitize_filename(raw: &str) -> Result<String, Error> {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base.chars().filter(|c| !c.is_control()).collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return Err(bad("유효하지 않은 파일 이름입니다."));
    }
    if trimmed.chars().count() > 255 {
        return Err(bad("파일 이름은 255자를 초과할 수 없습니다."));
    }
    Ok(trimmed.to_string())
}

fn sanitize_content_type(raw: &str) -> String {
    let essence = raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let valid = !essence.is_empty()
        && essence.len() <= 127
        && essence.matches('/').count() == 1
        && essence
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'.' | b'+' | b'_'));
    if valid {
        essence
    } else {
        String::from("application/octet-stream")
    }
}

fn safe_download_content_type(stored: &str) -> String {
    let ct = sanitize_content_type(stored);
    match ct.as_str() {
        "text/html"
        | "application/xhtml+xml"
        | "image/svg+xml"
        | "text/javascript"
        | "application/javascript"
        | "application/x-javascript"
        | "text/xml"
        | "application/xml"
        | "text/xsl"
        | "application/x-shockwave-flash"
        | "multipart/related" => String::from("application/octet-stream"),
        _ => ct,
    }
}

fn build_content_disposition(filename: &str) -> String {
    let mut ascii = String::new();
    for ch in filename.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_' | ' ') {
            ascii.push(ch);
        } else {
            ascii.push('_');
        }
    }
    let ascii = ascii.trim().trim_matches('.');
    let fallback = if ascii.is_empty() { "download" } else { ascii };

    let mut encoded = String::new();
    for &b in filename.as_bytes() {
        if b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'!' | b'#' | b'$' | b'&' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~'
            )
        {
            encoded.push(b as char);
        } else {
            encoded.push_str(&format!("%{:02X}", b));
        }
    }

    format!("attachment; filename=\"{fallback}\"; filename*=UTF-8''{encoded}")
}
