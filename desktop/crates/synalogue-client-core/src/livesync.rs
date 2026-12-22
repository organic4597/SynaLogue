//! Account-free standalone CouchDB & SynaLogue Gateway LiveSync client.
//!
//! Works directly with any CouchDB or SynaLogue CouchDB adapter (`ServerKind::CouchDb`)
//! without requiring a SynaLogue account or central session. Provides:
//! - Durable SQLite outbox, checkpoints (`_local/*`), base-ancestor snapshots,
//!   active-edit incoming receipt buffer, and deferred missing-chunk tracking.
//! - Bidirectional replication (`_changes`, `_all_docs`, `_bulk_docs`, `_local`).
//! - True common-ancestor 3-way merge and lossless conflict retention copies.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use reqwest::Client;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use synalogue_livesync_codec::{
    CodecError, EncodeOptions, EntryDoc, EntryType, LeafDoc, LiveSyncRecordKind, MergeOutcome,
    classify_record, decode_entry, encode_doc_id, encode_entry, merge_three_way,
};
use synalogue_vault_core::VaultPath;
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum LiveSyncClientError {
    #[error("SQLite error: {0}")]
    Sql(#[from] rusqlite::Error),
    #[error("HTTP error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("codec error: {0}")]
    Codec(#[from] CodecError),
    #[error("invalid vault path: {0}")]
    Path(#[from] synalogue_vault_core::PathError),
    #[error("remote CouchDB error ({status}): {body}")]
    RemoteStatus { status: u16, body: String },
}

#[derive(Debug, Clone)]
pub enum CouchAuth {
    None,
    Basic { username: String, password: String },
    Bearer(String),
}

impl CouchAuth {
    fn apply(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        match self {
            CouchAuth::None => req,
            CouchAuth::Basic { username, password } => {
                let token = BASE64.encode(format!("{username}:{password}"));
                req.header("Authorization", format!("Basic {token}"))
            }
            CouchAuth::Bearer(tok) => req.header("Authorization", format!("Bearer {tok}")),
        }
    }
}

#[derive(Debug, Clone)]
pub struct LiveSyncConfig {
    pub profile_id: Uuid,
    pub client_id: String,
    pub base_url: String,
    pub db_name: String,
    pub auth: CouchAuth,
    pub encode_options: EncodeOptions,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LiveSyncReport {
    pub pushed: usize,
    pub push_failed: usize,
    pub pulled_written: usize,
    pub pulled_merged: usize,
    pub pulled_conflicts: Vec<String>,
    pub pulled_deleted: usize,
    pub buffered_active_edits: Vec<String>,
    pub deferred_missing_chunks: Vec<(String, Vec<String>)>,
    pub warnings: Vec<String>,
    pub checkpoint_seq: String,
}

#[derive(Debug, Clone)]
pub struct PendingIncoming {
    pub path: String,
    pub doc_id: String,
    pub remote_rev: String,
    pub remote_bytes: Vec<u8>,
    pub is_text: bool,
}

#[derive(Debug, Clone)]
pub struct OutboxRow {
    pub id: i64,
    pub path: String,
    pub op: String,
    pub bytes: Option<Vec<u8>>,
    pub mtime: i64,
    pub attempts: i64,
}

pub struct LiveSyncStateStore {
    conn: Connection,
}

impl LiveSyncStateStore {
    pub fn open(path: &Path) -> Result<Self, LiveSyncClientError> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE IF NOT EXISTS livesync_checkpoints (
                 profile_id TEXT NOT NULL,
                 db_name TEXT NOT NULL,
                 last_seq TEXT NOT NULL DEFAULT '0',
                 local_checkpoint_id TEXT NOT NULL,
                 updated_at INTEGER NOT NULL DEFAULT 0,
                 PRIMARY KEY (profile_id, db_name)
             );
             CREATE TABLE IF NOT EXISTS livesync_outbox (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 profile_id TEXT NOT NULL,
                 db_name TEXT NOT NULL,
                 path TEXT NOT NULL,
                 op TEXT NOT NULL,
                 bytes BLOB,
                 mtime INTEGER NOT NULL DEFAULT 0,
                 attempts INTEGER NOT NULL DEFAULT 0,
                 last_error TEXT
             );
             CREATE TABLE IF NOT EXISTS livesync_base_state (
                 profile_id TEXT NOT NULL,
                 db_name TEXT NOT NULL,
                 path TEXT NOT NULL,
                 doc_id TEXT NOT NULL,
                 rev TEXT NOT NULL,
                 sha256 TEXT NOT NULL,
                 base_bytes BLOB NOT NULL,
                 is_text INTEGER NOT NULL,
                 PRIMARY KEY (profile_id, db_name, path)
             );
             CREATE TABLE IF NOT EXISTS livesync_incoming_pending (
                 profile_id TEXT NOT NULL,
                 db_name TEXT NOT NULL,
                 path TEXT NOT NULL,
                 doc_id TEXT NOT NULL,
                 remote_rev TEXT NOT NULL,
                 remote_bytes BLOB NOT NULL,
                 is_text INTEGER NOT NULL,
                 PRIMARY KEY (profile_id, db_name, path)
             );
             CREATE TABLE IF NOT EXISTS livesync_deferred (
                 profile_id TEXT NOT NULL,
                 db_name TEXT NOT NULL,
                 path TEXT NOT NULL,
                 doc_id TEXT NOT NULL,
                 remote_rev TEXT NOT NULL,
                 reason TEXT NOT NULL,
                 PRIMARY KEY (profile_id, db_name, path)
             );",
        )?;
        Ok(Self { conn })
    }

    pub fn checkpoint(
        &self,
        profile_id: Uuid,
        db_name: &str,
    ) -> Result<String, LiveSyncClientError> {
        let seq: Option<String> = self
            .conn
            .query_row(
                "SELECT last_seq FROM livesync_checkpoints WHERE profile_id = ?1 AND db_name = ?2",
                params![profile_id.to_string(), db_name],
                |r| r.get(0),
            )
            .optional()?;
        Ok(seq.unwrap_or_else(|| "0".to_string()))
    }

    pub fn set_checkpoint(
        &self,
        profile_id: Uuid,
        db_name: &str,
        last_seq: &str,
        local_checkpoint_id: &str,
    ) -> Result<(), LiveSyncClientError> {
        self.conn.execute(
            "INSERT INTO livesync_checkpoints (profile_id, db_name, last_seq, local_checkpoint_id, updated_at)
             VALUES (?1, ?2, ?3, ?4, strftime('%s', 'now'))
             ON CONFLICT(profile_id, db_name) DO UPDATE SET
               last_seq = excluded.last_seq,
               local_checkpoint_id = excluded.local_checkpoint_id,
               updated_at = excluded.updated_at",
            params![profile_id.to_string(), db_name, last_seq, local_checkpoint_id],
        )?;
        Ok(())
    }

    pub fn enqueue_upsert(
        &self,
        profile_id: Uuid,
        db_name: &str,
        path: &VaultPath,
        bytes: &[u8],
        mtime: i64,
    ) -> Result<(), LiveSyncClientError> {
        // Coalesce pending operations for the same path while preserving FIFO order for others.
        self.conn.execute(
            "DELETE FROM livesync_outbox WHERE profile_id = ?1 AND db_name = ?2 AND path = ?3",
            params![profile_id.to_string(), db_name, path.as_str()],
        )?;
        self.conn.execute(
            "INSERT INTO livesync_outbox (profile_id, db_name, path, op, bytes, mtime)
             VALUES (?1, ?2, ?3, 'upsert', ?4, ?5)",
            params![profile_id.to_string(), db_name, path.as_str(), bytes, mtime],
        )?;
        Ok(())
    }

    pub fn enqueue_delete(
        &self,
        profile_id: Uuid,
        db_name: &str,
        path: &VaultPath,
    ) -> Result<(), LiveSyncClientError> {
        self.conn.execute(
            "DELETE FROM livesync_outbox WHERE profile_id = ?1 AND db_name = ?2 AND path = ?3",
            params![profile_id.to_string(), db_name, path.as_str()],
        )?;
        self.conn.execute(
            "INSERT INTO livesync_outbox (profile_id, db_name, path, op, bytes, mtime)
             VALUES (?1, ?2, ?3, 'delete', NULL, 0)",
            params![profile_id.to_string(), db_name, path.as_str()],
        )?;
        Ok(())
    }

    pub fn list_outbox(
        &self,
        profile_id: Uuid,
        db_name: &str,
    ) -> Result<Vec<OutboxRow>, LiveSyncClientError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, path, op, bytes, mtime, attempts
             FROM livesync_outbox
             WHERE profile_id = ?1 AND db_name = ?2
             ORDER BY id ASC",
        )?;
        let rows = stmt
            .query_map(params![profile_id.to_string(), db_name], |r| {
                Ok(OutboxRow {
                    id: r.get(0)?,
                    path: r.get(1)?,
                    op: r.get(2)?,
                    bytes: r.get(3)?,
                    mtime: r.get(4)?,
                    attempts: r.get(5)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn remove_outbox(&self, id: i64) -> Result<(), LiveSyncClientError> {
        self.conn
            .execute("DELETE FROM livesync_outbox WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn mark_outbox_failure(&self, id: i64, err: &str) -> Result<(), LiveSyncClientError> {
        self.conn.execute(
            "UPDATE livesync_outbox SET attempts = attempts + 1, last_error = ?2 WHERE id = ?1",
            params![id, err],
        )?;
        Ok(())
    }

    pub fn get_base(
        &self,
        profile_id: Uuid,
        db_name: &str,
        path: &str,
    ) -> Result<Option<(String, String, Vec<u8>, bool)>, LiveSyncClientError> {
        self.conn
            .query_row(
                "SELECT doc_id, rev, base_bytes, is_text
                 FROM livesync_base_state
                 WHERE profile_id = ?1 AND db_name = ?2 AND path = ?3",
                params![profile_id.to_string(), db_name, path],
                |r| {
                    let is_text: i64 = r.get(3)?;
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, is_text != 0))
                },
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn put_base(
        &self,
        profile_id: Uuid,
        db_name: &str,
        path: &str,
        doc_id: &str,
        rev: &str,
        bytes: &[u8],
        is_text: bool,
    ) -> Result<(), LiveSyncClientError> {
        let sha = sha256_hex(bytes);
        self.conn.execute(
            "INSERT INTO livesync_base_state (profile_id, db_name, path, doc_id, rev, sha256, base_bytes, is_text)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(profile_id, db_name, path) DO UPDATE SET
               doc_id = excluded.doc_id,
               rev = excluded.rev,
               sha256 = excluded.sha256,
               base_bytes = excluded.base_bytes,
               is_text = excluded.is_text",
            params![
                profile_id.to_string(),
                db_name,
                path,
                doc_id,
                rev,
                sha,
                bytes,
                if is_text { 1i64 } else { 0i64 }
            ],
        )?;
        Ok(())
    }

    pub fn delete_base(
        &self,
        profile_id: Uuid,
        db_name: &str,
        path: &str,
    ) -> Result<(), LiveSyncClientError> {
        self.conn.execute(
            "DELETE FROM livesync_base_state WHERE profile_id = ?1 AND db_name = ?2 AND path = ?3",
            params![profile_id.to_string(), db_name, path],
        )?;
        Ok(())
    }

    pub fn buffer_incoming(
        &self,
        profile_id: Uuid,
        db_name: &str,
        item: &PendingIncoming,
    ) -> Result<(), LiveSyncClientError> {
        self.conn.execute(
            "INSERT INTO livesync_incoming_pending (profile_id, db_name, path, doc_id, remote_rev, remote_bytes, is_text)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(profile_id, db_name, path) DO UPDATE SET
               doc_id = excluded.doc_id,
               remote_rev = excluded.remote_rev,
               remote_bytes = excluded.remote_bytes,
               is_text = excluded.is_text",
            params![
                profile_id.to_string(),
                db_name,
                item.path,
                item.doc_id,
                item.remote_rev,
                item.remote_bytes,
                if item.is_text { 1i64 } else { 0i64 }
            ],
        )?;
        Ok(())
    }

    pub fn take_incoming(
        &self,
        profile_id: Uuid,
        db_name: &str,
        path: &str,
    ) -> Result<Option<PendingIncoming>, LiveSyncClientError> {
        let item = self
            .conn
            .query_row(
                "SELECT path, doc_id, remote_rev, remote_bytes, is_text
                 FROM livesync_incoming_pending
                 WHERE profile_id = ?1 AND db_name = ?2 AND path = ?3",
                params![profile_id.to_string(), db_name, path],
                |r| {
                    let is_text: i64 = r.get(4)?;
                    Ok(PendingIncoming {
                        path: r.get(0)?,
                        doc_id: r.get(1)?,
                        remote_rev: r.get(2)?,
                        remote_bytes: r.get(3)?,
                        is_text: is_text != 0,
                    })
                },
            )
            .optional()?;
        if item.is_some() {
            self.conn.execute(
                "DELETE FROM livesync_incoming_pending WHERE profile_id = ?1 AND db_name = ?2 AND path = ?3",
                params![profile_id.to_string(), db_name, path],
            )?;
        }
        Ok(item)
    }

    pub fn record_deferred(
        &self,
        profile_id: Uuid,
        db_name: &str,
        path: &str,
        doc_id: &str,
        remote_rev: &str,
        reason: &str,
    ) -> Result<(), LiveSyncClientError> {
        self.conn.execute(
            "INSERT INTO livesync_deferred (profile_id, db_name, path, doc_id, remote_rev, reason)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(profile_id, db_name, path) DO UPDATE SET
               doc_id = excluded.doc_id,
               remote_rev = excluded.remote_rev,
               reason = excluded.reason",
            params![
                profile_id.to_string(),
                db_name,
                path,
                doc_id,
                remote_rev,
                reason
            ],
        )?;
        Ok(())
    }

    pub fn clear_deferred(
        &self,
        profile_id: Uuid,
        db_name: &str,
        path: &str,
    ) -> Result<(), LiveSyncClientError> {
        self.conn.execute(
            "DELETE FROM livesync_deferred WHERE profile_id = ?1 AND db_name = ?2 AND path = ?3",
            params![profile_id.to_string(), db_name, path],
        )?;
        Ok(())
    }

    pub fn list_deferred(
        &self,
        profile_id: Uuid,
        db_name: &str,
    ) -> Result<Vec<(String, String)>, LiveSyncClientError> {
        let mut stmt = self.conn.prepare(
            "SELECT path, doc_id FROM livesync_deferred WHERE profile_id = ?1 AND db_name = ?2",
        )?;
        let rows = stmt
            .query_map(params![profile_id.to_string(), db_name], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }
}

pub struct LiveSyncClient {
    http: Client,
    cfg: LiveSyncConfig,
    store: LiveSyncStateStore,
}

impl LiveSyncClient {
    pub fn new(cfg: LiveSyncConfig, state_db_path: &Path) -> Result<Self, LiveSyncClientError> {
        let http = Client::builder().build()?;
        let store = LiveSyncStateStore::open(state_db_path)?;
        Ok(Self { http, cfg, store })
    }

    pub fn store(&self) -> &LiveSyncStateStore {
        &self.store
    }

    fn db_url(&self, suffix: &str) -> String {
        let base = self.cfg.base_url.trim_end_matches('/');
        if suffix.is_empty() {
            format!("{base}/{}", self.cfg.db_name)
        } else {
            format!("{base}/{}/{suffix}", self.cfg.db_name)
        }
    }

    pub fn queue_local_upsert(
        &self,
        path: &VaultPath,
        bytes: &[u8],
        mtime: i64,
    ) -> Result<(), LiveSyncClientError> {
        self.store
            .enqueue_upsert(self.cfg.profile_id, &self.cfg.db_name, path, bytes, mtime)
    }

    pub fn queue_local_delete(&self, path: &VaultPath) -> Result<(), LiveSyncClientError> {
        self.store
            .enqueue_delete(self.cfg.profile_id, &self.cfg.db_name, path)
    }

    /// Execute one durable bidirectional sync cycle (push outbox -> pull changes -> persist checkpoint).
    pub async fn sync_once(
        &self,
        vault_dir: &Path,
        active_editing_paths: &HashSet<String>,
    ) -> Result<LiveSyncReport, LiveSyncClientError> {
        let mut report = LiveSyncReport::default();

        // 1. Push durable outbox
        self.push_outbox(&mut report).await?;

        // 2. Pull remote changes since durable checkpoint
        let since = self
            .store
            .checkpoint(self.cfg.profile_id, &self.cfg.db_name)?;
        let changes_url = format!(
            "{}?since={}&include_docs=true",
            self.db_url("_changes"),
            since
        );
        let resp = self
            .cfg
            .auth
            .apply(self.http.get(&changes_url))
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let body = resp.text().await.unwrap_or_default();
            return Err(LiveSyncClientError::RemoteStatus { status, body });
        }
        let changes_json: Value = resp.json().await?;
        let last_seq = value_seq_to_string(changes_json.get("last_seq")).unwrap_or(since.clone());

        let mut candidate_entries: Vec<(VaultPath, EntryDoc, String)> = Vec::new();
        let mut deleted_docs: Vec<(String, Option<String>)> = Vec::new();
        let mut needed_chunks: HashSet<String> = HashSet::new();

        if let Some(results) = changes_json.get("results").and_then(Value::as_array) {
            for row in results {
                let Some(doc) = row.get("doc") else {
                    continue;
                };
                let remote_rev = doc
                    .get("_rev")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                match classify_record(doc) {
                    LiveSyncRecordKind::PlainEntry { path, doc: entry }
                    | LiveSyncRecordKind::BinaryEntry { path, doc: entry } => {
                        for cid in &entry.children {
                            if !entry.eden.contains_key(cid) {
                                needed_chunks.insert(cid.clone());
                            }
                        }
                        candidate_entries.push((path, entry, remote_rev));
                    }
                    LiveSyncRecordKind::DeletedTombstone { doc_id, path, .. } => {
                        deleted_docs.push((doc_id, path));
                    }
                    LiveSyncRecordKind::LeafChunk(_)
                    | LiveSyncRecordKind::SystemMetadata { .. } => {}
                    LiveSyncRecordKind::Encrypted { doc_id, reason } => {
                        report
                            .warnings
                            .push(format!("encrypted_unsupported:{doc_id}:{reason}"));
                    }
                    LiveSyncRecordKind::LegacyInline { doc_id, .. } => {
                        report
                            .warnings
                            .push(format!("legacy_inline_skipped:{doc_id}"));
                    }
                    LiveSyncRecordKind::Unsupported { doc_id, reason, .. } => {
                        report
                            .warnings
                            .push(format!("unsupported:{doc_id}:{reason}"));
                    }
                }
            }
        }

        // Also retry any previously deferred entries whose missing chunks may now have arrived.
        let deferred = self
            .store
            .list_deferred(self.cfg.profile_id, &self.cfg.db_name)?;
        if !deferred.is_empty() {
            let deferred_ids: Vec<String> = deferred.into_iter().map(|(_, id)| id).collect();
            let fetched_docs = self.fetch_docs_by_ids(&deferred_ids).await?;
            for doc in fetched_docs.into_values() {
                let rev = doc
                    .get("_rev")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                if let LiveSyncRecordKind::PlainEntry { path, doc: entry }
                | LiveSyncRecordKind::BinaryEntry { path, doc: entry } = classify_record(&doc)
                {
                    if !candidate_entries.iter().any(|(p, _, _)| p == &path) {
                        for cid in &entry.children {
                            if !entry.eden.contains_key(cid) {
                                needed_chunks.insert(cid.clone());
                            }
                        }
                        candidate_entries.push((path, entry, rev));
                    }
                }
            }
        }

        // Batch fetch all needed leaf chunks in one _all_docs request.
        let chunk_ids: Vec<String> = needed_chunks.into_iter().collect();
        let raw_chunk_docs = self.fetch_docs_by_ids(&chunk_ids).await?;
        let mut leaf_map: HashMap<String, LeafDoc> = HashMap::new();
        for (id, val) in raw_chunk_docs {
            if let Ok(leaf) = serde_json::from_value::<LeafDoc>(val) {
                leaf_map.insert(id, leaf);
            }
        }

        // Apply each entry independently so missing chunks on one file NEVER stall unrelated files.
        for (path, entry, remote_rev) in candidate_entries {
            let path_str = path.as_str().to_string();
            match decode_entry(&entry, |cid| leaf_map.get(cid).cloned()) {
                Ok(decoded) => {
                    self.store
                        .clear_deferred(self.cfg.profile_id, &self.cfg.db_name, &path_str)?;
                    let is_text = decoded.entry_type == EntryType::Plain;

                    if active_editing_paths.contains(&path_str) {
                        // Durable incoming receipt without overwriting the user's active editor buffer!
                        self.store.buffer_incoming(
                            self.cfg.profile_id,
                            &self.cfg.db_name,
                            &PendingIncoming {
                                path: path_str.clone(),
                                doc_id: entry.id.clone(),
                                remote_rev,
                                remote_bytes: decoded.bytes,
                                is_text,
                            },
                        )?;
                        report.buffered_active_edits.push(path_str);
                        continue;
                    }

                    self.apply_remote_bytes(
                        vault_dir,
                        &path,
                        &entry.id,
                        &remote_rev,
                        &decoded.bytes,
                        is_text,
                        &mut report,
                    )?;
                }
                Err(CodecError::MissingChunks(missing)) => {
                    self.store.record_deferred(
                        self.cfg.profile_id,
                        &self.cfg.db_name,
                        &path_str,
                        &entry.id,
                        &remote_rev,
                        &format!("missing {} chunks", missing.len()),
                    )?;
                    report.deferred_missing_chunks.push((path_str, missing));
                }
                Err(err) => {
                    report
                        .warnings
                        .push(format!("decode_error:{path_str}:{err}"));
                }
            }
        }

        // Handle tombstones (never resurrect deleted records).
        for (doc_id, opt_path) in deleted_docs {
            let resolved = opt_path.or_else(|| {
                if let Some(rest) = doc_id.strip_prefix("/_") {
                    Some(format!("_{rest}"))
                } else {
                    Some(doc_id.clone())
                }
            });
            let Some(raw_p) = resolved else { continue };
            let Ok(vpath) = VaultPath::parse(&raw_p) else {
                continue;
            };
            if active_editing_paths.contains(vpath.as_str()) {
                continue;
            }
            let disk_path = vault_path_to_fs(vault_dir, &vpath);
            if disk_path.exists() {
                let local_bytes = fs::read(&disk_path)?;
                let base =
                    self.store
                        .get_base(self.cfg.profile_id, &self.cfg.db_name, vpath.as_str())?;
                if let Some((_, _, base_bytes, _)) = base {
                    if local_bytes == base_bytes {
                        let _ = fs::remove_file(&disk_path);
                        self.store.delete_base(
                            self.cfg.profile_id,
                            &self.cfg.db_name,
                            vpath.as_str(),
                        )?;
                        report.pulled_deleted += 1;
                    }
                }
            }
        }

        // Persist durable local + remote _local checkpoint
        let local_doc_id = format!("_local/synalogue_desktop_{}", self.cfg.client_id);
        self.store.set_checkpoint(
            self.cfg.profile_id,
            &self.cfg.db_name,
            &last_seq,
            &local_doc_id,
        )?;
        let _ = self
            .cfg
            .auth
            .apply(self.http.put(self.db_url(&local_doc_id)))
            .json(&json!({
                "last_seq": last_seq,
                "client_id": self.cfg.client_id,
            }))
            .send()
            .await;

        report.checkpoint_seq = last_seq;
        Ok(report)
    }

    /// Drain a durably buffered incoming change once the user releases editing on `path`.
    pub fn drain_incoming_for_path(
        &self,
        vault_dir: &Path,
        path: &VaultPath,
    ) -> Result<Option<LiveSyncReport>, LiveSyncClientError> {
        let Some(pending) =
            self.store
                .take_incoming(self.cfg.profile_id, &self.cfg.db_name, path.as_str())?
        else {
            return Ok(None);
        };
        let mut report = LiveSyncReport::default();
        self.apply_remote_bytes(
            vault_dir,
            path,
            &pending.doc_id,
            &pending.remote_rev,
            &pending.remote_bytes,
            pending.is_text,
            &mut report,
        )?;
        Ok(Some(report))
    }

    async fn push_outbox(&self, report: &mut LiveSyncReport) -> Result<(), LiveSyncClientError> {
        let items = self
            .store
            .list_outbox(self.cfg.profile_id, &self.cfg.db_name)?;
        for item in items {
            let vpath = match VaultPath::parse(&item.path) {
                Ok(p) => p,
                Err(e) => {
                    self.store.mark_outbox_failure(item.id, &e.to_string())?;
                    report.push_failed += 1;
                    continue;
                }
            };
            let existing_base =
                self.store
                    .get_base(self.cfg.profile_id, &self.cfg.db_name, vpath.as_str())?;
            let current_rev = existing_base.as_ref().map(|(_, rev, _, _)| rev.clone());

            let push_res: Result<(String, String, Option<Vec<u8>>, bool), LiveSyncClientError> =
                async {
                    if item.op == "delete" {
                        let doc_id = encode_doc_id(&vpath);
                        let mut doc = json!({
                            "_id": doc_id,
                            "type": "plain",
                            "path": vpath.as_str(),
                            "deleted": true,
                            "_deleted": true,
                            "children": [],
                        });
                        if let Some(rev) = current_rev.as_ref() {
                            doc["_rev"] = Value::String(rev.clone());
                        }
                        let new_rev = self.bulk_push_docs(vec![doc], &doc_id).await?;
                        Ok((doc_id, new_rev, None, true))
                    } else {
                        let bytes = item.bytes.clone().unwrap_or_default();
                        let mut opts = self.cfg.encode_options.clone();
                        opts.mtime = item.mtime;
                        opts.rev = current_rev.clone();
                        let encoded = encode_entry(&vpath, &bytes, &opts)?;
                        let is_text = encoded.entry.entry_type == EntryType::Plain;
                        let mut docs: Vec<Value> = Vec::with_capacity(encoded.chunks.len() + 1);
                        for chunk in &encoded.chunks {
                            docs.push(serde_json::to_value(chunk)?);
                        }
                        let parent_id = encoded.entry.id.clone();
                        docs.push(serde_json::to_value(&encoded.entry)?);
                        let new_rev = self.bulk_push_docs(docs, &parent_id).await?;
                        Ok((parent_id, new_rev, Some(bytes), is_text))
                    }
                }
                .await;

            match push_res {
                Ok((doc_id, new_rev, opt_bytes, is_text)) => {
                    if let Some(bytes) = opt_bytes {
                        self.store.put_base(
                            self.cfg.profile_id,
                            &self.cfg.db_name,
                            vpath.as_str(),
                            &doc_id,
                            &new_rev,
                            &bytes,
                            is_text,
                        )?;
                    } else {
                        self.store.delete_base(
                            self.cfg.profile_id,
                            &self.cfg.db_name,
                            vpath.as_str(),
                        )?;
                    }
                    self.store.remove_outbox(item.id)?;
                    report.pushed += 1;
                }
                Err(err) => {
                    self.store.mark_outbox_failure(item.id, &err.to_string())?;
                    report.push_failed += 1;
                }
            }
        }
        Ok(())
    }

    async fn bulk_push_docs(
        &self,
        docs: Vec<Value>,
        parent_id: &str,
    ) -> Result<String, LiveSyncClientError> {
        let resp = self
            .cfg
            .auth
            .apply(self.http.post(self.db_url("_bulk_docs")))
            .json(&json!({ "docs": docs }))
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let body = resp.text().await.unwrap_or_default();
            return Err(LiveSyncClientError::RemoteStatus { status, body });
        }
        let arr: Vec<Value> = resp.json().await?;
        for item in &arr {
            if item.get("id").and_then(Value::as_str) == Some(parent_id) {
                if item.get("ok").and_then(Value::as_bool) == Some(true) {
                    if let Some(rev) = item.get("rev").and_then(Value::as_str) {
                        return Ok(rev.to_string());
                    }
                }
                return Err(LiveSyncClientError::RemoteStatus {
                    status: 409,
                    body: item.to_string(),
                });
            }
        }
        Err(LiveSyncClientError::RemoteStatus {
            status: 500,
            body: format!("missing parent result for {parent_id}"),
        })
    }

    async fn fetch_docs_by_ids(
        &self,
        ids: &[String],
    ) -> Result<HashMap<String, Value>, LiveSyncClientError> {
        let mut out = HashMap::new();
        if ids.is_empty() {
            return Ok(out);
        }
        let resp = self
            .cfg
            .auth
            .apply(
                self.http
                    .post(format!("{}?include_docs=true", self.db_url("_all_docs"))),
            )
            .json(&json!({ "keys": ids }))
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let body = resp.text().await.unwrap_or_default();
            return Err(LiveSyncClientError::RemoteStatus { status, body });
        }
        let body: Value = resp.json().await?;
        if let Some(rows) = body.get("rows").and_then(Value::as_array) {
            for row in rows {
                if let (Some(id), Some(doc)) = (
                    row.get("id").and_then(Value::as_str),
                    row.get("doc").filter(|d| d.is_object()),
                ) {
                    out.insert(id.to_string(), doc.clone());
                }
            }
        }
        Ok(out)
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_remote_bytes(
        &self,
        vault_dir: &Path,
        path: &VaultPath,
        doc_id: &str,
        remote_rev: &str,
        remote_bytes: &[u8],
        is_text: bool,
        report: &mut LiveSyncReport,
    ) -> Result<(), LiveSyncClientError> {
        let disk_path = vault_path_to_fs(vault_dir, path);
        if let Some(parent) = disk_path.parent() {
            fs::create_dir_all(parent)?;
        }

        let base = self
            .store
            .get_base(self.cfg.profile_id, &self.cfg.db_name, path.as_str())?;

        if !disk_path.exists() {
            fs::write(&disk_path, remote_bytes)?;
            self.store.put_base(
                self.cfg.profile_id,
                &self.cfg.db_name,
                path.as_str(),
                doc_id,
                remote_rev,
                remote_bytes,
                is_text,
            )?;
            report.pulled_written += 1;
            return Ok(());
        }

        let local_bytes = fs::read(&disk_path)?;
        if local_bytes == remote_bytes {
            self.store.put_base(
                self.cfg.profile_id,
                &self.cfg.db_name,
                path.as_str(),
                doc_id,
                remote_rev,
                remote_bytes,
                is_text,
            )?;
            return Ok(());
        }

        let base_bytes = base.map(|(_, _, b, _)| b).unwrap_or_default();
        match merge_three_way(&base_bytes, &local_bytes, remote_bytes, is_text) {
            MergeOutcome::Clean(merged) => {
                fs::write(&disk_path, &merged)?;
                self.store.put_base(
                    self.cfg.profile_id,
                    &self.cfg.db_name,
                    path.as_str(),
                    doc_id,
                    remote_rev,
                    remote_bytes,
                    is_text,
                )?;
                if merged == remote_bytes {
                    report.pulled_written += 1;
                } else {
                    // Clean 3-way merge produced new combined text; queue push so remote gets the merge!
                    self.store.enqueue_upsert(
                        self.cfg.profile_id,
                        &self.cfg.db_name,
                        path,
                        &merged,
                        0,
                    )?;
                    report.pulled_merged += 1;
                }
            }
            MergeOutcome::Conflict { remote, .. } => {
                // Keep local file untouched and persist lossless remote conflict sibling copy.
                let conflict_path = conflict_sibling_path(&disk_path, remote_rev);
                fs::write(&conflict_path, &remote)?;
                self.store.put_base(
                    self.cfg.profile_id,
                    &self.cfg.db_name,
                    path.as_str(),
                    doc_id,
                    remote_rev,
                    remote_bytes,
                    is_text,
                )?;
                report.pulled_conflicts.push(
                    conflict_path
                        .strip_prefix(vault_dir)
                        .unwrap_or(&conflict_path)
                        .to_string_lossy()
                        .to_string(),
                );
            }
        }
        Ok(())
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    let d = h.finalize();
    let mut s = String::with_capacity(64);
    for b in d {
        use std::fmt::Write as _;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

fn value_seq_to_string(v: Option<&Value>) -> Option<String> {
    match v? {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn vault_path_to_fs(vault_dir: &Path, path: &VaultPath) -> PathBuf {
    let mut out = vault_dir.to_path_buf();
    for seg in path.as_str().split('/') {
        out.push(seg);
    }
    out
}

fn conflict_sibling_path(disk_path: &Path, rev: &str) -> PathBuf {
    let short_rev: String = rev
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(12)
        .collect();
    let tag = if short_rev.is_empty() {
        "remote".to_string()
    } else {
        short_rev
    };
    let parent = disk_path.parent().unwrap_or_else(|| Path::new(""));
    let stem = disk_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    match disk_path.extension().and_then(|s| s.to_str()) {
        Some(ext) => parent.join(format!("{stem}.conflict-{tag}.{ext}")),
        None => parent.join(format!("{stem}.conflict-{tag}")),
    }
}
