//! `spikefile://localhost/<name>` (macOS), `http://spikefile.localhost/<name>` (Windows).
use percent_encoding::percent_decode_str;
use spike_core::{Core, Error};
use tauri::http::{Method, Request, Response, header};

/// The app's own page on each OS. Other origins get no CORS access.
const ORIGINS: [&str; 2] = ["tauri://localhost", "http://tauri.localhost"];

pub fn handle(core: &Core, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let origin = request
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok());
    let allowed = origin.filter(|o| ORIGINS.contains(o));
    if origin.is_some() && allowed.is_none() {
        return reply(403, None, "text/plain", Vec::new());
    }

    let name = percent_decode_str(request.uri().path().trim_start_matches('/')).decode_utf8_lossy();
    let result = match *request.method() {
        Method::OPTIONS => return reply(204, allowed, "text/plain", Vec::new()),
        Method::GET => core
            .file_get(&name)
            .map(|data| ("application/octet-stream", data)),
        Method::PUT => core
            .file_put(&name, request.body().as_slice())
            .map(|stored| ("application/json", json(&stored))),
        _ => return reply(405, allowed, "text/plain", Vec::new()),
    };
    match result {
        Ok((kind, body)) => reply(200, allowed, kind, body),
        Err(Error { status, message }) => {
            let body = json(&serde_json::json!({ "error": message }));
            reply(status, allowed, "application/json", body)
        }
    }
}

fn json(value: &impl serde::Serialize) -> Vec<u8> {
    serde_json::to_vec(value).unwrap_or_default()
}

fn reply(status: u16, origin: Option<&str>, kind: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    let mut response = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, kind)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    if let Some(origin) = origin {
        response = response
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin)
            .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, PUT")
            .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "content-type");
    }
    response.body(body).expect("static headers")
}
