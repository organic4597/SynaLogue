//! CouchDB HTTP compatibility adapter (Task 6).
//!
//! Runs on its own dedicated loopback listener (`SYNALOGUE_COUCH_ADDR`) with strict Origin
//! allowlisting (`SYNALOGUE_COUCH_ORIGINS`), Basic/Bearer scoped-token authentication,
//! and standard CouchDB JSON error responses. Never weakens main web API CSRF protections
//! and never impersonates CouchDB cluster/node admin endpoints.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64_STD;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::platform::{App, Error};

use super::auth::{SyncPrincipal, authenticate_sync_token};
use super::projection::{commit_checked, lock_for_write, project_couch_writes, winner_revs};
use super::revision::WireRevisions;
use super::store::{
    AllDocsQuery, PutResult, ReplicatedDocIn, all_docs, bulk_insert_replicated, changes_feed,
    db_stats, delete_local_doc, format_wire_doc, get_doc, get_local_doc, get_open_leaves,
    put_local_doc, put_new_edit, revisions_for_rev, revs_diff,
};

const COUCH_BODY_LIMIT: usize = 64 * 1024 * 1024;

#[derive(Clone)]
pub(crate) struct CouchState {
    pub(crate) app: App,
    pub(crate) allowed_origins: Arc<HashSet<String>>,
}

pub(crate) fn router(app: App, allowed_origins: HashSet<String>) -> Router {
    tokio::spawn(super::projection::sweep_deferred_projections(app.clone()));

    let state = CouchState {
        app,
        allowed_origins: Arc::new(allowed_origins),
    };

    Router::new()
        .route("/", get(welcome))
        .route("/_up", get(up))
        .route("/_session", get(session))
        .route("/{db}", get(get_db).head(head_db).put(put_db))
        // PouchDB (used by LiveSync) calls db.info() as GET /{db}/.
        .route("/{db}/", get(get_db).head(head_db))
        .route("/{db}/_all_docs", get(get_all_docs).post(post_all_docs))
        .route("/{db}/_revs_diff", post(post_revs_diff))
        .route("/{db}/_bulk_docs", post(post_bulk_docs))
        .route("/{db}/_bulk_get", post(post_bulk_get))
        .route("/{db}/_changes", get(get_changes).post(post_changes))
        .route("/{db}/_ensure_full_commit", post(ensure_full_commit))
        .route("/{db}/_compact", post(compact_db))
        .route(
            "/{db}/{*doc_id}",
            get(get_document).put(put_document).delete(delete_document),
        )
        .layer(DefaultBodyLimit::max(COUCH_BODY_LIMIT))
        .layer(middleware::from_fn_with_state(state.clone(), cors_guard))
        .with_state(state)
}

fn couch_err(status: StatusCode, error: &str, reason: &str) -> Response {
    (status, Json(json!({ "error": error, "reason": reason }))).into_response()
}

fn map_err(err: Error) -> Response {
    let (error, reason) = match err.0 {
        StatusCode::UNAUTHORIZED => ("unauthorized", "Name or password is incorrect."),
        StatusCode::FORBIDDEN => ("forbidden", "You are not allowed to access this database."),
        StatusCode::NOT_FOUND => ("not_found", "missing"),
        StatusCode::CONFLICT => ("conflict", "Document update conflict."),
        StatusCode::BAD_REQUEST => ("bad_request", err.1),
        _ => ("internal_server_error", err.1),
    };
    couch_err(err.0, error, reason)
}

fn continuous_changes_response(value: Value) -> Response {
    let mut body = String::new();
    if let Some(results) = value.get("results").and_then(Value::as_array) {
        for row in results {
            if let Ok(line) = serde_json::to_string(row) {
                body.push_str(&line);
                body.push('\n');
            }
        }
    }
    let last_seq = value.get("last_seq").cloned().unwrap_or(json!(0));
    let terminator = serde_json::to_string(&json!({ "last_seq": last_seq }))
        .unwrap_or_else(|_| "{\"last_seq\":0}".to_string());
    body.push_str(&terminator);
    body.push('\n');
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        body,
    )
        .into_response()
}

#[allow(clippy::too_many_arguments)]
async fn fetch_changes(
    st: &CouchState,
    h: &HeaderMap,
    db: &str,
    since: i64,
    limit: Option<i64>,
    include_docs: bool,
    style_all: bool,
    revs: bool,
    selector: Option<&Value>,
    doc_ids: Option<&[String]>,
) -> Result<Value, Response> {
    let (mut tx, p) = auth_couch(st, h, Some(db)).await?;
    let res = changes_feed(
        &mut tx,
        &p,
        since,
        limit,
        include_docs,
        style_all,
        revs,
        selector,
        doc_ids,
    )
    .await
    .map_err(map_err)?;
    if let Err(e) = tx.commit().await {
        return Err(map_err(e.into()));
    }
    Ok(res)
}

