use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{Postgres, Row, Transaction};
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, conflict, forbidden, missing};

pub(super) const MAX_TITLE_CHARS: usize = 200;
pub(super) const MAX_BODY_BYTES: usize = synalogue_vault_core::MAX_MARKDOWN_BYTES;
pub(super) const MAX_TARGET_CHARS: usize = 200;
pub(super) const MAX_IDEM_KEY_CHARS: usize = 128;
pub(super) const MAX_SHARE_HOURS: i32 = 8_760;

#[derive(Deserialize)]
pub(super) struct ListNotesQuery {
    q: Option<String>,
    summary: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct CreateNoteInput {
    title: String,
    body: String,
    #[serde(default)]
    approval_required: bool,
}

#[derive(Deserialize)]
pub(super) struct UpdateNoteInput {
    title: String,
    body: String,
}

#[derive(Deserialize)]
pub(super) struct TrashInput {
    trashed: bool,
}

pub(super) struct LockedNote {
    pub(super) owner_id: Uuid,
    pub(super) title: String,
    pub(super) body: String,
    pub(super) version: i32,
    pub(super) fencing_seq: i64,
    pub(super) trashed: bool,
    pub(super) approval_required: bool,
}

pub(super) fn validate_title_body(title: &str, body: &str) -> Result<String, Error> {
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return Err(bad("노트 제목을 입력하세요."));
    }
    if trimmed.chars().count() > MAX_TITLE_CHARS {
        return Err(bad("노트 제목은 200자를 초과할 수 없습니다."));
    }
    if body.len() > MAX_BODY_BYTES {
        return Err(bad("노트 본문 크기가 허용 한도를 초과했습니다."));
    }
    Ok(trimmed.to_string())
}

pub(super) fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

pub(super) fn parse_edit_lease_header(h: &HeaderMap) -> Result<(Uuid, i64), Error> {
    let raw = h
        .get("X-Edit-Lease")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| bad("X-Edit-Lease 헤더가 필요합니다."))?;

    let (id_part, fencing_part) = raw
        .split_once(':')
        .ok_or_else(|| bad("X-Edit-Lease 헤더 형식이 올바르지 않습니다."))?;

    let lease_id = Uuid::parse_str(id_part.trim())
        .map_err(|_| bad("X-Edit-Lease 헤더의 잠금 ID가 올바르지 않습니다."))?;
    let fencing = fencing_part
        .trim()
        .parse::<i64>()
        .ok()
        .filter(|&f| f >= 1)
        .ok_or_else(|| bad("X-Edit-Lease 헤더의 펜싱 토큰이 올바르지 않습니다."))?;

    Ok((lease_id, fencing))
}

pub(super) fn parse_if_match_version(h: &HeaderMap) -> Result<i32, Error> {
    let raw = h
        .get("If-Match")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| bad("If-Match 헤더가 필요합니다."))?;

    let cleaned = raw
        .strip_prefix("W/")
        .unwrap_or(raw)
        .trim_matches('"')
        .trim();

    cleaned
        .parse::<i32>()
        .ok()
        .filter(|&v| v >= 1)
        .ok_or_else(|| bad("If-Match 버전 값이 올바르지 않습니다."))
}

pub(super) fn parse_optional_idempotency_key(h: &HeaderMap) -> Result<Option<String>, Error> {
    let Some(val) = h.get("Idempotency-Key") else {
        return Ok(None);
    };
    let s = val
        .to_str()
        .map_err(|_| bad("Idempotency-Key 헤더 형식이 올바르지 않습니다."))?
        .trim();
    if s.is_empty() || s.chars().count() > MAX_IDEM_KEY_CHARS {
        return Err(bad("Idempotency-Key 헤더 값이 올바르지 않습니다."));
    }
    Ok(Some(s.to_string()))
}

pub(super) fn require_idempotency_key(h: &HeaderMap) -> Result<String, Error> {
    parse_optional_idempotency_key(h)?.ok_or_else(|| bad("Idempotency-Key 헤더가 필요합니다."))
}

pub(super) async fn current_session_id(
    tx: &mut Transaction<'static, Postgres>,
) -> Result<Uuid, Error> {
    let sid: Option<Uuid> =
        sqlx::query_scalar("SELECT nullif(current_setting('app.session_id', true), '')::uuid")
            .fetch_one(&mut **tx)
            .await?;
    sid.ok_or_else(forbidden)
}

