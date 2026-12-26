use axum::Json;
use axum::Router;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::get;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{Postgres, Row, Transaction};
use uuid::Uuid;

use crate::platform::{App, Error, auth, conflict, forbidden, missing};

mod download;
mod multipart;
mod upload;

pub(crate) use upload::attach_channel_file;

pub(crate) fn routes() -> Router<App> {
    let upload_route = Router::new()
        .route(
            "/servers/{sid}/channels/{cid}/messages/{mid}/files",
            get(list_message_files).post(upload::upload_message_file),
        )
        .layer(DefaultBodyLimit::max(MAX_UPLOAD_BODY_BYTES));

    Router::new()
        .route(
            "/servers/{sid}/channels/{cid}/files",
            get(list_channel_files),
        )
        .route(
            "/servers/{sid}/channels/{cid}/files/{fid}",
            get(download::download_file).delete(delete_file),
        )
        .route(
            "/servers/{sid}/channels/{cid}/files/{fid}/download",
            get(download::download_file),
        )
        .merge(upload_route)
}

pub(super) const SERVER_QUOTA_BYTES: i64 = 10 * 1024 * 1024 * 1024;
pub(super) const MAX_FILE_BYTES: i64 = 100 * 1024 * 1024;
pub(super) const MAX_UPLOAD_BODY_BYTES: usize = 105 * 1024 * 1024;
pub(super) const MAX_FILES_PER_MESSAGE: i64 = 10;

#[derive(Deserialize)]
struct ListFilesQuery {
    message_id: Option<Uuid>,
}

pub(super) struct ChannelInfo {
    pub(super) project_id: Option<Uuid>,
    pub(super) archived: bool,
    pub(super) project_quota_bytes: Option<i64>,
}

pub(super) async fn fetch_channel_info(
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

pub(super) async fn read_quota_usage(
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
          AND ($3::uuid IS NULL OR f.message_id = $3)
          AND EXISTS (SELECT 1 FROM app.team_messages m WHERE m.id = f.message_id AND m.deleted_at IS NULL)",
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

    let can_upload = msg_author_id == uid && !info.archived && !msg_deleted;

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
          AND f.message_id = $3
          AND EXISTS (SELECT 1 FROM app.team_messages m WHERE m.id = f.message_id AND m.deleted_at IS NULL)",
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
