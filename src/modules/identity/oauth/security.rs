use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::Read;

use crate::platform::{Error, bad};

use super::config::{
    DEV_OAUTH_ORIGIN, GITHUB_AUTH_URL, GOOGLE_AUTH_URL, OAuthConfig, Provider, RANDOM_TOKEN_BYTES,
    STATE_COOKIE_NAME, STATE_COOKIE_PATH, STATE_TTL_SECONDS,
};

pub(super) fn build_authorize_url(
    config: &OAuthConfig,
    provider: Provider,
    state: &str,
    code_challenge: &str,
) -> Result<String, Error> {
    let creds = config
        .credentials(provider)
        .ok_or_else(|| bad("해당 OAuth 제공자가 활성화되어 있지 않습니다."))?;
    let redirect_uri = config.redirect_uri(provider);

    let (base_url, scope, extra_params): (&str, &str, &[(&str, &str)]) = match provider {
        Provider::Google => (
            GOOGLE_AUTH_URL,
            "openid email profile",
            &[("prompt", "select_account")],
        ),
        Provider::Github => (GITHUB_AUTH_URL, "read:user user:email", &[]),
    };

    let mut params = vec![
        ("client_id", creds.client_id.as_str()),
        ("redirect_uri", redirect_uri.as_str()),
        ("response_type", "code"),
        ("scope", scope),
        ("state", state),
        ("code_challenge", code_challenge),
        ("code_challenge_method", "S256"),
    ];
    params.extend_from_slice(extra_params);

    let query = params
        .into_iter()
        .map(|(k, v)| format!("{}={}", percent_encode(k), percent_encode(v)))
        .collect::<Vec<_>>()
        .join("&");

    Ok(format!("{base_url}?{query}"))
}

pub(super) fn build_callback_redirect(
    session_response: Response,
    secure: bool,
) -> Result<Response, Error> {
    let mut response = StatusCode::SEE_OTHER.into_response();
    let headers = response.headers_mut();
    headers.insert(header::LOCATION, HeaderValue::from_static("/"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::PRAGMA, HeaderValue::from_static("no-cache"));

    for cookie in session_response.headers().get_all(header::SET_COOKIE) {
        headers.append(header::SET_COOKIE, cookie.clone());
    }

    let clear_cookie = HeaderValue::from_str(&build_clear_state_cookie(secure))
        .map_err(|_| bad("응답 쿠키 헤더를 생성할 수 없습니다."))?;
    headers.append(header::SET_COOKIE, clear_cookie);

    Ok(response)
}

pub(crate) fn validate_origin(raw: &str) -> Result<String, &'static str> {
    if raw.is_empty() || raw.len() > 255 || raw != raw.trim() {
        return Err("invalid origin whitespace or length");
    }
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("invalid origin characters");
    }
    if raw == DEV_OAUTH_ORIGIN {
        return Ok(raw.to_string());
    }

    let Some(authority) = raw.strip_prefix("https://") else {
        return Err("origin must be https or exact dev origin");
    };
    if authority.is_empty()
        || authority.contains('/')
        || authority.contains('?')
        || authority.contains('#')
        || authority.contains('@')
        || authority.contains('\\')
    {
        return Err("origin must not contain path, query, fragment, or userinfo");
    }

    let (host, port_opt) = match authority.rsplit_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (authority, None),
    };

    if let Some(port_str) = port_opt {
        if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
            return Err("invalid port");
        }
        let port: u16 = port_str.parse().map_err(|_| "port out of range")?;
        if port == 0 {
            return Err("port must be non-zero");
        }
    }

    if !is_valid_hostname(host) {
        return Err("invalid host");
    }

    Ok(raw.to_string())
}

fn is_valid_hostname(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 || host.starts_with('.') || host.ends_with('.') {
        return false;
    }
    for label in host.split('.') {
        if label.is_empty() || label.len() > 63 {
            return false;
        }
        let bytes = label.as_bytes();
        if !bytes[0].is_ascii_alphanumeric() || !bytes[bytes.len() - 1].is_ascii_alphanumeric() {
            return false;
        }
        if !bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
        {
            return false;
        }
    }
    true
}

fn generate_random_bytes(len: usize) -> Result<Vec<u8>, Error> {
    let mut buf = vec![0u8; len];
    let mut file =
        File::open("/dev/urandom").map_err(|_| bad("안전한 난수 생성기를 열 수 없습니다."))?;
    file.read_exact(&mut buf)
        .map_err(|_| bad("안전한 난수를 생성하지 못했습니다."))?;
    Ok(buf)
}

