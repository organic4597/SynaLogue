//! LiveSync <-> native note projection queue and edit-lease coordination (Task 7).
//!
//! Guarantees:
//! 1. Native note autosaves publish immediately to CouchDB `_changes` even while an
//!    active edit lease is held (never blocked on lease expiry).
//! 2. Incoming CouchDB revisions for a note with an active web edit lease are durably
//!    queued in `app.couch_projection_queue` (`status = 'deferred_lease'`) without
//!    overwriting the active editing view.
//! 3. Missing chunks defer only that document (`status = 'deferred_chunks'`) while
//!    unrelated documents continue progressing.
//! 4. On lease release or expiry recovery, deferred incoming revisions drain cleanly
//!    using true common-ancestor 3-way merge (`synalogue_livesync_codec::merge_three_way`),
//!    preserving lossless conflict copy notes on overlapping edits.
//! 5. Encrypted, legacy inline (`type=notes`), and unsupported records are recorded
//!    explicitly (`status = 'rejected'`) with zero silent truncation.

use crate::modules::couchdb::auth::SyncPrincipal;
use crate::modules::couchdb::store;
use crate::platform::{Error, Tx};
use serde_json::Value;
use std::collections::HashMap;
use synalogue_livesync_codec::{
    CodecError, EncodeOptions, LeafDoc, LiveSyncRecordKind, MergeOutcome, classify_record,
    decode_entry, encode_entry, merge_three_way,
};
use synalogue_vault_core::VaultPath;
use uuid::Uuid;

fn safe_note_vault_path(title: &str, note_id: Uuid) -> VaultPath {
    let cleaned: String = title
        .trim()
        .chars()
        .map(|c| match c {
            '/' | '\\' | '\0' => '-',
            _ if c.is_control() => ' ',
            _ => c,
        })
        .collect();
    let base = cleaned.trim().trim_matches('.');
    let candidate = if base.is_empty() {
        format!("note-{note_id}.md")
    } else if base.to_ascii_lowercase().ends_with(".md") {
        base.to_string()
    } else {
        format!("{base}.md")
    };
    VaultPath::parse(&candidate)
        .unwrap_or_else(|_| VaultPath::parse(&format!("note-{note_id}.md")).expect("safe fallback"))
}

