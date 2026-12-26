use axum::{extract::Request, middleware::Next, response::Response};
use sha2::{Digest, Sha256};

pub(crate) fn digest(s: &str) -> Vec<u8> {
    Sha256::digest(s).to_vec()
}

pub(crate) fn session_cookie(token: &str, max_age: i64) -> String {
    let secure = !matches!(
        std::env::var("SYNALOGUE_COOKIE_SECURE").as_deref(),
        Ok("0") | Ok("false")
    );
    format!(
        "syna={token}; HttpOnly; Path=/; SameSite=Strict; Max-Age={max_age}{}",
        if secure { "; Secure" } else { "" }
    )
}

pub(crate) async fn security_headers(r: Request, next: Next) -> Response {
    let mut res = next.run(r).await;
    let h = res.headers_mut();
    if !h.contains_key("x-content-type-options") {
        h.insert("x-content-type-options", "nosniff".parse().unwrap());
    }
    if !h.contains_key("x-frame-options") {
        h.insert("x-frame-options", "DENY".parse().unwrap());
    }
    if !h.contains_key("referrer-policy") {
        h.insert("referrer-policy", "no-referrer".parse().unwrap());
    }
    if !h.contains_key("cache-control")
        && h.get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| ct.starts_with("text/html"))
    {
        h.insert("cache-control", "no-cache".parse().unwrap());
    }
    if !h.contains_key("content-security-policy") {
        let connect_src = match std::env::var("SYNALOGUE_PUBLIC_ORIGIN") {
            Ok(origin) => format!(
                "connect-src 'self' {} https://cloudflareinsights.com",
                origin.replacen("https://", "wss://", 1)
            ),
            Err(_) => "connect-src 'self' ws: wss: https://cloudflareinsights.com".to_string(),
        };
        // 문서함 viewers compile WebAssembly and start their parsers as blob workers.
        let csp = format!(
            "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; default-src 'self'; script-src 'self' 'wasm-unsafe-eval' https://static.cloudflareinsights.com; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; {connect_src}; form-action 'self'"
        );
        h.insert("content-security-policy", csp.parse().unwrap());
    }
    if std::env::var("SYNALOGUE_PUBLIC_ORIGIN").is_ok()
        && !h.contains_key("strict-transport-security")
    {
        h.insert(
            "strict-transport-security",
            "max-age=31536000".parse().unwrap(),
        );
    }
    res
}