pub(super) fn generate_random_token() -> Result<String, Error> {
    let bytes = generate_random_bytes(RANDOM_TOKEN_BYTES)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub(super) fn generate_random_suffix(len: usize) -> Result<String, Error> {
    const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let bytes = generate_random_bytes(len)?;
    let mut out = String::with_capacity(len);
    for b in bytes {
        out.push(ALPHABET[(b as usize) % ALPHABET.len()] as char);
    }
    Ok(out)
}

pub(super) fn pkce_challenge(verifier: &str) -> String {
    let digest_bytes = Sha256::digest(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest_bytes)
}

pub(super) fn hash_state(state: &str) -> Vec<u8> {
    Sha256::digest(state.as_bytes()).to_vec()
}

pub(super) fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

pub(super) fn build_state_cookie(state: &str, secure: bool) -> String {
    let secure_attr = if secure { "; Secure" } else { "" };
    format!(
        "{STATE_COOKIE_NAME}={state}; HttpOnly; SameSite=Lax; Path={STATE_COOKIE_PATH}; Max-Age={STATE_TTL_SECONDS}{secure_attr}"
    )
}

pub(super) fn build_clear_state_cookie(secure: bool) -> String {
    let secure_attr = if secure { "; Secure" } else { "" };
    format!(
        "{STATE_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path={STATE_COOKIE_PATH}; Max-Age=0{secure_attr}"
    )
}

pub(super) fn extract_cookie<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    for header_val in headers.get_all(header::COOKIE) {
        let Ok(raw) = header_val.to_str() else {
            continue;
        };
        for part in raw.split(';') {
            let trimmed = part.trim();
            if let Some((k, v)) = trimmed.split_once('=')
                && k.trim() == name
            {
                return Some(v.trim());
            }
        }
    }
    None
}

fn percent_encode(input: &str) -> String {
    let mut encoded = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                encoded.push(byte as char);
            }
            _ => {
                const HEX: &[u8; 16] = b"0123456789ABCDEF";
                encoded.push('%');
                encoded.push(HEX[(byte >> 4) as usize] as char);
                encoded.push(HEX[(byte & 0x0F) as usize] as char);
            }
        }
    }
    encoded
}

pub(super) fn normalize_optional_str(input: Option<String>) -> Option<String> {
    input.and_then(|s| {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

pub(super) fn validate_username(raw: &str) -> Result<String, Error> {
    let normalized = raw.trim().to_ascii_lowercase();
    let bytes = normalized.as_bytes();
    if bytes.len() < 3 || bytes.len() > 32 {
        return Err(bad("사용자 이름은 3~32자여야 합니다."));
    }
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return Err(bad(
            "사용자 이름은 영문 소문자 또는 숫자로 시작해야 합니다.",
        ));
    }
    if !bytes[bytes.len() - 1].is_ascii_lowercase() && !bytes[bytes.len() - 1].is_ascii_digit() {
        return Err(bad("사용자 이름은 영문 소문자 또는 숫자로 끝나야 합니다."));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
    {
        return Err(bad(
            "사용자 이름은 영문 소문자, 숫자, 밑줄(_), 하이픈(-)만 사용할 수 있습니다.",
        ));
    }
    Ok(normalized)
}

pub(super) fn validate_display_name(raw: &str) -> Result<String, Error> {
    let trimmed = raw.trim();
    let count = trimmed.chars().count();
    if count == 0 || count > 80 {
        return Err(bad("표시 이름은 1~80자여야 합니다."));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(bad("표시 이름에 제어 문자를 사용할 수 없습니다."));
    }
    Ok(trimmed.to_string())
}

pub(super) fn sanitize_optional_display_name(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(80)
        .collect();
    let cleaned = cleaned.trim();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned.to_string())
    }
}

pub(super) fn validate_email(raw: &str) -> Result<String, Error> {
    let normalized = raw.trim().to_ascii_lowercase();
    if normalized.len() < 3 || normalized.len() > 320 {
        return Err(bad("이메일 주소 형식이 올바르지 않습니다."));
    }
    if !normalized.is_ascii()
        || normalized
            .chars()
            .any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(bad("이메일 주소에 허용되지 않는 문자가 포함되어 있습니다."));
    }
    let Some((local, domain)) = normalized.split_once('@') else {
        return Err(bad("이메일 주소 형식이 올바르지 않습니다."));
    };
    if local.is_empty()
        || local.len() > 64
        || domain.is_empty()
        || domain.contains('@')
        || !domain.contains('.')
        || !is_valid_hostname(domain)
    {
        return Err(bad("이메일 주소 형식이 올바르지 않습니다."));
    }
    Ok(normalized)
}