pub(super) async fn lock_note(
    tx: &mut Transaction<'static, Postgres>,
    note_id: Uuid,
) -> Result<LockedNote, Error> {
    let row = sqlx::query(
        "SELECT owner_id, title, body, version, fencing_seq, \
                (trashed_at IS NOT NULL) AS trashed, approval_required \
         FROM app.notes \
         WHERE id = $1 \
         FOR UPDATE",
    )
    .bind(note_id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(missing)?;

    Ok(LockedNote {
        owner_id: row.try_get("owner_id")?,
        title: row.try_get("title")?,
        body: row.try_get("body")?,
        version: row.try_get("version")?,
        fencing_seq: row.try_get("fencing_seq")?,
        trashed: row.try_get("trashed")?,
        approval_required: row.try_get("approval_required")?,
    })
}

pub(super) async fn has_active_write_grant(
    tx: &mut Transaction<'static, Postgres>,
    note_id: Uuid,
    owner_id: Uuid,
    uid: Uuid,
) -> Result<bool, Error> {
    if owner_id == uid {
        return Ok(true);
    }
    let allowed: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 \
             FROM app.note_shares s \
             WHERE s.note_id = $1 \
               AND s.grantee_user_id = $2 \
               AND s.can_edit = true \
               AND s.revoked_at IS NULL \
               AND (s.expires_at IS NULL OR s.expires_at > now()) \
         )",
    )
    .bind(note_id)
    .bind(uid)
    .fetch_one(&mut **tx)
    .await?;
    Ok(allowed)
}

