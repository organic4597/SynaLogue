//! Hardened profile avatar upload, metadata sanitization, and authenticated serving.
//!
//! Security guarantees:
//! - Strict magic-byte allowlist: PNG, JPEG, WebP only (SVG/HTML/GIF/EXE rejected).
//! - Hard 2 MiB size ceiling and 4096x4096 / 16 MP decompression-bomb cap.
//! - Structural re-serialization strips EXIF/GPS/XMP/tEXt/COM metadata and any trailing
//!   polyglot bytes after the image terminator.
//! - Stored in PostgreSQL (`app.user_avatars`) under RLS — zero filesystem traversal risk.
//! - Served with `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`,
//!   `Cross-Origin-Resource-Policy: same-origin`, and authenticated access only.

use axum::Json;
use axum::extract::{Multipart, Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, missing};

const MAX_AVATAR_BYTES: usize = 2 * 1024 * 1024;
const MAX_DIMENSION: u32 = 4096;
const MAX_PIXELS: u64 = 16_777_216;

struct SanitizedAvatar {
    mime_type: &'static str,
    bytes: Vec<u8>,
}

fn payload_too_large(msg: &'static str) -> Error {
    Error(StatusCode::PAYLOAD_TOO_LARGE, msg)
}

fn check_dimensions(w: u32, h: u32) -> Result<(), Error> {
    if w == 0 || h == 0 || w > MAX_DIMENSION || h > MAX_DIMENSION {
        return Err(bad("이미지 해상도는 1×1 ~ 4096×4096 픽셀 범위여야 합니다."));
    }
    if (w as u64).saturating_mul(h as u64) > MAX_PIXELS {
        return Err(bad("이미지 총 픽셀 수가 허용 한도(16MP)를 초과했습니다."));
    }
    Ok(())
}

