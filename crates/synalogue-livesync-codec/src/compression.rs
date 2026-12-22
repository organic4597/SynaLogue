use crate::model::CodecError;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use flate2::Compression;
use flate2::read::{DeflateDecoder, GzDecoder, ZlibDecoder};
use flate2::write::ZlibEncoder;
use std::io::{Read, Write};

/// LiveSync marks compressed chunk payloads with a leading `~` followed by
/// base64-encoded compressed bytes (zlib, gzip, or raw deflate depending on
/// plugin version / fflate configuration).
pub const COMPRESSED_PREFIX: char = '~';

fn read_bounded<R: Read>(mut reader: R, max_bytes: usize) -> Result<Vec<u8>, CodecError> {
    let mut out = Vec::new();
    let mut limited = reader.by_ref().take((max_bytes as u64).saturating_add(1));
    limited
        .read_to_end(&mut out)
        .map_err(|e| CodecError::InvalidChunkData {
            chunk_id: String::new(),
            reason: format!("decompression stream error: {e}"),
        })?;
    if out.len() > max_bytes {
        return Err(CodecError::DecompressionLimitExceeded { limit: max_bytes });
    }
    Ok(out)
}

/// Decompress a LiveSync chunk `data` string if it carries the `~` compression prefix.
/// Compression is independent of encryption and MUST always be readable even when
/// compression writing is disabled.
pub fn decompress_chunk_data(
    chunk_id: &str,
    raw: &str,
    max_output_bytes: usize,
) -> Result<String, CodecError> {
    let Some(b64_payload) = raw.strip_prefix(COMPRESSED_PREFIX) else {
        if raw.len() > max_output_bytes {
            return Err(CodecError::DecompressionLimitExceeded {
                limit: max_output_bytes,
            });
        }
        return Ok(raw.to_string());
    };

    let Ok(compressed) = BASE64.decode(b64_payload.as_bytes()) else {
        // Plain Markdown text starting with literal `~` (e.g. `~~strikethrough~~` or `~10분`).
        if raw.len() > max_output_bytes {
            return Err(CodecError::DecompressionLimitExceeded {
                limit: max_output_bytes,
            });
        }
        return Ok(raw.to_string());
    };

    // Try gzip (magic 1f 8b), then zlib (commonly 78 01/9c/da), then raw deflate.
    let decompressed_res = if compressed.len() >= 2
        && compressed[0] == 0x1f
        && compressed[1] == 0x8b
    {
        read_bounded(GzDecoder::new(compressed.as_slice()), max_output_bytes)
    } else {
        match read_bounded(ZlibDecoder::new(compressed.as_slice()), max_output_bytes) {
            Ok(bytes) => Ok(bytes),
            Err(CodecError::DecompressionLimitExceeded { limit }) => {
                Err(CodecError::DecompressionLimitExceeded { limit })
            }
            Err(_) => read_bounded(DeflateDecoder::new(compressed.as_slice()), max_output_bytes),
        }
    };
    let decompressed = match decompressed_res {
        Ok(bytes) => bytes,
        Err(CodecError::DecompressionLimitExceeded { limit }) => {
            return Err(CodecError::DecompressionLimitExceeded { limit });
        }
        Err(_) => {
            // Literal `~` text that happened to be base64-shaped but is not a deflate stream.
            if raw.len() > max_output_bytes {
                return Err(CodecError::DecompressionLimitExceeded {
                    limit: max_output_bytes,
                });
            }
            return Ok(raw.to_string());
        }
    };

    String::from_utf8(decompressed).map_err(|e| CodecError::InvalidChunkData {
        chunk_id: chunk_id.to_string(),
        reason: format!("decompressed chunk is not UTF-8: {e}"),
    })
}

/// Compress a chunk string into LiveSync `~<base64(zlib)>` representation.
pub fn compress_chunk_data(plain: &str) -> Result<String, CodecError> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(plain.as_bytes())
        .map_err(|e| CodecError::InvalidChunkData {
            chunk_id: String::new(),
            reason: format!("compression write failed: {e}"),
        })?;
    let compressed = encoder.finish().map_err(|e| CodecError::InvalidChunkData {
        chunk_id: String::new(),
        reason: format!("compression finish failed: {e}"),
    })?;
    Ok(format!("{COMPRESSED_PREFIX}{}", BASE64.encode(compressed)))
}
