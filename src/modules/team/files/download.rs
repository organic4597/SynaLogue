use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::Response;
use sqlx::Row;
use uuid::Uuid;

use crate::platform::{App, Error, auth, missing};

use super::multipart::{build_content_disposition, safe_download_content_type};

pub(super) async fn download_file(
    State(a): State<App>,
    h: HeaderMap,
    Path((sid, cid, fid)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Response, Error> {
    let (mut tx, _uid) = auth(&a, &h).await?;
    let row = sqlx::query(
        "SELECT filename, content_type, size_bytes, sha256, data
           FROM app.team_files
          WHERE id = $1 AND channel_id = $2 AND server_id = $3
            AND EXISTS (SELECT 1 FROM app.team_messages m WHERE m.id = app.team_files.message_id AND m.deleted_at IS NULL)",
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