pub(super) async fn insert_audit(
    tx: &mut Transaction<'static, Postgres>,
    actor_id: Uuid,
    action: &'static str,
    target_id: Uuid,
) -> Result<(), Error> {
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(actor_id)
        .bind(action)
        .bind(target_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

pub(super) async fn compute_request_hash(
    tx: &mut Transaction<'static, Postgres>,
    payload: &Value,
) -> Result<String, Error> {
    let hash: String =
        sqlx::query_scalar("SELECT encode(sha256(convert_to($1::jsonb::text, 'UTF8')), 'hex')")
            .bind(payload)
            .fetch_one(&mut **tx)
            .await?;
    Ok(hash)
}

pub(super) async fn check_idempotency(
    tx: &mut Transaction<'static, Postgres>,
    actor_id: Uuid,
    note_id: Uuid,
    operation: &str,
    idem_key: &str,
    request_hash: &str,
) -> Result<Option<Value>, Error> {
    let existing = sqlx::query(
        "SELECT request_hash, response_body \
         FROM app.note_idempotency_keys \
         WHERE actor_id = $1 \
           AND note_id = $2 \
           AND operation = $3 \
           AND idempotency_key = $4",
    )
    .bind(actor_id)
    .bind(note_id)
    .bind(operation)
    .bind(idem_key)
    .fetch_optional(&mut **tx)
    .await?;

    let Some(row) = existing else {
        return Ok(None);
    };

    let stored_hash: String = row.try_get("request_hash")?;
    if stored_hash != request_hash {
        return Err(conflict("동일한 멱등성 키로 다른 요청을 보낼 수 없습니다."));
    }
    let body: Value = row.try_get("response_body")?;
    Ok(Some(body))
}

pub(super) async fn store_idempotency(
    tx: &mut Transaction<'static, Postgres>,
    actor_id: Uuid,
    note_id: Uuid,
    note_owner_id: Uuid,
    operation: &str,
    idem_key: &str,
    request_hash: &str,
    response_body: &Value,
) -> Result<(), Error> {
    sqlx::query(
        "INSERT INTO app.note_idempotency_keys \
             (actor_id, note_id, note_owner_id, operation, idempotency_key, request_hash, response_body) \
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(actor_id)
    .bind(note_id)
    .bind(note_owner_id)
    .bind(operation)
    .bind(idem_key)
    .bind(request_hash)
    .bind(response_body)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) fn note_json(
    id: Uuid,
    title: &str,
    body: &str,
    version: i32,
    trashed: bool,
    owner: bool,
    approval_required: bool,
    can_edit: bool,
) -> Value {
    json!({
        "id": id,
        "title": title,
        "body": body,
        "version": version,
        "trashed": trashed,
        "owner": owner,
        "approval_required": approval_required,
        "can_edit": can_edit
    })
}

pub(super) async fn list_notes(
    State(a): State<App>,
    h: HeaderMap,
    Query(q): Query<ListNotesQuery>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let pattern =
        q.q.as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| format!("%{}%", escape_like(s)));

    let has_links: bool =
        sqlx::query_scalar("SELECT to_regclass('app.couch_note_links') IS NOT NULL")
            .fetch_one(&mut *tx)
            .await?;

    let list_sql = if has_links {
        r#"SELECT jsonb_build_object(
               'id', n.id,
               'title', n.title,
               'body', CASE WHEN $3 THEN '' ELSE n.body END,
               'body_loaded', (NOT $3),
               'vault_path', l.path,
               'updated_at', n.updated_at,
               'version', n.version,
               'trashed', (n.trashed_at IS NOT NULL),
               'owner', (n.owner_id = $1),
               'approval_required', n.approval_required,
               'can_edit', (
                   n.trashed_at IS NULL
                   AND (
                       n.owner_id = $1
                       OR EXISTS (
                           SELECT 1
                           FROM app.note_shares s
                           WHERE s.note_id = n.id
                             AND s.grantee_user_id = $1
                             AND s.can_edit = true
                             AND s.revoked_at IS NULL
                             AND (s.expires_at IS NULL OR s.expires_at > now())
                       )
                   )
               )
           )
           FROM app.notes n
           LEFT JOIN app.couch_note_links l
             ON l.note_id = n.id AND l.owner_id = n.owner_id
           WHERE ($2::text IS NULL
                  OR n.title ILIKE $2 ESCAPE '\'
                  OR n.body ILIKE $2 ESCAPE '\'
                  OR l.path ILIKE $2 ESCAPE '\')
           ORDER BY n.updated_at DESC, n.id DESC"#
    } else {
        r#"SELECT jsonb_build_object(
               'id', n.id,
               'title', n.title,
               'body', CASE WHEN $3 THEN '' ELSE n.body END,
               'body_loaded', (NOT $3),
               'vault_path', NULL,
               'updated_at', n.updated_at,
               'version', n.version,
               'trashed', (n.trashed_at IS NOT NULL),
               'owner', (n.owner_id = $1),
               'approval_required', n.approval_required,
               'can_edit', (
                   n.trashed_at IS NULL
                   AND (
                       n.owner_id = $1
                       OR EXISTS (
                           SELECT 1
                           FROM app.note_shares s
                           WHERE s.note_id = n.id
                             AND s.grantee_user_id = $1
                             AND s.can_edit = true
                             AND s.revoked_at IS NULL
                             AND (s.expires_at IS NULL OR s.expires_at > now())
                       )
                   )
               )
           )
           FROM app.notes n
           WHERE ($2::text IS NULL OR n.title ILIKE $2 ESCAPE '\' OR n.body ILIKE $2 ESCAPE '\')
           ORDER BY n.updated_at DESC, n.id DESC"#
    };

    let summary = matches!(
        q.summary.as_deref().map(str::trim),
        Some("1" | "true" | "TRUE" | "yes" | "YES")
    );

    let notes: Vec<Value> = sqlx::query_scalar::<_, Value>(list_sql)
        .bind(uid)
        .bind(pattern)
        .bind(summary)
        .fetch_all(&mut *tx)
        .await?;

    tx.commit().await?;
    Ok(Json(json!(notes)))
}

pub(super) async fn get_note(
    State(a): State<App>,
    h: HeaderMap,
    Path(note_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let has_links: bool =
        sqlx::query_scalar("SELECT to_regclass('app.couch_note_links') IS NOT NULL")
            .fetch_one(&mut *tx)
            .await?;

    let get_sql = if has_links {
        r#"SELECT jsonb_build_object(
               'id', n.id,
               'title', n.title,
               'body', n.body,
               'body_loaded', true,
               'vault_path', l.path,
               'updated_at', n.updated_at,
               'version', n.version,
               'trashed', (n.trashed_at IS NOT NULL),
               'owner', (n.owner_id = $1),
               'approval_required', n.approval_required,
               'can_edit', (
                   n.trashed_at IS NULL
                   AND (
                       n.owner_id = $1
                       OR EXISTS (
                           SELECT 1
                           FROM app.note_shares s
                           WHERE s.note_id = n.id
                             AND s.grantee_user_id = $1
                             AND s.can_edit = true
                             AND s.revoked_at IS NULL
                             AND (s.expires_at IS NULL OR s.expires_at > now())
                       )
                   )
               )
           )
           FROM app.notes n
           LEFT JOIN app.couch_note_links l
             ON l.note_id = n.id AND l.owner_id = n.owner_id
           WHERE n.id = $2"#
    } else {
        r#"SELECT jsonb_build_object(
               'id', n.id,
               'title', n.title,
               'body', n.body,
               'body_loaded', true,
               'vault_path', NULL,
               'updated_at', n.updated_at,
               'version', n.version,
               'trashed', (n.trashed_at IS NOT NULL),
               'owner', (n.owner_id = $1),
               'approval_required', n.approval_required,
               'can_edit', (
                   n.trashed_at IS NULL
                   AND (
                       n.owner_id = $1
                       OR EXISTS (
                           SELECT 1
                           FROM app.note_shares s
                           WHERE s.note_id = n.id
                             AND s.grantee_user_id = $1
                             AND s.can_edit = true
                             AND s.revoked_at IS NULL
                             AND (s.expires_at IS NULL OR s.expires_at > now())
                       )
                   )
               )
           )
           FROM app.notes n
           WHERE n.id = $2"#
    };

    let note: Value = sqlx::query_scalar::<_, Value>(get_sql)
        .bind(uid)
        .bind(note_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(missing)?;

    tx.commit().await?;
    Ok(Json(note))
}

pub(super) async fn create_note(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<CreateNoteInput>,
) -> Result<Json<Value>, Error> {
    let title = validate_title_body(&x.title, &x.body)?;
    let (mut tx, uid) = auth(&a, &h).await?;

    let vault_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM app.vaults WHERE owner_user_id = $1 ORDER BY id ASC LIMIT 1",
    )
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| bad("개인 볼트를 찾을 수 없습니다."))?;

    let note_id: Uuid = sqlx::query_scalar(
        "INSERT INTO app.notes (vault_id, owner_id, title, body, approval_required) \
         VALUES ($1, $2, $3, $4, $5) \
         RETURNING id",
    )
    .bind(vault_id)
    .bind(uid)
    .bind(&title)
    .bind(&x.body)
    .bind(x.approval_required)
    .fetch_one(&mut *tx)
    .await?;

    sqlx::query(
        "INSERT INTO app.note_versions (note_id, note_owner_id, version, title, body, author_id) \
         VALUES ($1, $2, 1, $3, $4, $2)",
    )
    .bind(note_id)
    .bind(uid)
    .bind(&title)
    .bind(&x.body)
    .execute(&mut *tx)
    .await?;

    crate::modules::couchdb::projection::publish_native_note_if_synced(&mut tx, uid, note_id)
        .await?;
    insert_audit(&mut tx, uid, "note.create", note_id).await?;
    tx.commit().await?;

    Ok(Json(note_json(
        note_id,
        &title,
        &x.body,
        1,
        false,
        true,
        x.approval_required,
        true,
    )))
}

