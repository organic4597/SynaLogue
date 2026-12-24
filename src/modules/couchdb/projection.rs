//! LiveSync <-> native note projection queue and edit-lease coordination (Task 7).
//!
//! One reconciliation path (`sync_linked`) keeps a linked note and its CouchDB document
//! together: common ancestor, native note body and the winning revision in, both sides out.
//!
//! Guarantees:
//! 1. Every server-side body change is published to CouchDB `_changes` immediately, even
//!    while an edit lease is held, unless the document has a remote revision that the note
//!    has not incorporated yet. That revision is merged first and never overwritten.
//! 2. Only the winning revision is ever applied, and only when a write made it the winner.
//!    Replays, losing branches and losing-leaf deletions leave the note alone.
//! 3. Incoming revisions for a note with an active web edit lease are durably queued
//!    (`deferred_lease`) without touching the editing view. Release, expiry, trash and the
//!    background sweep apply whatever is the winner by then.
//! 4. Missing chunks defer only that document (`deferred_chunks`). A projection that fails
//!    is recorded (`pending`) and retried; it never aborts the stored revisions.
//! 5. Overlapping edits keep the note's text and preserve the remote text in a published
//!    conflict copy. Delete-versus-edit keeps the edit.
//! 6. Encrypted, legacy inline (`type=notes`), and unsupported records are recorded
//!    explicitly (`status = 'rejected'`) with zero silent truncation.

use crate::modules::couchdb::auth::SyncPrincipal;
use crate::modules::couchdb::store;
use crate::platform::{App, Error, Tx};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use synalogue_livesync_codec::{
    CodecError, EncodeOptions, EntryDoc, LeafDoc, LiveSyncRecordKind, MergeOutcome,
    classify_record, decode_entry, encode_doc_id, encode_entry, encoded_content_limit,
    merge_three_way,
};
use synalogue_vault_core::VaultPath;
use uuid::Uuid;

/// `couch_note_links`: the last state both sides are known to have shared.
struct Link {
    note_id: Uuid,
    doc_id: String,
    path: String,
    rev: String,
    body: Vec<u8>,
}

struct Note {
    title: String,
    body: String,
    trashed: bool,
}

/// What a stored revision means for a note.
enum Revision {
    Text {
        path: String,
        text: String,
    },
    Gone {
        path: Option<String>,
    },
    Chunk,
    Metadata,
    /// Cannot (yet) become note text.
    Blocked {
        status: &'static str,
        path: String,
        detail: String,
    },
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Trigger {
    /// The note was changed by the server (web save, restore, proposal, agent).
    LocalChange,
    /// A CouchDB write changed the document's winning revision.
    RemoteChange,
    /// Something queued earlier may be applicable now.
    Retry,
}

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
    VaultPath::parse(&candidate).unwrap_or_else(|_| fallback_path(note_id))
}

fn fallback_path(note_id: Uuid) -> VaultPath {
    VaultPath::parse(&format!("note-{note_id}.md")).expect("safe fallback")
}

/// A linked document keeps its ID unless its path really moved (a case-only difference is
/// the same file to LiveSync's case-insensitive mode).
fn keeps_doc_id(link: &Link) -> bool {
    VaultPath::parse(&link.path)
        .map(|path| encode_doc_id(&path).to_lowercase() == link.doc_id.to_lowercase())
        .unwrap_or(true)
}

async fn has_couch_tables(tx: &mut Tx) -> Result<bool, Error> {
    // Skip cleanly on pre-0024/0028 databases (e.g., partial migration upgrade drills).
    Ok(sqlx::query_scalar(
        "SELECT to_regclass('app.couch_databases') IS NOT NULL
            AND to_regclass('app.couch_note_links') IS NOT NULL
            AND to_regclass('app.couch_projection_queue') IS NOT NULL",
    )
    .fetch_one(&mut **tx)
    .await?)
}

/// RLS context for one owner's vault. Returns the previous context for `set_scope`.
async fn set_scope(tx: &mut Tx, user: &str, vault: &str) -> Result<(String, String), Error> {
    let previous: (String, String) = sqlx::query_as(
        "SELECT coalesce(current_setting('app.user_id', true), ''),
                coalesce(current_setting('app.sync_vault_id', true), '')",
    )
    .fetch_one(&mut **tx)
    .await?;
    sqlx::query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.sync_vault_id', $2, true)",
    )
    .bind(user)
    .bind(vault)
    .execute(&mut **tx)
    .await?;
    Ok(previous)
}

/// Serialize revision writers of one vault before reading winners that will be built on.
///
/// Lock order is note rows, then the vault row, then the vault's sequence row, because a web
/// save already holds its note and (through the note trigger) the vault row when it
/// publishes. Any other order deadlocks. So a writer that starts from documents locks their
/// notes (and those waiting for chunks) here.
pub(crate) async fn lock_for_write(
    tx: &mut Tx,
    vault_id: Uuid,
    doc_ids: &[String],
) -> Result<(), Error> {
    if has_couch_tables(tx).await? {
        sqlx::query(
            "SELECT id FROM app.notes
              WHERE id IN (
                  SELECT note_id FROM app.couch_note_links
                   WHERE vault_id = $1
                     AND (doc_id = ANY($2) OR doc_id IN (
                         SELECT doc_id FROM app.couch_projection_queue
                          WHERE vault_id = $1 AND status = 'deferred_chunks')))
              ORDER BY id
              FOR UPDATE",
        )
        .bind(vault_id)
        .bind(doc_ids)
        .execute(&mut **tx)
        .await?;
    }
    lock_vault(tx, vault_id).await
}