#[allow(clippy::too_many_arguments)]
async fn wait_for_changes(
    st: &CouchState,
    h: &HeaderMap,
    db: &str,
    since: i64,
    limit: Option<i64>,
    include_docs: bool,
    style_all: bool,
    revs: bool,
    selector: Option<&Value>,
    doc_ids: Option<&[String]>,
    heartbeat_ms: u64,
    mut res: Value,
) -> Result<Value, Response> {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(heartbeat_ms);
    loop {
        let empty = res
            .get("results")
            .and_then(Value::as_array)
            .map_or(true, |rows| rows.is_empty());
        let last_seq = res.get("last_seq").and_then(Value::as_i64).unwrap_or(since);
        if !empty || last_seq > since || tokio::time::Instant::now() >= deadline {
            return Ok(res);
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        res = fetch_changes(
            st,
            h,
            db,
            since,
            limit,
            include_docs,
            style_all,
            revs,
            selector,
            doc_ids,
        )
        .await?;
    }
}

async fn cors_guard(State(st): State<CouchState>, req: Request, next: Next) -> Response {
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    if let Some(ref orig) = origin
        && !st.allowed_origins.contains(orig)
    {
        return couch_err(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Origin is not in the CouchDB adapter allowlist.",
        );
    }

    if req.method() == Method::OPTIONS {
        let mut resp = StatusCode::NO_CONTENT.into_response();
        apply_cors_headers(&mut resp, origin.as_deref());
        return resp;
    }

    let mut resp = next.run(req).await;
    apply_cors_headers(&mut resp, origin.as_deref());
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("must-revalidate, no-store"),
    );
    resp.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    resp
}

fn apply_cors_headers(resp: &mut Response, origin: Option<&str>) {
    let Some(orig) = origin else {
        return;
    };
    if let Ok(val) = HeaderValue::from_str(orig) {
        let h = resp.headers_mut();
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, val);
        h.insert(
            header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
            HeaderValue::from_static("true"),
        );
        h.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, PUT, POST, DELETE, HEAD, OPTIONS"),
        );
        h.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static(
                "Authorization, Content-Type, Accept, If-None-Match, If-Match",
            ),
        );
        h.insert(header::VARY, HeaderValue::from_static("Origin"));
    }
}