pub(super) async fn list_versions(
    State(a): State<App>,
    h: HeaderMap,
    Path(note_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let owner_id: Uuid = sqlx::query_scalar("SELECT owner_id FROM app.notes WHERE id = $1")
        .bind(note_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(missing)?;

    if owner_id != uid {
        return Err(forbidden());
    }

    let versions: Vec<Value> = sqlx::query_scalar::<_, Value>(
        r#"SELECT jsonb_build_object(
               'version', v.version,
               'title', v.title,
               'body', v.body
           )
           FROM app.note_versions v
           WHERE v.note_id = $1
           ORDER BY v.version DESC"#,
    )
    .bind(note_id)
    .fetch_all(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!(versions)))
}

pub(super) async fn update_note(
    State(a): State<App>,
    h: HeaderMap,
    Path(note_id): Path<Uuid>,
    Json(x): Json<UpdateNoteInput>,
) -> Result<Json<Value>, Error> {
    let title = validate_title_body(&x.title, &x.body)?;
    let expected_version = parse_if_match_version(&h)?;
    let (hdr_lease_id, hdr_fencing) = parse_edit_lease_header(&h)?;
    let idem_key = require_idempotency_key(&h)?;

    let (mut tx, uid) = auth(&a, &h).await?;
    let session_id = current_session_id(&mut tx).await?;

    let note = lock_note(&mut tx, note_id).await?;
    if !has_active_write_grant(&mut tx, note_id, note.owner_id, uid).await? {
        return Err(forbidden());
    }
    if note.trashed {
        return Err(conflict("휴지통에 있는 노트는 편집할 수 없습니다."));
    }
    if note.approval_required {
        return Err(conflict(
            "승인이 필요한 노트는 직접 수정할 수 없습니다. 수정 제안을 제출하세요.",
        ));
    }

    let req_payload = json!({
        "title": title,
        "body": x.body,
        "if_match": expected_version,
        "lease_id": hdr_lease_id,
        "fencing": hdr_fencing
    });
    let req_hash = compute_request_hash(&mut tx, &req_payload).await?;

    if let Some(cached) =
        check_idempotency(&mut tx, uid, note_id, "put_note", &idem_key, &req_hash).await?
    {
        tx.commit().await?;
        return Ok(Json(cached));
    }

    let lease = sqlx::query(
        "SELECT holder_user_id, holder_session_id, fencing, \
                (released_at IS NOT NULL) AS released, \
                (expires_at > now()) AS active \
         FROM app.note_edit_leases \
         WHERE id = $1 AND note_id = $2 \
         FOR UPDATE",
    )
    .bind(hdr_lease_id)
    .bind(note_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| conflict("유효한 편집 잠금이 없습니다."))?;

    let holder_user_id: Uuid = lease.try_get("holder_user_id")?;
    let holder_session_id: Uuid = lease.try_get("holder_session_id")?;
    let fencing: i64 = lease.try_get("fencing")?;
    let released: bool = lease.try_get("released")?;
    let active: bool = lease.try_get("active")?;

    if holder_user_id != uid || holder_session_id != session_id {
        return Err(forbidden());
    }
    if released || !active || fencing != hdr_fencing || fencing != note.fencing_seq {
        return Err(conflict("편집 잠금이 만료되었거나 무효화되었습니다."));
    }

    if expected_version != note.version {
        return Err(conflict(
            "노트 버전이 충돌했습니다. 최신 내용을 확인하세요.",
        ));
    }

    if title == note.title && x.body == note.body {
        sqlx::query(
            "UPDATE app.note_edit_leases \
             SET expires_at = now() + interval '120 seconds', renewed_at = now() \
             WHERE id = $1",
        )
        .bind(hdr_lease_id)
        .execute(&mut *tx)
        .await?;

        let response = note_json(
            note_id,
            &note.title,
            &note.body,
            note.version,
            false,
            note.owner_id == uid,
            false,
            true,
        );

        store_idempotency(
            &mut tx,
            uid,
            note_id,
            note.owner_id,
            "put_note",
            &idem_key,
            &req_hash,
            &response,
        )
        .await?;

        tx.commit().await?;
        return Ok(Json(response));
    }

    let new_version: i32 = sqlx::query_scalar(
        "UPDATE app.notes \
         SET title = $2, body = $3, version = version + 1, updated_at = now() \
         WHERE id = $1 \
         RETURNING version",
    )
    .bind(note_id)
    .bind(&title)
    .bind(&x.body)
    .fetch_one(&mut *tx)
    .await?;

    sqlx::query(
        "UPDATE app.note_edit_leases \
         SET expires_at = now() + interval '120 seconds', renewed_at = now() \
         WHERE id = $1",
    )
    .bind(hdr_lease_id)
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        "INSERT INTO app.note_versions (note_id, note_owner_id, version, title, body, author_id) \
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(note_id)
    .bind(note.owner_id)
    .bind(new_version)
    .bind(&title)
    .bind(&x.body)
    .bind(uid)
    .execute(&mut *tx)
    .await?;

    crate::modules::couchdb::projection::publish_native_note_if_synced(
        &mut tx,
        note.owner_id,
        note_id,
    )
    .await?;
    insert_audit(&mut tx, uid, "note.update", note_id).await?;

    let response = note_json(
        note_id,
        &title,
        &x.body,
        new_version,
        false,
        note.owner_id == uid,
        false,
        true,
    );

    store_idempotency(
        &mut tx,
        uid,
        note_id,
        note.owner_id,
        "put_note",
        &idem_key,
        &req_hash,
        &response,
    )
    .await?;

    tx.commit().await?;
    Ok(Json(response))
}