async fn lock_vault(tx: &mut Tx, vault_id: Uuid) -> Result<(), Error> {
    sqlx::query("SELECT app.lock_sync_vault($1)")
        .bind(vault_id)
        .execute(&mut **tx)
        .await?;
    sqlx::query("SELECT 1 FROM app.couch_sequences WHERE vault_id = $1 FOR UPDATE")
        .bind(vault_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Scope the transaction to the owner's vault if LiveSync is provisioned for it.
async fn enter_vault(
    tx: &mut Tx,
    owner_id: Uuid,
    vault_id: Uuid,
    // Documents whose notes the caller has not locked yet.
    unlocked: &[String],
) -> Result<Option<(SyncPrincipal, (String, String))>, Error> {
    let previous = set_scope(tx, &owner_id.to_string(), &vault_id.to_string()).await?;
    let db_name: Option<String> = sqlx::query_scalar(
        "SELECT db_name FROM app.couch_databases WHERE vault_id = $1 AND owner_id = $2",
    )
    .bind(vault_id)
    .bind(owner_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(db_name) = db_name else {
        set_scope(tx, &previous.0, &previous.1).await?;
        return Ok(None);
    };
    if unlocked.is_empty() {
        lock_vault(tx, vault_id).await?;
    } else {
        lock_for_write(tx, vault_id, unlocked).await?;
    }
    let principal = SyncPrincipal {
        credential_id: Uuid::nil(),
        user_id: owner_id,
        vault_id,
        db_name,
        prefix: "native".to_string(),
    };
    Ok(Some((principal, previous)))
}

async fn enter_note_vault(
    tx: &mut Tx,
    owner_id: Uuid,
    note_id: Uuid,
) -> Result<Option<(SyncPrincipal, (String, String))>, Error> {
    if !has_couch_tables(tx).await? {
        return Ok(None);
    }
    let vault_id: Option<Uuid> =
        sqlx::query_scalar("SELECT vault_id FROM app.notes WHERE id = $1 AND owner_id = $2")
            .bind(note_id)
            .bind(owner_id)
            .fetch_optional(&mut **tx)
            .await?;
    match vault_id {
        Some(vault_id) => enter_vault(tx, owner_id, vault_id, &[]).await,
        None => Ok(None),
    }
}

/// Publish the current state of a note after the server changed it. The caller may be a
/// shared editor or an agent: the CouchDB side is always written in the owner's context.
pub(crate) async fn publish_native_note_if_synced(
    tx: &mut Tx,
    owner_id: Uuid,
    note_id: Uuid,
) -> Result<(), Error> {
    let Some((p, previous)) = enter_note_vault(tx, owner_id, note_id).await? else {
        return Ok(());
    };
    match link_by_note(tx, &p, note_id).await? {
        Some(link) => sync_linked(tx, &p, link, Trigger::LocalChange).await?,
        None => {
            if let Some(note) = load_note(tx, &p, note_id).await?
                && !note.trashed
            {
                publish(tx, &p, note_id, &note.title, &note.body, None).await?;
            }
        }
    }
    set_scope(tx, &previous.0, &previous.1).await?;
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
    let Some((p, previous)) = enter_note_vault(tx, owner_id, note_id).await? else {
        return Ok(());
    };
    if let Some(link) = link_by_note(tx, &p, note_id).await?
        && let Some((winner, deleted)) = winner(tx, &p, &link.doc_id).await?
        && let Some(note) = load_note(tx, &p, note_id).await?
        // A file the server cannot read is not this note's to delete.
        && (deleted
            || winner == link.rev
            || !is_unreadable(tx, &p, &link.doc_id, &winner).await?)
    {
        let rev = if deleted {
            winner
        } else {
            store::put_new_edit(
                tx,
                &p,
                &link.doc_id,
                Some(&winner),
                true,
                serde_json::json!({}),
            )
            .await?
            .rev
        };
        set_link_base(tx, &p, note_id, &rev, &note.body).await?;
    }
    set_scope(tx, &previous.0, &previous.1).await?;
    Ok(())
}

/// Apply whatever is queued for `note_id` now that nobody may be editing it. A failure is
/// recorded in the queue and retried later; it never fails the caller's own request.
pub(crate) async fn drain_deferred_projections_for_note(
    tx: &mut Tx,
    owner_id: Uuid,
    note_id: Uuid,
) -> Result<(), Error> {
    if !has_couch_tables(tx).await? {
        return Ok(());
    }
    let previous = set_scope(tx, &owner_id.to_string(), "").await?;
    let queued: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT DISTINCT vault_id, doc_id
           FROM app.couch_projection_queue
          WHERE owner_id = $1 AND note_id = $2 AND status IN ('deferred_lease', 'pending')",
    )
    .bind(owner_id)
    .bind(note_id)
    .fetch_all(&mut **tx)
    .await?;
    for (vault_id, doc_id) in queued {
        if let Some((p, _)) = enter_vault(tx, owner_id, vault_id, &[]).await? {
            project_in_savepoint(tx, &p, &doc_id, Trigger::Retry).await?;
        }
    }
    set_scope(tx, &previous.0, &previous.1).await?;
    Ok(())
}

/// Current winning revision of each of `doc_ids`.
pub(crate) async fn winner_revs(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_ids: &[String],
) -> Result<HashMap<String, String>, Error> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT doc_id, winner_rev FROM app.couch_documents
          WHERE vault_id = $1 AND doc_id = ANY($2)",
    )
    .bind(p.vault_id)
    .bind(doc_ids)
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows.into_iter().collect())
}

/// Project the documents whose winner changed in this request (`before` is the state read
/// before writing), retry documents that were waiting for a chunk that just arrived, and
/// keep the text of replicated revisions (`inserted`) that did not become the winner.
pub(crate) async fn project_couch_writes(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_ids: &[String],
    before: &HashMap<String, String>,
    inserted: &[(String, String)],
) -> Result<(), Error> {
    let after = winner_revs(tx, p, doc_ids).await?;
    let mut seen = HashSet::new();
    let mut chunks = Vec::new();
    for doc_id in doc_ids {
        let Some(rev) = after.get(doc_id) else {
            continue;
        };
        if !seen.insert(doc_id) || before.get(doc_id) == Some(rev) {
            continue;
        }
        let record = store::get_doc(tx, p, doc_id, Some(rev)).await?;
        if matches!(
            classify_record(&wire_doc(doc_id, rev, record)),
            LiveSyncRecordKind::LeafChunk(_)
        ) {
            chunks.push(doc_id.clone());
        } else {
            project_in_savepoint(tx, p, doc_id, Trigger::RemoteChange).await?;
        }
    }
    if !chunks.is_empty() {
        let waiting: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT doc_id FROM app.couch_projection_queue
              WHERE vault_id = $1 AND status = 'deferred_chunks'
                AND EXISTS (SELECT 1 FROM unnest($2::text[]) AS c WHERE strpos(detail, c) > 0)",
        )
        .bind(p.vault_id)
        .bind(&chunks)
        .fetch_all(&mut **tx)
        .await?;
        for doc_id in waiting {
            project_in_savepoint(tx, p, &doc_id, Trigger::Retry).await?;
        }
    }
    // After the winners, so that text they brought in is not copied again.
    for (doc_id, rev) in inserted {
        if after.get(doc_id) != Some(rev) {
            preserve_in_savepoint(tx, p, doc_id, rev).await?;
        }
    }
    Ok(())
}

