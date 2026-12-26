#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// Every command is `command(async)`: Tauri then runs it off the UI thread.
mod protocol;

use std::collections::HashMap;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Serialize;
use spike_core::{Choice, Conflict, Core, Recovery, Stored};
use tauri::{Manager, State, WebviewWindowBuilder, ipc};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ApiResponse {
    status: u16,
    headers: HashMap<String, String>,
    body_base64: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConflictCreated {
    note_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    os: &'static str,
    arch: &'static str,
    webview: String,
    db_path: String,
    note_count: i64,
}

fn text(e: spike_core::Error) -> String {
    e.to_string()
}

#[tauri::command(async)]
fn api_request(
    core: State<'_, Core>,
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body_base64: Option<String>,
) -> Result<ApiResponse, String> {
    let body = STANDARD
        .decode(body_base64.unwrap_or_default())
        .map_err(|_| "요청 본문이 올바르지 않습니다.".to_string())?;
    let r = core.api(&method, &path, &headers, &body);
    Ok(ApiResponse {
        status: r.status,
        headers: r.headers,
        body_base64: STANDARD.encode(r.body),
    })
}

#[tauri::command(async)]
fn conflict_create(core: State<'_, Core>) -> Result<ConflictCreated, String> {
    let note_id = core.conflict_create().map_err(text)?;
    Ok(ConflictCreated { note_id })
}

#[tauri::command(async)]
fn conflict_list(core: State<'_, Core>) -> Result<Vec<Conflict>, String> {
    core.conflict_list().map_err(text)
}

#[tauri::command(async)]
fn conflict_resolve(core: State<'_, Core>, note_id: String, choice: Choice) -> Result<(), String> {
    core.conflict_resolve(&note_id, choice).map_err(text)
}

#[tauri::command(async)]
fn recovery_list(core: State<'_, Core>) -> Result<Vec<Recovery>, String> {
    core.recovery_list().map_err(text)
}

/// Raw body; the file name is in `x-name`, percent-encoded because headers are ASCII.
#[tauri::command(async)]
fn file_put(core: State<'_, Core>, request: ipc::Request<'_>) -> Result<Stored, String> {
    let ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("파일 내용이 없습니다.".into());
    };
    let name = request
        .headers()
        .get("x-name")
        .and_then(|v| v.to_str().ok())
        .ok_or("파일 이름이 없습니다.")?;
    let name = percent_encoding::percent_decode_str(name)
        .decode_utf8()
        .map_err(|_| "파일 이름이 올바르지 않습니다.")?;
    core.file_put(&name, data.as_slice()).map_err(text)
}

#[tauri::command(async)]
fn file_get(core: State<'_, Core>, name: String) -> Result<ipc::Response, String> {
    core.file_get(&name).map(ipc::Response::new).map_err(text)
}

#[tauri::command(async)]
fn app_info(core: State<'_, Core>) -> Result<AppInfo, String> {
    Ok(AppInfo {
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        webview: tauri::webview_version().unwrap_or_default(),
        db_path: core.db_path().display().to_string(),
        note_count: core.note_count().map_err(text)?,
    })
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            app.manage(Core::open(&app.path().app_data_dir()?)?);
            // Built here, not from the config alone, so navigation can be kept inside the app.
            let config = app.config().app.windows[0].clone();
            WebviewWindowBuilder::from_config(app.handle(), &config)?
                .on_navigation(|url| {
                    matches!(url.scheme(), "tauri" | "about" | "blob")
                        || url.host_str() == Some("tauri.localhost")
                })
                .build()?;
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol("spikefile", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            std::thread::spawn(move || {
                responder.respond(protocol::handle(&app.state::<Core>(), request));
            });
        })
        .invoke_handler(tauri::generate_handler![
            api_request,
            conflict_create,
            conflict_list,
            conflict_resolve,
            recovery_list,
            file_put,
            file_get,
            app_info
        ])
        .run(tauri::generate_context!())
        .expect("앱을 시작하지 못했습니다.");
}
