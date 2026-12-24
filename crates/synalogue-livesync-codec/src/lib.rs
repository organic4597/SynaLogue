//! Self-hosted LiveSync wire-format codec for SynaLogue.
//!
//! Targets pinned plugin versions 1.0.42 (Commonlib 0.2.2), 1.0.56 (Commonlib 0.10.1),
//! and 1.0.57 (Commonlib 0.11.0).
//!
//! Protocol compatibility notes derived from upstream MIT-licensed documentation:
//! - obsidian-livesync (Copyright (c) 2021-2026 vorotamoroz, MIT License)
//! - livesync-commonlib (Copyright (c) 2023-2026 vorotamoroz, MIT License)

pub mod codec;
pub mod compression;
pub mod links;
pub mod merge;
pub mod model;
pub mod path;

pub use codec::{
    DEFAULT_CHUNK_SIZE_BYTES, DecodedEntry, EncodeOptions, EncodedEntry, classify_record,
    decode_entry, encode_entry, encoded_content_limit,
};
pub use compression::{compress_chunk_data, decompress_chunk_data};
pub use links::{
    LinkResolution, ParsedWikiLink, RewriteReport, parse_wiki_links, resolve_subpath_excerpt,
    resolve_wiki_target, rewrite_links_for_rename,
};
pub use merge::{MergeOutcome, merge_three_way};
pub use model::{
    CodecError, EdenChunk, EntryDoc, EntryType, LeafDoc, LiveSyncRecordKind, SystemKind,
};
pub use path::{decode_doc_path, encode_doc_id, is_encrypted_id, is_system_doc_id};