/// PostgreSQL turns COMMIT of an aborted transaction into a silent ROLLBACK, so make sure
/// the transaction is still usable before a client is told its writes were stored.
pub(crate) async fn commit_checked(mut tx: Tx) -> Result<(), Error> {
    sqlx::query("SELECT 1").execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

/// Periodically apply queued revisions that no request will come back for (abandoned or
/// expired edit leases) and retry failed projections.
pub(crate) async fn sweep_deferred_projections(app: App) {
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        if let Err(e) = sweep_once(&app).await {
            eprintln!("LiveSync projection sweep failed: {}", e.1);
        }
    }
}

async fn sweep_once(app: &App) -> Result<(), Error> {
    // Absent before migration 0034.
    let ready: bool =
        sqlx::query_scalar("SELECT to_regprocedure('app.due_couch_projections()') IS NOT NULL")
            .fetch_one(&app.pool)
            .await?;
    if !ready {
        return Ok(());
    }
    let due: Vec<(Uuid, Uuid, String)> =
        sqlx::query_as("SELECT owner_id, vault_id, doc_id FROM app.due_couch_projections()")
            .fetch_all(&app.pool)
            .await?;
    for (owner_id, vault_id, doc_id) in due {
        // One broken document must not hold back the rest of the queue.
        if let Err(e) = sweep_document(app, owner_id, vault_id, &doc_id).await {
            eprintln!("LiveSync projection sweep failed: {}", e.1);
        }
    }
    Ok(())
}

async fn sweep_document(
    app: &App,
    owner_id: Uuid,
    vault_id: Uuid,
    doc_id: &str,
) -> Result<(), Error> {
    let mut tx = app.pool.begin().await?;
    let unlocked = [doc_id.to_string()];
    let Some((p, _)) = enter_vault(&mut tx, owner_id, vault_id, &unlocked).await? else {
        return Ok(());
    };
    project_in_savepoint(&mut tx, &p, doc_id, Trigger::Retry).await?;
    commit_checked(tx).await
}

