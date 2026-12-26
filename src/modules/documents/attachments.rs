use crate::platform::{App, Error, Tx, auth, bad, conflict, forbidden, missing};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::get;
use axum::{Json, Router};
use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Multipart},
    http::{HeaderValue, header},
    response::Response,
};
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

const MAX_ATTACHMENT_BYTES: usize = 100 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES_I64: i64 = 100 * 1024 * 1024;
const MULTIPART_OVERHEAD_BYTES: usize = 2 * 1024 * 1024;
const MAX_FILENAME_CHARS: usize = 200;

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route(
            "/notes/{id}/attachments",
            get(list_attachments)
                .post(upload_attachment)
                .layer(DefaultBodyLimit::max(
                    MAX_ATTACHMENT_BYTES + MULTIPART_OVERHEAD_BYTES,
                )),
        )
        .route(
            "/notes/{id}/attachments/{attachment_id}",
            get(download_attachment).delete(delete_attachment),
        )
}

// Personal note files live in app.team_files with server_id = vault id,
// channel_id NULL and message_id = note id (policies in 0015_teamfiles.sql).
struct NoteAccess {
    owner_id: Uuid,
    vault_id: Uuid,
    trashed: bool,
}

pub(super) fn require_synalogue_header(h: &HeaderMap) -> Result<(), Error> {
    match h.get("x-synalogue").and_then(|v| v.to_str().ok()) {
        Some("1") => Ok(()),
        _ => Err(bad(
            "필수 요청 헤더(X-SynaLogue: 1)가 누락되었거나 올바르지 않습니다.",
        )),
    }
}

// app.notes RLS limits visibility to the owner or an active share grantee.
async fn load_note_access(tx: &mut Tx, note_id: Uuid) -> Result<NoteAccess, Error> {
    let row = sqlx::query("SELECT owner_id, vault_id, (trashed_at IS NOT NULL) AS trashed FROM app.notes WHERE id = $1")
        .bind(note_id).fetch_optional(&mut **tx).await?.ok_or_else(missing)?;
    Ok(NoteAccess {
        owner_id: row.try_get("owner_id")?,
        vault_id: row.try_get("vault_id")?,
        trashed: row.try_get("trashed")?,
    })
}

async fn owned_note(tx: &mut Tx, note_id: Uuid, uid: Uuid) -> Result<NoteAccess, Error> {
    let access = load_note_access(tx, note_id).await?;
    if access.trashed {
        return Err(conflict(
            "휴지통에 있는 노트에는 파일을 첨부할 수 없습니다.",
        ));
    }
    if access.owner_id != uid {
        return Err(forbidden());
    }
    Ok(access)
}

pub(super) async fn quota_row(
    tx: &mut Tx,
    uid: Uuid,
    lock: bool,
) -> Result<(i64, i64, i64), Error> {
    let sql = if lock {
        "SELECT quota_bytes, used_bytes, reserved_bytes FROM app.user_storage_quotas WHERE user_id = $1 FOR UPDATE"
    } else {
        "SELECT quota_bytes, used_bytes, reserved_bytes FROM app.user_storage_quotas WHERE user_id = $1"
    };
    let row: Option<(i64, i64, i64)> = sqlx::query_as(sql)
        .bind(uid)
        .fetch_optional(&mut **tx)
        .await?;
    row.ok_or_else(|| conflict("저장 용량 정보를 찾을 수 없습니다."))
}

pub(super) fn over_quota(quota: (i64, i64, i64), extra: i64) -> bool {
    (quota.1 as i128) + (quota.2 as i128) + (extra as i128) > (quota.0 as i128)
}

pub(super) async fn fetch_quota_json(tx: &mut Tx, user_id: Uuid) -> Result<Option<Value>, Error> {
    Ok(sqlx::query_scalar::<_, Value>(
        "SELECT jsonb_build_object('quota_bytes', q.quota_bytes, 'used_bytes', q.used_bytes, 'reserved_bytes', q.reserved_bytes, 'remaining_bytes', GREATEST(0, q.quota_bytes::numeric - q.used_bytes::numeric - q.reserved_bytes::numeric)::bigint, 'max_file_bytes', $2::bigint) FROM app.user_storage_quotas q WHERE q.user_id = $1",
    ).bind(user_id).bind(MAX_ATTACHMENT_BYTES_I64).fetch_optional(&mut **tx).await?)
}

fn is_bidi_control(c: char) -> bool {
    matches!(c, '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{061C}' | '\u{FEFF}')
}

