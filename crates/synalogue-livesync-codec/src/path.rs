use crate::model::CodecError;
use synalogue_vault_core::VaultPath;

/// Reserved prefixes used by Self-hosted LiveSync for non-user metadata / system docs.
pub fn is_system_doc_id(doc_id: &str) -> bool {
    doc_id.starts_with("_design/")
        || doc_id.starts_with("_local/")
        || doc_id == "obsydian_livesync_version"
        || doc_id == "_milestone"
        || doc_id.starts_with("h:++")
        || doc_id.starts_with("ps:")
        || doc_id.starts_with("ix:")
        || doc_id.starts_with("cc:")
        || doc_id.starts_with("s:")
        || doc_id.starts_with("vf:")
        || doc_id.starts_with("i:")
}

/// Returns true if a LiveSync document or chunk ID uses an encryption prefix.
pub fn is_encrypted_id(doc_id: &str) -> bool {
    doc_id.starts_with("h:%")
        || doc_id.starts_with("/%")
        || doc_id.starts_with("f:%")
        || doc_id.starts_with("h:=%")
}

/// Convert a validated `VaultPath` into its CouchDB `_id` following LiveSync
/// Unicode path identity rules:
/// - Exact Unicode code points (NFC/NFD) and casing are preserved (no normalization).
/// - Paths starting with `_` are escaped with a leading `/` (`_a.md` -> `/_a.md`)
///   so CouchDB does not interpret them as reserved `_` endpoints.
pub fn encode_doc_id(path: &VaultPath) -> String {
    let raw = path.as_str();
    if raw.starts_with('_') {
        format!("/{raw}")
    } else {
        raw.to_string()
    }
}

/// Recover the exact `VaultPath` from a LiveSync document's `_id` and optional `path` field.
/// Prefers the explicit `path` field when non-empty (exact Unicode & casing authority),
/// otherwise unescapes leading `/_` -> `_` from `_id`.
pub fn decode_doc_path(doc_id: &str, explicit_path: Option<&str>) -> Result<VaultPath, CodecError> {
    if is_encrypted_id(doc_id) {
        return Err(CodecError::EncryptedUnsupported(format!(
            "encrypted document id: {doc_id}"
        )));
    }
    let candidate = match explicit_path {
        Some(p) if !p.is_empty() => {
            if p.starts_with("/%") {
                return Err(CodecError::EncryptedUnsupported(format!(
                    "encrypted path field on {doc_id}"
                )));
            }
            p.to_string()
        }
        _ => {
            if let Some(rest) = doc_id.strip_prefix("/_") {
                format!("_{rest}")
            } else {
                doc_id.to_string()
            }
        }
    };
    Ok(VaultPath::parse(&candidate)?)
}