pub(super) async fn set_trash(
    State(a): State<App>,
    h: HeaderMap,
    Path(note_id): Path<Uuid>,
    Json(x): Json<TrashInput>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let mut note = lock_note(&mut tx, note_id).await?;
    if note.owner_id != uid {
        return Err(forbidden());
    }

    if x.trashed {
        sqlx::query(
            "UPDATE app.note_edit_leases \
             SET released_at = now() \
             WHERE note_id = $1 AND released_at IS NULL",
        )
        .bind(note_id)
        .execute(&mut *tx)
        .await?;

        // Take in anything queued behind the lease before the tombstone covers it.
        if !note.trashed {
            crate::modules::couchdb::projection::drain_deferred_projections_for_note(
                &mut tx, uid, note_id,
            )
            .await?;
        }
        let was_trashed = note.trashed;
        note = lock_note(&mut tx, note_id).await?;

        sqlx::query(
            "UPDATE app.notes \
             SET trashed_at = COALESCE(trashed_at, now()), updated_at = now() \
             WHERE id = $1",
        )
        .bind(note_id)
        .execute(&mut *tx)
        .await?;

        if !was_trashed {
            crate::modules::couchdb::projection::publish_native_note_tombstone_if_synced(
                &mut tx, uid, note_id,
            )
            .await?;
        }
        insert_audit(&mut tx, uid, "note.trash", note_id).await?;
    } else {
        sqlx::query(
            "UPDATE app.notes \
             SET trashed_at = NULL, updated_at = now() \
             WHERE id = $1",
        )
        .bind(note_id)
        .execute(&mut *tx)
        .await?;

        if note.trashed {
            crate::modules::couchdb::projection::publish_native_note_if_synced(
                &mut tx, uid, note_id,
            )
            .await?;
        }
        insert_audit(&mut tx, uid, "note.restore", note_id).await?;
    }

    tx.commit().await?;

    Ok(Json(note_json(
        note_id,
        &note.title,
        &note.body,
        note.version,
        x.trashed,
        true,
        note.approval_required,
        !x.trashed,
    )))
}

