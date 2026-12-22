use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use std::path::Path;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum CacheError {
    #[error("SQLite error: {0}")]
    Sql(#[from] rusqlite::Error),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CachedServer {
    pub id: String,
    pub name: String,
    pub owner_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CachedChannel {
    pub id: String,
    pub server_id: String,
    pub project_id: Option<String>,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CachedMessage {
    pub id: String,
    pub server_id: String,
    pub channel_id: String,
    pub author_name: String,
    pub agent_slug: Option<String>,
    pub body: String,
    pub seq: i64,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CachedNote {
    pub id: String,
    pub title: String,
    pub body: String,
    pub version: i32,
    pub trashed: bool,
    pub dirty_local: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CachedFile {
    pub id: String,
    pub server_id: String,
    pub channel_id: String,
    pub filename: String,
    pub local_path: String,
    pub size_bytes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CachedVaultEntry {
    pub id: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub kind: String,
    pub version: i32,
    pub size_bytes: i64,
    pub path: String,
    pub content: Option<Vec<u8>>,
    pub trashed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OutboxItem {
    pub id: i64,
    pub kind: String,
    pub payload_json: String,
    pub created_at: String,
}

/// Offline-first SQLite store so users can always inspect previously synced history,
/// notes, and downloaded local files even when disconnected from the server.
pub struct CacheStore {
    conn: Connection,
}

impl CacheStore {
    pub fn open(path: &Path) -> Result<Self, CacheError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE IF NOT EXISTS cached_servers (
               id TEXT PRIMARY KEY,
               name TEXT NOT NULL,
               owner_id TEXT NOT NULL,
               synced_at TEXT NOT NULL DEFAULT (datetime('now'))
             );
             CREATE TABLE IF NOT EXISTS cached_channels (
               id TEXT PRIMARY KEY,
               server_id TEXT NOT NULL,
               project_id TEXT,
               name TEXT NOT NULL,
               synced_at TEXT NOT NULL DEFAULT (datetime('now'))
             );
             CREATE INDEX IF NOT EXISTS idx_cached_channels_server ON cached_channels(server_id);
             CREATE TABLE IF NOT EXISTS cached_messages (
               id TEXT PRIMARY KEY,
               server_id TEXT NOT NULL,
               channel_id TEXT NOT NULL,
               author_name TEXT NOT NULL,
               agent_slug TEXT,
               body TEXT NOT NULL,
               seq INTEGER NOT NULL,
               created_at TEXT NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_cached_messages_chan ON cached_messages(channel_id, seq);
             CREATE TABLE IF NOT EXISTS cached_notes (
               id TEXT PRIMARY KEY,
               title TEXT NOT NULL,
               body TEXT NOT NULL,
               version INTEGER NOT NULL,
               trashed INTEGER NOT NULL DEFAULT 0,
               dirty_local INTEGER NOT NULL DEFAULT 0,
               synced_at TEXT NOT NULL DEFAULT (datetime('now'))
             );
             CREATE TABLE IF NOT EXISTS cached_files (
               id TEXT PRIMARY KEY,
               server_id TEXT NOT NULL,
               channel_id TEXT NOT NULL,
               filename TEXT NOT NULL,
               local_path TEXT NOT NULL,
               size_bytes INTEGER NOT NULL,
               synced_at TEXT NOT NULL DEFAULT (datetime('now'))
             );
             CREATE TABLE IF NOT EXISTS cached_vault_entries (
               id TEXT PRIMARY KEY,
               parent_id TEXT,
               name TEXT NOT NULL,
               kind TEXT NOT NULL,
               version INTEGER NOT NULL,
               size_bytes INTEGER NOT NULL,
               path TEXT NOT NULL,
               content BLOB,
               trashed INTEGER NOT NULL DEFAULT 0,
               synced_at TEXT NOT NULL DEFAULT (datetime('now'))
             );
             CREATE INDEX IF NOT EXISTS idx_cached_vault_entries_parent ON cached_vault_entries(parent_id);
             CREATE TABLE IF NOT EXISTS offline_outbox (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               kind TEXT NOT NULL,
               payload_json TEXT NOT NULL,
               created_at TEXT NOT NULL DEFAULT (datetime('now'))
             );",
        )?;
        Ok(Self { conn })
    }

    pub fn upsert_servers(&mut self, servers: &[CachedServer]) -> Result<(), CacheError> {
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO cached_servers(id, name, owner_id, synced_at)
                 VALUES(?1, ?2, ?3, datetime('now'))
                 ON CONFLICT(id) DO UPDATE SET name=excluded.name, owner_id=excluded.owner_id, synced_at=datetime('now')",
            )?;
            for s in servers {
                stmt.execute(params![s.id, s.name, s.owner_id])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn list_servers(&self) -> Result<Vec<CachedServer>, CacheError> {
        let mut stmt = self
            .conn
            .prepare("SELECT id, name, owner_id FROM cached_servers ORDER BY name ASC")?;
        let rows = stmt.query_map([], |r| {
            Ok(CachedServer {
                id: r.get(0)?,
                name: r.get(1)?,
                owner_id: r.get(2)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn upsert_channels(&mut self, channels: &[CachedChannel]) -> Result<(), CacheError> {
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO cached_channels(id, server_id, project_id, name, synced_at)
                 VALUES(?1, ?2, ?3, ?4, datetime('now'))
                 ON CONFLICT(id) DO UPDATE SET name=excluded.name, project_id=excluded.project_id, synced_at=datetime('now')",
            )?;
            for c in channels {
                stmt.execute(params![c.id, c.server_id, c.project_id, c.name])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn list_channels(&self, server_id: &str) -> Result<Vec<CachedChannel>, CacheError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, server_id, project_id, name FROM cached_channels WHERE server_id = ?1 ORDER BY name ASC",
        )?;
        let rows = stmt.query_map([server_id], |r| {
            Ok(CachedChannel {
                id: r.get(0)?,
                server_id: r.get(1)?,
                project_id: r.get(2)?,
                name: r.get(3)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn upsert_messages(&mut self, messages: &[CachedMessage]) -> Result<(), CacheError> {
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO cached_messages(id, server_id, channel_id, author_name, agent_slug, body, seq, created_at)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(id) DO UPDATE SET body=excluded.body, author_name=excluded.author_name, agent_slug=excluded.agent_slug",
            )?;
            for m in messages {
                stmt.execute(params![
                    m.id,
                    m.server_id,
                    m.channel_id,
                    m.author_name,
                    m.agent_slug,
                    m.body,
                    m.seq,
                    m.created_at
                ])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn list_messages(
        &self,
        channel_id: &str,
        limit: i64,
    ) -> Result<Vec<CachedMessage>, CacheError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, server_id, channel_id, author_name, agent_slug, body, seq, created_at
             FROM cached_messages
             WHERE channel_id = ?1
             ORDER BY seq ASC
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![channel_id, limit], |r| {
            Ok(CachedMessage {
                id: r.get(0)?,
                server_id: r.get(1)?,
                channel_id: r.get(2)?,
                author_name: r.get(3)?,
                agent_slug: r.get(4)?,
                body: r.get(5)?,
                seq: r.get(6)?,
                created_at: r.get(7)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn upsert_notes(&mut self, notes: &[CachedNote]) -> Result<(), CacheError> {
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO cached_notes(id, title, body, version, trashed, dirty_local, synced_at)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, datetime('now'))
                 ON CONFLICT(id) DO UPDATE SET
                   title = CASE WHEN cached_notes.dirty_local = 1 THEN cached_notes.title ELSE excluded.title END,
                   body = CASE WHEN cached_notes.dirty_local = 1 THEN cached_notes.body ELSE excluded.body END,
                   version = excluded.version,
                   trashed = excluded.trashed,
                   synced_at = datetime('now')",
            )?;
            for n in notes {
                stmt.execute(params![
                    n.id,
                    n.title,
                    n.body,
                    n.version,
                    i32::from(n.trashed),
                    i32::from(n.dirty_local)
                ])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn save_offline_note_edit(
        &mut self,
        id: &str,
        title: &str,
        body: &str,
    ) -> Result<(), CacheError> {
        self.conn.execute(
            "UPDATE cached_notes SET title = ?2, body = ?3, dirty_local = 1 WHERE id = ?1",
            params![id, title, body],
        )?;
        Ok(())
    }

    pub fn list_notes(&self) -> Result<Vec<CachedNote>, CacheError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, title, body, version, trashed, dirty_local FROM cached_notes WHERE trashed = 0 ORDER BY title ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(CachedNote {
                id: r.get(0)?,
                title: r.get(1)?,
                body: r.get(2)?,
                version: r.get(3)?,
                trashed: r.get::<_, i32>(4)? != 0,
                dirty_local: r.get::<_, i32>(5)? != 0,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn upsert_vault_entries(&mut self, entries: &[CachedVaultEntry]) -> Result<(), CacheError> {
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO cached_vault_entries(id, parent_id, name, kind, version, size_bytes, path, content, trashed, synced_at)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, datetime('now'))
                 ON CONFLICT(id) DO UPDATE SET
                   parent_id=excluded.parent_id,
                   name=excluded.name,
                   kind=excluded.kind,
                   version=excluded.version,
                   size_bytes=excluded.size_bytes,
                   path=excluded.path,
                   content=excluded.content,
                   trashed=excluded.trashed,
                   synced_at=datetime('now')",
            )?;
            for entry in entries {
                stmt.execute(params![
                    entry.id,
                    entry.parent_id,
                    entry.name,
                    entry.kind,
                    entry.version,
                    entry.size_bytes,
                    entry.path,
                    entry.content,
                    i32::from(entry.trashed)
                ])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn replace_vault_entries(
        &mut self,
        entries: &[CachedVaultEntry],
    ) -> Result<(), CacheError> {
        let tx = self.conn.transaction()?;
        tx.execute("DELETE FROM cached_vault_entries", [])?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO cached_vault_entries(id, parent_id, name, kind, version, size_bytes, path, content, trashed, synced_at)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, datetime('now'))",
            )?;
            for entry in entries {
                stmt.execute(params![
                    entry.id,
                    entry.parent_id,
                    entry.name,
                    entry.kind,
                    entry.version,
                    entry.size_bytes,
                    entry.path,
                    entry.content,
                    i32::from(entry.trashed)
                ])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn list_vault_entries(&self) -> Result<Vec<CachedVaultEntry>, CacheError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, parent_id, name, kind, version, size_bytes, path, content, trashed
             FROM cached_vault_entries WHERE trashed = 0 ORDER BY path ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(CachedVaultEntry {
                id: r.get(0)?,
                parent_id: r.get(1)?,
                name: r.get(2)?,
                kind: r.get(3)?,
                version: r.get(4)?,
                size_bytes: r.get(5)?,
                path: r.get(6)?,
                content: r.get(7)?,
                trashed: r.get::<_, i32>(8)? != 0,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn register_cached_file(&mut self, file: &CachedFile) -> Result<(), CacheError> {
        self.conn.execute(
            "INSERT INTO cached_files(id, server_id, channel_id, filename, local_path, size_bytes, synced_at)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6, datetime('now'))
             ON CONFLICT(id) DO UPDATE SET local_path=excluded.local_path, size_bytes=excluded.size_bytes, synced_at=datetime('now')",
            params![
                file.id,
                file.server_id,
                file.channel_id,
                file.filename,
                file.local_path,
                file.size_bytes
            ],
        )?;
        Ok(())
    }

    pub fn list_cached_files(&self) -> Result<Vec<CachedFile>, CacheError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, server_id, channel_id, filename, local_path, size_bytes FROM cached_files ORDER BY synced_at DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(CachedFile {
                id: r.get(0)?,
                server_id: r.get(1)?,
                channel_id: r.get(2)?,
                filename: r.get(3)?,
                local_path: r.get(4)?,
                size_bytes: r.get(5)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn enqueue_outbox(&mut self, kind: &str, payload_json: &str) -> Result<i64, CacheError> {
        self.conn.execute(
            "INSERT INTO offline_outbox(kind, payload_json) VALUES(?1, ?2)",
            params![kind, payload_json],
        )?;
        Ok(self.conn.last_insert_rowid())
    }

    pub fn list_outbox(&self) -> Result<Vec<OutboxItem>, CacheError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, kind, payload_json, created_at FROM offline_outbox ORDER BY id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(OutboxItem {
                id: r.get(0)?,
                kind: r.get(1)?,
                payload_json: r.get(2)?,
                created_at: r.get(3)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn remove_outbox(&mut self, id: i64) -> Result<(), CacheError> {
        self.conn
            .execute("DELETE FROM offline_outbox WHERE id = ?1", [id])?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offline_cache_persists_history_notes_files_and_dirty_edits() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("cache.sqlite3");
        {
            let mut store = CacheStore::open(&db).unwrap();
            store
                .upsert_servers(&[CachedServer {
                    id: "srv-1".into(),
                    name: "분산 노드".into(),
                    owner_id: "usr-1".into(),
                }])
                .unwrap();
            store
                .upsert_messages(&[CachedMessage {
                    id: "msg-1".into(),
                    server_id: "srv-1".into(),
                    channel_id: "ch-1".into(),
                    author_name: "개발자".into(),
                    agent_slug: Some("coder_bot".into()),
                    body: "오프라인에서도 이 과거 기록이 보여야 합니다.".into(),
                    seq: 1,
                    created_at: "2026-12-21T12:00:00Z".into(),
                }])
                .unwrap();
            store
                .upsert_notes(&[CachedNote {
                    id: "note-1".into(),
                    title: "아키텍처 노트".into(),
                    body: "원본 본문".into(),
                    version: 1,
                    trashed: false,
                    dirty_local: false,
                }])
                .unwrap();
            store
                .save_offline_note_edit("note-1", "아키텍처 노트", "오프라인에서 수정한 초안")
                .unwrap();
            // Subsequent remote refresh must NOT clobber dirty_local content
            store
                .upsert_notes(&[CachedNote {
                    id: "note-1".into(),
                    title: "아키텍처 노트".into(),
                    body: "원격 구버전".into(),
                    version: 2,
                    trashed: false,
                    dirty_local: false,
                }])
                .unwrap();
        }

        // Reopen offline
        let reopened = CacheStore::open(&db).unwrap();
        assert_eq!(reopened.list_servers().unwrap().len(), 1);
        let msgs = reopened.list_messages("ch-1", 50).unwrap();
        assert_eq!(msgs[0].body, "오프라인에서도 이 과거 기록이 보여야 합니다.");
        let notes = reopened.list_notes().unwrap();
        assert_eq!(notes[0].body, "오프라인에서 수정한 초안");
        assert!(notes[0].dirty_local);
    }

    #[test]
    fn vault_entries_roundtrip_nested_paths_and_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("cache.sqlite3");
        let mut store = CacheStore::open(&db).unwrap();
        store
            .upsert_vault_entries(&[
                CachedVaultEntry {
                    id: "folder-1".into(),
                    parent_id: None,
                    name: "Folder".into(),
                    kind: "folder".into(),
                    version: 1,
                    size_bytes: 0,
                    path: "Folder".into(),
                    content: None,
                    trashed: false,
                },
                CachedVaultEntry {
                    id: "file-1".into(),
                    parent_id: Some("folder-1".into()),
                    name: "raw.md".into(),
                    kind: "file".into(),
                    version: 3,
                    size_bytes: 4,
                    path: "Folder/raw.md".into(),
                    content: Some(vec![0xef, 0xbb, 0xbf, 0]),
                    trashed: false,
                },
            ])
            .unwrap();
        let entries = store.list_vault_entries().unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[1].path, "Folder/raw.md");
        assert_eq!(
            entries[1].content.as_deref(),
            Some(&[0xef, 0xbb, 0xbf, 0][..])
        );

        store
            .replace_vault_entries(&[CachedVaultEntry {
                id: "file-1".into(),
                parent_id: Some("folder-1".into()),
                name: "raw.md".into(),
                kind: "file".into(),
                version: 3,
                size_bytes: 4,
                path: "Folder/raw.md".into(),
                content: Some(vec![0xef, 0xbb, 0xbf, 0]),
                trashed: false,
            }])
            .unwrap();
        let remaining = store.list_vault_entries().unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, "file-1");
    }
}
