use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use flate2::Compression;
use flate2::write::{DeflateEncoder, GzEncoder};
use serde_json::json;
use std::collections::HashMap;
use std::io::Write;
use synalogue_livesync_codec::{
    CodecError, EncodeOptions, EntryType, LeafDoc, LiveSyncRecordKind, MergeOutcome, SystemKind,
    classify_record, compress_chunk_data, decode_doc_path, decode_entry, decompress_chunk_data,
    encode_doc_id, encode_entry, merge_three_way,
};
use synalogue_vault_core::VaultPath;

#[test]
fn unicode_path_identity_preserves_korean_nfd_case_and_leading_underscore() {
    let nfd = VaultPath::parse("노트/한글_Draft.md").unwrap();
    let nfc = VaultPath::parse("노트/한글_Draft.md").unwrap();
    assert_ne!(encode_doc_id(&nfd), encode_doc_id(&nfc));
    assert_eq!(decode_doc_path(&encode_doc_id(&nfd), None).unwrap(), nfd);

    let under = VaultPath::parse("_templates/Daily Note.md").unwrap();
    let doc_id = encode_doc_id(&under);
    assert_eq!(doc_id, "/_templates/Daily Note.md");
    assert_eq!(decode_doc_path(&doc_id, None).unwrap(), under);
    assert_eq!(
        decode_doc_path("lowercase_id.md", Some("CaseSensitive/Doc.md")).unwrap(),
        VaultPath::parse("CaseSensitive/Doc.md").unwrap()
    );
}

#[test]
fn text_plain_roundtrip_preserves_bom_crlf_and_multi_chunk_utf8() {
    let path = VaultPath::parse("노트/BOM-CRLF.md").unwrap();
    let payload = "\u{feff}# 제목\r\n가나다라마바사😀\r\n줄 끝 공백  \r\n".repeat(40);
    let opts = EncodeOptions {
        chunk_size: 64,
        compress: false,
        inline_eden_max_bytes: 0,
        ctime: 1700000000,
        mtime: 1700000100,
        rev: None,
    };
    let encoded = encode_entry(&path, payload.as_bytes(), &opts).unwrap();
    assert_eq!(encoded.entry.entry_type, EntryType::Plain);
    assert!(encoded.chunks.len() > 10);

    let chunk_map: HashMap<String, LeafDoc> = encoded
        .chunks
        .into_iter()
        .map(|c| (c.id.clone(), c))
        .collect();
    let decoded = decode_entry(&encoded.entry, |cid| chunk_map.get(cid).cloned()).unwrap();
    assert_eq!(decoded.path, path);
    assert_eq!(decoded.bytes, payload.as_bytes());
}

#[test]
fn binary_newnote_roundtrip_and_eden_inline_chunks() {
    let path = VaultPath::parse("assets/logo.png").unwrap();
    let mut binary = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff];
    for i in 0..2048u32 {
        binary.push((i % 251) as u8);
    }

    let opts = EncodeOptions {
        chunk_size: 256,
        compress: true,
        inline_eden_max_bytes: 1024,
        ctime: 100,
        mtime: 200,
        rev: None,
    };
    let encoded = encode_entry(&path, &binary, &opts).unwrap();
    assert_eq!(encoded.entry.entry_type, EntryType::Newnote);
    assert!(!encoded.entry.eden.is_empty());

    let chunk_map: HashMap<String, LeafDoc> = encoded
        .chunks
        .into_iter()
        .map(|c| (c.id.clone(), c))
        .collect();
    let decoded = decode_entry(&encoded.entry, |cid| chunk_map.get(cid).cloned()).unwrap();
    assert_eq!(decoded.bytes, binary);
}

