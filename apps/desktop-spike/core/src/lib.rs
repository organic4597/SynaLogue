//! Local store and fake API for the throwaway desktop spike. No network, synthetic data only.
mod api;
mod conflict;
mod files;
mod seed;

use std::{fs, path::Path, path::PathBuf, sync::Mutex, sync::MutexGuard, time::Duration};

pub use api::Response;
pub use conflict::{Choice, Conflict, Recovery};
pub use files::Stored;
use rusqlite::{Connection, Transaction, TransactionBehavior};

#[derive(Debug)]
pub struct Error {
    pub status: u16,
    pub message: String,
}

impl Error {
    fn new(status: u16, message: &str) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Error {}

impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        eprintln!("database: {e}");
        Self::new(500, "처리하지 못했습니다.")
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        eprintln!("io: {}", e.kind());
        Self::new(500, "파일을 처리하지 못했습니다.")
    }
}

pub type Result<T> = std::result::Result<T, Error>;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notes(
  id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
  trashed INTEGER NOT NULL DEFAULT 0, approval_required INTEGER NOT NULL DEFAULT 0, vault_path TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS versions(
  note_id TEXT NOT NULL, version INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY(note_id, version));
CREATE TABLE IF NOT EXISTS drafts(target TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS attachments(
  id TEXT PRIMARY KEY, note_id TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL,
  data BLOB NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS conflicts(note_id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS recovery(
  id TEXT PRIMARY KEY, note_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages(
  id TEXT PRIMARY KEY, body TEXT NOT NULL, reply_to TEXT, client_id TEXT UNIQUE, seq INTEGER NOT NULL,
  created_at TEXT NOT NULL);
";

pub(crate) const NOW: &str = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

pub(crate) fn new_id() -> String {
    uuid::Uuid::now_v7().to_string()
}

pub struct Core {
    db: Mutex<Connection>,
    db_path: PathBuf,
    files: PathBuf,
    tmp: PathBuf,
}

impl Core {
    pub fn open(data_dir: &Path) -> Result<Self> {
        let files = data_dir.join("files");
        let tmp = data_dir.join("tmp");
        fs::create_dir_all(&files)?;
        // Leftovers of uploads interrupted by a kill.
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp)?;
        let db_path = data_dir.join("spike.sqlite3");
        let db = Connection::open(&db_path)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.pragma_update(None, "synchronous", "FULL")?;
        db.execute_batch(SCHEMA)?;
        let core = Self {
            db: Mutex::new(db),
            db_path,
            files,
            tmp,
        };
        core.write(seed::seed)?;
        Ok(core)
    }

    fn conn(&self) -> MutexGuard<'_, Connection> {
        // A panic rolls its transaction back, so the connection stays usable.
        self.db.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// One transaction: committed on Ok, rolled back on Err.
    fn write<T>(&self, f: impl FnOnce(&Transaction) -> Result<T>) -> Result<T> {
        let mut db = self.conn();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let out = f(&tx)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    pub fn note_count(&self) -> Result<i64> {
        Ok(self
            .conn()
            .query_row("SELECT count(*) FROM notes", [], |r| r.get(0))?)
    }
}