/// Run a projection inside a SAVEPOINT so a failure rolls back only the projection, never
/// the stored revisions, and leaves a record to retry. An `Err` here means the outer
/// transaction is unusable and the request must fail.
async fn project_in_savepoint(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    trigger: Trigger,
) -> Result<(), Error> {
    sqlx::query("SAVEPOINT couch_proj")
        .execute(&mut **tx)
        .await?;
    let outcome = reconcile_doc(tx, p, doc_id, trigger).await;
    if let Err(e) = outcome {
        sqlx::query("ROLLBACK TO SAVEPOINT couch_proj")
            .execute(&mut **tx)
            .await?;
        eprintln!("LiveSync projection failed: {}", e.1);
        record_failure(tx, p, doc_id, e.1).await?;
    }
    sqlx::query("RELEASE SAVEPOINT couch_proj")
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn record_failure(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    reason: &str,
) -> Result<(), Error> {
    let Some((rev, _)) = winner(tx, p, doc_id).await? else {
        return Ok(());
    };
    let link = link_by_doc(tx, p, doc_id).await?;
    let (path, note_id) = match &link {
        Some(link) => (link.path.as_str(), Some(link.note_id)),
        None => (doc_id, None),
    };
    upsert_queue(
        tx,
        p,
        doc_id,
        path,
        &rev,
        note_id,
        "pending",
        None,
        None,
        &format!("failed: {reason}"),
    )
    .await
}

async fn reconcile_doc(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    trigger: Trigger,
) -> Result<(), Error> {
    match link_by_doc(tx, p, doc_id).await? {
        Some(link) => sync_linked(tx, p, link, trigger).await,
        None => import_unlinked(tx, p, doc_id).await,
    }
}

/// A document no note is linked to yet.
async fn import_unlinked(tx: &mut Tx, p: &SyncPrincipal, doc_id: &str) -> Result<(), Error> {
    let Some((rev, _)) = winner(tx, p, doc_id).await? else {
        return Ok(());
    };
    match read_revision(tx, p, doc_id, &rev).await? {
        Revision::Chunk | Revision::Metadata => {}
        Revision::Gone { path } => {
            let path = path.as_deref().unwrap_or(doc_id);
            upsert_queue(
                tx,
                p,
                doc_id,
                path,
                &rev,
                None,
                "applied",
                None,
                None,
                "tombstone_recorded",
            )
            .await?;
        }
        Revision::Blocked {
            status,
            path,
            detail,
        } => {
            upsert_queue(
                tx, p, doc_id, &path, &rev, None, status, None, None, &detail,
            )
            .await?;
        }
        Revision::Text { path, text } => {
            let title = title_from_vault_path(&path);
            let note_id = insert_note(tx, p, &title, &text).await?;
            upsert_link(tx, p, doc_id, note_id, &path, &rev, &text).await?;
            upsert_queue(
                tx,
                p,
                doc_id,
                &path,
                &rev,
                Some(note_id),
                "applied",
                None,
                None,
                "note_created",
            )
            .await?;
        }
    }
    close_superseded(tx, p, doc_id, &rev, None).await
}

/// The single path between a linked note and its CouchDB document.
async fn sync_linked(
    tx: &mut Tx,
    p: &SyncPrincipal,
    link: Link,
    trigger: Trigger,
) -> Result<(), Error> {
    let Some(note) = load_note(tx, p, link.note_id).await? else {
        return Ok(());
    };
    let doc_id = link.doc_id.as_str();
    let Some((rev, deleted)) = winner(tx, p, doc_id).await? else {
        if trigger == Trigger::LocalChange && !note.trashed {
            publish(tx, p, link.note_id, &note.title, &note.body, Some(&link)).await?;
        }
        return Ok(());
    };

    // A winner the server cannot read (encrypted, unsupported) is left exactly as it is. When
    // the note changes, it moves to a free path next to that file, so the change still
    // reaches devices and nothing is overwritten.
    if !deleted
        && rev != link.rev
        && let Revision::Blocked {
            status: "rejected",
            mut detail,
            ..
        } = read_revision(tx, p, doc_id, &rev).await?
    {
        if trigger == Trigger::LocalChange && !note.trashed {
            // Publish as if the note had no document yet, staying in its folder.
            let aside = Link {
                note_id: link.note_id,
                doc_id: String::new(),
                path: link.path.clone(),
                rev: String::new(),
                body: Vec::new(),
            };
            let path = publish(tx, p, link.note_id, &note.title, &note.body, Some(&aside)).await?;
            detail = format!("{detail}; note moved to {}", path.as_str());
        }
        upsert_queue(
            tx,
            p,
            doc_id,
            &link.path,
            &rev,
            Some(link.note_id),
            "rejected",
            None,
            None,
            &detail,
        )
        .await?;
        return close_superseded(tx, p, doc_id, &rev, Some((link.note_id, &note))).await;
    }

    let queued: Option<String> = sqlx::query_scalar(
        "SELECT status FROM app.couch_projection_queue
          WHERE vault_id = $1 AND doc_id = $2 AND remote_rev = $3",
    )
    .bind(p.vault_id)
    .bind(doc_id)
    .bind(&rev)
    .fetch_optional(&mut **tx)
    .await?;
    // Does the winner hold something the note has not incorporated? A tombstone nobody
    // queued is one the server wrote itself.
    let unincorporated = rev != link.rev
        && match queued.as_deref() {
            Some("deferred_lease" | "deferred_chunks" | "pending" | "rejected") => true,
            _ if trigger == Trigger::RemoteChange => true,
            Some(_) => false,
            None => !deleted,
        };

    // A winner that no device upload queued, holding text the note already had, is an older
    // server write left behind by earlier releases. Merging it could undo later changes, so
    // it is only preserved, and it is not a device edit worth holding behind a lease.
    let stale = unincorporated
        && trigger != Trigger::RemoteChange
        && queued.is_none()
        && match revision_text(tx, p, doc_id, &rev).await? {
            Some(text) => text != note.body && note_had_text(tx, link.note_id, &text).await?,
            None => false,
        };

    // A trashed note takes nothing from such a leftover: no restore, no republish.
    let unincorporated = unincorporated && !(stale && note.trashed);

    if !unincorporated {
        if matches!(queued.as_deref(), Some("deferred_lease" | "pending")) {
            sqlx::query(
                "UPDATE app.couch_projection_queue
                    SET status = 'applied', detail = 'already_synced', updated_at = now()
                  WHERE vault_id = $1 AND doc_id = $2 AND remote_rev = $3",
            )
            .bind(p.vault_id)
            .bind(doc_id)
            .bind(&rev)
            .execute(&mut **tx)
            .await?;
        }
        if trigger == Trigger::LocalChange && !note.trashed {
            // Decode only when the text may be unchanged.
            let unchanged = !deleted
                && keeps_doc_id(&link)
                && note.body.as_bytes() == link.body.as_slice()
                && revision_text(tx, p, doc_id, &rev).await?.as_deref() == Some(&note.body);
            if unchanged {
                set_link_base(tx, p, link.note_id, &rev, &note.body).await?;
            } else {
                publish(tx, p, link.note_id, &note.title, &note.body, Some(&link)).await?;
            }
        }
        return close_superseded(tx, p, doc_id, &rev, Some((link.note_id, &note))).await;
    }

    if !stale && has_active_edit_lease(tx, link.note_id).await? {
        // Durably buffered: the editing view and the revision it was based on stay as is.
        let text = revision_text(tx, p, doc_id, &rev).await?;
        upsert_queue(
            tx,
            p,
            doc_id,
            &link.path,
            &rev,
            Some(link.note_id),
            "deferred_lease",
            text.as_deref().map(str::as_bytes),
            None,
            "active_edit_lease_held",
        )
        .await?;
        return close_superseded(tx, p, doc_id, &rev, Some((link.note_id, &note))).await;
    }

    let note_id = link.note_id;
    let (status, detail, conflict_copy, payload) = match read_revision(tx, p, doc_id, &rev).await? {
        Revision::Chunk | Revision::Metadata => ("rejected", "not_a_note".into(), None, None),
        Revision::Blocked { status, detail, .. } => (status, detail, None, None),
        Revision::Gone { .. } => {
            let edited = !note.trashed
                && note.body.as_bytes() != base_text(tx, p, &link, &rev).await?.as_slice();
            if edited {
                publish(tx, p, note_id, &note.title, &note.body, Some(&link)).await?;
                ("conflict", "delete_vs_edit_kept_edit".into(), None, None)
            } else {
                sqlx::query(
                    "UPDATE app.notes
                        SET trashed_at = COALESCE(trashed_at, now()), updated_at = now()
                      WHERE id = $1 AND owner_id = $2",
                )
                .bind(note_id)
                .bind(p.user_id)
                .execute(&mut **tx)
                .await?;
                set_link_base(tx, p, note_id, &rev, &note.body).await?;
                ("applied", "tombstone_recorded".into(), None, None)
            }
        }
        Revision::Text { text, .. } => {
            // A file written again after its deletion brings the note back.
            if note.trashed && queued.as_deref() != Some("deferred_lease") {
                sqlx::query(
                    "UPDATE app.notes SET trashed_at = NULL, updated_at = now()
                      WHERE id = $1 AND owner_id = $2",
                )
                .bind(note_id)
                .bind(p.user_id)
                .execute(&mut **tx)
                .await?;
            }
            let base = base_text(tx, p, &link, &rev).await?;
            let merged = match merge_three_way(&base, note.body.as_bytes(), text.as_bytes(), true) {
                MergeOutcome::Clean(merged) if !stale => Some(merged),
                _ => None,
            };
            match merged {
                Some(merged) => {
                    let merged = String::from_utf8(merged)
                        .map_err(|_| crate::platform::bad("merge produced invalid UTF-8"))?;
                    let detail = if note.body == text {
                        "already_identical"
                    } else {
                        "three_way_clean_merge"
                    };
                    if merged != note.body {
                        set_note_body(tx, p, note_id, &note.title, &merged).await?;
                    }
                    if merged == text && keeps_doc_id(&link) {
                        set_link_base(tx, p, note_id, &rev, &merged).await?;
                    } else {
                        publish(tx, p, note_id, &note.title, &merged, Some(&link)).await?;
                    }
                    ("applied", detail.into(), None, None)
                }
                None => {
                    let copy = create_conflict_copy(tx, p, &note.title, &rev, &text).await?;
                    publish(tx, p, note_id, &note.title, &note.body, Some(&link)).await?;
                    (
                        "conflict",
                        String::from("overlapping_edits_conflict_copy_created"),
                        Some(copy),
                        Some(text),
                    )
                }
            }
        }
    };
    upsert_queue(
        tx,
        p,
        doc_id,
        &link.path,
        &rev,
        Some(note_id),
        status,
        payload.as_deref().map(str::as_bytes),
        conflict_copy,
        &detail,
    )
    .await?;
    let note = load_note(tx, p, note_id).await?;
    close_superseded(
        tx,
        p,
        doc_id,
        &rev,
        note.as_ref().map(|note| (note_id, note)),
    )
    .await
}

/// Close queue entries for revisions that are no longer the winner. Normally a later device
/// revision includes them. If only the server wrote on top of one that the note never saw,
/// keep its text in a conflict copy.
async fn close_superseded(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    winner_rev: &str,
    linked: Option<(Uuid, &Note)>,
) -> Result<(), Error> {
    let open: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT id, remote_rev FROM app.couch_projection_queue
          WHERE vault_id = $1 AND doc_id = $2 AND remote_rev <> $3
            AND status IN ('deferred_lease', 'deferred_chunks', 'pending')
          ORDER BY created_at
          FOR UPDATE",
    )
    .bind(p.vault_id)
    .bind(doc_id)
    .bind(winner_rev)
    .fetch_all(&mut **tx)
    .await?;
    if open.is_empty() {
        return Ok(());
    }
    let unreadable = is_unreadable(tx, p, doc_id, winner_rev).await?;
    for (queue_id, rev) in open {
        if is_live_leaf(tx, p, doc_id, &rev).await? {
            preserve_in_savepoint(tx, p, doc_id, &rev).await?;
            continue;
        }
        let overwritten_by_server: bool = sqlx::query_scalar(
            "WITH RECURSIVE later AS (
                 SELECT rev FROM app.couch_revisions
                  WHERE vault_id = $1 AND doc_id = $2 AND parent_rev = $3
                 UNION ALL
                 SELECT r.rev FROM app.couch_revisions r JOIN later l ON r.parent_rev = l.rev
                  WHERE r.vault_id = $1 AND r.doc_id = $2
             )
             SELECT EXISTS (SELECT 1 FROM later)
                AND NOT EXISTS (
                    SELECT 1 FROM later l JOIN app.couch_projection_queue q
                      ON q.vault_id = $1 AND q.doc_id = $2 AND q.remote_rev = l.rev)",
        )
        .bind(p.vault_id)
        .bind(doc_id)
        .bind(&rev)
        .fetch_one(&mut **tx)
        .await?;
        let mut outcome = ("applied", String::from("superseded"), None);
        // Likewise if what was written on top cannot be read here.
        if (overwritten_by_server || unreadable)
            && let Some((note_id, note)) = linked
        {
            match read_revision(tx, p, doc_id, &rev).await? {
                Revision::Text { text, .. }
                    if text != note.body && !note_had_text(tx, note_id, &text).await? =>
                {
                    let copy = create_conflict_copy(tx, p, &note.title, &rev, &text).await?;
                    outcome = (
                        "conflict",
                        "overwritten_revision_preserved".into(),
                        Some(copy),
                    );
                }
                // Keep waiting: the chunk that arrives later retries this row.
                Revision::Blocked {
                    status: "deferred_chunks",
                    detail,
                    ..
                } => outcome = ("deferred_chunks", detail, None),
                _ => {}
            }
        }
        sqlx::query(
            "UPDATE app.couch_projection_queue
                SET status = $2, detail = $3, conflict_note_id = $4, updated_at = now()
              WHERE id = $1",
        )
        .bind(queue_id)
        .bind(outcome.0)
        .bind(outcome.1)
        .bind(outcome.2)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

async fn is_unreadable(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    rev: &str,
) -> Result<bool, Error> {
    Ok(matches!(
        read_revision(tx, p, doc_id, rev).await?,
        Revision::Blocked {
            status: "rejected",
            ..
        }
    ))
}

async fn is_live_leaf(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    rev: &str,
) -> Result<bool, Error> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (
             SELECT 1 FROM app.couch_revisions r
              WHERE r.vault_id = $1 AND r.doc_id = $2 AND r.rev = $3 AND NOT r.deleted
                AND NOT EXISTS (
                    SELECT 1 FROM app.couch_revisions c
                     WHERE c.vault_id = $1 AND c.doc_id = $2 AND c.parent_rev = $3))",
    )
    .bind(p.vault_id)
    .bind(doc_id)
    .bind(rev)
    .fetch_one(&mut **tx)
    .await?)
}