#[test]
fn compression_reads_zlib_gzip_and_raw_deflate_and_blocks_zip_bombs() {
    let text = "LiveSync compressed chunk payload 한글 테스트 ".repeat(100);

    let z = compress_chunk_data(&text).unwrap();
    assert!(z.starts_with('~'));
    assert_eq!(decompress_chunk_data("h:z", &z, 100_000).unwrap(), text);

    let mut gz = GzEncoder::new(Vec::new(), Compression::default());
    gz.write_all(text.as_bytes()).unwrap();
    let gz_str = format!("~{}", BASE64.encode(gz.finish().unwrap()));
    assert_eq!(
        decompress_chunk_data("h:g", &gz_str, 100_000).unwrap(),
        text
    );

    let mut raw = DeflateEncoder::new(Vec::new(), Compression::default());
    raw.write_all(text.as_bytes()).unwrap();
    let raw_str = format!("~{}", BASE64.encode(raw.finish().unwrap()));
    assert_eq!(
        decompress_chunk_data("h:r", &raw_str, 100_000).unwrap(),
        text
    );

    let err = decompress_chunk_data("h:bomb", &z, 64).unwrap_err();
    assert_eq!(err, CodecError::DecompressionLimitExceeded { limit: 64 });
}

#[test]
fn missing_chunks_and_unsupported_encrypted_legacy_tombstones_are_explicit() {
    let path = VaultPath::parse("notes/partial.md").unwrap();
    let encoded = encode_entry(
        &path,
        "abcdefghij".as_bytes(),
        &EncodeOptions {
            chunk_size: 4,
            ..Default::default()
        },
    )
    .unwrap();
    let err = decode_entry(&encoded.entry, |_| None).unwrap_err();
    match err {
        CodecError::MissingChunks(ids) => assert_eq!(ids.len(), encoded.entry.children.len()),
        other => panic!("expected MissingChunks, got {other:?}"),
    }

    assert!(matches!(
        classify_record(&json!({"_id": "h:%abc123", "type": "leaf", "data": "%=cipher"})),
        LiveSyncRecordKind::Encrypted { .. }
    ));
    assert!(matches!(
        classify_record(&json!({"_id": "/%encpath", "type": "plain", "e_": true, "children": []})),
        LiveSyncRecordKind::Encrypted { .. }
    ));
    assert!(matches!(
        classify_record(
            &json!({"_id": "old.md", "type": "notes", "path": "old.md", "data": "inline"})
        ),
        LiveSyncRecordKind::LegacyInline { .. }
    ));
    assert!(matches!(
        classify_record(
            &json!({"_id": "gone.md", "type": "plain", "path": "gone.md", "deleted": true, "children": []})
        ),
        LiveSyncRecordKind::DeletedTombstone {
            soft_deleted: true,
            ..
        }
    ));
    assert!(matches!(
        classify_record(&json!({"_id": "obsydian_livesync_version", "version": 13})),
        LiveSyncRecordKind::SystemMetadata {
            kind: SystemKind::VersionDoc,
            ..
        }
    ));
    assert!(matches!(
        classify_record(&json!({"_id": "_design/views"})),
        LiveSyncRecordKind::SystemMetadata {
            kind: SystemKind::DesignDoc,
            ..
        }
    ));
}

#[test]
fn three_way_merge_handles_fast_forward_non_overlapping_and_conflicts() {
    let base = b"line1\nline2\nline3\nline4\n";
    let local = b"line1-local\nline2\nline3\nline4\n";
    let remote = b"line1\nline2\nline3\nline4-remote\n";

    assert_eq!(
        merge_three_way(base, local, remote, true),
        MergeOutcome::Clean(b"line1-local\nline2\nline3\nline4-remote\n".to_vec())
    );

    let local_conflict = b"line1\nline2-A\nline3\nline4\n";
    let remote_conflict = b"line1\nline2-B\nline3\nline4\n";
    assert_eq!(
        merge_three_way(base, local_conflict, remote_conflict, true),
        MergeOutcome::Conflict {
            base: base.to_vec(),
            local: local_conflict.to_vec(),
            remote: remote_conflict.to_vec(),
        }
    );

    assert!(matches!(
        merge_three_way(base, local, remote, false),
        MergeOutcome::Conflict { .. }
    ));
}

#[test]
fn plain_markdown_starting_with_tilde_falls_back_losslessly() {
    let strike = "~~취소선~~ ~10분 소요";
    assert_eq!(
        decompress_chunk_data("h:strike", strike, 4096).unwrap(),
        strike
    );
    let ascii_tilde = "~not_deflate_payload";
    assert_eq!(
        decompress_chunk_data("h:tilde", ascii_tilde, 4096).unwrap(),
        ascii_tilde
    );
}
