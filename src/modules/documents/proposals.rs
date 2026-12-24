use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::modules::agents::{
    enforce_agent_note_scope, enforce_agent_rate_limit, enqueue_proposal_decision,
    is_protected_note_body,
};
use crate::platform::{App, Error, auth, auth_actor, bad, conflict, forbidden, missing};

use super::notes::{
    check_idempotency, compute_request_hash, has_active_write_grant, insert_audit, lock_note,
    note_json, parse_optional_idempotency_key, store_idempotency, validate_title_body,
};

#[derive(Deserialize)]
pub(super) struct CreateProposalInput {
    title: String,
    body: String,
    version: i32,
}

#[derive(Deserialize)]
pub(super) struct ReviewProposalInput {
    approve: bool,
}

pub(super) async fn list_proposals(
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

    let proposals: Vec<Value> = sqlx::query_scalar::<_, Value>(
        r#"SELECT jsonb_build_object(
               'id', p.id,
               'title', p.title,
               'body', p.body,
               'version', p.base_version,
               'mine', (p.author_id = $2),
               'agent_session_id', p.agent_session_id
           )
           FROM app.note_proposals p
           WHERE p.note_id = $1
             AND p.status = 'pending'
           ORDER BY p.created_at DESC, p.id DESC"#,
    )
    .bind(note_id)
    .bind(uid)
    .fetch_all(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!(proposals)))
}

pub(super) async fn create_proposal(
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

    let (mut tx, actor) = auth_actor(&a, &h).await?;
    let uid = actor.user_id;
    let agent_id = actor.agent_id();
    enforce_agent_note_scope(&mut tx, &actor, note_id, true).await?;
    enforce_agent_rate_limit(&mut tx, &actor).await?;

    let note = lock_note(&mut tx, note_id).await?;
    if !has_active_write_grant(&mut tx, note_id, note.owner_id, uid).await? {
        return Err(forbidden());
    }
    if note.trashed {
        return Err(conflict(
            "휴지통에 있는 노트에는 수정 제안을 제출할 수 없습니다.",
        ));
    }
    let protected = is_protected_note_body(&note.body) || is_protected_note_body(&x.body);
    if !note.approval_required && !(agent_id.is_some() && protected) {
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
             (note_id, note_owner_id, author_id, agent_session_id, base_version, title, body, status) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending') \
         RETURNING id",
    )
    .bind(note_id)
    .bind(note.owner_id)
    .bind(uid)
    .bind(agent_id)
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

pub(super) async fn review_proposal(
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
    let _ = note.approval_required;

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
        "SELECT author_id, agent_session_id, base_version, title, body, status \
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
    let prop_agent_id: Option<Uuid> = proposal.try_get("agent_session_id")?;
    let base_version: i32 = proposal.try_get("base_version")?;
    let prop_title: String = proposal.try_get("title")?;
    let prop_body: String = proposal.try_get("body")?;
    let status: String = proposal.try_get("status")?;

    if !note.approval_required && prop_agent_id.is_none() {
        return Err(bad("승인이 필요한 노트가 아닙니다."));
    }
    if author_id == uid && prop_agent_id.is_none() {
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
            "INSERT INTO app.note_versions (note_id, note_owner_id, version, title, body, author_id, agent_session_id) \
             VALUES ($1, $2, $3, $4, $5, $6, $7)",
        )
        .bind(note_id)
        .bind(note.owner_id)
        .bind(new_version)
        .bind(&prop_title)
        .bind(&prop_body)
        .bind(author_id)
        .bind(prop_agent_id)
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

        crate::modules::couchdb::projection::publish_native_note_if_synced(
            &mut tx,
            note.owner_id,
            note_id,
        )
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

    if let Some(aid) = prop_agent_id {
        enqueue_proposal_decision(&mut tx, aid, note_id, proposal_id, x.approve, uid).await?;
    }

    tx.commit().await?;
    if let Some(aid) = prop_agent_id {
        let _ = a.updates.send(aid);
    }
    Ok(Json(response))
}