/// Immediately publish a native note create/update (including autosaves during an active edit lease)
/// into the owner's CouchDB revision store if LiveSync is enabled for that vault.
pub(crate) async fn publish_native_note_if_synced(
    tx: &mut Tx,
    owner_id: Uuid,
    note_id: Uuid,
    title: &str,
    body: &str,
) -> Result<(), Error> {
    // Skip cleanly on pre-0024/0026 databases (e.g., partial migration upgrade drills).
    let has_couch_tables: bool = sqlx::query_scalar(
        "SELECT to_regclass('app.couch_databases') IS NOT NULL
            AND to_regclass('app.couch_note_links') IS NOT NULL",
    )
    .fetch_one(&mut **tx)
    .await?;
    if !has_couch_tables {
        return Ok(());
    }

    // Check if the owner has a personal vault with a provisioned CouchDB database.
    let vault_id: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM app.vaults WHERE owner_user_id = $1 ORDER BY created_at ASC LIMIT 1",
    )
    .bind(owner_id)
    .fetch_optional(&mut **tx)
    .await?;

    let Some(vault_id) = vault_id else {
        return Ok(());
    };

    // Temporarily scope transaction GUC to this personal vault for CouchDB RLS.
    sqlx::query("SELECT set_config('app.sync_vault_id', $1, true)")
        .bind(vault_id.to_string())
        .execute(&mut **tx)
        .await?;

    let db_name: Option<String> = sqlx::query_scalar(
        "SELECT db_name FROM app.couch_databases WHERE vault_id = $1 AND owner_id = $2",
    )
    .bind(vault_id)
    .bind(owner_id)
    .fetch_optional(&mut **tx)
    .await?;

    let Some(db_name) = db_name else {
        // Vault does not have CouchDB LiveSync provisioned yet; clear sync GUC and skip cleanly.
        sqlx::query("SELECT set_config('app.sync_vault_id', '', true)")
            .execute(&mut **tx)
            .await?;
        return Ok(());
    };

    let principal = SyncPrincipal {
        credential_id: Uuid::nil(),
        user_id: owner_id,
        vault_id,
        db_name,
        prefix: "native".to_string(),
    };

    // Reuse existing linked path if already linked, otherwise derive stable VaultPath.
    let existing_link: Option<(String, String)> = sqlx::query_as(
        "SELECT doc_id, path FROM app.couch_note_links WHERE vault_id = $1 AND note_id = $2",
    )
    .bind(vault_id)
    .bind(note_id)
    .fetch_optional(&mut **tx)
    .await?;

    let previous_doc_id = existing_link.as_ref().map(|(doc_id, _)| doc_id.clone());
    let vault_path = match existing_link.as_ref() {
        Some((_, p)) => {
            VaultPath::parse(p).unwrap_or_else(|_| safe_note_vault_path(title, note_id))
        }
        None => safe_note_vault_path(title, note_id),
    };

    let encoded = encode_entry(&vault_path, body.as_bytes(), &EncodeOptions::default())
        .map_err(|_| crate::platform::bad("LiveSync 인코딩 오류가 발생했습니다."))?;

    // Write any leaf chunks not yet stored in couch_documents.
    for chunk in &encoded.chunks {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM app.couch_documents WHERE vault_id = $1 AND doc_id = $2)",
        )
        .bind(vault_id)
        .bind(&chunk.id)
        .fetch_one(&mut **tx)
        .await?;
        if !exists {
            let chunk_val = serde_json::to_value(chunk)
                .map_err(|_| crate::platform::bad("chunk serialization failed"))?;
            let _ = store::put_new_edit(tx, &principal, &chunk.id, None, false, chunk_val).await?;
        }
    }

    // Look up current winning rev for parent doc so normal new_edits=true chains cleanly.
    let cur_winner: Option<(String, bool)> = sqlx::query_as(
        "SELECT winner_rev, deleted FROM app.couch_documents WHERE vault_id = $1 AND doc_id = $2",
    )
    .bind(vault_id)
    .bind(&encoded.entry.id)
    .fetch_optional(&mut **tx)
    .await?;

    let expected_rev = match cur_winner {
        Some((rev, false)) => Some(rev),
        _ => None,
    };

    let parent_val = serde_json::to_value(&encoded.entry)
        .map_err(|_| crate::platform::bad("entry serialization failed"))?;
    let put_res = store::put_new_edit(
        tx,
        &principal,
        &encoded.entry.id,
        expected_rev.as_deref(),
        false,
        parent_val,
    )
    .await?;

    // A catalog move changes the path-derived doc_id. Retire the old path
    // atomically with publishing the new one so LiveSync clients remove it.
    if let Some(old_doc_id) = previous_doc_id.as_deref()
        && old_doc_id != encoded.entry.id.as_str()
    {
        let old_winner: Option<(String, bool)> = sqlx::query_as(
            "SELECT winner_rev, deleted
               FROM app.couch_documents
              WHERE vault_id = $1 AND doc_id = $2",
        )
        .bind(vault_id)
        .bind(old_doc_id)
        .fetch_optional(&mut **tx)
        .await?;

        if let Some((old_rev, false)) = old_winner {
            store::put_new_edit(
                tx,
                &principal,
                old_doc_id,
                Some(old_rev.as_str()),
                true,
                serde_json::json!({}),
            )
            .await?;
        }
    }

    sqlx::query(
        "INSERT INTO app.couch_note_links
             (vault_id, owner_id, doc_id, note_id, path, last_synced_rev, last_synced_body, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now())
         ON CONFLICT (vault_id, note_id) DO UPDATE SET
             doc_id = excluded.doc_id,
             path = excluded.path,
             last_synced_rev = excluded.last_synced_rev,
             last_synced_body = excluded.last_synced_body,
             updated_at = now()",
    )
    .bind(vault_id)
    .bind(owner_id)
    .bind(&encoded.entry.id)
    .bind(note_id)
    .bind(vault_path.as_str())
    .bind(&put_res.rev)
    .bind(body.as_bytes())
    .execute(&mut **tx)
    .await?;

    // Clear sync GUC before returning to native web request context.
    sqlx::query("SELECT set_config('app.sync_vault_id', '', true)")
        .execute(&mut **tx)
        .await?;

    Ok(())
}

