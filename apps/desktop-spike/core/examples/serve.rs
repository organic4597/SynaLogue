//! Dev-only harness: the production web build plus the Tauri commands over loopback HTTP,
//! for browser tests. `cargo run --example serve -- <data dir> [port]`
use std::{
    collections::HashMap,
    env, fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::Arc,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use spike_core::Core;

fn main() {
    let mut args = env::args().skip(1);
    let data = PathBuf::from(args.next().expect("data dir"));
    let port: u16 = args.next().map_or(0, |p| p.parse().expect("port"));
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let config: Value =
        serde_json::from_slice(&fs::read(root.join("src-tauri/tauri.conf.json")).unwrap()).unwrap();
    let csp = config["app"]["security"]["csp"]
        .as_str()
        .unwrap()
        .to_string();
    let core = Arc::new(Core::open(&data).unwrap());
    let listener = TcpListener::bind(("127.0.0.1", port)).unwrap();
    println!("PORT {}", listener.local_addr().unwrap().port());
    let site = Arc::new((root.join("web/dist"), csp));
    for stream in listener.incoming().flatten() {
        let (core, site) = (core.clone(), site.clone());
        std::thread::spawn(move || serve(stream, &core, &site.0, &site.1));
    }
}

fn serve(mut stream: TcpStream, core: &Core, dist: &Path, csp: &str) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut line = String::new();
    if reader.read_line(&mut line).is_err() {
        return;
    }
    let mut parts = line.split_whitespace();
    let (Some(method), Some(path)) = (parts.next(), parts.next()) else {
        return;
    };
    let (method, path) = (method.to_string(), path.to_string());
    let mut headers = HashMap::new();
    loop {
        let mut h = String::new();
        if reader.read_line(&mut h).is_err() || h.trim().is_empty() {
            break;
        }
        if let Some((k, v)) = h.split_once(':') {
            headers.insert(k.to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let length = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let mut body = vec![0; length];
    if reader.read_exact(&mut body).is_err() {
        return;
    }

    let (status, kind, body) = match path.strip_prefix("/__invoke/") {
        Some(cmd) if method == "POST" => match invoke(core, cmd, &headers, &body) {
            Ok((kind, body)) => (200, kind, body),
            Err(message) => (500, "text/plain", message.into_bytes()),
        },
        _ => file(dist, path.split(['?', '#']).next().unwrap_or("/")),
    };
    let head = format!(
        "HTTP/1.1 {status} X\r\nContent-Type: {kind}\r\nContent-Length: {}\r\n\
         Content-Security-Policy: {csp}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream
        .write_all(head.as_bytes())
        .and_then(|()| stream.write_all(&body));
}

fn file(dist: &Path, path: &str) -> (u16, &'static str, Vec<u8>) {
    let name = path.trim_start_matches('/');
    let name = if name.is_empty() { "index.html" } else { name };
    let data = (!name.contains(".."))
        .then(|| fs::read(dist.join(name)).ok())
        .flatten();
    let Some(data) = data else {
        return (404, "text/plain", Vec::new());
    };
    let kind = match name.rsplit('.').next().unwrap_or("") {
        "html" => "text/html",
        "js" | "mjs" => "text/javascript",
        "css" => "text/css",
        "svg" => "image/svg+xml",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    };
    (200, kind, data)
}

type Reply = Result<(&'static str, Vec<u8>), String>;

/// Same commands and shapes as src-tauri/src/main.rs.
fn invoke(core: &Core, cmd: &str, headers: &HashMap<String, String>, body: &[u8]) -> Reply {
    let text = |e: spike_core::Error| e.to_string();
    if cmd == "file_put" {
        let name = headers.get("x-name").ok_or("x-name")?;
        return reply(&core.file_put(name, body).map_err(text)?);
    }
    let args: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let arg = |name: &str| args[name].as_str().unwrap_or_default().to_string();
    match cmd {
        "api_request" => {
            let head =
                serde_json::from_value(args["headers"].clone()).map_err(|e| e.to_string())?;
            let body = STANDARD
                .decode(arg("bodyBase64"))
                .map_err(|e| e.to_string())?;
            let r = core.api(&arg("method"), &arg("path"), &head, &body);
            reply(&json!({
                "status": r.status, "headers": r.headers, "bodyBase64": STANDARD.encode(r.body),
            }))
        }
        "conflict_create" => reply(&json!({"noteId": core.conflict_create().map_err(text)?})),
        "conflict_list" => reply(&core.conflict_list().map_err(text)?),
        "conflict_resolve" => {
            let choice =
                serde_json::from_value(args["choice"].clone()).map_err(|e| e.to_string())?;
            core.conflict_resolve(&arg("noteId"), choice)
                .map_err(text)?;
            reply(&Value::Null)
        }
        "recovery_list" => reply(&core.recovery_list().map_err(text)?),
        "file_get" => Ok((
            "application/octet-stream",
            core.file_get(&arg("name")).map_err(text)?,
        )),
        "app_info" => reply(&json!({
            "os": env::consts::OS, "arch": env::consts::ARCH, "webview": "harness",
            "dbPath": core.db_path().display().to_string(),
            "noteCount": core.note_count().map_err(text)?,
        })),
        _ => Err(format!("unknown command {cmd}")),
    }
}

fn reply(value: &impl serde::Serialize) -> Reply {
    let body = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    Ok(("application/json", body))
}