fn crc32_ieee(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

fn sanitize_png(raw: &[u8]) -> Result<SanitizedAvatar, Error> {
    const SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
    if raw.len() < 33 || &raw[..8] != SIG {
        return Err(bad("올바른 PNG 이미지 파일이 아닙니다."));
    }
    let mut pos = 8usize;
    let mut out = Vec::with_capacity(raw.len());
    out.extend_from_slice(SIG);
    let mut saw_ihdr = false;
    let mut saw_idat = false;
    let mut saw_iend = false;

    while pos + 12 <= raw.len() {
        let len = u32::from_be_bytes([raw[pos], raw[pos + 1], raw[pos + 2], raw[pos + 3]]) as usize;
        let ctype = &raw[pos + 4..pos + 8];
        let data_start = pos + 8;
        let data_end = data_start
            .checked_add(len)
            .ok_or_else(|| bad("손상된 PNG 청크 구조입니다."))?;
        let crc_end = data_end
            .checked_add(4)
            .ok_or_else(|| bad("손상된 PNG 청크 구조입니다."))?;
        if crc_end > raw.len() {
            return Err(bad("PNG 이미지 데이터가 잘렸거나 손상되었습니다."));
        }
        let stored_crc = u32::from_be_bytes([
            raw[data_end],
            raw[data_end + 1],
            raw[data_end + 2],
            raw[data_end + 3],
        ]);
        let computed_crc = crc32_ieee(&raw[pos + 4..data_end]);
        if stored_crc != computed_crc {
            return Err(bad("PNG 무결성(CRC) 검증에 실패했습니다."));
        }

        if !saw_ihdr {
            if ctype != b"IHDR" || len != 13 {
                return Err(bad("PNG IHDR 헤더가 올바르지 않습니다."));
            }
            let w = u32::from_be_bytes([
                raw[data_start],
                raw[data_start + 1],
                raw[data_start + 2],
                raw[data_start + 3],
            ]);
            let h = u32::from_be_bytes([
                raw[data_start + 4],
                raw[data_start + 5],
                raw[data_start + 6],
                raw[data_start + 7],
            ]);
            check_dimensions(w, h)?;
            saw_ihdr = true;
        }

        let keep = matches!(
            ctype,
            b"IHDR" | b"PLTE" | b"IDAT" | b"IEND" | b"tRNS" | b"gAMA" | b"sRGB" | b"cHRM"
        );
        if ctype == b"IDAT" {
            saw_idat = true;
        }
        if keep {
            out.extend_from_slice(&raw[pos..crc_end]);
        }
        pos = crc_end;
        if ctype == b"IEND" {
            saw_iend = true;
            break; // Drop any trailing polyglot bytes after IEND
        }
    }

    if !saw_ihdr || !saw_idat || !saw_iend {
        return Err(bad("필수 PNG 이미지 데이터가 누락되었습니다."));
    }
    Ok(SanitizedAvatar {
        mime_type: "image/png",
        bytes: out,
    })
}

fn sanitize_jpeg(raw: &[u8]) -> Result<SanitizedAvatar, Error> {
    if raw.len() < 16 || raw[0] != 0xFF || raw[1] != 0xD8 {
        return Err(bad("올바른 JPEG 이미지 파일이 아닙니다."));
    }
    let mut out = Vec::with_capacity(raw.len());
    out.extend_from_slice(&[0xFF, 0xD8]);
    let mut pos = 2usize;
    let mut saw_sof = false;
    let mut saw_sos = false;

    while pos + 1 < raw.len() {
        if raw[pos] != 0xFF {
            return Err(bad("손상된 JPEG 세그먼트 구조입니다."));
        }
        while pos < raw.len() && raw[pos] == 0xFF {
            pos += 1;
        }
        if pos >= raw.len() {
            break;
        }
        let marker = raw[pos];
        pos += 1;

        if marker == 0xD9 {
            out.extend_from_slice(&[0xFF, 0xD9]);
            break;
        }
        // Standalone restart / TEM markers have no length payload
        if (0xD0..=0xD7).contains(&marker) || marker == 0x01 {
            out.extend_from_slice(&[0xFF, marker]);
            continue;
        }
        if pos + 2 > raw.len() {
            return Err(bad("JPEG 세그먼트 길이가 손상되었습니다."));
        }
        let seg_len = u16::from_be_bytes([raw[pos], raw[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > raw.len() {
            return Err(bad("JPEG 세그먼트가 파일 범위를 벗어났습니다."));
        }
        let seg_end = pos + seg_len;

        // Parse dimensions on Start-Of-Frame markers (SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15)
        let is_sof = matches!(
            marker,
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
        );
        if is_sof {
            if seg_len < 7 {
                return Err(bad("JPEG 프레임 헤더가 손상되었습니다."));
            }
            let h = u16::from_be_bytes([raw[pos + 3], raw[pos + 4]]) as u32;
            let w = u16::from_be_bytes([raw[pos + 5], raw[pos + 6]]) as u32;
            check_dimensions(w, h)?;
            saw_sof = true;
        }

        // Strip EXIF/XMP/IPTC/ICC APP1..APP15 (0xE1..=0xEF) and COM (0xFE) metadata
        let strip_meta = (0xE1..=0xEF).contains(&marker) || marker == 0xFE;

        if marker == 0xDA {
            // Start of Scan: copy header + entropy-coded bitstream until EOI (FF D9), dropping trailing bytes
            out.extend_from_slice(&[0xFF, marker]);
            out.extend_from_slice(&raw[pos..seg_end]);
            let scan_start = seg_end;
            let mut scan_pos = scan_start;
            let mut eoi_end: Option<usize> = None;
            while scan_pos + 1 < raw.len() {
                if raw[scan_pos] == 0xFF {
                    let next = raw[scan_pos + 1];
                    if next == 0x00 || (0xD0..=0xD7).contains(&next) {
                        scan_pos += 2;
                        continue;
                    }
                    if next == 0xFF {
                        scan_pos += 1;
                        continue;
                    }
                    if next == 0xD9 {
                        eoi_end = Some(scan_pos + 2);
                        break;
                    }
                    // Subsequent scan / marker inside progressive JPEG
                    scan_pos += 2;
                    continue;
                }
                scan_pos += 1;
            }
            let end_idx = eoi_end.ok_or_else(|| bad("JPEG 종료 마커(EOI)를 찾을 수 없습니다."))?;
            out.extend_from_slice(&raw[scan_start..end_idx]);
            saw_sos = true;
            break;
        }

        if !strip_meta {
            out.extend_from_slice(&[0xFF, marker]);
            out.extend_from_slice(&raw[pos..seg_end]);
        }
        pos = seg_end;
    }

    if !saw_sof || !saw_sos {
        return Err(bad("유효한 JPEG 이미지 데이터가 아닙니다."));
    }
    Ok(SanitizedAvatar {
        mime_type: "image/jpeg",
        bytes: out,
    })
}

fn sanitize_webp(raw: &[u8]) -> Result<SanitizedAvatar, Error> {
    if raw.len() < 24 || &raw[..4] != b"RIFF" || &raw[8..12] != b"WEBP" {
        return Err(bad("올바른 WebP 이미지 파일이 아닙니다."));
    }
    let riff_size = u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]) as usize;
    let expected_end = riff_size
        .checked_add(8)
        .ok_or_else(|| bad("WebP RIFF 크기가 손상되었습니다."))?;
    if expected_end > raw.len() || expected_end < 20 {
        return Err(bad("WebP 이미지 데이터가 잘렸거나 손상되었습니다."));
    }
    let bound = expected_end;

    let mut pos = 12usize;
    let mut chunks: Vec<(&[u8], Vec<u8>)> = Vec::new();
    let mut saw_dims = false;

    while pos + 8 <= bound {
        let tag = &raw[pos..pos + 4];
        let clen =
            u32::from_le_bytes([raw[pos + 4], raw[pos + 5], raw[pos + 6], raw[pos + 7]]) as usize;
        let data_start = pos + 8;
        let data_end = data_start
            .checked_add(clen)
            .ok_or_else(|| bad("WebP 청크 길이가 손상되었습니다."))?;
        if data_end > bound {
            return Err(bad("WebP 청크가 파일 범위를 벗어났습니다."));
        }
        let payload = &raw[data_start..data_end];
        let padded_next = data_end + (clen & 1);
        pos = padded_next.min(bound);

        // Strip EXIF and XMP metadata chunks
        if tag == b"EXIF" || tag == b"XMP " {
            continue;
        }

        if tag == b"VP8X" && payload.len() >= 10 {
            let mut flags = payload[0];
            // Clear EXIF (bit 3 = 0x08) and XMP (bit 2 = 0x04) flags
            flags &= !(0x08 | 0x04);
            let w =
                1 + (payload[4] as u32 | ((payload[5] as u32) << 8) | ((payload[6] as u32) << 16));
            let h =
                1 + (payload[7] as u32 | ((payload[8] as u32) << 8) | ((payload[9] as u32) << 16));
            check_dimensions(w, h)?;
            saw_dims = true;
            let mut clean_vp8x = payload.to_vec();
            clean_vp8x[0] = flags;
            chunks.push((tag, clean_vp8x));
            continue;
        }

        if tag == b"VP8 " && payload.len() >= 10 {
            // Lossy VP8 bitstream keyframe signature 0x9d 0x01 0x2a
            if payload[3] == 0x9d && payload[4] == 0x01 && payload[5] == 0x2a {
                let w = (u16::from_le_bytes([payload[6], payload[7]]) & 0x3FFF) as u32;
                let h = (u16::from_le_bytes([payload[8], payload[9]]) & 0x3FFF) as u32;
                check_dimensions(w, h)?;
                saw_dims = true;
            }
        } else if tag == b"VP8L" && payload.len() >= 5 && payload[0] == 0x2F {
            let bits = u32::from_le_bytes([payload[1], payload[2], payload[3], payload[4]]);
            let w = 1 + (bits & 0x3FFF);
            let h = 1 + ((bits >> 14) & 0x3FFF);
            check_dimensions(w, h)?;
            saw_dims = true;
        }

        if matches!(
            tag,
            b"VP8 " | b"VP8L" | b"ALPH" | b"ICCP" | b"ANIM" | b"ANMF"
        ) {
            chunks.push((tag, payload.to_vec()));
        }
    }

    if !saw_dims || chunks.is_empty() {
        return Err(bad("유효한 WebP 이미지 데이터가 아닙니다."));
    }

    let mut body = Vec::with_capacity(bound);
    body.extend_from_slice(b"WEBP");
    for (tag, payload) in chunks {
        body.extend_from_slice(tag);
        body.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        body.extend_from_slice(&payload);
        if payload.len() % 2 == 1 {
            body.push(0);
        }
    }

    let mut out = Vec::with_capacity(body.len() + 8);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(&body);

    Ok(SanitizedAvatar {
        mime_type: "image/webp",
        bytes: out,
    })
}

fn sanitize_avatar_bytes(raw: &[u8]) -> Result<SanitizedAvatar, Error> {
    if raw.len() < 16 {
        return Err(bad("유효한 이미지 파일이 아닙니다."));
    }
    if raw.len() > MAX_AVATAR_BYTES {
        return Err(payload_too_large(
            "프로필 이미지는 최대 2MB까지 등록할 수 있습니다.",
        ));
    }
    if raw.starts_with(b"\x89PNG\r\n\x1a\n") {
        sanitize_png(raw)
    } else if raw[0] == 0xFF && raw[1] == 0xD8 {
        sanitize_jpeg(raw)
    } else if raw.len() >= 12 && &raw[..4] == b"RIFF" && &raw[8..12] == b"WEBP" {
        sanitize_webp(raw)
    } else {
        Err(bad(
            "보안상 PNG, JPEG, WebP 이미지 파일만 프로필 이미지로 등록할 수 있습니다.",
        ))
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut s = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

pub(super) async fn upload_avatar(
    State(a): State<App>,
    h: HeaderMap,
    mut multipart: Multipart,
) -> Result<Json<Value>, Error> {
    if h.get("x-synalogue").and_then(|v| v.to_str().ok()) != Some("1") {
        return Err(bad("필수 보안 헤더가 누락되었습니다."));
    }
    let (mut tx, uid) = auth(&a, &h).await?;

    let mut raw_bytes: Option<Vec<u8>> = None;
    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|_| bad("이미지 업로드 데이터를 읽지 못했습니다."))?
    {
        if field.name() != Some("file") {
            continue;
        }
        let mut buf = Vec::new();
        while let Some(chunk) = field
            .chunk()
            .await
            .map_err(|_| bad("이미지 스트림을 읽지 못했습니다."))?
        {
            if buf.len().saturating_add(chunk.len()) > MAX_AVATAR_BYTES {
                return Err(payload_too_large(
                    "프로필 이미지는 최대 2MB까지 등록할 수 있습니다.",
                ));
            }
            buf.extend_from_slice(&chunk);
        }
        raw_bytes = Some(buf);
        break;
    }

    let raw = raw_bytes.ok_or_else(|| bad("업로드할 이미지 파일(file)을 선택해 주세요."))?;
    let clean = sanitize_avatar_bytes(&raw)?;
    let hash = sha256_hex(&clean.bytes);
    let size_i32 = i32::try_from(clean.bytes.len())
        .map_err(|_| payload_too_large("프로필 이미지 크기가 허용 한도를 초과했습니다."))?;

    sqlx::query(
        "INSERT INTO app.user_avatars (user_id, mime_type, sha256, size_bytes, data, updated_at)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (user_id) DO UPDATE
           SET mime_type = EXCLUDED.mime_type,
               sha256 = EXCLUDED.sha256,
               size_bytes = EXCLUDED.size_bytes,
               data = EXCLUDED.data,
               updated_at = now()",
    )
    .bind(uid)
    .bind(clean.mime_type)
    .bind(&hash)
    .bind(size_i32)
    .bind(&clean.bytes)
    .execute(&mut *tx)
    .await?;

    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(uid)
        .bind("account.avatar.update")
        .bind(uid)
        .execute(&mut *tx)
        .await?;

    tx.commit().await?;
    let avatar_url = format!("/api/v1/users/{uid}/avatar?v={}", &hash[..12]);
    Ok(Json(json!({
        "avatar_url": avatar_url,
        "mime_type": clean.mime_type,
        "size_bytes": size_i32,
    })))
}

pub(super) async fn delete_avatar(
    State(a): State<App>,
    h: HeaderMap,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    sqlx::query("DELETE FROM app.user_avatars WHERE user_id = $1")
        .bind(uid)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(uid)
        .bind("account.avatar.delete")
        .bind(uid)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({ "deleted": true, "avatar_url": Value::Null })))
}

pub(super) async fn get_avatar(
    State(a): State<App>,
    h: HeaderMap,
    Path(target_uid): Path<Uuid>,
) -> Result<Response, Error> {
    let (mut tx, _uid) = auth(&a, &h).await?;
    let row: Option<(String, String, Vec<u8>)> = sqlx::query_as(
        "SELECT v.mime_type, v.sha256, v.data FROM app.user_avatars v
               JOIN app.users u ON u.id = v.user_id AND u.state <> 'deleted'
              WHERE v.user_id = $1",
    )
    .bind(target_uid)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;

    let Some((mime_type, sha256, data)) = row else {
        return Err(missing());
    };

    let etag = format!("\"{sha256}\"");
    if h.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) == Some(etag.as_str()) {
        return Ok((StatusCode::NOT_MODIFIED, [(header::ETAG, etag)]).into_response());
    }

    let mut resp = Response::new(axum::body::Body::from(data));
    *resp.status_mut() = StatusCode::OK;
    let headers = resp.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(&mime_type).unwrap_or(HeaderValue::from_static("image/png")),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    headers.insert(
        header::HeaderName::from_static("cross-origin-resource-policy"),
        HeaderValue::from_static("same-origin"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=300, must-revalidate"),
    );
    if let Ok(val) = HeaderValue::from_str(&etag) {
        headers.insert(header::ETAG, val);
    }
    Ok(resp)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_chunk(ctype: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(ctype);
        out.extend_from_slice(data);
        let mut crc_in = Vec::with_capacity(4 + data.len());
        crc_in.extend_from_slice(ctype);
        crc_in.extend_from_slice(data);
        out.extend_from_slice(&crc32_ieee(&crc_in).to_be_bytes());
        out
    }

    fn minimal_png(w: u32, h: u32, inject_meta: bool, trailing: &[u8]) -> Vec<u8> {
        let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
        let mut ihdr = Vec::new();
        ihdr.extend_from_slice(&w.to_be_bytes());
        ihdr.extend_from_slice(&h.to_be_bytes());
        ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
        out.extend_from_slice(&make_chunk(b"IHDR", &ihdr));
        if inject_meta {
            out.extend_from_slice(&make_chunk(b"tEXt", b"Comment\0<script>alert(1)</script>"));
            out.extend_from_slice(&make_chunk(b"eXIf", b"Exif\0\0GPS_SECRET"));
        }
        out.extend_from_slice(&make_chunk(
            b"IDAT",
            &[0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01],
        ));
        out.extend_from_slice(&make_chunk(b"IEND", &[]));
        out.extend_from_slice(trailing);
        out
    }

    #[test]
    fn png_strips_metadata_and_trailing_polyglot() {
        let dirty = minimal_png(64, 64, true, b"<html><script>xss</script></html>");
        let clean = sanitize_avatar_bytes(&dirty).expect("valid png");
        assert_eq!(clean.mime_type, "image/png");
        assert!(!clean.bytes.windows(4).any(|w| w == b"tEXt" || w == b"eXIf"));
        assert!(!clean.bytes.windows(6).any(|w| w == b"script"));
    }

    #[test]
    fn rejects_svg_html_and_dimension_bomb() {
        assert!(
            sanitize_avatar_bytes(b"<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>")
                .is_err()
        );
        assert!(sanitize_avatar_bytes(b"<!DOCTYPE html><html><body>fake</body></html>").is_err());
        let bomb = minimal_png(10000, 10000, false, b"");
        assert!(sanitize_avatar_bytes(&bomb).is_err());
    }
}