/// `preserve_branch` inside a SAVEPOINT; a failure is recorded on that revision and retried.
async fn preserve_in_savepoint(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    rev: &str,
) -> Result<(), Error> {
    sqlx::query("SAVEPOINT couch_branch")
        .execute(&mut **tx)
        .await?;
    if let Err(e) = preserve_branch(tx, p, doc_id, rev).await {
        sqlx::query("ROLLBACK TO SAVEPOINT couch_branch")
            .execute(&mut **tx)
            .await?;
        eprintln!("LiveSync branch preservation failed: {}", e.1);
        let link = link_by_doc(tx, p, doc_id).await?;
        let (path, note_id) = match &link {
            Some(link) => (link.path.as_str(), Some(link.note_id)),
            None => (doc_id, None),
        };
        upsert_queue(
            tx,
            p,
            doc_id,
            path,
            rev,
            note_id,
            "pending",
            None,
            None,
            &format!("failed: {}", e.1),
        )
        .await?;
    }
    sqlx::query("RELEASE SAVEPOINT couch_branch")
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// A live revision that lost winner selection still holds a device's text. Keep it in a
/// published conflict copy unless the user can already see that text. The revision itself
/// stays as it is for the devices to resolve.
async fn preserve_branch(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    rev: &str,
) -> Result<(), Error> {
    // Deleted, or already built upon or resolved.
    if !is_live_leaf(tx, p, doc_id, rev).await? {
        return Ok(());
    }
    let link = link_by_doc(tx, p, doc_id).await?;
    let note = match &link {
        Some(link) => load_note(tx, p, link.note_id)
            .await?
            .map(|note| (link.note_id, note)),
        None => None,
    };
    let (status, detail, copy, text) = match read_revision(tx, p, doc_id, rev).await? {
        Revision::Chunk => return Ok(()),
        Revision::Text { path, text } => {
            if text_is_visible(tx, p, doc_id, note.as_ref(), &text).await? {
                ("applied", "branch_already_represented".into(), None, None)
            } else {
                let title = match &note {
                    Some((_, note)) => note.title.clone(),
                    None => title_from_vault_path(&path),
                };
                let copy = create_conflict_copy(tx, p, &title, rev, &text).await?;
                (
                    "conflict",
                    String::from("losing_branch_preserved"),
                    Some(copy),
                    Some(text),
                )
            }
        }
        Revision::Blocked {
            status: status @ ("deferred_chunks" | "rejected"),
            detail,
            ..
        } => (status, detail, None, None),
        _ => ("applied", "no_text_to_preserve".into(), None, None),
    };
    upsert_queue(
        tx,
        p,
        doc_id,
        link.as_ref().map_or(doc_id, |link| link.path.as_str()),
        rev,
        link.as_ref().map(|link| link.note_id),
        status,
        text.as_deref().map(str::as_bytes),
        copy,
        &detail,
    )
    .await
}

/// Whether the user was already given `text`: in the note or its history, as the current
/// file, or in a conflict copy made for this document (even one they removed since).
async fn text_is_visible(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    note: Option<&(Uuid, Note)>,
    text: &str,
) -> Result<bool, Error> {
    if text.trim().is_empty() {
        return Ok(true);
    }
    if let Some((note_id, note)) = note
        && (note.body == text || note_had_text(tx, *note_id, text).await?)
    {
        return Ok(true);
    }
    let copied: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM app.couch_projection_queue
          WHERE vault_id = $1 AND doc_id = $2 AND status = 'conflict' AND payload_bytes = $3)",
    )
    .bind(p.vault_id)
    .bind(doc_id)
    .bind(text.as_bytes())
    .fetch_one(&mut **tx)
    .await?;
    if copied {
        return Ok(true);
    }
    Ok(match winner(tx, p, doc_id).await? {
        Some((rev, false)) => revision_text(tx, p, doc_id, &rev).await?.as_deref() == Some(text),
        _ => false,
    })
}

