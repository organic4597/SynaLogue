use crate::platform::{App, Error, auth, bad, conflict, forbidden, missing};
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

const MAX_TITLE_CHARS: usize = 200;
const MAX_BODY_BYTES: usize = 524_288;
const MAX_TARGET_CHARS: usize = 200;
const MAX_IDEM_KEY_CHARS: usize = 128;
const MAX_SHARE_HOURS: i32 = 8_760;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/notes", get(list_notes).post(create_note))
        .route("/notes/{id}", get(get_note).put(update_note))
        .route("/notes/{id}/versions", get(list_versions))
        .route("/notes/{id}/edit-leases", post(acquire_lease))
        .route(
            "/notes/{id}/edit-leases/{lease_id}",
            patch(renew_lease).delete(release_lease),
        )
        .route("/notes/{id}/trash", post(set_trash))
        .route("/notes/{id}/shares", get(list_shares).post(upsert_share))
        .route("/notes/{id}/shares/{user_id}", delete(revoke_share))
        .route(
            "/notes/{id}/proposals",
            get(list_proposals).post(create_proposal),
        )
        .route("/notes/{id}/proposals/{pid}", post(review_proposal))
        .route("/drafts", get(list_drafts).put(upsert_draft))
}

#[derive(Deserialize)]
struct ListNotesQuery {
    q: Option<String>,
}

#[derive(Deserialize)]
struct CreateNoteInput {
    title: String,
    body: String,
    #[serde(default)]
    approval_required: bool,
}

#[derive(Deserialize)]
struct UpdateNoteInput {
    title: String,
    body: String,
}

#[derive(Deserialize)]
struct EmptyInput {}

#[derive(Deserialize)]
struct TrashInput {
    trashed: bool,
}

#[derive(Deserialize)]
struct UpsertShareInput {
    username: String,
    edit: bool,
    #[serde(default)]
    hours: Option<i32>,
}

#[derive(Deserialize)]
struct CreateProposalInput {
    title: String,
    body: String,
    version: i32,
}

#[derive(Deserialize)]
struct ReviewProposalInput {
    approve: bool,
}

#[derive(Deserialize)]
struct UpsertDraftInput {
    target: String,
    body: String,
}

struct LockedNote {
    owner_id: Uuid,
    title: String,
    body: String,
    version: i32,
    fencing_seq: i64,
    trashed: bool,
    approval_required: bool,
}

