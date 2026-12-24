use crate::compression::{compress_chunk_data, decompress_chunk_data};
use crate::model::{
    CodecError, EdenChunk, EntryDoc, EntryType, LeafDoc, LiveSyncRecordKind, SystemKind,
};
use crate::path::{decode_doc_path, encode_doc_id, is_encrypted_id, is_system_doc_id};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use synalogue_vault_core::{VaultPath, content_limit, validate_content};

/// Default chunk size (50 KiB), matching LiveSync's practical chunking window.
pub const DEFAULT_CHUNK_SIZE_BYTES: usize = 50 * 1024;

#[derive(Debug, Clone)]
pub struct EncodeOptions {
    pub chunk_size: usize,
    pub compress: bool,
    pub inline_eden_max_bytes: usize,
    pub ctime: i64,
    pub mtime: i64,
    pub rev: Option<String>,
}

impl Default for EncodeOptions {
    fn default() -> Self {
        Self {
            chunk_size: DEFAULT_CHUNK_SIZE_BYTES,
            compress: false,
            inline_eden_max_bytes: 0,
            ctime: 0,
            mtime: 0,
            rev: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodedEntry {
    pub entry: EntryDoc,
    pub chunks: Vec<LeafDoc>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedEntry {
    pub path: VaultPath,
    pub entry_type: EntryType,
    pub bytes: Vec<u8>,
    pub ctime: i64,
    pub mtime: i64,
    pub recorded_size: u64,
}

fn is_plain_text_path(path: &VaultPath, bytes: &[u8]) -> bool {
    let lower = path.as_str().to_ascii_lowercase();
    let text_ext = lower.ends_with(".md")
        || lower.ends_with(".txt")
        || lower.ends_with(".canvas")
        || lower.ends_with(".json")
        || lower.ends_with(".yaml")
        || lower.ends_with(".yml")
        || lower.ends_with(".css")
        || lower.ends_with(".csv");
    text_ext && std::str::from_utf8(bytes).is_ok()
}

fn split_utf8_chunks(text: &str, max_bytes: usize) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let limit = max_bytes.max(1);
    let mut out = Vec::new();
    let mut start = 0usize;
    while start < text.len() {
        let mut end = (start + limit).min(text.len());
        while end > start && !text.is_char_boundary(end) {
            end -= 1;
        }
        if end == start {
            let ch = text[start..].chars().next().unwrap();
            end = start + ch.len_utf8();
        }
        out.push(&text[start..end]);
        start = end;
    }
    out
}

fn chunk_id_for_data(data: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(32);
    for b in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    format!("h:{hex}")
}

/// Encode raw vault file bytes into a LiveSync `EntryDoc` (`plain` or `newnote`)
/// and its deterministic `LeafDoc` (`h:<hash>`) chunks.
pub fn encode_entry(
    path: &VaultPath,
    bytes: &[u8],
    opts: &EncodeOptions,
) -> Result<EncodedEntry, CodecError> {
    validate_content(path.as_str(), bytes)?;

    let (entry_type, payload_string) = if is_plain_text_path(path, bytes) {
        let s = std::str::from_utf8(bytes).map_err(|_| CodecError::InvalidPlainUtf8 {
            doc_id: encode_doc_id(path),
        })?;
        (EntryType::Plain, s.to_string())
    } else {
        (EntryType::Newnote, BASE64.encode(bytes))
    };

    let raw_pieces = split_utf8_chunks(&payload_string, opts.chunk_size);
    let mut children = Vec::with_capacity(raw_pieces.len());
    let mut chunks = Vec::new();
    let mut eden = BTreeMap::new();

    for piece in raw_pieces {
        let stored_data = if opts.compress {
            compress_chunk_data(piece)?
        } else {
            piece.to_string()
        };
        let cid = chunk_id_for_data(&stored_data);
        children.push(cid.clone());
        if opts.inline_eden_max_bytes > 0 && stored_data.len() <= opts.inline_eden_max_bytes {
            eden.insert(
                cid,
                EdenChunk {
                    data: stored_data,
                    epoch: 1,
                },
            );
        } else {
            chunks.push(LeafDoc {
                id: cid,
                rev: None,
                doc_type: "leaf".to_string(),
                data: stored_data,
                e_: None,
            });
        }
    }

    let entry = EntryDoc {
        id: encode_doc_id(path),
        rev: opts.rev.clone(),
        entry_type,
        path: path.as_str().to_string(),
        children,
        ctime: opts.ctime,
        mtime: opts.mtime,
        size: bytes.len() as u64,
        eden,
        deleted: false,
    };

    Ok(EncodedEntry { entry, chunks })
}

/// Classify any CouchDB JSON document into an explicit `LiveSyncRecordKind`.
/// Never silently drops unknown, encrypted, legacy inline, or soft-deleted records.
pub fn classify_record(doc: &Value) -> LiveSyncRecordKind {
    let doc_id = doc
        .get("_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    if doc.get("_deleted").and_then(Value::as_bool) == Some(true) {
        return LiveSyncRecordKind::DeletedTombstone {
            doc_id,
            path: doc.get("path").and_then(Value::as_str).map(String::from),
            soft_deleted: false,
        };
    }

    if is_system_doc_id(&doc_id) {
        let kind = if doc_id.starts_with("_design/") {
            SystemKind::DesignDoc
        } else if doc_id == "obsydian_livesync_version" {
            SystemKind::VersionDoc
        } else if doc_id == "_milestone" {
            SystemKind::MilestoneDoc
        } else if doc_id.starts_with("ps:") || doc_id.starts_with("cc:") {
            SystemKind::PluginConfig
        } else if doc_id.starts_with("ix:") || doc_id.starts_with("h:++") {
            SystemKind::InternalIndex
        } else {
            SystemKind::Other(doc_id.clone())
        };
        return LiveSyncRecordKind::SystemMetadata { doc_id, kind };
    }

    let has_e_flag = doc.get("e_").and_then(Value::as_bool) == Some(true);
    let data_encrypted = doc
        .get("data")
        .and_then(Value::as_str)
        .is_some_and(|d| d.starts_with("%=") || d.starts_with("%~"));
    let path_encrypted = doc
        .get("path")
        .and_then(Value::as_str)
        .is_some_and(|p| p.starts_with("/%"));

    if is_encrypted_id(&doc_id) || has_e_flag || data_encrypted || path_encrypted {
        return LiveSyncRecordKind::Encrypted {
            doc_id,
            reason: "encrypted id, path, e_ flag, or ciphertext payload".to_string(),
        };
    }

    if doc.get("deleted").and_then(Value::as_bool) == Some(true) {
        return LiveSyncRecordKind::DeletedTombstone {
            doc_id,
            path: doc.get("path").and_then(Value::as_str).map(String::from),
            soft_deleted: true,
        };
    }

    let doc_type = doc.get("type").and_then(Value::as_str).unwrap_or_default();
    match doc_type {
        "leaf" => match serde_json::from_value::<LeafDoc>(doc.clone()) {
            Ok(leaf) => LiveSyncRecordKind::LeafChunk(leaf),
            Err(e) => LiveSyncRecordKind::Unsupported {
                doc_id,
                reason: format!("malformed leaf chunk: {e}"),
                raw: doc.clone(),
            },
        },
        "notes" => LiveSyncRecordKind::LegacyInline {
            doc_id,
            path: doc.get("path").and_then(Value::as_str).map(String::from),
        },
        "plain" | "newnote" => {
            if doc.get("children").is_none() && doc.get("data").is_some() {
                return LiveSyncRecordKind::LegacyInline {
                    doc_id,
                    path: doc.get("path").and_then(Value::as_str).map(String::from),
                };
            }
            let explicit_path = doc.get("path").and_then(Value::as_str);
            let parsed_path = match decode_doc_path(&doc_id, explicit_path) {
                Ok(p) => p,
                Err(CodecError::EncryptedUnsupported(reason)) => {
                    return LiveSyncRecordKind::Encrypted { doc_id, reason };
                }
                Err(e) => {
                    return LiveSyncRecordKind::Unsupported {
                        doc_id,
                        reason: e.to_string(),
                        raw: doc.clone(),
                    };
                }
            };
            let mut normalized = doc.clone();
            if let Some(obj) = normalized.as_object_mut() {
                obj.entry("path".to_string())
                    .or_insert_with(|| Value::String(parsed_path.as_str().to_string()));
            }
            match serde_json::from_value::<EntryDoc>(normalized) {
                Ok(entry) => match entry.entry_type {
                    EntryType::Plain => LiveSyncRecordKind::PlainEntry {
                        path: parsed_path,
                        doc: entry,
                    },
                    EntryType::Newnote => LiveSyncRecordKind::BinaryEntry {
                        path: parsed_path,
                        doc: entry,
                    },
                },
                Err(e) => LiveSyncRecordKind::Unsupported {
                    doc_id,
                    reason: format!("malformed {doc_type} entry: {e}"),
                    raw: doc.clone(),
                },
            }
        }
        other => LiveSyncRecordKind::Unsupported {
            doc_id,
            reason: format!("unsupported document type: '{other}'"),
            raw: doc.clone(),
        },
    }
}

/// Largest assembled (pre base64 decoding) payload `decode_entry` accepts for `path`.
pub fn encoded_content_limit(path: &str, entry_type: EntryType) -> usize {
    let logical_limit = content_limit(path);
    match entry_type {
        EntryType::Plain => logical_limit,
        EntryType::Newnote => ((logical_limit / 3) + 2) * 4,
    }
}

/// Reassemble a LiveSync entry (`plain` or `newnote`) from its `eden` inline map
/// and external `leaf` chunk resolver.
pub fn decode_entry<F>(entry: &EntryDoc, mut get_chunk: F) -> Result<DecodedEntry, CodecError>
where
    F: FnMut(&str) -> Option<LeafDoc>,
{
    if entry.deleted {
        return Err(CodecError::DeletedTombstone(entry.id.clone()));
    }

    let path = decode_doc_path(&entry.id, Some(&entry.path))?;
    let encoded_limit = encoded_content_limit(path.as_str(), entry.entry_type);

    // A parent may repeat one chunk ID any number of times: fetch each ID once and never
    // copy chunk data before the assembled size is known to fit.
    let mut leaves: HashMap<&str, String> = HashMap::new();
    let mut missing = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();

    for cid in &entry.children {
        if !seen.insert(cid) {
            continue;
        }
        if is_encrypted_id(cid) {
            return Err(CodecError::EncryptedUnsupported(format!(
                "encrypted child chunk {cid} referenced by {}",
                entry.id
            )));
        }
        if entry.eden.contains_key(cid) {
            continue;
        }
        match get_chunk(cid) {
            Some(leaf) => {
                if leaf.e_ == Some(true)
                    || leaf.data.starts_with("%=")
                    || leaf.data.starts_with("%~")
                {
                    return Err(CodecError::EncryptedUnsupported(format!(
                        "encrypted leaf chunk {cid}"
                    )));
                }
                if leaf.doc_type != "leaf" {
                    return Err(CodecError::UnsupportedFeature(format!(
                        "child {cid} has non-leaf type '{}'",
                        leaf.doc_type
                    )));
                }
                leaves.insert(cid, leaf.data);
            }
            None => missing.push(cid.clone()),
        }
    }

    if !missing.is_empty() {
        return Err(CodecError::MissingChunks(missing));
    }

    let mut assembled = String::new();
    // Where each decompressed chunk already sits in `assembled`.
    let mut placed: HashMap<&str, std::ops::Range<usize>> = HashMap::new();
    let too_large = CodecError::DecompressionLimitExceeded {
        limit: encoded_limit,
    };
    for cid in &entry.children {
        if let Some(range) = placed.get(cid.as_str()) {
            if assembled.len() + range.len() > encoded_limit {
                return Err(too_large);
            }
            assembled.extend_from_within(range.clone());
            continue;
        }
        let Some(raw_data) = entry
            .eden
            .get(cid)
            .map(|chunk| &chunk.data)
            .or_else(|| leaves.get(cid.as_str()))
        else {
            return Err(CodecError::MissingChunks(vec![cid.clone()]));
        };
        let remaining = encoded_limit.saturating_sub(assembled.len());
        let plain_piece = decompress_chunk_data(cid, raw_data, remaining)?;
        if assembled.len().saturating_add(plain_piece.len()) > encoded_limit {
            return Err(too_large);
        }
        let start = assembled.len();
        assembled.push_str(&plain_piece);
        placed.insert(cid, start..assembled.len());
    }

    let bytes = match entry.entry_type {
        EntryType::Plain => assembled.into_bytes(),
        EntryType::Newnote => {
            let clean: String = assembled
                .chars()
                .filter(|c| !c.is_ascii_whitespace())
                .collect();
            BASE64
                .decode(clean.as_bytes())
                .map_err(|e| CodecError::InvalidBinaryBase64 {
                    doc_id: entry.id.clone(),
                    reason: e.to_string(),
                })?
        }
    };

    validate_content(path.as_str(), &bytes)?;

    Ok(DecodedEntry {
        path,
        entry_type: entry.entry_type,
        bytes,
        ctime: entry.ctime,
        mtime: entry.mtime,
        recorded_size: entry.size,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(children: Vec<String>) -> EntryDoc {
        EntryDoc {
            id: "big.md".into(),
            rev: None,
            entry_type: EntryType::Plain,
            path: "big.md".into(),
            children,
            ctime: 0,
            mtime: 0,
            size: 0,
            eden: BTreeMap::new(),
            deleted: false,
        }
    }

    #[test]
    fn repeated_chunk_ids_are_resolved_once_and_bounded() {
        let data = "a".repeat(1024 * 1024);
        let id = chunk_id_for_data(&data);
        let mut lookups = 0;
        let out = decode_entry(&entry(vec![id.clone(); 1000]), |cid| {
            lookups += 1;
            Some(LeafDoc {
                id: cid.to_string(),
                rev: None,
                doc_type: "leaf".into(),
                data: data.clone(),
                e_: None,
            })
        });
        assert!(matches!(
            out,
            Err(CodecError::DecompressionLimitExceeded { .. })
        ));
        assert_eq!(lookups, 1, "each referenced chunk must be fetched once");
    }

    #[test]
    fn repeated_chunks_within_the_limit_still_assemble() {
        let id = chunk_id_for_data("ab\n");
        let out = decode_entry(&entry(vec![id; 3]), |cid| {
            Some(LeafDoc {
                id: cid.to_string(),
                rev: None,
                doc_type: "leaf".into(),
                data: "ab\n".into(),
                e_: None,
            })
        })
        .unwrap();
        assert_eq!(out.bytes, b"ab\nab\nab\n");
    }
}