/// Publish a native note's move to the trash as a CouchDB tombstone so LiveSync
/// clients remove the corresponding vault file. Restore reuses the normal
/// publish path and creates a fresh non-deleted revision on top of the tombstone.
pub(crate) async fn publish_native_note_tombstone_if_synced(
    tx: &mut Tx,
    owner_id: Uuid,
    note_id: Uuid,
) -> Result<(), Error> {
    let has_couch_tables: bool = sqlx::query_scalar(
        "SELECT to_regclass('app.couch_databases') IS NOT NULL
            AND to_regclass('app.couch_note_links') IS NOT NULL",
    )
    .fetch_one(&mut **tx)
    .await?;
    if !has_couch_tables {
        return Ok(());
    }

    let vault_id: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM app.vaults WHERE owner_user_id = $1 ORDER BY created_at ASC LIMIT 1",
    )
    .bind(owner_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(vault_id) = vault_id else {
        return Ok(());
    };

    sqlx::query("SELECT set_config('app.sync_vault_id', $1, true)")
        .bind(vault_id.to_string())
        .execute(&mut **tx)
        .await?;

    let db_name: Option<String> = sqlx::query_scalar(
        "SELECT db_name FROM app.couch_databases WHERE vault_id = $1 AND owner_id = $2",
    )
    .bind(vault_id)
    .bind(owner_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(db_name) = db_name else {
        sqlx::query("SELECT set_config('app.sync_vault_id', '', true)")
            .execute(&mut **tx)
            .await?;
        return Ok(());
    };

    let doc_id: Option<String> = sqlx::query_scalar(
        "SELECT doc_id FROM app.couch_note_links WHERE vault_id = $1 AND note_id = $2",
    )
    .bind(vault_id)
    .bind(note_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(doc_id) = doc_id else {
        sqlx::query("SELECT set_config('app.sync_vault_id', '', true)")
            .execute(&mut **tx)
            .await?;
        return Ok(());
    };

    let current: Option<(String, bool)> = sqlx::query_as(
        "SELECT winner_rev, deleted FROM app.couch_documents WHERE vault_id = $1 AND doc_id = $2",
    )
    .bind(vault_id)
    .bind(&doc_id)
    .fetch_optional(&mut **tx)
    .await?;

    if let Some((winner_rev, false)) = current {
        let principal = SyncPrincipal {
            credential_id: Uuid::nil(),
            user_id: owner_id,
            vault_id,
            db_name,
            prefix: "native".to_string(),
        };
        store::put_new_edit(
            tx,
            &principal,
            &doc_id,
            Some(&winner_rev),
            true,
            serde_json::json!({}),
        )
        .await?;
    }

    sqlx::query("SELECT set_config('app.sync_vault_id', '', true)")
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Process a newly committed CouchDB document revision and project it into native notes,
/// respecting active edit leases, missing chunks, encrypted/legacy rejection, and true-ancestor merge.
pub(crate) async fn on_couch_doc_committed(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    remote_rev: &str,
) -> Result<(), Error> {
    let doc_row = match store::get_doc(tx, p, doc_id, Some(remote_rev)).await {
        Ok(r) => r,
        Err(_) => return Ok(()),
    };
    let body_val = doc_row
        .body
        .clone()
        .unwrap_or_else(|| serde_json::json!({}));

    let mut full_doc = body_val;
    if let Some(obj) = full_doc.as_object_mut() {
        obj.insert("_id".to_string(), Value::String(doc_id.to_string()));
        obj.insert("_rev".to_string(), Value::String(remote_rev.to_string()));
        if doc_row.deleted {
            obj.insert("_deleted".to_string(), Value::Bool(true));
        }
    }

    match classify_record(&full_doc) {
        LiveSyncRecordKind::LeafChunk(_) => {
            // A valid unencrypted leaf chunk arrived: retry any deferred_chunks entries in this vault.
            let deferred: Vec<(String, String)> = sqlx::query_as(
                "SELECT doc_id, remote_rev
                   FROM app.couch_projection_queue
                  WHERE vault_id = $1 AND status = 'deferred_chunks'
                  ORDER BY created_at ASC
                  LIMIT 50",
            )
            .bind(p.vault_id)
            .fetch_all(&mut **tx)
            .await?;
            for (def_doc_id, def_rev) in deferred {
                let _ = Box::pin(on_couch_doc_committed(tx, p, &def_doc_id, &def_rev)).await;
            }
            Ok(())
        }
        LiveSyncRecordKind::SystemMetadata { .. } => Ok(()),
        LiveSyncRecordKind::Encrypted { doc_id, reason } => {
            upsert_queue(
                tx,
                p.vault_id,
                p.user_id,
                &doc_id,
                &doc_id,
                remote_rev,
                None,
                "rejected",
                None,
                None,
                &format!("encrypted_unsupported: {reason}"),
            )
            .await
        }
        LiveSyncRecordKind::LegacyInline { doc_id, path } => {
            upsert_queue(
                tx,
                p.vault_id,
                p.user_id,
                &doc_id,
                path.as_deref().unwrap_or(&doc_id),
                remote_rev,
                None,
                "rejected",
                None,
                None,
                "legacy_inline_format_requires_explicit_review",
            )
            .await
        }
        LiveSyncRecordKind::Unsupported { doc_id, reason, .. } => {
            upsert_queue(
                tx,
                p.vault_id,
                p.user_id,
                &doc_id,
                &doc_id,
                remote_rev,
                None,
                "rejected",
                None,
                None,
                &format!("unsupported: {reason}"),
            )
            .await
        }
        LiveSyncRecordKind::DeletedTombstone { doc_id, path, .. } => {
            // Never resurrect tombstones; if linked note exists and has no active edit lease, trash it.
            let linked_note: Option<Uuid> = sqlx::query_scalar(
                "SELECT note_id FROM app.couch_note_links WHERE vault_id = $1 AND doc_id = $2",
            )
            .bind(p.vault_id)
            .bind(&doc_id)
            .fetch_optional(&mut **tx)
            .await?;

            if let Some(nid) = linked_note
                && !has_active_edit_lease(tx, nid).await?
            {
                sqlx::query(
                    "UPDATE app.notes SET trashed_at = COALESCE(trashed_at, now()), updated_at = now() WHERE id = $1 AND owner_id = $2",
                )
                .bind(nid)
                .bind(p.user_id)
                .execute(&mut **tx)
                .await?;
            }
            upsert_queue(
                tx,
                p.vault_id,
                p.user_id,
                &doc_id,
                path.as_deref().unwrap_or(&doc_id),
                remote_rev,
                linked_note,
                "applied",
                None,
                None,
                "tombstone_recorded",
            )
            .await
        }
        LiveSyncRecordKind::BinaryEntry { path, doc: entry } => {
            // Validate all binary chunks are present; defer if chunks are missing.
            let chunks = load_leaf_chunks(tx, p, &entry.children).await?;
            match decode_entry(&entry, |cid| chunks.get(cid).cloned()) {
                Ok(_) => {
                    upsert_queue(
                        tx,
                        p.vault_id,
                        p.user_id,
                        doc_id,
                        path.as_str(),
                        remote_rev,
                        None,
                        "applied",
                        None,
                        None,
                        "binary_entry_verified",
                    )
                    .await
                }
                Err(CodecError::MissingChunks(missing)) => {
                    upsert_queue(
                        tx,
                        p.vault_id,
                        p.user_id,
                        doc_id,
                        path.as_str(),
                        remote_rev,
                        None,
                        "deferred_chunks",
                        None,
                        None,
                        &format!("missing_chunks: {}", missing.join(",")),
                    )
                    .await
                }
                Err(err) => {
                    upsert_queue(
                        tx,
                        p.vault_id,
                        p.user_id,
                        doc_id,
                        path.as_str(),
                        remote_rev,
                        None,
                        "rejected",
                        None,
                        None,
                        &err.to_string(),
                    )
                    .await
                }
            }
        }
        LiveSyncRecordKind::PlainEntry { path, doc: entry } => {
            let chunks = load_leaf_chunks(tx, p, &entry.children).await?;
            let decoded = match decode_entry(&entry, |cid| chunks.get(cid).cloned()) {
                Ok(d) => d,
                Err(CodecError::MissingChunks(missing)) => {
                    return upsert_queue(
                        tx,
                        p.vault_id,
                        p.user_id,
                        doc_id,
                        path.as_str(),
                        remote_rev,
                        None,
                        "deferred_chunks",
                        None,
                        None,
                        &format!("missing_chunks: {}", missing.join(",")),
                    )
                    .await;
                }
                Err(err) => {
                    return upsert_queue(
                        tx,
                        p.vault_id,
                        p.user_id,
                        doc_id,
                        path.as_str(),
                        remote_rev,
                        None,
                        "rejected",
                        None,
                        None,
                        &err.to_string(),
                    )
                    .await;
                }
            };

            // Only project Markdown files into app.notes.
            if !path.as_str().to_ascii_lowercase().ends_with(".md") {
                return upsert_queue(
                    tx,
                    p.vault_id,
                    p.user_id,
                    doc_id,
                    path.as_str(),
                    remote_rev,
                    None,
                    "applied",
                    None,
                    None,
                    "non_markdown_plain_verified",
                )
                .await;
            }

            let incoming_text = match String::from_utf8(decoded.bytes.clone()) {
                Ok(t) => t,
                Err(_) => {
                    return upsert_queue(
                        tx,
                        p.vault_id,
                        p.user_id,
                        doc_id,
                        path.as_str(),
                        remote_rev,
                        None,
                        "rejected",
                        None,
                        None,
                        "non_utf8_markdown_payload",
                    )
                    .await;
                }
            };
            if incoming_text.contains('\0') {
                return upsert_queue(
                    tx,
                    p.vault_id,
                    p.user_id,
                    doc_id,
                    path.as_str(),
                    remote_rev,
                    None,
                    "rejected",
                    None,
                    None,
                    "nul_in_markdown_payload",
                )
                .await;
            }

            let link: Option<(Uuid, Vec<u8>)> = sqlx::query_as(
                "SELECT note_id, last_synced_body
                   FROM app.couch_note_links
                  WHERE vault_id = $1 AND doc_id = $2",
            )
            .bind(p.vault_id)
            .bind(doc_id)
            .fetch_optional(&mut **tx)
            .await?;

            match link {
                None => {
                    // Create a new native note in this vault cleanly.
                    let title = title_from_vault_path(&path);
                    let note_id: Uuid = sqlx::query_scalar(
                        "INSERT INTO app.notes (vault_id, owner_id, title, body, approval_required)
                         VALUES ($1, $2, $3, $4, false)
                         RETURNING id",
                    )
                    .bind(p.vault_id)
                    .bind(p.user_id)
                    .bind(&title)
                    .bind(&incoming_text)
                    .fetch_one(&mut **tx)
                    .await?;

                    sqlx::query(
                        "INSERT INTO app.note_versions (note_id, note_owner_id, version, title, body, author_id)
                         VALUES ($1, $2, 1, $3, $4, $2)",
                    )
                    .bind(note_id)
                    .bind(p.user_id)
                    .bind(&title)
                    .bind(&incoming_text)
                    .execute(&mut **tx)
                    .await?;

                    sqlx::query(
                        "INSERT INTO app.couch_note_links
                             (vault_id, owner_id, doc_id, note_id, path, last_synced_rev, last_synced_body, updated_at)
                         VALUES ($1, $2, $3, $4, $5, $6, $7, now())",
                    )
                    .bind(p.vault_id)
                    .bind(p.user_id)
                    .bind(doc_id)
                    .bind(note_id)
                    .bind(path.as_str())
                    .bind(remote_rev)
                    .bind(incoming_text.as_bytes())
                    .execute(&mut **tx)
                    .await?;

                    upsert_queue(
                        tx,
                        p.vault_id,
                        p.user_id,
                        doc_id,
                        path.as_str(),
                        remote_rev,
                        Some(note_id),
                        "applied",
                        None,
                        None,
                        "note_created",
                    )
                    .await
                }
                Some((note_id, base_bytes)) => {
                    if has_active_edit_lease(tx, note_id).await? {
                        // Active edit lease: durably buffer incoming bytes without overwriting the editor!
                        return upsert_queue(
                            tx,
                            p.vault_id,
                            p.user_id,
                            doc_id,
                            path.as_str(),
                            remote_rev,
                            Some(note_id),
                            "deferred_lease",
                            Some(incoming_text.as_bytes()),
                            None,
                            "active_edit_lease_held",
                        )
                        .await;
                    }

                    apply_incoming_to_existing_note(
                        tx,
                        p.vault_id,
                        p.user_id,
                        doc_id,
                        path.as_str(),
                        remote_rev,
                        note_id,
                        &base_bytes,
                        &incoming_text,
                    )
                    .await
                }
            }
        }
    }
}

/// Drain durably buffered incoming LiveSync revisions for `note_id` once its edit lease
/// has been released or expired.
pub(crate) async fn drain_deferred_projections_for_note(
    tx: &mut Tx,
    owner_id: Uuid,
    note_id: Uuid,
) -> Result<usize, Error> {
    let has_queue: bool =
        sqlx::query_scalar("SELECT to_regclass('app.couch_projection_queue') IS NOT NULL")
            .fetch_one(&mut **tx)
            .await?;
    if !has_queue {
        return Ok(0);
    }
    if has_active_edit_lease(tx, note_id).await? {
        return Ok(0);
    }

    type DeferredRow = (Uuid, Uuid, String, String, String, Option<Vec<u8>>);
    let rows: Vec<DeferredRow> = sqlx::query_as(
        "SELECT id, vault_id, doc_id, path, remote_rev, payload_bytes
           FROM app.couch_projection_queue
          WHERE owner_id = $1 AND note_id = $2 AND status = 'deferred_lease'
          ORDER BY created_at ASC
          FOR UPDATE",
    )
    .bind(owner_id)
    .bind(note_id)
    .fetch_all(&mut **tx)
    .await?;

    let mut applied = 0usize;
    for (_qid, vault_id, doc_id, path, remote_rev, payload_opt) in rows {
        let Some(payload_bytes) = payload_opt else {
            continue;
        };
        let Ok(incoming_text) = String::from_utf8(payload_bytes) else {
            continue;
        };
        let base_bytes: Vec<u8> = sqlx::query_scalar(
            "SELECT last_synced_body
               FROM app.couch_note_links
              WHERE vault_id = $1 AND doc_id = $2",
        )
        .bind(vault_id)
        .bind(&doc_id)
        .fetch_optional(&mut **tx)
        .await?
        .unwrap_or_default();

        apply_incoming_to_existing_note(
            tx,
            vault_id,
            owner_id,
            &doc_id,
            &path,
            &remote_rev,
            note_id,
            &base_bytes,
            &incoming_text,
        )
        .await?;
        applied += 1;
    }
    Ok(applied)
}

#[allow(clippy::too_many_arguments)]
async fn apply_incoming_to_existing_note(
    tx: &mut Tx,
    vault_id: Uuid,
    owner_id: Uuid,
    doc_id: &str,
    path: &str,
    remote_rev: &str,
    note_id: Uuid,
    base_bytes: &[u8],
    incoming_text: &str,
) -> Result<(), Error> {
    let cur: Option<(String, String, i32)> = sqlx::query_as(
        "SELECT title, body, version
           FROM app.notes
          WHERE id = $1 AND owner_id = $2
          FOR UPDATE",
    )
    .bind(note_id)
    .bind(owner_id)
    .fetch_optional(&mut **tx)
    .await?;

    let Some((cur_title, cur_body, _cur_ver)) = cur else {
        return Ok(());
    };

    if cur_body == incoming_text {
        sqlx::query(
            "UPDATE app.couch_note_links
                SET last_synced_rev = $3, last_synced_body = $4, updated_at = now()
              WHERE vault_id = $1 AND doc_id = $2",
        )
        .bind(vault_id)
        .bind(doc_id)
        .bind(remote_rev)
        .bind(incoming_text.as_bytes())
        .execute(&mut **tx)
        .await?;
        return upsert_queue(
            tx,
            vault_id,
            owner_id,
            doc_id,
            path,
            remote_rev,
            Some(note_id),
            "applied",
            None,
            None,
            "already_identical",
        )
        .await;
    }

    match merge_three_way(
        base_bytes,
        cur_body.as_bytes(),
        incoming_text.as_bytes(),
        true,
    ) {
        MergeOutcome::Clean(merged_bytes) => {
            let merged_text =
                String::from_utf8(merged_bytes).unwrap_or_else(|_| incoming_text.to_string());
            let new_ver: i32 = sqlx::query_scalar(
                "UPDATE app.notes
                    SET body = $2, version = version + 1, updated_at = now()
                  WHERE id = $1
                  RETURNING version",
            )
            .bind(note_id)
            .bind(&merged_text)
            .fetch_one(&mut **tx)
            .await?;

            sqlx::query(
                "INSERT INTO app.note_versions (note_id, note_owner_id, version, title, body, author_id)
                 VALUES ($1, $2, $3, $4, $5, $2)",
            )
            .bind(note_id)
            .bind(owner_id)
            .bind(new_ver)
            .bind(&cur_title)
            .bind(&merged_text)
            .execute(&mut **tx)
            .await?;

            sqlx::query(
                "UPDATE app.couch_note_links
                    SET last_synced_rev = $3, last_synced_body = $4, updated_at = now()
                  WHERE vault_id = $1 AND doc_id = $2",
            )
            .bind(vault_id)
            .bind(doc_id)
            .bind(remote_rev)
            .bind(merged_text.as_bytes())
            .execute(&mut **tx)
            .await?;

            upsert_queue(
                tx,
                vault_id,
                owner_id,
                doc_id,
                path,
                remote_rev,
                Some(note_id),
                "applied",
                None,
                None,
                "three_way_clean_merge",
            )
            .await
        }
        MergeOutcome::Conflict { .. } => {
            // Retain native note untouched and create a lossless conflict sibling note.
            let short_rev: String = remote_rev.chars().take(10).collect();
            let conflict_title = format!("{cur_title} (LiveSync 충돌 {short_rev})");
            let conflict_id: Uuid = sqlx::query_scalar(
                "INSERT INTO app.notes (vault_id, owner_id, title, body, approval_required)
                 VALUES ($1, $2, $3, $4, false)
                 RETURNING id",
            )
            .bind(vault_id)
            .bind(owner_id)
            .bind(&conflict_title)
            .bind(incoming_text)
            .fetch_one(&mut **tx)
            .await?;

            sqlx::query(
                "INSERT INTO app.note_versions (note_id, note_owner_id, version, title, body, author_id)
                 VALUES ($1, $2, 1, $3, $4, $2)",
            )
            .bind(conflict_id)
            .bind(owner_id)
            .bind(&conflict_title)
            .bind(incoming_text)
            .execute(&mut **tx)
            .await?;

            upsert_queue(
                tx,
                vault_id,
                owner_id,
                doc_id,
                path,
                remote_rev,
                Some(note_id),
                "conflict",
                Some(incoming_text.as_bytes()),
                Some(conflict_id),
                "overlapping_edits_conflict_copy_created",
            )
            .await
        }
    }
}

async fn has_active_edit_lease(tx: &mut Tx, note_id: Uuid) -> Result<bool, Error> {
    let active: bool = sqlx::query_scalar(
        "SELECT EXISTS(
            SELECT 1 FROM app.note_edit_leases
             WHERE note_id = $1 AND released_at IS NULL AND expires_at > now()
        )",
    )
    .bind(note_id)
    .fetch_one(&mut **tx)
    .await?;
    Ok(active)
}

async fn load_leaf_chunks(
    tx: &mut Tx,
    p: &SyncPrincipal,
    chunk_ids: &[String],
) -> Result<HashMap<String, LeafDoc>, Error> {
    let mut out = HashMap::new();
    for cid in chunk_ids {
        if let Ok(doc) = store::get_doc(tx, p, cid, None).await
            && !doc.deleted
            && let Some(mut val) = doc.body
        {
            if let Some(obj) = val.as_object_mut() {
                obj.insert("_id".to_string(), Value::String(cid.clone()));
            }
            if let Ok(leaf) = serde_json::from_value::<LeafDoc>(val) {
                out.insert(cid.clone(), leaf);
            }
        }
    }
    Ok(out)
}

fn title_from_vault_path(path: &VaultPath) -> String {
    let raw = path.as_str();
    let base = raw.rsplit('/').next().unwrap_or(raw);
    let stem = base
        .strip_suffix(".md")
        .or_else(|| base.strip_suffix(".MD"))
        .unwrap_or(base);
    if stem.trim().is_empty() {
        raw.to_string()
    } else {
        stem.chars().take(200).collect()
    }
}

#[allow(clippy::too_many_arguments)]
async fn upsert_queue(
    tx: &mut Tx,
    vault_id: Uuid,
    owner_id: Uuid,
    doc_id: &str,
    path: &str,
    remote_rev: &str,
    note_id: Option<Uuid>,
    status: &str,
    payload_bytes: Option<&[u8]>,
    conflict_note_id: Option<Uuid>,
    detail: &str,
) -> Result<(), Error> {
    sqlx::query(
        "INSERT INTO app.couch_projection_queue
             (vault_id, owner_id, doc_id, path, remote_rev, note_id, status, payload_bytes, conflict_note_id, detail, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
         ON CONFLICT (vault_id, doc_id, remote_rev) DO UPDATE SET
             note_id = COALESCE(excluded.note_id, app.couch_projection_queue.note_id),
             status = excluded.status,
             payload_bytes = excluded.payload_bytes,
             conflict_note_id = excluded.conflict_note_id,
             detail = excluded.detail,
             updated_at = now()",
    )
    .bind(vault_id)
    .bind(owner_id)
    .bind(doc_id)
    .bind(path)
    .bind(remote_rev)
    .bind(note_id)
    .bind(status)
    .bind(payload_bytes)
    .bind(conflict_note_id)
    .bind(detail)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Execute `on_couch_doc_committed` inside a PostgreSQL SAVEPOINT so any unexpected
/// projection error rolls back ONLY the projection work and NEVER aborts the outer
/// lossless CouchDB revision transaction.
pub(crate) async fn try_project_in_savepoint(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    remote_rev: &str,
) {
    if sqlx::query("SAVEPOINT couch_proj")
        .execute(&mut **tx)
        .await
        .is_err()
    {
        return;
    }
    match on_couch_doc_committed(tx, p, doc_id, remote_rev).await {
        Ok(()) => {
            let _ = sqlx::query("RELEASE SAVEPOINT couch_proj")
                .execute(&mut **tx)
                .await;
        }
        Err(_) => {
            let _ = sqlx::query("ROLLBACK TO SAVEPOINT couch_proj")
                .execute(&mut **tx)
                .await;
            let _ = sqlx::query("RELEASE SAVEPOINT couch_proj")
                .execute(&mut **tx)
                .await;
        }
    }
}