fn validate_title_body(title: &str, body: &str) -> Result<String, Error> {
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

fn escape_like(input: &str) -> String {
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

fn parse_edit_lease_header(h: &HeaderMap) -> Result<(Uuid, i64), Error> {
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

fn parse_if_match_version(h: &HeaderMap) -> Result<i32, Error> {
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

fn parse_optional_idempotency_key(h: &HeaderMap) -> Result<Option<String>, Error> {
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

fn require_idempotency_key(h: &HeaderMap) -> Result<String, Error> {
    parse_optional_idempotency_key(h)?.ok_or_else(|| bad("Idempotency-Key 헤더가 필요합니다."))
}

async fn current_session_id(tx: &mut Transaction<'static, Postgres>) -> Result<Uuid, Error> {
    let sid: Option<Uuid> =
        sqlx::query_scalar("SELECT nullif(current_setting('app.session_id', true), '')::uuid")
            .fetch_one(&mut **tx)
            .await?;
    sid.ok_or_else(forbidden)
}

async fn lock_note(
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

async fn has_active_write_grant(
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

async fn insert_audit(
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

async fn compute_request_hash(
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

async fn check_idempotency(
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

async fn store_idempotency(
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

fn note_json(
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

async fn list_notes(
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

    let notes: Value = sqlx::query_scalar::<_, Value>(
        "SELECT coalesce( \
             jsonb_agg( \
                 jsonb_build_object( \
                     'id', n.id, \
                     'title', n.title, \
                     'body', n.body, \
                     'version', n.version, \
                     'trashed', (n.trashed_at IS NOT NULL), \
                     'owner', (n.owner_id = $1), \
                     'approval_required', n.approval_required, \
                     'can_edit', ( \
                         n.trashed_at IS NULL \
                         AND ( \
                             n.owner_id = $1 \
                             OR EXISTS ( \
                                 SELECT 1 \
                                 FROM app.note_shares s \
                                 WHERE s.note_id = n.id \
                                   AND s.grantee_user_id = $1 \
                                   AND s.can_edit = true \
                                   AND s.revoked_at IS NULL \
                                   AND (s.expires_at IS NULL OR s.expires_at > now()) \
                             ) \
                         ) \
                     ) \
                 ) \
                 ORDER BY n.updated_at DESC, n.id DESC \
             ), \
             '[]'::jsonb \
         ) \
         FROM app.notes n \
         WHERE ($2::text IS NULL OR n.title ILIKE $2 ESCAPE '\\' OR n.body ILIKE $2 ESCAPE '\\')",
    )
    .bind(uid)
    .bind(pattern)
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(notes))
}

async fn get_note(
    State(a): State<App>,
    h: HeaderMap,
    Path(note_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let note: Value = sqlx::query_scalar::<_, Value>(
        "SELECT jsonb_build_object( \
             'id', n.id, \
             'title', n.title, \
             'body', n.body, \
             'version', n.version, \
             'trashed', (n.trashed_at IS NOT NULL), \
             'owner', (n.owner_id = $1), \
             'approval_required', n.approval_required, \
             'can_edit', ( \
                 n.trashed_at IS NULL \
                 AND ( \
                     n.owner_id = $1 \
                     OR EXISTS ( \
                         SELECT 1 \
                         FROM app.note_shares s \
                         WHERE s.note_id = n.id \
                           AND s.grantee_user_id = $1 \
                           AND s.can_edit = true \
                           AND s.revoked_at IS NULL \
                           AND (s.expires_at IS NULL OR s.expires_at > now()) \
                     ) \
                 ) \
             ) \
         ) \
         FROM app.notes n \
         WHERE n.id = $2",
    )
    .bind(uid)
    .bind(note_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    tx.commit().await?;
    Ok(Json(note))
}

async fn create_note(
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

async fn list_versions(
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

    let versions: Value = sqlx::query_scalar::<_, Value>(
        "SELECT coalesce( \
             jsonb_agg( \
                 jsonb_build_object( \
                     'version', v.version, \
                     'title', v.title, \
                     'body', v.body \
                 ) \
                 ORDER BY v.version DESC \
             ), \
             '[]'::jsonb \
         ) \
         FROM app.note_versions v \
         WHERE v.note_id = $1",
    )
    .bind(note_id)
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(versions))
}

async fn acquire_lease(
    State(a): State<App>,
    h: HeaderMap,
    Path(note_id): Path<Uuid>,
    Json(_): Json<EmptyInput>,
) -> Result<Json<Value>, Error> {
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
            "승인이 필요한 노트는 편집 잠금 대신 수정 제안을 제출해야 합니다.",
        ));
    }

    // The note lock serializes acquisition. Two tabs may share one session.
    sqlx::query("UPDATE app.note_edit_leases SET released_at=expires_at WHERE note_id=$1 AND released_at IS NULL AND expires_at<=clock_timestamp()")
        .bind(note_id).execute(&mut *tx).await?;
    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT FROM app.note_edit_leases WHERE note_id=$1 AND released_at IS NULL)",
    )
    .bind(note_id)
    .fetch_one(&mut *tx)
    .await?
    {
        return Err(conflict("다른 탭 또는 사용자가 편집하고 있습니다."));
    }

    let fencing: i64 = sqlx::query_scalar(
        "UPDATE app.notes \
         SET fencing_seq = fencing_seq + 1 \
         WHERE id = $1 \
         RETURNING fencing_seq",
    )
    .bind(note_id)
    .fetch_one(&mut *tx)
    .await?;

    let lease_id: Uuid = sqlx::query_scalar(
        "INSERT INTO app.note_edit_leases \
             (note_id, note_owner_id, holder_user_id, holder_session_id, fencing, expires_at) \
         VALUES ($1, $2, $3, $4, $5, now() + interval '120 seconds') \
         RETURNING id",
    )
    .bind(note_id)
    .bind(note.owner_id)
    .bind(uid)
    .bind(session_id)
    .bind(fencing)
    .fetch_one(&mut *tx)
    .await?;

    insert_audit(&mut tx, uid, "note.lease.acquire", note_id).await?;
    tx.commit().await?;

    Ok(Json(json!({
        "id": lease_id,
        "fencing": fencing,
        "version": note.version
    })))
}

async fn renew_lease(
    State(a): State<App>,
    h: HeaderMap,
    Path((note_id, lease_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, Error> {
    let (hdr_lease_id, hdr_fencing) = parse_edit_lease_header(&h)?;
    if hdr_lease_id != lease_id {
        return Err(bad(
            "경로의 잠금 ID와 X-Edit-Lease 헤더가 일치하지 않습니다.",
        ));
    }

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
            "승인이 필요한 노트에는 편집 잠금을 사용할 수 없습니다.",
        ));
    }

    let lease = sqlx::query(
        "SELECT holder_user_id, holder_session_id, fencing, \
                (released_at IS NOT NULL) AS released, \
                (expires_at > now()) AS active \
         FROM app.note_edit_leases \
         WHERE id = $1 AND note_id = $2 \
         FOR UPDATE",
    )
    .bind(lease_id)
    .bind(note_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| conflict("편집 잠금이 존재하지 않거나 만료되었습니다."))?;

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

    sqlx::query(
        "UPDATE app.note_edit_leases \
         SET expires_at = now() + interval '120 seconds', renewed_at = now() \
         WHERE id = $1",
    )
    .bind(lease_id)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;

    Ok(Json(json!({
        "id": lease_id,
        "fencing": fencing,
        "version": note.version
    })))
}

async fn release_lease(
    State(a): State<App>,
    h: HeaderMap,
    Path((note_id, lease_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, Error> {
    let (hdr_lease_id, hdr_fencing) = parse_edit_lease_header(&h)?;
    if hdr_lease_id != lease_id {
        return Err(bad(
            "경로의 잠금 ID와 X-Edit-Lease 헤더가 일치하지 않습니다.",
        ));
    }

    let (mut tx, uid) = auth(&a, &h).await?;
    let session_id = current_session_id(&mut tx).await?;

    let _note = lock_note(&mut tx, note_id).await?;

    let lease = sqlx::query(
        "SELECT holder_user_id, holder_session_id, fencing, \
                (released_at IS NOT NULL) AS released \
         FROM app.note_edit_leases \
         WHERE id = $1 AND note_id = $2 \
         FOR UPDATE",
    )
    .bind(lease_id)
    .bind(note_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    let holder_user_id: Uuid = lease.try_get("holder_user_id")?;
    let holder_session_id: Uuid = lease.try_get("holder_session_id")?;
    let fencing: i64 = lease.try_get("fencing")?;
    let released: bool = lease.try_get("released")?;

    if holder_user_id != uid || holder_session_id != session_id {
        return Err(forbidden());
    }
    if fencing != hdr_fencing {
        return Err(conflict("편집 잠금 토큰이 일치하지 않습니다."));
    }

    if !released {
        sqlx::query("UPDATE app.note_edit_leases SET released_at = now() WHERE id = $1")
            .bind(lease_id)
            .execute(&mut *tx)
            .await?;
        insert_audit(&mut tx, uid, "note.lease.release", note_id).await?;
    }

    tx.commit().await?;
    Ok(Json(json!({ "released": true })))
}

async fn update_note(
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

async fn set_trash(
    State(a): State<App>,
    h: HeaderMap,
    Path(note_id): Path<Uuid>,
    Json(x): Json<TrashInput>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let note = lock_note(&mut tx, note_id).await?;
    if note.owner_id != uid {
        return Err(forbidden());
    }

    if x.trashed {
        sqlx::query(
            "UPDATE app.notes \
             SET trashed_at = COALESCE(trashed_at, now()), updated_at = now() \
             WHERE id = $1",
        )
        .bind(note_id)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "UPDATE app.note_edit_leases \
             SET released_at = now() \
             WHERE note_id = $1 AND released_at IS NULL",
        )
        .bind(note_id)
        .execute(&mut *tx)
        .await?;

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

async fn list_shares(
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

    let shares: Value = sqlx::query_scalar::<_, Value>(
        "SELECT coalesce( \
             jsonb_agg( \
                 jsonb_build_object( \
                     'user_id', s.grantee_user_id, \
                     'username', p.username, \
                     'edit', s.can_edit \
                 ) \
                 ORDER BY p.username ASC \
             ), \
             '[]'::jsonb \
         ) \
         FROM app.note_shares s \
         JOIN app.user_profiles p ON p.user_id = s.grantee_user_id \
         WHERE s.note_id = $1 \
           AND s.revoked_at IS NULL \
           AND (s.expires_at IS NULL OR s.expires_at > now())",
    )
    .bind(note_id)
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(shares))
}

async fn upsert_share(
    State(a): State<App>,
    h: HeaderMap,
    Path(note_id): Path<Uuid>,
    Json(x): Json<UpsertShareInput>,
) -> Result<Json<Value>, Error> {
    let username = x.username.trim().to_lowercase();
    if username.is_empty() {
        return Err(bad("공유할 사용자 이름을 입력하세요."));
    }
    if let Some(hours) = x.hours
        && !(1..=MAX_SHARE_HOURS).contains(&hours)
    {
        return Err(bad(
            "공유 만료 시간은 1시간 이상 8760시간 이하로 지정해야 합니다.",
        ));
    }

    let (mut tx, uid) = auth(&a, &h).await?;

    let note = lock_note(&mut tx, note_id).await?;
    if note.owner_id != uid {
        return Err(forbidden());
    }

    let target = sqlx::query("SELECT user_id, username FROM app.user_profiles WHERE username = $1")
        .bind(&username)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(missing)?;

    let target_user_id: Uuid = target.try_get("user_id")?;
    let target_username: String = target.try_get("username")?;

    if target_user_id == uid {
        return Err(bad("본인에게는 노트를 공유할 수 없습니다."));
    }

    sqlx::query(
        "INSERT INTO app.note_shares \
             (note_id, note_owner_id, grantee_user_id, can_edit, expires_at, revoked_at, updated_at) \
         VALUES ( \
             $1, $2, $3, $4, \
             CASE WHEN $5::int IS NULL THEN NULL ELSE now() + make_interval(hours => $5::int) END, \
             NULL, now() \
         ) \
         ON CONFLICT (note_id, grantee_user_id) \
         DO UPDATE SET \
             can_edit = EXCLUDED.can_edit, \
             expires_at = EXCLUDED.expires_at, \
             revoked_at = NULL, \
             updated_at = now()",
    )
    .bind(note_id)
    .bind(uid)
    .bind(target_user_id)
    .bind(x.edit)
    .bind(x.hours)
    .execute(&mut *tx)
    .await?;

    if !x.edit {
        sqlx::query(
            "UPDATE app.note_edit_leases \
             SET released_at = now() \
             WHERE note_id = $1 AND holder_user_id = $2 AND released_at IS NULL",
        )
        .bind(note_id)
        .bind(target_user_id)
        .execute(&mut *tx)
        .await?;
    }

    insert_audit(&mut tx, uid, "note.share.grant", note_id).await?;
    tx.commit().await?;

    Ok(Json(json!({
        "user_id": target_user_id,
        "username": target_username,
        "edit": x.edit
    })))
}

async fn revoke_share(
    State(a): State<App>,
    h: HeaderMap,
    Path((note_id, target_user_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let note = lock_note(&mut tx, note_id).await?;
    if note.owner_id != uid {
        return Err(forbidden());
    }

    let result = sqlx::query(
        "UPDATE app.note_shares \
         SET revoked_at = now(), updated_at = now() \
         WHERE note_id = $1 AND grantee_user_id = $2 AND revoked_at IS NULL",
    )
    .bind(note_id)
    .bind(target_user_id)
    .execute(&mut *tx)
    .await?;

    if result.rows_affected() == 0 {
        return Err(missing());
    }

    sqlx::query(
        "UPDATE app.note_edit_leases \
         SET released_at = now() \
         WHERE note_id = $1 AND holder_user_id = $2 AND released_at IS NULL",
    )
    .bind(note_id)
    .bind(target_user_id)
    .execute(&mut *tx)
    .await?;

    insert_audit(&mut tx, uid, "note.share.revoke", note_id).await?;
    tx.commit().await?;

    Ok(Json(json!({ "revoked": true })))
}

async fn list_proposals(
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

    if !has_active_write_grant(&mut tx, note_id, owner_id, uid).await? {
        return Err(forbidden());
    }

    let proposals: Value = sqlx::query_scalar::<_, Value>(
        "SELECT coalesce( \
             jsonb_agg( \
                 jsonb_build_object( \
                     'id', p.id, \
                     'title', p.title, \
                     'body', p.body, \
                     'version', p.base_version, \
                     'mine', (p.author_id = $2) \
                 ) \
                 ORDER BY p.created_at DESC, p.id DESC \
             ), \
             '[]'::jsonb \
         ) \
         FROM app.note_proposals p \
         WHERE p.note_id = $1 \
           AND p.status = 'pending'",
    )
    .bind(note_id)
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(proposals))
}

async fn create_proposal(
    State(a): State<App>,
    h: HeaderMap,
    Path(note_id): Path<Uuid>,
    Json(x): Json<CreateProposalInput>,
) -> Result<Json<Value>, Error> {
    let title = validate_title_body(&x.title, &x.body)?;
    if x.version < 1 {
        return Err(bad("노트 버전 값이 올바르지 않습니다."));
    }
    let idem_key = parse_optional_idempotency_key(&h)?;

    let (mut tx, uid) = auth(&a, &h).await?;

    let note = lock_note(&mut tx, note_id).await?;
    if !has_active_write_grant(&mut tx, note_id, note.owner_id, uid).await? {
        return Err(forbidden());
    }
    if note.trashed {
        return Err(conflict(
            "휴지통에 있는 노트에는 수정 제안을 제출할 수 없습니다.",
        ));
    }
    if !note.approval_required {
        return Err(bad(
            "승인이 필요한 노트에만 수정 제안을 제출할 수 있습니다.",
        ));
    }

    let req_hash = if let Some(ref key) = idem_key {
        let payload = json!({
            "title": title,
            "body": x.body,
            "version": x.version
        });
        let hash = compute_request_hash(&mut tx, &payload).await?;
        if let Some(cached) =
            check_idempotency(&mut tx, uid, note_id, "create_proposal", key, &hash).await?
        {
            tx.commit().await?;
            return Ok(Json(cached));
        }
        Some(hash)
    } else {
        None
    };

    if x.version != note.version {
        return Err(conflict(
            "노트 버전이 일치하지 않습니다. 최신 버전을 확인하세요.",
        ));
    }

    let proposal_id: Uuid = sqlx::query_scalar(
        "INSERT INTO app.note_proposals \
             (note_id, note_owner_id, author_id, base_version, title, body, status) \
         VALUES ($1, $2, $3, $4, $5, $6, 'pending') \
         RETURNING id",
    )
    .bind(note_id)
    .bind(note.owner_id)
    .bind(uid)
    .bind(x.version)
    .bind(&title)
    .bind(&x.body)
    .fetch_one(&mut *tx)
    .await?;

    insert_audit(&mut tx, uid, "note.proposal.create", proposal_id).await?;

    let response = json!({
        "id": proposal_id,
        "title": title,
        "body": x.body,
        "version": x.version,
        "mine": true
    });

    if let (Some(key), Some(hash)) = (idem_key, req_hash) {
        store_idempotency(
            &mut tx,
            uid,
            note_id,
            note.owner_id,
            "create_proposal",
            &key,
            &hash,
            &response,
        )
        .await?;
    }

    tx.commit().await?;
    Ok(Json(response))
}

async fn review_proposal(
    State(a): State<App>,
    h: HeaderMap,
    Path((note_id, proposal_id)): Path<(Uuid, Uuid)>,
    Json(x): Json<ReviewProposalInput>,
) -> Result<Json<Value>, Error> {
    let idem_key = parse_optional_idempotency_key(&h)?;
    let (mut tx, uid) = auth(&a, &h).await?;

    let note = lock_note(&mut tx, note_id).await?;
    if !has_active_write_grant(&mut tx, note_id, note.owner_id, uid).await? {
        return Err(forbidden());
    }
    if note.trashed {
        return Err(conflict(
            "휴지통에 있는 노트의 수정 제안은 처리할 수 없습니다.",
        ));
    }
    if !note.approval_required {
        return Err(bad("승인이 필요한 노트가 아닙니다."));
    }

    let op_name = format!("review_proposal:{proposal_id}");
    let req_hash = if let Some(ref key) = idem_key {
        let payload = json!({ "approve": x.approve });
        let hash = compute_request_hash(&mut tx, &payload).await?;
        if let Some(cached) = check_idempotency(&mut tx, uid, note_id, &op_name, key, &hash).await?
        {
            tx.commit().await?;
            return Ok(Json(cached));
        }
        Some(hash)
    } else {
        None
    };

    let proposal = sqlx::query(
        "SELECT author_id, base_version, title, body, status \
         FROM app.note_proposals \
         WHERE id = $1 AND note_id = $2 \
         FOR UPDATE",
    )
    .bind(proposal_id)
    .bind(note_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    let author_id: Uuid = proposal.try_get("author_id")?;
    let base_version: i32 = proposal.try_get("base_version")?;
    let prop_title: String = proposal.try_get("title")?;
    let prop_body: String = proposal.try_get("body")?;
    let status: String = proposal.try_get("status")?;

    if author_id == uid {
        return Err(forbidden());
    }
    if status != "pending" {
        return Err(conflict("이미 처리된 수정 제안입니다."));
    }

    let response = if x.approve {
        if base_version != note.version {
            return Err(conflict(
                "노트가 이미 변경되어 이 제안을 승인할 수 없습니다.",
            ));
        }

        let new_version: i32 = sqlx::query_scalar(
            "UPDATE app.notes \
             SET title = $2, body = $3, version = version + 1, updated_at = now() \
             WHERE id = $1 \
             RETURNING version",
        )
        .bind(note_id)
        .bind(&prop_title)
        .bind(&prop_body)
        .fetch_one(&mut *tx)
        .await?;

        sqlx::query(
            "INSERT INTO app.note_versions (note_id, note_owner_id, version, title, body, author_id) \
             VALUES ($1, $2, $3, $4, $5, $6)",
        )
        .bind(note_id)
        .bind(note.owner_id)
        .bind(new_version)
        .bind(&prop_title)
        .bind(&prop_body)
        .bind(author_id)
        .execute(&mut *tx)
        .await?;

        sqlx::query(
            "UPDATE app.note_proposals \
             SET status = 'approved', reviewer_id = $2, reviewed_at = now() \
             WHERE id = $1",
        )
        .bind(proposal_id)
        .bind(uid)
        .execute(&mut *tx)
        .await?;

        insert_audit(&mut tx, uid, "note.proposal.approve", proposal_id).await?;

        json!({
            "id": proposal_id,
            "approved": true,
            "status": "approved",
            "note": note_json(
                note_id,
                &prop_title,
                &prop_body,
                new_version,
                false,
                note.owner_id == uid,
                true,
                true
            )
        })
    } else {
        sqlx::query(
            "UPDATE app.note_proposals \
             SET status = 'rejected', reviewer_id = $2, reviewed_at = now() \
             WHERE id = $1",
        )
        .bind(proposal_id)
        .bind(uid)
        .execute(&mut *tx)
        .await?;

        insert_audit(&mut tx, uid, "note.proposal.reject", proposal_id).await?;

        json!({
            "id": proposal_id,
            "approved": false,
            "status": "rejected"
        })
    };

    if let (Some(key), Some(hash)) = (idem_key, req_hash) {
        store_idempotency(
            &mut tx,
            uid,
            note_id,
            note.owner_id,
            &op_name,
            &key,
            &hash,
            &response,
        )
        .await?;
    }

    tx.commit().await?;
    Ok(Json(response))
}

async fn list_drafts(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let drafts: Value = sqlx::query_scalar::<_, Value>(
        "SELECT coalesce( \
             jsonb_agg( \
                 jsonb_build_object( \
                     'target', d.target, \
                     'body', d.body \
                 ) \
                 ORDER BY d.updated_at DESC, d.target ASC \
             ), \
             '[]'::jsonb \
         ) \
         FROM app.note_drafts d \
         WHERE d.user_id = $1 \
           AND (d.expires_at IS NULL OR d.expires_at > now())",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(drafts))
}

async fn upsert_draft(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<UpsertDraftInput>,
) -> Result<Json<Value>, Error> {
    let target = x.target.trim().to_string();
    if target.is_empty() || target.chars().count() > MAX_TARGET_CHARS {
        return Err(bad("임시저장 대상이 올바르지 않습니다."));
    }
    if x.body.len() > MAX_BODY_BYTES {
        return Err(bad("임시저장 본문 크기가 허용 한도를 초과했습니다."));
    }

    let (mut tx, uid) = auth(&a, &h).await?;

    if x.body.is_empty() {
        sqlx::query("DELETE FROM app.note_drafts WHERE user_id = $1 AND target = $2")
            .bind(uid)
            .bind(&target)
            .execute(&mut *tx)
            .await?;

        tx.commit().await?;
        return Ok(Json(json!({
            "target": target,
            "deleted": true
        })));
    }

    let never_expires = target.starts_with("conflict:");

    sqlx::query(
        "INSERT INTO app.note_drafts (user_id, target, body, expires_at, updated_at) \
         VALUES ( \
             $1, $2, $3, \
             CASE WHEN $4 THEN NULL ELSE now() + interval '30 days' END, \
             now() \
         ) \
         ON CONFLICT (user_id, target) \
         DO UPDATE SET \
             body = EXCLUDED.body, \
             expires_at = EXCLUDED.expires_at, \
             updated_at = now()",
    )
    .bind(uid)
    .bind(&target)
    .bind(&x.body)
    .bind(never_expires)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!({
        "target": target,
        "body": x.body
    })))
}
