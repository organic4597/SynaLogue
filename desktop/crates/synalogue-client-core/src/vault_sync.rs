use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use thiserror::Error;

use crate::cache::CachedNote;

#[derive(Debug, Error)]
pub enum VaultSyncError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SyncEntry {
    note_id: String,
    filename: String,
    version: i32,
    sha256: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct SyncManifest {
    entries: BTreeMap<String, SyncEntry>,
}

#[derive(Debug, Clone, Default)]
pub struct VaultSyncReport {
    pub written: usize,
    pub unchanged: usize,
    pub conflicts: Vec<PathBuf>,
}

#[derive(Debug, Clone)]
pub enum LocalVaultChange {
    Modified {
        note_id: String,
        base_version: i32,
        title: String,
        body: String,
        path: PathBuf,
    },
    Created {
        title: String,
        body: String,
        path: PathBuf,
    },
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn sanitize_filename(title: &str, note_id: &str) -> String {
    let cleaned: String = title
        .trim()
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .take(64)
        .collect();
    let stem = if cleaned.trim().is_empty() {
        "untitled"
    } else {
        cleaned.trim()
    };
    let short_id: String = note_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(8)
        .collect();
    format!("{stem}__{short_id}.md")
}

fn manifest_path(vault_dir: &Path) -> PathBuf {
    vault_dir.join(".synalogue-sync.json")
}

fn load_manifest(vault_dir: &Path) -> Result<SyncManifest, VaultSyncError> {
    let p = manifest_path(vault_dir);
    if !p.exists() {
        return Ok(SyncManifest::default());
    }
    Ok(serde_json::from_str(&fs::read_to_string(p)?)?)
}

fn save_manifest(vault_dir: &Path, m: &SyncManifest) -> Result<(), VaultSyncError> {
    fs::write(manifest_path(vault_dir), serde_json::to_string_pretty(m)?)?;
    Ok(())
}

/// Pulls synced notes into a local Obsidian-compatible `.md` folder.
/// Preserves uncommitted local edits by writing a `.conflict.md` copy instead of overwriting!
pub fn pull_notes_to_folder(
    vault_dir: &Path,
    notes: &[CachedNote],
) -> Result<VaultSyncReport, VaultSyncError> {
    fs::create_dir_all(vault_dir)?;
    let mut manifest = load_manifest(vault_dir)?;
    let mut report = VaultSyncReport::default();

    for note in notes.iter().filter(|n| !n.trashed) {
        let filename = manifest
            .entries
            .get(&note.id)
            .map(|e| e.filename.clone())
            .unwrap_or_else(|| sanitize_filename(&note.title, &note.id));
        let path = vault_dir.join(&filename);
        let remote_hash = sha256_hex(note.body.as_bytes());

        if path.exists() {
            let local_bytes = fs::read(&path)?;
            let local_hash = sha256_hex(&local_bytes);
            if local_hash == remote_hash {
                manifest.entries.insert(
                    note.id.clone(),
                    SyncEntry {
                        note_id: note.id.clone(),
                        filename,
                        version: note.version,
                        sha256: remote_hash,
                    },
                );
                report.unchanged += 1;
                continue;
            }
            if let Some(prev) = manifest.entries.get(&note.id)
                && prev.sha256 != local_hash
            {
                // Local file was modified offline AND remote differs -> preserve both!
                let conflict_name = format!(
                    "{}.conflict-v{}.md",
                    filename.trim_end_matches(".md"),
                    note.version
                );
                let conflict_path = vault_dir.join(conflict_name);
                fs::write(&conflict_path, &note.body)?;
                report.conflicts.push(conflict_path);
                continue;
            }
        }

        fs::write(&path, &note.body)?;
        manifest.entries.insert(
            note.id.clone(),
            SyncEntry {
                note_id: note.id.clone(),
                filename,
                version: note.version,
                sha256: remote_hash,
            },
        );
        report.written += 1;
    }

    save_manifest(vault_dir, &manifest)?;
    Ok(report)
}

/// Scans a local `.md` folder for locally modified or newly created Markdown files ready to push.
pub fn scan_local_changes(vault_dir: &Path) -> Result<Vec<LocalVaultChange>, VaultSyncError> {
    if !vault_dir.exists() {
        return Ok(Vec::new());
    }
    let manifest = load_manifest(vault_dir)?;
    let by_filename: BTreeMap<&str, &SyncEntry> = manifest
        .entries
        .values()
        .map(|e| (e.filename.as_str(), e))
        .collect();

    let mut changes = Vec::new();
    for entry in fs::read_dir(vault_dir)? {
        let entry = entry?;
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(fname) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !fname.ends_with(".md") || fname.contains(".conflict-v") {
            continue;
        }
        let body = fs::read_to_string(&path)?;
        let hash = sha256_hex(body.as_bytes());
        if let Some(tracked) = by_filename.get(fname) {
            if tracked.sha256 != hash {
                let title = fname
                    .split("__")
                    .next()
                    .unwrap_or(fname.trim_end_matches(".md"))
                    .to_string();
                changes.push(LocalVaultChange::Modified {
                    note_id: tracked.note_id.clone(),
                    base_version: tracked.version,
                    title,
                    body,
                    path,
                });
            }
        } else {
            let title = fname.trim_end_matches(".md").to_string();
            changes.push(LocalVaultChange::Created { title, body, path });
        }
    }
    Ok(changes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pull_edit_detect_and_preserve_conflict() {
        let dir = tempfile::tempdir().unwrap();
        let note_v1 = CachedNote {
            id: "0194abcd-0000-7000-8000-000000000001".into(),
            title: "설계 문서".into(),
            body: "# 초기 내용".into(),
            version: 1,
            trashed: false,
            dirty_local: false,
        };
        let r1 = pull_notes_to_folder(dir.path(), &[note_v1.clone()]).unwrap();
        assert_eq!(r1.written, 1);

        // User edits local .md offline
        let local_file = dir.path().join("설계 문서__0194abcd.md");
        fs::write(&local_file, "# 오프라인 로컬 수정").unwrap();

        // User also creates a brand new local .md offline
        fs::write(dir.path().join("새아이디어.md"), "로컬 신규 메모").unwrap();

        let changes = scan_local_changes(dir.path()).unwrap();
        assert_eq!(changes.len(), 2);

        // Remote advances to v2 -> must NOT overwrite local edit, creates conflict file instead
        let note_v2 = CachedNote {
            version: 2,
            body: "# 원격 서버 변경".into(),
            ..note_v1
        };
        let r2 = pull_notes_to_folder(dir.path(), &[note_v2]).unwrap();
        assert_eq!(r2.conflicts.len(), 1);
        assert_eq!(
            fs::read_to_string(&local_file).unwrap(),
            "# 오프라인 로컬 수정"
        );
    }
}