/// Text both sides last agreed on, seen from `winner_rev`.
async fn base_text(
    tx: &mut Tx,
    p: &SyncPrincipal,
    link: &Link,
    winner_rev: &str,
) -> Result<Vec<u8>, Error> {
    let synced_history = ancestry(tx, p, &link.doc_id, &link.rev).await?;
    if synced_history.is_empty() {
        return Ok(link.body.clone());
    }
    let winner_history = ancestry(tx, p, &link.doc_id, winner_rev).await?;
    let in_winner: HashSet<&str> = winner_history.iter().map(|(r, _)| r.as_str()).collect();
    // The other side explicitly deleted the branch we synced (conflict resolution).
    let discarded: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM app.couch_revisions
          WHERE vault_id = $1 AND doc_id = $2 AND parent_rev = $3 AND deleted)",
    )
    .bind(p.vault_id)
    .bind(&link.doc_id)
    .bind(&link.rev)
    .fetch_one(&mut **tx)
    .await?;
    // A history that does not reach generation 1 was truncated by the replicator, so the
    // missing link proves nothing: treat the winner as the successor.
    let truncated = winner_history.last().is_some_and(|(_, depth)| *depth > 1);
    let direct = discarded || in_winner.contains(link.rev.as_str());
    if !direct {
        for (rev, _) in &synced_history {
            if in_winner.contains(rev.as_str())
                && let Some(text) = revision_text(tx, p, &link.doc_id, rev).await?
            {
                return Ok(text.into_bytes());
            }
        }
        if !truncated {
            // Two unrelated files under one name: nothing is shared.
            return Ok(Vec::new());
        }
    }
    Ok(revision_text(tx, p, &link.doc_id, &link.rev)
        .await?
        .map_or_else(|| link.body.clone(), String::into_bytes))
}

/// `rev` and its ancestors, newest first.
async fn ancestry(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    rev: &str,
) -> Result<Vec<(String, i32)>, Error> {
    Ok(sqlx::query_as(
        "WITH RECURSIVE history AS (
             SELECT rev, parent_rev, depth FROM app.couch_revisions
              WHERE vault_id = $1 AND doc_id = $2 AND rev = $3
             UNION ALL
             SELECT r.rev, r.parent_rev, r.depth
               FROM app.couch_revisions r JOIN history h ON r.rev = h.parent_rev
              WHERE r.vault_id = $1 AND r.doc_id = $2
         )
         SELECT rev, depth FROM history ORDER BY depth DESC",
    )
    .bind(p.vault_id)
    .bind(doc_id)
    .bind(rev)
    .fetch_all(&mut **tx)
    .await?)
}

async fn winner(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
) -> Result<Option<(String, bool)>, Error> {
    Ok(sqlx::query_as(
        "SELECT winner_rev, deleted FROM app.couch_documents WHERE vault_id = $1 AND doc_id = $2",
    )
    .bind(p.vault_id)
    .bind(doc_id)
    .fetch_optional(&mut **tx)
    .await?)
}

fn wire_doc(doc_id: &str, rev: &str, record: store::DocRevisionRecord) -> Value {
    let mut doc = record.body.unwrap_or_else(|| serde_json::json!({}));
    if let Some(obj) = doc.as_object_mut() {
        obj.insert("_id".to_string(), Value::String(doc_id.to_string()));
        obj.insert("_rev".to_string(), Value::String(rev.to_string()));
        if record.deleted {
            obj.insert("_deleted".to_string(), Value::Bool(true));
        }
    }
    doc
}

async fn read_revision(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    rev: &str,
) -> Result<Revision, Error> {
    let record = store::get_doc(tx, p, doc_id, Some(rev)).await?;
    let blocked = |status, path: &str, detail: String| Revision::Blocked {
        status,
        path: path.to_string(),
        detail,
    };
    Ok(match classify_record(&wire_doc(doc_id, rev, record)) {
        LiveSyncRecordKind::LeafChunk(_) => Revision::Chunk,
        LiveSyncRecordKind::SystemMetadata { .. } => Revision::Metadata,
        LiveSyncRecordKind::DeletedTombstone { path, .. } => Revision::Gone { path },
        LiveSyncRecordKind::Encrypted { reason, .. } => blocked(
            "rejected",
            doc_id,
            format!("encrypted_unsupported: {reason}"),
        ),
        LiveSyncRecordKind::LegacyInline { path, .. } => blocked(
            "rejected",
            path.as_deref().unwrap_or(doc_id),
            "legacy_inline_format_requires_explicit_review".into(),
        ),
        LiveSyncRecordKind::Unsupported { reason, .. } => {
            blocked("rejected", doc_id, format!("unsupported: {reason}"))
        }
        LiveSyncRecordKind::BinaryEntry { path, doc: entry } => {
            match decode(tx, p, &entry, path.as_str()).await? {
                Ok(_) => blocked("applied", path.as_str(), "binary_entry_verified".into()),
                Err((status, detail)) => blocked(status, path.as_str(), detail),
            }
        }
        LiveSyncRecordKind::PlainEntry { path, doc: entry } => {
            match decode(tx, p, &entry, path.as_str()).await? {
                Err((status, detail)) => blocked(status, path.as_str(), detail),
                // Only project Markdown files into app.notes.
                Ok(_) if !path.as_str().to_ascii_lowercase().ends_with(".md") => blocked(
                    "applied",
                    path.as_str(),
                    "non_markdown_plain_verified".into(),
                ),
                Ok(bytes) => match String::from_utf8(bytes) {
                    Ok(text) if text.contains('\0') => {
                        blocked("rejected", path.as_str(), "nul_in_markdown_payload".into())
                    }
                    Ok(text) => Revision::Text {
                        path: path.as_str().to_string(),
                        text,
                    },
                    Err(_) => blocked(
                        "rejected",
                        path.as_str(),
                        "non_utf8_markdown_payload".into(),
                    ),
                },
            }
        }
    })
}