/// Extract a scoped `sls_<prefix>_<secret>` token from Basic Auth (password or username) or Bearer.
fn extract_sync_token(h: &HeaderMap) -> Option<String> {
    let auth_hdr = h.get(header::AUTHORIZATION)?.to_str().ok()?.trim();
    if let Some(bearer) = auth_hdr
        .strip_prefix("Bearer ")
        .or_else(|| auth_hdr.strip_prefix("bearer "))
    {
        let t = bearer.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    if let Some(b64) = auth_hdr
        .strip_prefix("Basic ")
        .or_else(|| auth_hdr.strip_prefix("basic "))
    {
        let decoded = B64_STD.decode(b64.trim()).ok()?;
        let creds = String::from_utf8(decoded).ok()?;
        let (user, pass) = creds.split_once(':')?;
        if pass.starts_with("sls_") {
            return Some(pass.to_string());
        }
        if user.starts_with("sls_") {
            return Some(user.to_string());
        }
    }
    None
}

async fn auth_couch(
    st: &CouchState,
    h: &HeaderMap,
    db: Option<&str>,
) -> Result<(crate::platform::Tx, SyncPrincipal), Response> {
    let Some(raw) = extract_sync_token(h) else {
        return Err(couch_err(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Name or password is incorrect.",
        ));
    };
    authenticate_sync_token(&st.app, &raw, db)
        .await
        .map_err(map_err)
}

async fn welcome() -> impl IntoResponse {
    Json(json!({
        "couchdb": "Welcome",
        "version": "3.3.3",
        "vendor": { "name": "SynaLogue CouchDB Adapter" },
    }))
}

async fn up() -> impl IntoResponse {
    Json(json!({ "status": "ok" }))
}

async fn session(State(st): State<CouchState>, h: HeaderMap) -> Response {
    match auth_couch(&st, &h, None).await {
        Ok((tx, p)) => {
            let _ = tx.commit().await;
            Json(json!({
                "ok": true,
                "userCtx": { "name": p.prefix, "roles": ["_admin"] },
                "info": { "authentication_handlers": ["default"] },
            }))
            .into_response()
        }
        Err(_) => Json(json!({
            "ok": true,
            "userCtx": { "name": Value::Null, "roles": [] },
            "info": { "authentication_handlers": ["default"] },
        }))
        .into_response(),
    }
}

async fn head_db(State(st): State<CouchState>, h: HeaderMap, Path(db): Path<String>) -> Response {
    match auth_couch(&st, &h, Some(&db)).await {
        Ok((tx, _)) => {
            let _ = tx.commit().await;
            StatusCode::OK.into_response()
        }
        Err(r) => r,
    }
}

async fn get_db(State(st): State<CouchState>, h: HeaderMap, Path(db): Path<String>) -> Response {
    let (mut tx, p) = match auth_couch(&st, &h, Some(&db)).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let stats = match db_stats(&mut tx, &p).await {
        Ok(s) => s,
        Err(e) => return map_err(e),
    };
    if let Err(e) = tx.commit().await {
        return map_err(e.into());
    }
    Json(json!({
        "db_name": p.db_name,
        "doc_count": stats.doc_count,
        "doc_del_count": stats.doc_del_count,
        "update_seq": stats.update_seq,
        "instance_start_time": "0",
        "compact_running": false,
        "purge_seq": 0,
    }))
    .into_response()
}

async fn put_db(State(st): State<CouchState>, h: HeaderMap, Path(db): Path<String>) -> Response {
    let (tx, _p) = match auth_couch(&st, &h, Some(&db)).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let _ = tx.commit().await;
    // Database is already provisioned for this vault; CouchDB returns 412 file_exists on duplicate PUT
    couch_err(
        StatusCode::PRECONDITION_FAILED,
        "file_exists",
        "The database could not be created, the file already exists.",
    )
}

#[derive(Deserialize, Default)]
struct AllDocsParams {
    include_docs: Option<bool>,
    descending: Option<bool>,
    limit: Option<i64>,
    skip: Option<i64>,
    startkey: Option<String>,
    endkey: Option<String>,
    keys: Option<String>,
}

fn unquote_json_string(raw: Option<String>) -> Option<String> {
    raw.map(|s| serde_json::from_str::<String>(&s).unwrap_or(s))
}

async fn get_all_docs(
    State(st): State<CouchState>,
    h: HeaderMap,
    Path(db): Path<String>,
    Query(params): Query<AllDocsParams>,
) -> Response {
    let (mut tx, p) = match auth_couch(&st, &h, Some(&db)).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let keys = params
        .keys
        .as_deref()
        .and_then(|s| serde_json::from_str::<Vec<String>>(s).ok());
    let q = AllDocsQuery {
        keys,
        startkey: unquote_json_string(params.startkey),
        endkey: unquote_json_string(params.endkey),
        limit: params.limit,
        skip: params.skip,
        descending: params.descending.unwrap_or(false),
        include_docs: params.include_docs.unwrap_or(false),
    };
    let res = match all_docs(&mut tx, &p, &q).await {
        Ok(v) => v,
        Err(e) => return map_err(e),
    };
    if let Err(e) = tx.commit().await {
        return map_err(e.into());
    }
    Json(res).into_response()
}

#[derive(Deserialize, Default)]
struct PostAllDocsBody {
    keys: Option<Vec<String>>,
    startkey: Option<String>,
    endkey: Option<String>,
    limit: Option<i64>,
    skip: Option<i64>,
    descending: Option<bool>,
    include_docs: Option<bool>,
}

async fn post_all_docs(
    State(st): State<CouchState>,
    h: HeaderMap,
    Path(db): Path<String>,
    Query(params): Query<AllDocsParams>,
    Json(body): Json<PostAllDocsBody>,
) -> Response {
    let (mut tx, p) = match auth_couch(&st, &h, Some(&db)).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let q = AllDocsQuery {
        keys: body.keys,
        startkey: body
            .startkey
            .or_else(|| unquote_json_string(params.startkey)),
        endkey: body.endkey.or_else(|| unquote_json_string(params.endkey)),
        limit: body.limit.or(params.limit),
        skip: body.skip.or(params.skip),
        descending: body.descending.or(params.descending).unwrap_or(false),
        include_docs: body.include_docs.or(params.include_docs).unwrap_or(false),
    };
    let res = match all_docs(&mut tx, &p, &q).await {
        Ok(v) => v,
        Err(e) => return map_err(e),
    };
    if let Err(e) = tx.commit().await {
        return map_err(e.into());
    }
    Json(res).into_response()
}

async fn post_revs_diff(
    State(st): State<CouchState>,
    h: HeaderMap,
    Path(db): Path<String>,
    Json(req): Json<HashMap<String, Vec<String>>>,
) -> Response {
    let (mut tx, p) = match auth_couch(&st, &h, Some(&db)).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let diff = match revs_diff(&mut tx, &p, &req).await {
        Ok(d) => d,
        Err(e) => return map_err(e),
    };
    if let Err(e) = tx.commit().await {
        return map_err(e.into());
    }
    Json(diff).into_response()
}

#[derive(Deserialize)]
struct BulkDocsIn {
    docs: Vec<Value>,
    #[serde(default = "default_true")]
    new_edits: bool,
}

fn default_true() -> bool {
    true
}

fn parse_replicated_wire_doc(raw: &Value) -> Result<ReplicatedDocIn, Error> {
    let Some(obj) = raw.as_object() else {
        return Err(crate::platform::bad("문서는 JSON 객체여야 합니다."));
    };
    let id = obj
        .get("_id")
        .and_then(Value::as_str)
        .ok_or_else(|| crate::platform::bad("_id가 필요합니다."))?
        .to_string();
    let rev = obj
        .get("_rev")
        .and_then(Value::as_str)
        .ok_or_else(|| crate::platform::bad("new_edits=false에는 _rev가 필요합니다."))?
        .to_string();
    let deleted = obj
        .get("_deleted")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let revisions: Option<WireRevisions> = match obj.get("_revisions") {
        Some(v) => Some(
            serde_json::from_value(v.clone())
                .map_err(|_| crate::platform::bad("_revisions 형식이 올바르지 않습니다."))?,
        ),
        None => None,
    };
    let mut clean: Map<String, Value> = obj.clone();
    clean.remove("_id");
    clean.remove("_rev");
    clean.remove("_revisions");
    Ok(ReplicatedDocIn {
        id,
        rev,
        deleted,
        revisions,
        body: Value::Object(clean),
    })
}

async fn post_bulk_docs(
    State(st): State<CouchState>,
    h: HeaderMap,
    Path(db): Path<String>,
    Json(input): Json<BulkDocsIn>,
) -> Response {
    let (mut tx, p) = match auth_couch(&st, &h, Some(&db)).await {
        Ok(v) => v,
        Err(r) => return r,
    };

    // Held until commit so the winners read below cannot change underneath us.
    let ids: Vec<String> = input
        .docs
        .iter()
        .filter_map(|d| d.get("_id").and_then(Value::as_str).map(str::to_string))
        .collect();
    if let Err(e) = lock_for_write(&mut tx, p.vault_id, &ids).await {
        return map_err(e);
    }

    if !input.new_edits {
        let mut parsed = Vec::with_capacity(input.docs.len());
        let mut errors = Vec::new();
        for raw in &input.docs {
            match parse_replicated_wire_doc(raw) {
                Ok(d) => parsed.push(d),
                Err(e) => {
                    let id = raw
                        .get("_id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    errors.push(json!({ "id": id, "error": "bad_request", "reason": e.1 }));
                }
            }
        }
        if !parsed.is_empty() {
            let before = match winner_revs(&mut tx, &p, &ids).await {
                Ok(b) => b,
                Err(e) => return map_err(e),
            };
            let stored = match bulk_insert_replicated(&mut tx, &p, &parsed).await {
                Ok(stored) => stored,
                Err(e) => return map_err(e),
            };
            let inserted = newly_inserted(stored);
            if let Err(e) = project_couch_writes(&mut tx, &p, &ids, &before, &inserted).await {
                return map_err(e);
            }
        }
        if let Err(e) = commit_checked(tx).await {
            return map_err(e);
        }
        // Standard CouchDB returns [] (or only per-item errors) for new_edits=false
        return (StatusCode::CREATED, Json(Value::Array(errors))).into_response();
    }

    // new_edits = true: per-item ok/conflict results
    let mut out = Vec::with_capacity(input.docs.len());
    let mut written: Vec<String> = Vec::new();
    let before = match winner_revs(&mut tx, &p, &ids).await {
        Ok(b) => b,
        Err(e) => return map_err(e),
    };
    for raw in input.docs {
        let Some(mut obj) = raw.as_object().cloned() else {
            out.push(
                json!({ "error": "bad_request", "reason": "Document must be a JSON object." }),
            );
            continue;
        };
        let id = obj
            .remove("_id")
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_else(|| uuid::Uuid::now_v7().simple().to_string());
        let expected_rev = obj
            .remove("_rev")
            .and_then(|v| v.as_str().map(str::to_string));
        let deleted = obj
            .get("_deleted")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        obj.remove("_revisions");

        match put_item(&mut tx, &p, &id, expected_rev.as_deref(), deleted, obj).await {
            Ok(Ok(res)) => {
                written.push(res.id.clone());
                out.push(json!({ "ok": true, "id": res.id, "rev": res.rev }));
            }
            Ok(Err(e)) => {
                let err_code = match e.0 {
                    StatusCode::CONFLICT => "conflict",
                    s if s.is_server_error() => "internal_server_error",
                    _ => "bad_request",
                };
                out.push(json!({ "id": id, "error": err_code, "reason": e.1 }));
            }
            Err(e) => return map_err(e),
        }
    }

    // new_edits=true builds on the winner, so it cannot leave a losing branch behind.
    if let Err(e) = project_couch_writes(&mut tx, &p, &written, &before, &[]).await {
        return map_err(e);
    }
    if let Err(e) = commit_checked(tx).await {
        return map_err(e);
    }
    (StatusCode::CREATED, Json(Value::Array(out))).into_response()
}

/// `(doc_id, rev)` of the replicated revisions that were not stored before.
fn newly_inserted(stored: Vec<PutResult>) -> Vec<(String, String)> {
    stored
        .into_iter()
        .filter(|r| r.inserted)
        .map(|r| (r.id, r.rev))
        .collect()
}

/// One document of a `new_edits=true` batch in its own SAVEPOINT, so a failed statement
/// cannot take the already accepted documents down with it. The outer `Err` means the
/// transaction is unusable.
async fn put_item(
    tx: &mut crate::platform::Tx,
    p: &SyncPrincipal,
    id: &str,
    expected_rev: Option<&str>,
    deleted: bool,
    body: Map<String, Value>,
) -> Result<Result<PutResult, Error>, Error> {
    sqlx::query("SAVEPOINT couch_put")
        .execute(&mut **tx)
        .await?;
    let outcome = put_new_edit(tx, p, id, expected_rev, deleted, Value::Object(body)).await;
    if outcome.is_err() {
        sqlx::query("ROLLBACK TO SAVEPOINT couch_put")
            .execute(&mut **tx)
            .await?;
    }
    sqlx::query("RELEASE SAVEPOINT couch_put")
        .execute(&mut **tx)
        .await?;
    Ok(outcome)
}

#[derive(Deserialize)]
struct BulkGetQuery {
    revs: Option<bool>,
}

#[derive(Deserialize)]
struct BulkGetIn {
    docs: Vec<BulkGetItem>,
}

#[derive(Deserialize)]
struct BulkGetItem {
    id: String,
    rev: Option<String>,
}

async fn post_bulk_get(
    State(st): State<CouchState>,
    h: HeaderMap,
    Path(db): Path<String>,
    Query(q): Query<BulkGetQuery>,
    Json(input): Json<BulkGetIn>,
) -> Response {
    let (mut tx, p) = match auth_couch(&st, &h, Some(&db)).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let include_revs = q.revs.unwrap_or(false);
    let mut results = Vec::with_capacity(input.docs.len());

    for item in input.docs {
        match get_doc(&mut tx, &p, &item.id, item.rev.as_deref()).await {
            Ok(rec) => {
                let wire_revs = if include_revs {
                    match revisions_for_rev(&mut tx, &p, &rec.id, &rec.rev).await {
                        Ok(wr) => Some(wr),
                        Err(e) => return map_err(e),
                    }
                } else {
                    None
                };
                let doc = format_wire_doc(&rec, wire_revs);
                results.push(json!({
                    "id": item.id,
                    "docs": [{ "ok": doc }],
                }));
            }
            Err(e) => {
                let err_tag = if e.0 == StatusCode::NOT_FOUND {
                    "not_found"
                } else {
                    "bad_request"
                };
                results.push(json!({
                    "id": item.id,
                    "docs": [{
                        "error": {
                            "id": item.id,
                            "rev": item.rev.unwrap_or_else(|| "undefined".into()),
                            "error": err_tag,
                            "reason": "missing",
                        }
                    }],
                }));
            }
        }
    }

    if let Err(e) = tx.commit().await {
        return map_err(e.into());
    }
    Json(json!({ "results": results })).into_response()
}

#[derive(Deserialize, Default)]
struct ChangesParams {
    since: Option<String>,
    limit: Option<i64>,
    include_docs: Option<bool>,
    style: Option<String>,
    revs: Option<bool>,
    feed: Option<String>,
    heartbeat: Option<u64>,
}

#[derive(Deserialize, Default)]
struct ChangesBody {
    doc_ids: Option<Vec<String>>,
    selector: Option<Value>,
    feed: Option<String>,
}

fn parse_since(raw: Option<&str>) -> i64 {
    match raw {
        None | Some("") | Some("0") => 0,
        Some(s) => s.trim_matches('"').parse::<i64>().unwrap_or(0).max(0),
    }
}

async fn get_changes(
    State(st): State<CouchState>,
    h: HeaderMap,
    Path(db): Path<String>,
    Query(q): Query<ChangesParams>,
) -> Response {
    let since = parse_since(q.since.as_deref());
    let style_all = q.style.as_deref() == Some("all_docs");
    let continuous = q.feed.as_deref() == Some("continuous");
    let longpoll = q.feed.as_deref() == Some("longpoll");
    let include_docs = q.include_docs.unwrap_or(false);
    let revs = continuous && q.revs.unwrap_or(false);
    let mut res = match fetch_changes(
        &st,
        &h,
        &db,
        since,
        q.limit,
        include_docs,
        style_all,
        revs,
        None,
        None,
    )
    .await
    {
        Ok(v) => v,
        Err(r) => return r,
    };
    if longpoll {
        let heartbeat = q.heartbeat.unwrap_or(30_000).clamp(1_000, 60_000);
        res = match wait_for_changes(
            &st,
            &h,
            &db,
            since,
            q.limit,
            include_docs,
            style_all,
            revs,
            None,
            None,
            heartbeat,
            res,
        )
        .await
        {
            Ok(v) => v,
            Err(r) => return r,
        };
    }
    if continuous {
        return continuous_changes_response(res);
    }
    Json(res).into_response()
}

async fn post_changes(
    State(st): State<CouchState>,
    h: HeaderMap,
    Path(db): Path<String>,
    Query(q): Query<ChangesParams>,
    Json(body): Json<ChangesBody>,
) -> Response {
    let since = parse_since(q.since.as_deref());
    let style_all = q.style.as_deref() == Some("all_docs");
    let include_docs = q.include_docs.unwrap_or(false);
    let longpoll = q.feed.as_deref().or(body.feed.as_deref()) == Some("longpoll");
    let mut res = match fetch_changes(
        &st,
        &h,
        &db,
        since,
        q.limit,
        include_docs,
        style_all,
        false,
        body.selector.as_ref(),
        body.doc_ids.as_deref(),
    )
    .await
    {
        Ok(v) => v,
        Err(r) => return r,
    };
    if longpoll {
        let heartbeat = q.heartbeat.unwrap_or(30_000).clamp(1_000, 60_000);
        res = match wait_for_changes(
            &st,
            &h,
            &db,
            since,
            q.limit,
            include_docs,
            style_all,
            false,
            body.selector.as_ref(),
            body.doc_ids.as_deref(),
            heartbeat,
            res,
        )
        .await
        {
            Ok(v) => v,
            Err(r) => return r,
        };
    }
    Json(res).into_response()
}

async fn ensure_full_commit(
    State(st): State<CouchState>,
    h: HeaderMap,
    Path(db): Path<String>,
) -> Response {
    let (tx, _p) = match auth_couch(&st, &h, Some(&db)).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let _ = tx.commit().await;
    (
        StatusCode::CREATED,
        Json(json!({ "ok": true, "instance_start_time": "0" })),
    )
        .into_response()
}

async fn compact_db(
    State(st): State<CouchState>,
    h: HeaderMap,
    Path(db): Path<String>,
) -> Response {
    let (tx, _p) = match auth_couch(&st, &h, Some(&db)).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let _ = tx.commit().await;
    (StatusCode::ACCEPTED, Json(json!({ "ok": true }))).into_response()
}

async fn get_local(
    State(st): State<CouchState>,
    h: HeaderMap,
    Path((db, local_id)): Path<(String, String)>,
) -> Response {
    let (mut tx, p) = match auth_couch(&st, &h, Some(&db)).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let full_id = format!("_local/{local_id}");
    let doc = match get_local_doc(&mut tx, &p, &full_id).await {
        Ok(d) => d,
        Err(e) => return map_err(e),
    };
    if let Err(e) = tx.commit().await {
        return map_err(e.into());
    }
    let mut obj = doc.body.as_object().cloned().unwrap_or_default();
    obj.insert("_id".into(), Value::String(doc.id));
    obj.insert("_rev".into(), Value::String(doc.rev));
    Json(Value::Object(obj)).into_response()
}

async fn put_local(
    State(st): State<CouchState>,
    h: HeaderMap,
    Path((db, local_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let (mut tx, p) = match auth_couch(&st, &h, Some(&db)).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let full_id = format!("_local/{local_id}");
    let saved = match put_local_doc(&mut tx, &p, &full_id, body).await {
        Ok(d) => d,
        Err(e) => return map_err(e),
    };
    if let Err(e) = tx.commit().await {
        return map_err(e.into());
    }
    (
        StatusCode::CREATED,
        Json(json!({ "ok": true, "id": saved.id, "rev": saved.rev })),
    )
        .into_response()
}

async fn delete_local(
    State(st): State<CouchState>,
    h: HeaderMap,
    Path((db, local_id)): Path<(String, String)>,
) -> Response {
    let (mut tx, p) = match auth_couch(&st, &h, Some(&db)).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let full_id = format!("_local/{local_id}");
    let res = match delete_local_doc(&mut tx, &p, &full_id).await {
        Ok(v) => v,
        Err(e) => return map_err(e),
    };
    if let Err(e) = tx.commit().await {
        return map_err(e.into());
    }
    Json(res).into_response()
}

#[derive(Deserialize, Default)]
struct GetDocParams {
    rev: Option<String>,
    revs: Option<bool>,
    open_revs: Option<String>,
}

async fn get_document(
    State(st): State<CouchState>,
    h: HeaderMap,
    Path((db, doc_id)): Path<(String, String)>,
    Query(q): Query<GetDocParams>,
) -> Response {
    if let Some(local_id) = doc_id.strip_prefix("_local/") {
        return get_local(State(st), h, Path((db, local_id.to_string()))).await;
    }
    let (mut tx, p) = match auth_couch(&st, &h, Some(&db)).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let include_revs = q.revs.unwrap_or(false);

    if let Some(open) = q.open_revs.as_deref() {
        let mut items = Vec::new();
        if open == "all" {
            let leaves = match get_open_leaves(&mut tx, &p, &doc_id).await {
                Ok(l) => l,
                Err(e) => return map_err(e),
            };
            if leaves.is_empty() {
                return couch_err(StatusCode::NOT_FOUND, "not_found", "missing");
            }
            for rec in leaves {
                let wr = if include_revs {
                    revisions_for_rev(&mut tx, &p, &rec.id, &rec.rev).await.ok()
                } else {
                    None
                };
                items.push(json!({ "ok": format_wire_doc(&rec, wr) }));
            }
        } else {
            let rev_list: Vec<String> = match serde_json::from_str(open) {
                Ok(list) => list,
                Err(_) => {
                    return couch_err(
                        StatusCode::BAD_REQUEST,
                        "bad_request",
                        "Invalid open_revs JSON array.",
                    );
                }
            };
            for r in rev_list {
                match get_doc(&mut tx, &p, &doc_id, Some(&r)).await {
                    Ok(rec) => {
                        let wr = if include_revs {
                            revisions_for_rev(&mut tx, &p, &rec.id, &rec.rev).await.ok()
                        } else {
                            None
                        };
                        items.push(json!({ "ok": format_wire_doc(&rec, wr) }));
                    }
                    Err(_) => items.push(json!({ "missing": r })),
                }
            }
        }
        if let Err(e) = tx.commit().await {
            return map_err(e.into());
        }
        return Json(Value::Array(items)).into_response();
    }

    let rec = match get_doc(&mut tx, &p, &doc_id, q.rev.as_deref()).await {
        Ok(r) => r,
        Err(e) => return map_err(e),
    };
    if q.rev.is_none() && rec.deleted {
        return couch_err(StatusCode::NOT_FOUND, "not_found", "deleted");
    }
    let wr = if include_revs {
        revisions_for_rev(&mut tx, &p, &rec.id, &rec.rev).await.ok()
    } else {
        None
    };
    if let Err(e) = tx.commit().await {
        return map_err(e.into());
    }
    let etag = format!("\"{}\"", rec.rev);
    let mut resp = Json(format_wire_doc(&rec, wr)).into_response();
    if let Ok(val) = HeaderValue::from_str(&etag) {
        resp.headers_mut().insert(header::ETAG, val);
    }
    resp
}

#[derive(Deserialize, Default)]
struct PutDocParams {
    new_edits: Option<bool>,
    rev: Option<String>,
}

async fn put_document(
    State(st): State<CouchState>,
    h: HeaderMap,
    Path((db, doc_id)): Path<(String, String)>,
    Query(q): Query<PutDocParams>,
    Json(body): Json<Value>,
) -> Response {
    if let Some(local_id) = doc_id.strip_prefix("_local/") {
        return put_local(State(st), h, Path((db, local_id.to_string())), Json(body)).await;
    }
    let (mut tx, p) = match auth_couch(&st, &h, Some(&db)).await {
        Ok(v) => v,
        Err(r) => return r,
    };

    let ids = [doc_id.clone()];
    if let Err(e) = lock_for_write(&mut tx, p.vault_id, &ids).await {
        return map_err(e);
    }
    let before = match winner_revs(&mut tx, &p, &ids).await {
        Ok(b) => b,
        Err(e) => return map_err(e),
    };

    if q.new_edits == Some(false) {
        let mut obj = match body.as_object() {
            Some(o) => o.clone(),
            None => {
                return couch_err(
                    StatusCode::BAD_REQUEST,
                    "bad_request",
                    "Document must be a JSON object.",
                );
            }
        };
        obj.insert("_id".into(), Value::String(doc_id.clone()));
        let parsed = match parse_replicated_wire_doc(&Value::Object(obj)) {
            Ok(d) => d,
            Err(e) => return map_err(e),
        };
        let rev = parsed.rev.clone();
        let stored = match bulk_insert_replicated(&mut tx, &p, &[parsed]).await {
            Ok(stored) => stored,
            Err(e) => return map_err(e),
        };
        let inserted = newly_inserted(stored);
        if let Err(e) = project_couch_writes(&mut tx, &p, &ids, &before, &inserted).await {
            return map_err(e);
        }
        if let Err(e) = commit_checked(tx).await {
            return map_err(e);
        }
        return (
            StatusCode::CREATED,
            Json(json!({ "ok": true, "id": doc_id, "rev": rev })),
        )
            .into_response();
    }

    let Some(mut obj) = body.as_object().cloned() else {
        return couch_err(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "Document must be a JSON object.",
        );
    };
    obj.remove("_id");
    let expected_rev = obj
        .remove("_rev")
        .and_then(|v| v.as_str().map(str::to_string))
        .or(q.rev);
    let deleted = obj
        .get("_deleted")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    obj.remove("_revisions");

    let saved = match put_new_edit(
        &mut tx,
        &p,
        &doc_id,
        expected_rev.as_deref(),
        deleted,
        Value::Object(obj),
    )
    .await
    {
        Ok(r) => r,
        Err(e) => return map_err(e),
    };
    if let Err(e) = project_couch_writes(&mut tx, &p, &ids, &before, &[]).await {
        return map_err(e);
    }
    if let Err(e) = commit_checked(tx).await {
        return map_err(e);
    }
    (
        StatusCode::CREATED,
        Json(json!({ "ok": true, "id": saved.id, "rev": saved.rev })),
    )
        .into_response()
}

#[derive(Deserialize, Default)]
struct DeleteDocParams {
    rev: Option<String>,
}

async fn delete_document(
    State(st): State<CouchState>,
    h: HeaderMap,
    Path((db, doc_id)): Path<(String, String)>,
    Query(q): Query<DeleteDocParams>,
) -> Response {
    if let Some(local_id) = doc_id.strip_prefix("_local/") {
        return delete_local(State(st), h, Path((db, local_id.to_string()))).await;
    }
    let (mut tx, p) = match auth_couch(&st, &h, Some(&db)).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let expected_rev = q.rev.or_else(|| {
        h.get(header::IF_MATCH)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim_matches('"').to_string())
    });
    let Some(rev) = expected_rev else {
        return couch_err(
            StatusCode::CONFLICT,
            "conflict",
            "Document update conflict.",
        );
    };
    let ids = [doc_id.clone()];
    if let Err(e) = lock_for_write(&mut tx, p.vault_id, &ids).await {
        return map_err(e);
    }
    let before = match winner_revs(&mut tx, &p, &ids).await {
        Ok(b) => b,
        Err(e) => return map_err(e),
    };
    let saved = match put_new_edit(
        &mut tx,
        &p,
        &doc_id,
        Some(&rev),
        true,
        json!({ "_deleted": true }),
    )
    .await
    {
        Ok(r) => r,
        Err(e) => return map_err(e),
    };
    if let Err(e) = project_couch_writes(&mut tx, &p, &ids, &before, &[]).await {
        return map_err(e);
    }
    if let Err(e) = commit_checked(tx).await {
        return map_err(e);
    }
    Json(json!({ "ok": true, "id": saved.id, "rev": saved.rev })).into_response()
}
