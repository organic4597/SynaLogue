use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde_json::Value;
use sqlx::{Postgres, Row, Transaction};
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, conflict, forbidden, missing};

use super::multipart::{parse_multipart_file, sanitize_content_type, sanitize_filename};
use super::{ChannelInfo, MAX_FILE_BYTES, MAX_FILES_PER_MESSAGE, fetch_channel_info};

pub(super) async fn upload_message_file(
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
    let (msg_author_id, msg_deleted) = sqlx::query_as::<_, (Uuid, bool)>(
        "SELECT author_id, (deleted_at IS NOT NULL)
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
    if msg_deleted {
        return Err(conflict("이미 삭제된 메시지입니다."));
    }
    if let Some(note_id) = sqlx::query_scalar::<_, Uuid>("SELECT n.id FROM app.notes n JOIN app.vaults v ON v.id=n.vault_id WHERE v.id=$1 AND n.id=$2 AND v.owner_user_id=$3")
        .bind(sid).bind(mid).bind(uid).fetch_optional(&mut *tx).await? {
        let response = insert_file(&mut tx, sid, note_id, mid, uid, &filename, &content_type, size_bytes, part.data, true).await?;
        tx.commit().await?;
        return Ok(response);
    }

    check_channel_limits(&mut tx, sid, cid, mid, &info, size_bytes).await?;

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

/// Per-message count, server quota and project quota for one channel file.
async fn check_channel_limits(
    tx: &mut Transaction<'static, Postgres>,
    sid: Uuid,
    cid: Uuid,
    mid: Uuid,
    info: &ChannelInfo,
    size_bytes: i64,
) -> Result<(), Error> {
    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM app.team_server_quotas WHERE server_id=$1)",
    )
    .bind(sid)
    .fetch_one(&mut **tx)
    .await?
    {
        // Already created by server trigger.
    } else {
        sqlx::query(
            "INSERT INTO app.team_server_quotas (server_id) VALUES ($1) ON CONFLICT DO NOTHING",
        )
        .bind(sid)
        .execute(&mut **tx)
        .await?;
    }

    let quota_row = sqlx::query(
        "SELECT quota_bytes, used_bytes
           FROM app.team_server_quotas
          WHERE server_id = $1",
    )
    .bind(sid)
    .fetch_optional(&mut **tx)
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
    .fetch_one(&mut **tx)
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
        .fetch_one(&mut **tx)
        .await?;

        match proj_used.checked_add(size_bytes) {
            Some(total) if total <= proj_quota => {}
            _ => return Err(conflict("프로젝트 저장 용량을 초과했습니다.")),
        }
    }
    Ok(())
}

/// Attach a file to a message the caller has just posted as an agent.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn attach_channel_file(
    tx: &mut Transaction<'static, Postgres>,
    sid: Uuid,
    cid: Uuid,
    mid: Uuid,
    uid: Uuid,
    agent_session_id: Uuid,
    filename: &str,
    content_type: &str,
    data: &[u8],
) -> Result<Uuid, Error> {
    let size_bytes = i64::try_from(data.len()).map_err(|_| bad("파일이 너무 큽니다."))?;
    let info = fetch_channel_info(tx, sid, cid).await?;
    check_channel_limits(tx, sid, cid, mid, &info, size_bytes).await?;
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO app.team_files (
           server_id, message_id, uploader_id,
           filename, content_type, size_bytes, sha256, data, channel_id, agent_session_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, encode(sha256($7), 'hex'), $7, $8, $9)
         RETURNING id",
    )
    .bind(sid)
    .bind(mid)
    .bind(uid)
    .bind(filename)
    .bind(content_type)
    .bind(size_bytes)
    .bind(data)
    .bind(cid)
    .bind(agent_session_id)
    .fetch_one(&mut **tx)
    .await?;
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, 'agent.file.upload', $2)")
        .bind(uid)
        .bind(id)
        .execute(&mut **tx)
        .await?;
    Ok(id)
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