async fn revision_text(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    rev: &str,
) -> Result<Option<String>, Error> {
    Ok(match read_revision(tx, p, doc_id, rev).await? {
        Revision::Text { text, .. } => Some(text),
        _ => None,
    })
}

/// Assemble an entry from its chunks, or say which queue status and detail apply.
async fn decode(
    tx: &mut Tx,
    p: &SyncPrincipal,
    entry: &EntryDoc,
    path: &str,
) -> Result<Result<Vec<u8>, (&'static str, String)>, Error> {
    // Stored (possibly compressed) chunk text is never much larger than what it decodes to.
    let cap = encoded_content_limit(path, entry.entry_type)
        .saturating_mul(2)
        .saturating_add(64 * 1024);
    let mut chunks: HashMap<String, LeafDoc> = HashMap::new();
    let mut seen = HashSet::new();
    let mut loaded = 0usize;
    for cid in &entry.children {
        if entry.eden.contains_key(cid) || !seen.insert(cid) {
            continue;
        }
        if let Ok(doc) = store::get_doc(tx, p, cid, None).await
            && !doc.deleted
            && let Some(mut val) = doc.body
        {
            if let Some(obj) = val.as_object_mut() {
                obj.insert("_id".to_string(), Value::String(cid.clone()));
            }
            if let Ok(leaf) = serde_json::from_value::<LeafDoc>(val) {
                loaded = loaded.saturating_add(leaf.data.len());
                if loaded > cap {
                    return Ok(Err(("rejected", "content_limit_exceeded".into())));
                }
                chunks.insert(cid.clone(), leaf);
            }
        }
    }
    Ok(match decode_entry(entry, |cid| chunks.get(cid).cloned()) {
        Ok(decoded) => Ok(decoded.bytes),
        Err(CodecError::MissingChunks(missing)) => Err((
            "deferred_chunks",
            format!("missing_chunks: {}", missing.join(",")),
        )),
        Err(err) => Err(("rejected", err.to_string())),
    })
}

async fn link_by_doc(tx: &mut Tx, p: &SyncPrincipal, doc_id: &str) -> Result<Option<Link>, Error> {
    let row: Option<(Uuid, String, String, String, Vec<u8>)> = sqlx::query_as(
        "SELECT note_id, doc_id, path, last_synced_rev, last_synced_body
           FROM app.couch_note_links WHERE vault_id = $1 AND doc_id = $2",
    )
    .bind(p.vault_id)
    .bind(doc_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(link_from_row))
}

async fn link_by_note(
    tx: &mut Tx,
    p: &SyncPrincipal,
    note_id: Uuid,
) -> Result<Option<Link>, Error> {
    let row: Option<(Uuid, String, String, String, Vec<u8>)> = sqlx::query_as(
        "SELECT note_id, doc_id, path, last_synced_rev, last_synced_body
           FROM app.couch_note_links WHERE vault_id = $1 AND note_id = $2",
    )
    .bind(p.vault_id)
    .bind(note_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(link_from_row))
}

fn link_from_row(
    (note_id, doc_id, path, rev, body): (Uuid, String, String, String, Vec<u8>),
) -> Link {
    Link {
        note_id,
        doc_id,
        path,
        rev,
        body,
    }
}

async fn upsert_link(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    note_id: Uuid,
    path: &str,
    rev: &str,
    body: &str,
) -> Result<(), Error> {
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
    .bind(p.vault_id)
    .bind(p.user_id)
    .bind(doc_id)
    .bind(note_id)
    .bind(path)
    .bind(rev)
    .bind(body.as_bytes())
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn set_link_base(
    tx: &mut Tx,
    p: &SyncPrincipal,
    note_id: Uuid,
    rev: &str,
    body: &str,
) -> Result<(), Error> {
    sqlx::query(
        "UPDATE app.couch_note_links
            SET last_synced_rev = $3, last_synced_body = $4, updated_at = now()
          WHERE vault_id = $1 AND note_id = $2",
    )
    .bind(p.vault_id)
    .bind(note_id)
    .bind(rev)
    .bind(body.as_bytes())
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn load_note(tx: &mut Tx, p: &SyncPrincipal, note_id: Uuid) -> Result<Option<Note>, Error> {
    let row: Option<(String, String, bool)> = sqlx::query_as(
        "SELECT title, body, (trashed_at IS NOT NULL) FROM app.notes
          WHERE id = $1 AND owner_id = $2 FOR UPDATE",
    )
    .bind(note_id)
    .bind(p.user_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(|(title, body, trashed)| Note {
        title,
        body,
        trashed,
    }))
}

async fn insert_note(
    tx: &mut Tx,
    p: &SyncPrincipal,
    title: &str,
    body: &str,
) -> Result<Uuid, Error> {
    let note_id: Uuid = sqlx::query_scalar(
        "INSERT INTO app.notes (vault_id, owner_id, title, body, approval_required)
         VALUES ($1, $2, $3, $4, false)
         RETURNING id",
    )
    .bind(p.vault_id)
    .bind(p.user_id)
    .bind(title)
    .bind(body)
    .fetch_one(&mut **tx)
    .await?;
    insert_version(tx, p, note_id, 1, title, body).await?;
    Ok(note_id)
}

async fn set_note_body(
    tx: &mut Tx,
    p: &SyncPrincipal,
    note_id: Uuid,
    title: &str,
    body: &str,
) -> Result<(), Error> {
    let version: i32 = sqlx::query_scalar(
        "UPDATE app.notes
            SET body = $2, version = version + 1, updated_at = now()
          WHERE id = $1
          RETURNING version",
    )
    .bind(note_id)
    .bind(body)
    .fetch_one(&mut **tx)
    .await?;
    insert_version(tx, p, note_id, version, title, body).await
}

async fn insert_version(
    tx: &mut Tx,
    p: &SyncPrincipal,
    note_id: Uuid,
    version: i32,
    title: &str,
    body: &str,
) -> Result<(), Error> {
    sqlx::query(
        "INSERT INTO app.note_versions (note_id, note_owner_id, version, title, body, author_id)
         VALUES ($1, $2, $3, $4, $5, $2)",
    )
    .bind(note_id)
    .bind(p.user_id)
    .bind(version)
    .bind(title)
    .bind(body)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Whether the note ever contained exactly this text.
async fn note_had_text(tx: &mut Tx, note_id: Uuid, text: &str) -> Result<bool, Error> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM app.note_versions WHERE note_id = $1 AND body = $2)",
    )
    .bind(note_id)
    .bind(text)
    .fetch_one(&mut **tx)
    .await?)
}

