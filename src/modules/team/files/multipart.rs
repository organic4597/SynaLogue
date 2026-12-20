use axum::http::{HeaderMap, header};

use crate::platform::{Error, bad};

pub(super) struct MultipartFile<'a> {
    pub(super) filename: String,
    pub(super) content_type: String,
    pub(super) data: &'a [u8],
}

fn extract_boundary(h: &HeaderMap) -> Result<String, Error> {
    let ct = h
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| bad("Content-Type 헤더가 필요합니다."))?;

    let mut parts = ct.split(';');
    let mime = parts.next().unwrap_or("").trim().to_ascii_lowercase();
    if mime != "multipart/form-data" {
        return Err(bad("multipart/form-data 요청만 지원합니다."));
    }

    for param in parts {
        if let Some((k, v)) = param.split_once('=') {
            if k.trim().eq_ignore_ascii_case("boundary") {
                let raw = v.trim();
                let unquoted = raw
                    .strip_prefix('"')
                    .and_then(|s| s.strip_suffix('"'))
                    .unwrap_or(raw);
                if unquoted.is_empty() || unquoted.len() > 200 || !unquoted.is_ascii() {
                    return Err(bad("유효하지 않은 멀티파트 경계입니다."));
                }
                return Ok(unquoted.to_string());
            }
        }
    }

    Err(bad("멀티파트 경계(boundary)가 누락되었습니다."))
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

pub(super) fn parse_multipart_file<'a>(
    h: &HeaderMap,
    body: &'a [u8],
) -> Result<MultipartFile<'a>, Error> {
    let boundary = extract_boundary(h)?;
    let marker = format!("--{boundary}").into_bytes();

    let first =
        find_bytes(body, &marker).ok_or_else(|| bad("멀티파트 본문이 올바르지 않습니다."))?;
    let mut pos = first + marker.len();

    while pos < body.len() {
        if body[pos..].starts_with(b"--") {
            break;
        }
        if body[pos..].starts_with(b"\r\n") {
            pos += 2;
        } else if body[pos..].starts_with(b"\n") {
            pos += 1;
        } else {
            return Err(bad("멀티파트 구분 형식이 올바르지 않습니다."));
        }

        let (hdr_end, sep_len) = if let Some(i) = find_bytes(&body[pos..], b"\r\n\r\n") {
            (pos + i, 4)
        } else if let Some(i) = find_bytes(&body[pos..], b"\n\n") {
            (pos + i, 2)
        } else {
            return Err(bad("멀티파트 헤더가 올바르지 않습니다."));
        };

        let headers_raw = String::from_utf8_lossy(&body[pos..hdr_end]);
        let data_start = hdr_end + sep_len;

        let mut search_from = data_start;
        let (data_end, next_pos) = loop {
            let rel = find_bytes(&body[search_from..], &marker)
                .ok_or_else(|| bad("멀티파트 종료 경계를 찾을 수 없습니다."))?;
            let m_idx = search_from + rel;
            let after = m_idx + marker.len();
            let valid_after = body[after..].is_empty()
                || body[after..].starts_with(b"--")
                || body[after..].starts_with(b"\r\n")
                || body[after..].starts_with(b"\n");

            if valid_after && m_idx >= data_start + 2 && &body[m_idx - 2..m_idx] == b"\r\n" {
                break (m_idx - 2, after);
            }
            if valid_after && m_idx >= data_start + 1 && body[m_idx - 1] == b'\n' {
                break (m_idx - 1, after);
            }
            search_from = m_idx + 1;
            if search_from >= body.len() {
                return Err(bad("멀티파트 종료 경계를 찾을 수 없습니다."));
            }
        };

        let mut filename: Option<String> = None;
        let mut content_type = String::from("application/octet-stream");

        for line in headers_raw.lines() {
            let line = line.trim_end_matches('\r');
            if let Some((k, v)) = line.split_once(':') {
                let key = k.trim().to_ascii_lowercase();
                let val = v.trim();
                if key == "content-disposition" {
                    filename = parse_disposition_filename(val);
                } else if key == "content-type" && !val.is_empty() {
                    content_type = val.to_string();
                }
            }
        }

        if let Some(name) = filename {
            return Ok(MultipartFile {
                filename: name,
                content_type,
                data: &body[data_start..data_end],
            });
        }

        pos = next_pos;
    }

    Err(bad("업로드할 파일 항목이 없습니다."))
}

fn parse_disposition_filename(val: &str) -> Option<String> {
    let mut plain: Option<String> = None;
    let mut ext: Option<String> = None;

    for param in val.split(';').skip(1) {
        let Some((k, v)) = param.split_once('=') else {
            continue;
        };
        let key = k.trim().to_ascii_lowercase();
        let raw = v.trim();
        if key == "filename*" {
            let stripped = raw
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .unwrap_or(raw);
            if let Some(idx) = stripped.find("''") {
                if let Some(decoded) = percent_decode(&stripped[idx + 2..]) {
                    ext = Some(decoded);
                }
            }
        } else if key == "filename" {
            let unquoted =
                if let Some(inner) = raw.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
                    inner.replace("\\\"", "\"").replace("\\\\", "\\")
                } else {
                    raw.to_string()
                };
            plain = Some(unquoted);
        }
    }

    ext.or(plain)
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

pub(super) fn sanitize_filename(raw: &str) -> Result<String, Error> {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base.chars().filter(|c| !c.is_control()).collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return Err(bad("유효하지 않은 파일 이름입니다."));
    }
    if trimmed.chars().count() > 255 {
        return Err(bad("파일 이름은 255자를 초과할 수 없습니다."));
    }
    Ok(trimmed.to_string())
}

pub(super) fn sanitize_content_type(raw: &str) -> String {
    let essence = raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let valid = !essence.is_empty()
        && essence.len() <= 127
        && essence.matches('/').count() == 1
        && essence
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'.' | b'+' | b'_'));
    if valid {
        essence
    } else {
        String::from("application/octet-stream")
    }
}

pub(super) fn safe_download_content_type(stored: &str) -> String {
    let ct = sanitize_content_type(stored);
    match ct.as_str() {
        "text/html"
        | "application/xhtml+xml"
        | "image/svg+xml"
        | "text/javascript"
        | "application/javascript"
        | "application/x-javascript"
        | "text/xml"
        | "application/xml"
        | "text/xsl"
        | "application/x-shockwave-flash"
        | "multipart/related" => String::from("application/octet-stream"),
        _ => ct,
    }
}

pub(super) fn build_content_disposition(filename: &str) -> String {
    let mut ascii = String::new();
    for ch in filename.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_' | ' ') {
            ascii.push(ch);
        } else {
            ascii.push('_');
        }
    }
    let ascii = ascii.trim().trim_matches('.');
    let fallback = if ascii.is_empty() { "download" } else { ascii };

    let mut encoded = String::new();
    for &b in filename.as_bytes() {
        if b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'!' | b'#' | b'$' | b'&' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~'
            )
        {
            encoded.push(b as char);
        } else {
            encoded.push_str(&format!("%{:02X}", b));
        }
    }

    format!("attachment; filename=\"{fallback}\"; filename*=UTF-8''{encoded}")
}
