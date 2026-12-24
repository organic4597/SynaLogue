use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, conflict, forbidden, missing};

use super::notes::{
    current_session_id, has_active_write_grant, insert_audit, lock_note, parse_edit_lease_header,
};

#[derive(Deserialize)]
pub(super) struct EmptyInput {}

pub(super) async fn acquire_lease(
    State(a): State<App>,
    h: HeaderMap,
    Path(note_id): Path<Uuid>,
    Json(_): Json<EmptyInput>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let session_id = current_session_id(&mut tx).await?;

    let mut note = lock_note(&mut tx, note_id).await?;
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

    // Nobody is editing: apply what an abandoned lease left queued before handing out a
    // version to edit on.
    crate::modules::couchdb::projection::drain_deferred_projections_for_note(
        &mut tx,
        note.owner_id,
        note_id,
    )
    .await?;
    note = lock_note(&mut tx, note_id).await?;
    if note.trashed {
        return Err(conflict("휴지통에 있는 노트는 편집할 수 없습니다."));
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

pub(super) async fn renew_lease(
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

pub(super) async fn release_lease(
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
        crate::modules::couchdb::projection::drain_deferred_projections_for_note(
            &mut tx,
            note.owner_id,
            note_id,
        )
        .await?;
    }

    tx.commit().await?;
    Ok(Json(json!({ "released": true })))
}