fn sanitize_filename(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && !is_bidi_control(*c))
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' | ';' => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_start_matches('.').trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return "attachment.bin".to_string();
    }
    if trimmed.chars().count() <= MAX_FILENAME_CHARS {
        return trimmed.to_string();
    }
    if let Some((stem, ext)) = trimmed.rsplit_once('.') {
        let ext_chars = ext.chars().count();
        if !stem.is_empty() && ext_chars > 0 && ext_chars <= 24 {
            let truncated: String = stem
                .chars()
                .take(MAX_FILENAME_CHARS.saturating_sub(ext_chars + 1))
                .collect();
            let truncated = truncated.trim_end();
            if !truncated.is_empty() {
                return format!("{truncated}.{ext}");
            }
        }
    }
    trimmed.chars().take(MAX_FILENAME_CHARS).collect()
}

fn sanitize_content_type(raw: Option<&str>) -> String {
    let Some(raw) = raw else {
        return "application/octet-stream".to_string();
    };
    let mime = raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let Some((major, minor)) = mime.split_once('/') else {
        return "application/octet-stream".to_string();
    };
    let valid_token = |s: &str| {
        !s.is_empty()
            && s.len() <= 100
            && s.bytes().all(|b| {
                b.is_ascii_alphanumeric()
                    || matches!(
                        b,
                        b'!' | b'#' | b'$' | b'&' | b'-' | b'^' | b'_' | b'.' | b'+'
                    )
            })
    };
    if valid_token(major) && valid_token(minor) && mime.len() <= 127 {
        mime
    } else {
        "application/octet-stream".to_string()
    }
}

fn ascii_fallback_filename(name: &str) -> String {
    let out: String = name
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_' | ' ') {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = out.trim().trim_start_matches('.').trim();
    if trimmed.is_empty() || !trimmed.chars().any(|c| c.is_ascii_alphanumeric()) {
        let safe_ext: String = name
            .rsplit_once('.')
            .map(|(_, ext)| {
                ext.chars()
                    .filter(|c| c.is_ascii_alphanumeric())
                    .take(16)
                    .collect()
            })
            .unwrap_or_default();
        return if safe_ext.is_empty() {
            "attachment.bin".to_string()
        } else {
            format!("attachment.{safe_ext}")
        };
    }
    trimmed.chars().take(120).collect()
}

pub(super) fn encode_rfc5987_utf8(name: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(name.len() * 3);
    for &b in name.as_bytes() {
        if b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'!' | b'#' | b'$' | b'&' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~'
            )
        {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0F) as usize] as char);
        }
    }
    out
}

pub(super) fn build_content_disposition(raw_filename: &str) -> HeaderValue {
    let safe_name = sanitize_filename(raw_filename);
    let header_value = format!(
        "attachment; filename=\"{}\"; filename*=UTF-8''{}",
        ascii_fallback_filename(&safe_name),
        encode_rfc5987_utf8(&safe_name)
    );
    HeaderValue::from_str(&header_value)
        .unwrap_or_else(|_| HeaderValue::from_static("attachment; filename=\"attachment.bin\""))
}