pub(super) async fn delete_note(
    State(a): State<App>,
    h: HeaderMap,
    Path(note_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let note = lock_note(&mut tx, note_id).await?;
    if note.owner_id != uid {
        return Err(forbidden());
    }
    if !note.trashed {
        return Err(conflict(
            "먼저 문서를 휴지통(보관함)으로 이동한 뒤 영구 삭제할 수 있습니다.",
        ));
    }

    let freed_bytes: i64 = sqlx::query_scalar(
        "WITH removed AS (
             DELETE FROM app.team_files
              WHERE message_id = $1 AND channel_id IS NULL AND uploader_id = $2
              RETURNING size_bytes
         )
         SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM removed",
    )
    .bind(note_id)
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;

    if freed_bytes > 0 {
        sqlx::query(
            "UPDATE app.user_storage_quotas
                SET used_bytes = GREATEST(0, used_bytes - $2)
              WHERE user_id = $1",
        )
        .bind(uid)
        .bind(freed_bytes)
        .execute(&mut *tx)
        .await?;
    }

    sqlx::query("DELETE FROM app.note_drafts WHERE user_id = $1 AND target = $2")
        .bind(uid)
        .bind(format!("note:{note_id}"))
        .execute(&mut *tx)
        .await?;

    crate::modules::couchdb::projection::publish_native_note_tombstone_if_synced(
        &mut tx, uid, note_id,
    )
    .await?;

    let res = sqlx::query(
        "DELETE FROM app.notes WHERE id = $1 AND owner_id = $2 AND trashed_at IS NOT NULL",
    )
    .bind(note_id)
    .bind(uid)
    .execute(&mut *tx)
    .await?;
    if res.rows_affected() == 0 {
        return Err(missing());
    }

    insert_audit(&mut tx, uid, "note.delete_permanent", note_id).await?;
    tx.commit().await?;

    Ok(Json(json!({ "deleted": true, "id": note_id })))
}
