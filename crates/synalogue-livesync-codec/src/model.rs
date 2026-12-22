use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use synalogue_vault_core::{ContentError, PathError, VaultPath};
use thiserror::Error;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum CodecError {
    #[error("invalid vault path: {0}")]
    InvalidPath(#[from] PathError),
    #[error("content limit violation: {0}")]
    ContentLimit(#[from] ContentError),
    #[error("encrypted LiveSync document is not supported: {0}")]
    EncryptedUnsupported(String),
    #[error("legacy inline LiveSync format (type=notes) requires explicit review: {0}")]
    LegacyInlineFormat(String),
    #[error("document is marked deleted (tombstone): {0}")]
    DeletedTombstone(String),
    #[error("unsupported LiveSync record or feature: {0}")]
    UnsupportedFeature(String),
    #[error("missing referenced leaf chunks: {0:?}")]
    MissingChunks(Vec<String>),
    #[error("invalid chunk payload for {chunk_id}: {reason}")]
    InvalidChunkData { chunk_id: String, reason: String },
    #[error("decompression limit exceeded ({limit} bytes)")]
    DecompressionLimitExceeded { limit: usize },
    #[error("invalid base64 payload for binary entry {doc_id}: {reason}")]
    InvalidBinaryBase64 { doc_id: String, reason: String },
    #[error("invalid UTF-8 payload for plain entry {doc_id}")]
    InvalidPlainUtf8 { doc_id: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryType {
    Plain,
    Newnote,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EdenChunk {
    pub data: String,
    #[serde(default)]
    pub epoch: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EntryDoc {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(rename = "_rev", skip_serializing_if = "Option::is_none")]
    pub rev: Option<String>,
    #[serde(rename = "type")]
    pub entry_type: EntryType,
    pub path: String,
    #[serde(default)]
    pub children: Vec<String>,
    #[serde(default)]
    pub ctime: i64,
    #[serde(default)]
    pub mtime: i64,
    #[serde(default)]
    pub size: u64,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub eden: BTreeMap<String, EdenChunk>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub deleted: bool,
}

fn is_false(v: &bool) -> bool {
    !*v
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeafDoc {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(rename = "_rev", skip_serializing_if = "Option::is_none")]
    pub rev: Option<String>,
    #[serde(rename = "type")]
    pub doc_type: String,
    pub data: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub e_: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SystemKind {
    DesignDoc,
    VersionDoc,
    MilestoneDoc,
    PluginConfig,
    InternalIndex,
    Other(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LiveSyncRecordKind {
    PlainEntry {
        path: VaultPath,
        doc: EntryDoc,
    },
    BinaryEntry {
        path: VaultPath,
        doc: EntryDoc,
    },
    LeafChunk(LeafDoc),
    DeletedTombstone {
        doc_id: String,
        path: Option<String>,
        soft_deleted: bool,
    },
    LegacyInline {
        doc_id: String,
        path: Option<String>,
    },
    Encrypted {
        doc_id: String,
        reason: String,
    },
    SystemMetadata {
        doc_id: String,
        kind: SystemKind,
    },
    Unsupported {
        doc_id: String,
        reason: String,
        raw: Value,
    },
}