async fn list_attachments(
    State(a): State<App>,
    h: HeaderMap,
    Path(note_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let access = load_note_access(&mut tx, note_id).await?;
    if access.trashed {
        return Err(conflict(
            "휴지통에 있는 노트에서는 첨부파일을 조회할 수 없습니다.",
        ));
    }
    let attachments = sqlx::query_scalar::<_, Value>(
        "SELECT COALESCE(jsonb_agg(jsonb_build_object('id', f.id, 'note_id', f.message_id, 'filename', f.filename, 'content_type', f.content_type, 'size_bytes', f.size_bytes, 'created_at', f.created_at, 'uploader_username', p.username, 'uploader_display_name', p.display_name) ORDER BY f.created_at DESC, f.id DESC), '[]'::jsonb) FROM app.team_files f LEFT JOIN app.user_profiles p ON p.user_id = f.uploader_id WHERE f.server_id = $1 AND f.message_id = $2 AND f.channel_id IS NULL",
    ).bind(access.vault_id).bind(note_id).fetch_one(&mut *tx).await?;
    let quota = if access.owner_id == uid {
        fetch_quota_json(&mut tx, uid).await?
    } else {
        None
    };
    tx.commit().await?;
    Ok(Json(json!({"attachments": attachments, "quota": quota})))
}

async fn upload_attachment(
    State(a): State<App>,
    h: HeaderMap,
    Path(note_id): Path<Uuid>,
    mut mp: Multipart,
) -> Result<Json<Value>, Error> {
    require_synalogue_header(&h)?;
    // Fast pre-check before reading up to 100MB from the network so no DB lock is held during streaming.
    {
        let (mut tx, uid) = auth(&a, &h).await?;
        owned_note(&mut tx, note_id, uid).await?;
        let quota = quota_row(&mut tx, uid, false).await?;
        if over_quota(quota, 0) {
            return Err(conflict("저장 용량 한도를 초과했습니다."));
        }
        tx.commit().await?;
    }

    let mut parsed_file: Option<(String, String, Vec<u8>)> = None;
    while let Some(mut field) = mp
        .next_field()
        .await
        .map_err(|_| bad("멀티파트 파일 요청을 해석하지 못했습니다."))?
    {
        if field.name() != Some("file") {
            return Err(bad(
                "허용되지 않은 폼 필드입니다. 'file' 필드만 전송할 수 있습니다.",
            ));
        }
        if parsed_file.is_some() {
            return Err(bad("한 번에 하나의 파일만 업로드할 수 있습니다."));
        }
        let raw_name = field.file_name().unwrap_or("");
        if raw_name.trim().is_empty() {
            return Err(bad("유효한 파일 이름이 필요합니다."));
        }
        let filename = sanitize_filename(raw_name);
        let content_type = sanitize_content_type(field.content_type());
        let mut data = Vec::new();
        while let Some(chunk) = field
            .chunk()
            .await
            .map_err(|_| bad("파일 데이터를 읽는 중 오류가 발생했습니다."))?
        {
            if data.len().saturating_add(chunk.len()) > MAX_ATTACHMENT_BYTES {
                return Err(bad("파일 크기는 최대 100MB까지 업로드할 수 있습니다."));
            }
            data.extend_from_slice(&chunk);
        }
        parsed_file = Some((filename, content_type, data));
    }
    let Some((filename, content_type, data)) = parsed_file else {
        return Err(bad("업로드할 파일('file' 필드)이 필요합니다."));
    };
    let actual_bytes = i64::try_from(data.len())
        .map_err(|_| bad("파일 크기는 최대 100MB까지 업로드할 수 있습니다."))?;
    if actual_bytes > MAX_ATTACHMENT_BYTES_I64 || actual_bytes == 0 {
        return Err(bad("파일 크기는 1바이트 이상 100MB 이하여야 합니다."));
    }

    let (mut tx, uid) = auth(&a, &h).await?;
    let access = owned_note(&mut tx, note_id, uid).await?;
    let quota = quota_row(&mut tx, uid, true).await?;
    if over_quota(quota, actual_bytes) {
        return Err(conflict("저장 용량 한도를 초과했습니다."));
    }
    let duplicate_name: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM app.team_files WHERE server_id = $1 AND message_id = $2 AND channel_id IS NULL AND filename = $3)",
    )
    .bind(access.vault_id)
    .bind(note_id)
    .bind(&filename)
    .fetch_one(&mut *tx)
    .await?;
    if duplicate_name {
        return Err(conflict("같은 이름의 첨부파일이 이미 있습니다."));
    }
    let inserted = sqlx::query(
        "WITH ins AS (INSERT INTO app.team_files (server_id, channel_id, message_id, uploader_id, filename, content_type, size_bytes, sha256, data) VALUES ($1, NULL, $2, $3, $4, $5, $6, encode(sha256($7), 'hex'), $7) RETURNING id, message_id, filename, content_type, size_bytes, created_at, uploader_id) SELECT ins.id, jsonb_build_object('id', ins.id, 'note_id', ins.message_id, 'filename', ins.filename, 'content_type', ins.content_type, 'size_bytes', ins.size_bytes, 'created_at', ins.created_at, 'uploader_username', p.username, 'uploader_display_name', p.display_name) AS attachment FROM ins LEFT JOIN app.user_profiles p ON p.user_id = ins.uploader_id",
    ).bind(access.vault_id).bind(note_id).bind(uid).bind(&filename).bind(&content_type).bind(actual_bytes).bind(data.as_slice())
        .fetch_one(&mut *tx).await?;
    let attachment_id: Uuid = inserted.try_get("id")?;
    let attachment: Value = inserted.try_get("attachment")?;

    sqlx::query(
        "UPDATE app.user_storage_quotas SET used_bytes = used_bytes + $2 WHERE user_id = $1",
    )
    .bind(uid)
    .bind(actual_bytes)
    .execute(&mut *tx)
    .await?;
    let quota = fetch_quota_json(&mut tx, uid).await?;
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, 'attachment.upload', $2)").bind(uid).bind(attachment_id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({"attachment": attachment, "quota": quota})))
}

