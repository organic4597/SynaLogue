use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use thiserror::Error;

use crate::cache::CachedNote;
use synalogue_vault_core::VaultPath;

#[derive(Debug, Error)]
pub enum VaultSyncError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid vault entry path: {0}")]
    InvalidPath(String),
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
    ModifiedEntry {
        entry_id: String,
        base_version: i32,
        path: PathBuf,
        bytes: Vec<u8>,
    },
    CreatedEntry {
        path: PathBuf,
        bytes: Vec<u8>,
    },
    CreatedFolder {
        path: PathBuf,
    },
    DeletedEntry {
        entry_id: String,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultEntry {
    pub id: String,
    pub path: String,
    pub kind: String,
    pub version: i32,
    pub content: Option<Vec<u8>>,
}

fn resolve_entry_path(
    id: &str,
    by_id: &BTreeMap<String, &serde_json::Value>,
    cache: &mut BTreeMap<String, String>,
    visiting: &mut BTreeSet<String>,
) -> Result<String, VaultSyncError> {
    if let Some(path) = cache.get(id) {
        return Ok(path.clone());
    }
    if !visiting.insert(id.to_string()) {
        return Err(VaultSyncError::InvalidPath(format!(
            "entry parent cycle at {id}"
        )));
    }
    let meta = by_id
        .get(id)
        .ok_or_else(|| VaultSyncError::InvalidPath(format!("missing entry {id}")))?;
    let name = meta
        .get("name")
        .and_then(|value| value.as_str())
        .ok_or_else(|| VaultSyncError::InvalidPath(format!("missing name for {id}")))?;
    synalogue_vault_core::validate_name(name)
        .map_err(|error| VaultSyncError::InvalidPath(error.to_string()))?;
    let parent = meta.get("parent_id").and_then(|value| value.as_str());
    let path = if let Some(parent) = parent {
        let parent_meta = by_id.get(parent).ok_or_else(|| {
            VaultSyncError::InvalidPath(format!("missing parent {parent} for {id}"))
        })?;
        if parent_meta.get("kind").and_then(|value| value.as_str()) != Some("folder") {
            return Err(VaultSyncError::InvalidPath(format!(
                "parent {parent} is not a folder"
            )));
        }
        format!(
            "{}/{}",
            resolve_entry_path(parent, by_id, cache, visiting)?,
            name
        )
    } else {
        name.to_string()
    };
    VaultPath::parse(&path).map_err(|error| VaultSyncError::InvalidPath(error.to_string()))?;
    visiting.remove(id);
    cache.insert(id.to_string(), path.clone());
    Ok(path)
}

pub fn vault_entries_from_metadata(
    metadata: &[serde_json::Value],
    contents: &BTreeMap<String, Vec<u8>>,
) -> Result<Vec<VaultEntry>, VaultSyncError> {
    let by_id: BTreeMap<String, &serde_json::Value> = metadata
        .iter()
        .filter_map(|value| {
            value
                .get("id")
                .and_then(|id| id.as_str())
                .map(|id| (id.to_string(), value))
        })
        .collect();
    let mut cache = BTreeMap::new();
    let mut entries = Vec::with_capacity(metadata.len());
    for value in metadata {
        let id = value
            .get("id")
            .and_then(|id| id.as_str())
            .ok_or_else(|| VaultSyncError::InvalidPath("metadata id missing".into()))?;
        let kind = value
            .get("kind")
            .and_then(|kind| kind.as_str())
            .ok_or_else(|| VaultSyncError::InvalidPath(format!("kind missing for {id}")))?;
        if kind != "folder" && kind != "file" {
            return Err(VaultSyncError::InvalidPath(format!(
                "unknown kind {kind} for {id}"
            )));
        }
        let version = value
            .get("version")
            .and_then(|version| version.as_i64())
            .and_then(|version| i32::try_from(version).ok())
            .unwrap_or(1);
        let path = resolve_entry_path(id, &by_id, &mut cache, &mut BTreeSet::new())?;
        let content =
            if kind == "file" {
                Some(contents.get(id).cloned().ok_or_else(|| {
                    VaultSyncError::InvalidPath(format!("missing content for {id}"))
                })?)
            } else {
                None
            };
        entries.push(VaultEntry {
            id: id.to_string(),
            path,
            kind: kind.to_string(),
            version,
            content,
        });
    }
    Ok(entries)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct EntrySyncRecord {
    path: String,
    kind: String,
    version: i32,
    sha256: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct EntrySyncManifest {
    entries: BTreeMap<String, EntrySyncRecord>,
}

fn entry_manifest_path(vault_dir: &Path) -> PathBuf {
    vault_dir.join(".synalogue-entries.json")
}

fn load_entry_manifest(vault_dir: &Path) -> Result<EntrySyncManifest, VaultSyncError> {
    let path = entry_manifest_path(vault_dir);
    if !path.exists() {
        return Ok(EntrySyncManifest::default());
    }
    Ok(serde_json::from_str(&fs::read_to_string(path)?)?)
}

fn save_entry_manifest(
    vault_dir: &Path,
    manifest: &EntrySyncManifest,
) -> Result<(), VaultSyncError> {
    fs::write(
        entry_manifest_path(vault_dir),
        serde_json::to_string_pretty(manifest)?,
    )?;
    Ok(())
}

fn safe_entry_path(vault_dir: &Path, raw: &str) -> Result<PathBuf, VaultSyncError> {
    let parsed =
        VaultPath::parse(raw).map_err(|error| VaultSyncError::InvalidPath(error.to_string()))?;
    let mut path = vault_dir.to_path_buf();
    for component in Path::new(parsed.as_str()).components() {
        path.push(component.as_os_str());
        if let Ok(metadata) = fs::symlink_metadata(&path)
            && metadata.file_type().is_symlink()
        {
            return Err(VaultSyncError::InvalidPath(format!(
                "symlink is not allowed: {}",
                path.display()
            )));
        }
    }
    Ok(path)
}

fn conflict_path(path: &Path, version: i32) -> PathBuf {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy())
        .unwrap_or_default();
    path.with_file_name(format!("{name}.conflict-v{version}"))
}

fn relative_path(vault_dir: &Path, path: &Path) -> String {
    path.strip_prefix(vault_dir)
        .unwrap_or(path)
        .components()
        .map(|component| component.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

/// Pulls server-side vault entries into real nested folders and exact bytes.
/// Local edits are never overwritten: the remote version is kept as a conflict copy.
pub fn pull_entries_to_folder(
    vault_dir: &Path,
    entries: &[VaultEntry],
) -> Result<VaultSyncReport, VaultSyncError> {
    fs::create_dir_all(vault_dir)?;
    let mut manifest = load_entry_manifest(vault_dir)?;
    let mut report = VaultSyncReport::default();

    for entry in entries {
        if entry.kind != "folder" && entry.kind != "file" {
            return Err(VaultSyncError::InvalidPath(format!(
                "unknown entry kind: {}",
                entry.kind
            )));
        }
        let path = safe_entry_path(vault_dir, &entry.path)?;
        if entry.kind == "folder" {
            if path.exists() && !path.is_dir() {
                return Err(VaultSyncError::InvalidPath(format!(
                    "folder path is a file: {}",
                    path.display()
                )));
            }
            if path.exists() {
                report.unchanged += 1;
            } else {
                fs::create_dir_all(&path)?;
                report.written += 1;
            }
            manifest.entries.insert(
                entry.id.clone(),
                EntrySyncRecord {
                    path: entry.path.clone(),
                    kind: entry.kind.clone(),
                    version: entry.version,
                    sha256: String::new(),
                },
            );
            continue;
        }

        let bytes = entry.content.as_ref().ok_or_else(|| {
            VaultSyncError::InvalidPath(format!("missing file content: {}", entry.path))
        })?;
        let remote_hash = sha256_hex(bytes);
        let mut write_remote = true;
        if path.exists() {
            let local_hash = sha256_hex(&fs::read(&path)?);
            if local_hash == remote_hash {
                report.unchanged += 1;
                write_remote = false;
            } else if let Some(previous) = manifest.entries.get(&entry.id) {
                if previous.sha256 != local_hash {
                    let conflict = conflict_path(&path, entry.version);
                    fs::write(&conflict, bytes)?;
                    report.conflicts.push(conflict);
                    continue;
                }
            } else {
                let conflict = conflict_path(&path, entry.version);
                fs::write(&conflict, bytes)?;
                report.conflicts.push(conflict);
                continue;
            }
        }
        if write_remote {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::write(&path, bytes)?;
            report.written += 1;
        }
        manifest.entries.insert(
            entry.id.clone(),
            EntrySyncRecord {
                path: entry.path.clone(),
                kind: entry.kind.clone(),
                version: entry.version,
                sha256: remote_hash,
            },
        );
    }

    save_entry_manifest(vault_dir, &manifest)?;
    Ok(report)
}

fn walk_entry_paths(
    _vault_dir: &Path,
    dir: &Path,
    out: &mut Vec<(PathBuf, bool)>,
) -> Result<(), VaultSyncError> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_string();
        if matches!(
            name.as_str(),
            ".obsidian" | ".trash" | ".synalogue-entries.json" | ".synalogue-sync.json"
        ) || name.contains(".conflict-v")
        {
            continue;
        }
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            continue;
        }
        let path = entry.path();
        if file_type.is_dir() {
            out.push((path.clone(), true));
            walk_entry_paths(_vault_dir, &path, out)?;
        } else if file_type.is_file() {
            out.push((path, false));
        }
    }
    Ok(())
}

/// Recursively scans real folders/files, preserving bytes for binary attachments.
pub fn scan_local_entry_changes(vault_dir: &Path) -> Result<Vec<LocalVaultChange>, VaultSyncError> {
    if !vault_dir.exists() {
        return Ok(Vec::new());
    }
    let manifest = load_entry_manifest(vault_dir)?;
    let by_path: BTreeMap<&str, (&String, &EntrySyncRecord)> = manifest
        .entries
        .iter()
        .map(|(id, entry)| (entry.path.as_str(), (id, entry)))
        .collect();
    let mut paths = Vec::new();
    walk_entry_paths(vault_dir, vault_dir, &mut paths)?;

    let mut seen = BTreeSet::new();
    let mut changes = Vec::new();
    for (path, is_dir) in paths {
        let rel = relative_path(vault_dir, &path);
        if let Some((entry_id, record)) = by_path.get(rel.as_str()) {
            seen.insert(record.path.clone());
            if !is_dir && record.kind == "file" {
                let bytes = fs::read(&path)?;
                if sha256_hex(&bytes) != record.sha256 {
                    changes.push(LocalVaultChange::ModifiedEntry {
                        entry_id: (*entry_id).clone(),
                        base_version: record.version,
                        path,
                        bytes,
                    });
                }
            }
        } else if is_dir {
            changes.push(LocalVaultChange::CreatedFolder { path });
        } else {
            let bytes = fs::read(&path)?;
            changes.push(LocalVaultChange::CreatedEntry { path, bytes });
        }
    }

    for (id, record) in &manifest.entries {
        if !seen.contains(&record.path) {
            changes.push(LocalVaultChange::DeletedEntry {
                entry_id: id.clone(),
                path: PathBuf::from(&record.path),
            });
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

    #[test]
    fn entries_preserve_nested_paths_bytes_and_recursive_changes() {
        let dir = tempfile::tempdir().unwrap();
        let entries = vec![
            VaultEntry {
                id: "folder-1".into(),
                path: "Folder".into(),
                kind: "folder".into(),
                version: 1,
                content: None,
            },
            VaultEntry {
                id: "folder-2".into(),
                path: "Folder/Sub".into(),
                kind: "folder".into(),
                version: 1,
                content: None,
            },
            VaultEntry {
                id: "file-1".into(),
                path: "Folder/Sub/raw.md".into(),
                kind: "file".into(),
                version: 1,
                content: Some(vec![0xef, 0xbb, 0xbf, b'\r', b'\n', 0, 0xff]),
            },
        ];
        let report = pull_entries_to_folder(dir.path(), &entries).unwrap();
        assert_eq!(report.written, 3);
        let raw = dir.path().join("Folder/Sub/raw.md");
        assert_eq!(
            fs::read(&raw).unwrap(),
            vec![0xef, 0xbb, 0xbf, b'\r', b'\n', 0, 0xff]
        );

        fs::write(&raw, b"local edit").unwrap();
        fs::write(dir.path().join("Folder/new.txt"), b"new").unwrap();
        fs::create_dir(dir.path().join("Folder/NewFolder")).unwrap();
        let changes = scan_local_entry_changes(dir.path()).unwrap();
        assert!(changes.iter().any(|change| matches!(
            change,
            LocalVaultChange::ModifiedEntry { entry_id, bytes, .. }
                if entry_id == "file-1" && bytes == b"local edit"
        )));
        assert!(changes.iter().any(|change| matches!(
            change,
            LocalVaultChange::CreatedEntry { path, bytes }
                if path.ends_with("Folder/new.txt") && bytes == b"new"
        )));
        assert!(changes.iter().any(|change| matches!(
            change,
            LocalVaultChange::CreatedFolder { path }
                if path.ends_with("Folder/NewFolder")
        )));

        let remote = vec![VaultEntry {
            id: "file-1".into(),
            path: "Folder/Sub/raw.md".into(),
            kind: "file".into(),
            version: 2,
            content: Some(b"remote".to_vec()),
        }];
        let conflict = pull_entries_to_folder(dir.path(), &remote).unwrap();
        assert_eq!(conflict.conflicts.len(), 1);
        assert_eq!(fs::read(&raw).unwrap(), b"local edit");
        assert!(dir.path().join("Folder/Sub/raw.md.conflict-v2").exists());

        let escape = VaultEntry {
            id: "bad".into(),
            path: "../escape".into(),
            kind: "file".into(),
            version: 1,
            content: Some(b"x".to_vec()),
        };
        assert!(pull_entries_to_folder(dir.path(), &[escape]).is_err());
    }

    #[test]
    fn metadata_builds_nested_paths_and_rejects_cycles() {
        let metadata = vec![
            serde_json::json!({"id":"folder-1","parent_id":null,"name":"Folder","kind":"folder","version":1}),
            serde_json::json!({"id":"folder-2","parent_id":"folder-1","name":"Sub","kind":"folder","version":1}),
            serde_json::json!({"id":"file-1","parent_id":"folder-2","name":"raw.md","kind":"file","version":2}),
        ];
        let contents = BTreeMap::from([("file-1".to_string(), vec![0, 1, 2])]);
        let entries = vault_entries_from_metadata(&metadata, &contents).unwrap();
        assert_eq!(entries[2].path, "Folder/Sub/raw.md");
        assert_eq!(entries[2].content.as_deref(), Some(&[0, 1, 2][..]));

        let cyclic = vec![
            serde_json::json!({"id":"a","parent_id":"b","name":"a","kind":"folder","version":1}),
            serde_json::json!({"id":"b","parent_id":"a","name":"b","kind":"folder","version":1}),
        ];
        assert!(vault_entries_from_metadata(&cyclic, &BTreeMap::new()).is_err());
    }
}