async fn create_conflict_copy(
    tx: &mut Tx,
    p: &SyncPrincipal,
    title: &str,
    remote_rev: &str,
    text: &str,
) -> Result<Uuid, Error> {
    let short_rev: String = remote_rev.chars().take(10).collect();
    let suffix = format!(" (LiveSync 충돌 {short_rev})");
    let stem: String = title.chars().take(200 - suffix.chars().count()).collect();
    let title = format!("{stem}{suffix}");
    let note_id = insert_note(tx, p, &title, text).await?;
    publish(tx, p, note_id, &title, text, None).await?;
    Ok(note_id)
}

/// Whether `path` can receive this note without taking over another note's or file's place.
async fn path_is_free(
    tx: &mut Tx,
    p: &SyncPrincipal,
    note_id: Uuid,
    body: &str,
    path: &VaultPath,
    link: Option<&Link>,
) -> Result<bool, Error> {
    let doc_id = encode_doc_id(path);
    let linked: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM app.couch_note_links
          WHERE vault_id = $1 AND note_id <> $2
            AND (lower(doc_id) = lower($3) OR lower(path) = lower($4)))",
    )
    .bind(p.vault_id)
    .bind(note_id)
    .bind(&doc_id)
    .bind(path.as_str())
    .fetch_one(&mut **tx)
    .await?;
    if linked {
        return Ok(false);
    }
    // Case-insensitive file systems treat `A.md` and `a.md` as one file.
    let live: Vec<(String, String)> = sqlx::query_as(
        "SELECT doc_id, winner_rev FROM app.couch_documents
          WHERE vault_id = $1 AND lower(doc_id) = lower($2) AND NOT deleted",
    )
    .bind(p.vault_id)
    .bind(&doc_id)
    .fetch_all(&mut **tx)
    .await?;
    for (other, rev) in live {
        if link.is_some_and(|link| link.doc_id == other) {
            continue;
        }
        // An unlinked file that only holds text this note already had is its own leftover.
        let own_leftover = other == doc_id
            && match revision_text(tx, p, &other, &rev).await? {
                Some(text) => text == body || note_had_text(tx, note_id, &text).await?,
                None => false,
            };
        if !own_leftover {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Document ID and path to publish a note under. Existing links never change unless the
/// note was moved.
async fn publish_target(
    tx: &mut Tx,
    p: &SyncPrincipal,
    note_id: Uuid,
    title: &str,
    body: &str,
    link: Option<&Link>,
) -> Result<(String, VaultPath), Error> {
    let wanted = link
        .and_then(|link| VaultPath::parse(&link.path).ok())
        .unwrap_or_else(|| safe_note_vault_path(title, note_id));
    if let Some(link) = link
        && keeps_doc_id(link)
    {
        return Ok((link.doc_id.clone(), wanted));
    }
    let raw = wanted.as_str();
    let stem = match raw.len().checked_sub(3) {
        Some(cut) if raw.is_char_boundary(cut) && raw[cut..].eq_ignore_ascii_case(".md") => {
            &raw[..cut]
        }
        _ => raw,
    };
    for n in 1..=100 {
        let candidate = if n == 1 {
            Some(wanted.clone())
        } else {
            VaultPath::parse(&format!("{stem} ({n}).md")).ok()
        };
        if let Some(path) = candidate
            && path_is_free(tx, p, note_id, body, &path, link).await?
        {
            return Ok((encode_doc_id(&path), path));
        }
    }
    let path = fallback_path(note_id);
    Ok((encode_doc_id(&path), path))
}

/// Write `body` to the note's CouchDB document and record it as the shared state.
async fn publish(
    tx: &mut Tx,
    p: &SyncPrincipal,
    note_id: Uuid,
    title: &str,
    body: &str,
    link: Option<&Link>,
) -> Result<VaultPath, Error> {
    let (doc_id, path) = publish_target(tx, p, note_id, title, body, link).await?;
    let mut encoded = encode_entry(&path, body.as_bytes(), &EncodeOptions::default())
        .map_err(|_| crate::platform::bad("LiveSync 인코딩 오류가 발생했습니다."))?;
    encoded.entry.id = doc_id.clone();

    // Write any leaf chunks not yet stored in couch_documents.
    for chunk in &encoded.chunks {
        if winner(tx, p, &chunk.id).await?.is_none() {
            let chunk_val = serde_json::to_value(chunk)
                .map_err(|_| crate::platform::bad("chunk serialization failed"))?;
            store::put_new_edit(tx, p, &chunk.id, None, false, chunk_val).await?;
        }
    }

    let parent = winner(tx, p, &doc_id).await?;
    let entry = serde_json::to_value(&encoded.entry)
        .map_err(|_| crate::platform::bad("entry serialization failed"))?;
    let saved = store::put_new_edit(
        tx,
        p,
        &doc_id,
        parent.as_ref().map(|(rev, _)| rev.as_str()),
        false,
        entry,
    )
    .await?;

    // A catalog move changes the path-derived doc_id. Retire the old path
    // atomically with publishing the new one so LiveSync clients remove it.
    if let Some(old) = link.map(|link| link.doc_id.as_str())
        && old != doc_id
        && let Some((old_rev, false)) = winner(tx, p, old).await?
    {
        store::put_new_edit(tx, p, old, Some(&old_rev), true, serde_json::json!({})).await?;
    }

    upsert_link(tx, p, &doc_id, note_id, path.as_str(), &saved.rev, body).await?;
    Ok(path)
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

fn title_from_vault_path(path: &str) -> String {
    let base = path.rsplit('/').next().unwrap_or(path);
    let stem = base
        .strip_suffix(".md")
        .or_else(|| base.strip_suffix(".MD"))
        .unwrap_or(base);
    if stem.trim().is_empty() {
        path.to_string()
    } else {
        stem.chars().take(200).collect()
    }
}

#[allow(clippy::too_many_arguments)]
async fn upsert_queue(
    tx: &mut Tx,
    p: &SyncPrincipal,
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
    .bind(p.vault_id)
    .bind(p.user_id)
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