async fn download_attachment(
    State(a): State<App>,
    h: HeaderMap,
    Path((note_id, attachment_id)): Path<(Uuid, Uuid)>,
) -> Result<Response, Error> {
    let (mut tx, _uid) = auth(&a, &h).await?;
    let access = load_note_access(&mut tx, note_id).await?;
    if access.trashed {
        return Err(conflict(
            "휴지통에 있는 노트의 첨부파일은 다운로드할 수 없습니다.",
        ));
    }
    let row = sqlx::query("SELECT filename, data FROM app.team_files WHERE id = $1 AND message_id = $2 AND channel_id IS NULL")
        .bind(attachment_id).bind(note_id).fetch_optional(&mut *tx).await?.ok_or_else(missing)?;
    let filename: String = row.try_get("filename")?;
    let data: Vec<u8> = row.try_get("data")?;
    tx.commit().await?;

    let byte_len = data.len();
    let mut res = Response::new(Body::from(data));
    *res.status_mut() = StatusCode::OK;
    let headers = res.headers_mut();
    for (name, value) in [
        (
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/octet-stream"),
        ),
        (
            header::CONTENT_DISPOSITION,
            build_content_disposition(&filename),
        ),
        (
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ),
        (
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        ),
        (
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("default-src 'none'; sandbox"),
        ),
        (
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        ),
    ] {
        headers.insert(name, value);
    }
    if let Ok(len_val) = HeaderValue::from_str(&byte_len.to_string()) {
        headers.insert(header::CONTENT_LENGTH, len_val);
    }
    Ok(res)
}

async fn delete_attachment(
    State(a): State<App>,
    h: HeaderMap,
    Path((note_id, attachment_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, Error> {
    require_synalogue_header(&h)?;
    let (mut tx, uid) = auth(&a, &h).await?;
    let access = load_note_access(&mut tx, note_id).await?;
    if access.trashed {
        return Err(conflict(
            "휴지통에 있는 노트의 첨부파일은 삭제할 수 없습니다.",
        ));
    }
    if access.owner_id != uid {
        return Err(forbidden());
    }
    quota_row(&mut tx, uid, true).await?;
    let size_bytes = sqlx::query_scalar::<_, i64>(
        "DELETE FROM app.team_files WHERE id = $1 AND server_id = $2 AND message_id = $3 AND channel_id IS NULL AND uploader_id = $4 RETURNING size_bytes",
    ).bind(attachment_id).bind(access.vault_id).bind(note_id).bind(uid).fetch_optional(&mut *tx).await?.ok_or_else(missing)?;

    sqlx::query("UPDATE app.user_storage_quotas SET used_bytes = GREATEST(0, used_bytes - $2) WHERE user_id = $1").bind(uid).bind(size_bytes).execute(&mut *tx).await?;
    let quota = fetch_quota_json(&mut tx, uid).await?;
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, 'attachment.delete', $2)").bind(uid).bind(attachment_id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(
        json!({"deleted": true, "id": attachment_id, "quota": quota}),
    ))
}

#[cfg(test)]
mod tests {
    use super::{build_content_disposition, sanitize_content_type, sanitize_filename};

    #[test]
    fn sanitizes_paths_controls_and_bidi() {
        assert_eq!(sanitize_filename("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_filename("C:\\secret\\보고서.pdf"), "보고서.pdf");
        assert_eq!(sanitize_filename("safe\u{202E}gpj.exe\r\n"), "safegpj.exe");
        assert_eq!(sanitize_filename("..."), "attachment.bin");
    }

    #[test]
    fn builds_safe_attachment_disposition() {
        let text = build_content_disposition("회의록 2026.pdf")
            .to_str()
            .expect("ascii header")
            .to_string();
        assert!(
            text.starts_with("attachment; filename=\"")
                && text.contains("filename*=UTF-8''")
                && !text.contains("inline")
                && text.ends_with("%202026.pdf")
        );
    }

    #[test]
    fn sanitizes_content_types() {
        assert_eq!(
            sanitize_content_type(Some("application/pdf; charset=utf-8")),
            "application/pdf"
        );
        assert_eq!(
            sanitize_content_type(Some("bad\r\ntype")),
            "application/octet-stream"
        );
        assert_eq!(sanitize_content_type(None), "application/octet-stream");
    }
}
