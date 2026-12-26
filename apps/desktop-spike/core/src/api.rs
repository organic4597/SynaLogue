//! The subset of /api/v1 that the React shell needs. Shapes follow src/modules of the server.
use std::collections::HashMap;

use rusqlite::{OptionalExtension, Row, Transaction, params};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{Core, Error, NOW, Result, conflict, new_id, seed};

const ME: &str = "00000000-0000-7000-8000-000000000001";
const SERVER: &str = "00000000-0000-7000-8000-000000000002";
const CHANNEL: &str = "00000000-0000-7000-8000-000000000003";
const WORKSPACE: &str = "00000000-0000-7000-8000-000000000004";
const QUOTA: i64 = 1 << 30;
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

pub struct Response {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

impl Response {
    fn new(status: u16, content_type: &str, body: Vec<u8>) -> Self {
        let headers = HashMap::from([("content-type".into(), content_type.into())]);
        Self {
            status,
            headers,
            body,
        }
    }

    fn json(status: u16, value: &Value) -> Self {
        Self::new(status, "application/json", value.to_string().into_bytes())
    }
}

struct Request<'a> {
    method: &'a str,
    query: HashMap<String, String>,
    headers: &'a HashMap<String, String>,
    body: &'a [u8],
}

impl Request<'_> {
    fn input<'a, T: Deserialize<'a>>(&'a self) -> Result<T> {
        serde_json::from_slice(self.body).map_err(|_| Error::new(400, "입력값을 확인하세요."))
    }

    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.trim())
    }

    fn flag(&self, name: &str) -> bool {
        matches!(self.query.get(name).map(String::as_str), Some("1" | "true"))
    }

    fn pattern(&self) -> Option<String> {
        let q = self.query.get("q")?.trim();
        let escaped = q
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        (!q.is_empty()).then(|| format!("%{escaped}%"))
    }
}

#[derive(Deserialize)]
struct NoteInput {
    title: String,
    body: String,
    #[serde(default)]
    approval_required: bool,
}

struct Note {
    id: String,
    title: String,
    body: String,
    version: i64,
    trashed: bool,
    approval_required: bool,
    vault_path: Option<String>,
    created_at: String,
    updated_at: String,
}

const COLUMNS: &str =
    "id, title, body, version, trashed, approval_required, vault_path, created_at, updated_at";

impl Note {
    fn read(r: &Row) -> rusqlite::Result<Self> {
        Ok(Self {
            id: r.get(0)?,
            title: r.get(1)?,
            body: r.get(2)?,
            version: r.get(3)?,
            trashed: r.get(4)?,
            approval_required: r.get(5)?,
            vault_path: r.get(6)?,
            created_at: r.get(7)?,
            updated_at: r.get(8)?,
        })
    }

    fn json(&self) -> Value {
        json!({
            "id": self.id, "title": self.title, "body": self.body, "body_loaded": true,
            "vault_path": self.vault_path, "updated_at": self.updated_at, "version": self.version,
            "trashed": self.trashed, "owner": true, "approval_required": self.approval_required,
            "can_edit": !self.trashed,
        })
    }

    fn catalog(&self) -> Value {
        json!({
            "id": self.id, "title": self.title, "vault_path": self.vault_path, "trashed": self.trashed,
            "parent_note_id": null, "parent_title": null, "position": 0, "status": "none",
            "due_date": null, "tags": [], "created_at": self.created_at, "updated_at": self.updated_at,
        })
    }
}

fn note(tx: &Transaction, id: &str) -> Result<Note> {
    tx.query_row(
        &format!("SELECT {COLUMNS} FROM notes WHERE id = ?1"),
        [id],
        Note::read,
    )
    .optional()?
    .ok_or_else(missing)
}

fn notes(tx: &Transaction, pattern: Option<String>) -> Result<Vec<Note>> {
    let mut stmt = tx.prepare(&format!(
        "SELECT {COLUMNS} FROM notes WHERE ?1 IS NULL OR title LIKE ?1 ESCAPE '\\' \
         OR body LIKE ?1 ESCAPE '\\' OR vault_path LIKE ?1 ESCAPE '\\' ORDER BY updated_at DESC, id DESC"
    ))?;
    let rows = stmt.query_map([pattern], Note::read)?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn missing() -> Error {
    Error::new(404, "항목을 찾을 수 없습니다.")
}

fn conflict_error(message: &str) -> Error {
    Error::new(409, message)
}

fn title_of(input: &NoteInput) -> Result<&str> {
    let title = input.title.trim();
    if title.is_empty() || title.chars().count() > 200 {
        return Err(Error::new(400, "노트 제목은 1~200자여야 합니다."));
    }
    if input.body.len() > MAX_BODY_BYTES {
        return Err(Error::new(
            400,
            "노트 본문 크기가 허용 한도를 초과했습니다.",
        ));
    }
    Ok(title)
}

fn if_match(req: &Request) -> Result<i64> {
    let raw = req
        .header("If-Match")
        .ok_or_else(|| Error::new(400, "If-Match 헤더가 필요합니다."))?;
    raw.strip_prefix("W/")
        .unwrap_or(raw)
        .trim_matches('"')
        .parse()
        .map_err(|_| Error::new(400, "If-Match 버전 값이 올바르지 않습니다."))
}

fn preferences(tx: &Transaction) -> Result<Value> {
    let mut prefs = json!({
        "theme": "light", "density": "comfortable", "sidebar_collapsed": false,
        "default_channels": {}, "notify_mentions": true, "notify_handoffs": true,
        "start_page": "홈", "font_scale": "normal", "editor_mode": "live", "editor_font": "sans",
        "editor_line_width": "normal", "editor_tab_size": 2, "editor_auto_save_sec": 5,
        "notify_replies": true, "notify_sound": true, "dnd_enabled": false,
        "timeline_default_weeks": 2, "default_daily_hours": 8.0,
    });
    let saved: Option<String> = tx
        .query_row(
            "SELECT value FROM meta WHERE key = 'preferences'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(Ok(Value::Object(saved))) = saved.map(|s| serde_json::from_str(&s)) {
        prefs.as_object_mut().expect("object").extend(saved);
    }
    Ok(prefs)
}

fn me(tx: &Transaction) -> Result<Value> {
    let used: i64 = tx.query_row(
        "SELECT coalesce(sum(length(data)), 0) FROM attachments",
        [],
        |r| r.get(0),
    )?;
    Ok(json!({
        "id": ME, "email": "tester@example.invalid", "username": "tester", "display_name": "시험 사용자",
        "bio": "", "avatar_color": null, "avatar_url": null, "operator": false,
        "used": used, "quota": QUOTA, "preferences": preferences(tx)?,
    }))
}

fn attachments(tx: &Transaction, note_id: &str) -> Result<Value> {
    if note(tx, note_id)?.trashed {
        return Err(conflict_error(
            "휴지통에 있는 노트에서는 첨부파일을 조회할 수 없습니다.",
        ));
    }
    let mut stmt = tx.prepare(
        "SELECT id, filename, content_type, length(data), created_at FROM attachments WHERE note_id = ?1",
    )?;
    let list = stmt
        .query_map([note_id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?, "note_id": note_id, "filename": r.get::<_, String>(1)?,
                "content_type": r.get::<_, String>(2)?, "size_bytes": r.get::<_, i64>(3)?,
                "created_at": r.get::<_, String>(4)?, "uploader_username": "tester",
                "uploader_display_name": "시험 사용자",
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let used: i64 = list.iter().filter_map(|a| a["size_bytes"].as_i64()).sum();
    Ok(json!({"attachments": list, "quota": {
        "quota_bytes": QUOTA, "used_bytes": used, "reserved_bytes": 0,
        "remaining_bytes": QUOTA - used, "max_file_bytes": 100 * 1024 * 1024,
    }}))
}

fn download(tx: &Transaction, note_id: &str, id: &str) -> Result<Response> {
    if note(tx, note_id)?.trashed {
        return Err(conflict_error(
            "휴지통에 있는 노트의 첨부파일은 다운로드할 수 없습니다.",
        ));
    }
    let data: Vec<u8> = tx
        .query_row(
            "SELECT data FROM attachments WHERE id = ?1 AND note_id = ?2",
            [id, note_id],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(missing)?;
    Ok(Response::new(200, "application/octet-stream", data))
}

const MESSAGE_COLUMNS: &str = "id, body, reply_to, created_at, seq";

fn message(r: &Row) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>(0)?, "author_id": ME, "agent_session_id": null, "agent": null,
        "body": r.get::<_, String>(1)?, "reply_to": r.get::<_, Option<String>>(2)?,
        "created_at": r.get::<_, String>(3)?, "seq": r.get::<_, i64>(4)?,
    }))
}

fn post_message(tx: &Transaction, req: &Request) -> Result<Value> {
    #[derive(Deserialize)]
    struct Input {
        body: String,
        reply_to: Option<String>,
        client_id: String,
    }
    let x: Input = req.input()?;
    if x.body.trim().is_empty() || x.body.chars().count() > 10_000 {
        return Err(Error::new(400, "메시지는 1~10000자여야 합니다."));
    }
    tx.execute(
        &format!(
            "INSERT OR IGNORE INTO messages SELECT ?1, ?2, ?3, ?4, coalesce(max(seq), 0) + 1, {NOW} FROM messages"
        ),
        params![new_id(), x.body, x.reply_to, x.client_id],
    )?;
    Ok(tx.query_row(
        &format!("SELECT {MESSAGE_COLUMNS} FROM messages WHERE client_id = ?1"),
        [x.client_id],
        message,
    )?)
}

fn empty_notifications() -> Value {
    json!({
        "items": [], "unread_count": 0, "muted_unread_count": 0, "muted_channels": [],
        "counts": {"all": 0, "mention": 0, "reply": 0, "task": 0, "friend_request": 0,
                   "message": 0, "group_invite": 0, "friend_accept": 0},
        "synced_at": "1970-01-01T00:00:00Z", "ok": true, "updated": 0,
    })
}

fn route(tx: &Transaction, parts: &[&str], req: &Request) -> Result<Option<Response>> {
    let value = match (req.method, parts) {
        ("GET", ["me"]) => me(tx)?,
        ("PATCH", ["me", "preferences"]) => {
            let mut prefs = preferences(tx)?;
            let change: serde_json::Map<String, Value> = req.input()?;
            prefs.as_object_mut().expect("object").extend(change);
            tx.execute(
                "INSERT OR REPLACE INTO meta VALUES('preferences', ?1)",
                [prefs.to_string()],
            )?;
            prefs
        }
        ("POST", ["login" | "logout"]) => json!({}),
        ("GET", ["oauth", "providers"]) => json!([]),
        ("GET", ["me", "agents"]) => json!({"agents": []}),

        ("GET", ["notes"]) => {
            let summary = req.flag("summary");
            let list = notes(tx, req.pattern())?
                .into_iter()
                .map(|n| {
                    let mut v = n.json();
                    if summary {
                        v["body"] = json!("");
                        v["body_loaded"] = json!(false);
                    }
                    v
                })
                .collect();
            Value::Array(list)
        }
        ("POST", ["notes"]) => {
            let x: NoteInput = req.input()?;
            let id = seed::insert_note(tx, title_of(&x)?, &x.body, 0)?;
            tx.execute(
                "UPDATE notes SET approval_required = ?2 WHERE id = ?1",
                params![id, x.approval_required],
            )?;
            note(tx, &id)?.json()
        }
        ("GET", ["notes", id]) => note(tx, id)?.json(),
        ("PUT", ["notes", id]) => {
            let x: NoteInput = req.input()?;
            let title = title_of(&x)?;
            let expected = if_match(req)?;
            let old = note(tx, id)?;
            if old.trashed {
                return Err(conflict_error("휴지통에 있는 노트는 편집할 수 없습니다."));
            }
            if old.approval_required {
                return Err(conflict_error(
                    "승인이 필요한 노트는 직접 수정할 수 없습니다.",
                ));
            }
            if expected != old.version {
                return Err(conflict_error(
                    "노트 버전이 충돌했습니다. 최신 내용을 확인하세요.",
                ));
            }
            if title != old.title || x.body != old.body {
                conflict::save(tx, id, title, &x.body)?;
            }
            note(tx, id)?.json()
        }
        ("DELETE", ["notes", id]) => {
            let old = note(tx, id)?;
            if !old.trashed {
                return Err(conflict_error("먼저 문서를 휴지통으로 이동하세요."));
            }
            // An unresolved server copy survives the delete in the recovery list.
            let server: Option<(String, String)> = tx
                .query_row(
                    "SELECT title, body FROM conflicts WHERE note_id = ?1",
                    [id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            if let Some((title, body)) = server {
                conflict::keep(tx, id, &title, &body)?;
                conflict::keep(tx, id, &old.title, &old.body)?;
            }
            for sql in [
                "DELETE FROM conflicts WHERE note_id = ?1",
                "DELETE FROM attachments WHERE note_id = ?1",
                "DELETE FROM versions WHERE note_id = ?1",
                "DELETE FROM notes WHERE id = ?1",
            ] {
                tx.execute(sql, [id])?;
            }
            json!({"deleted": true, "id": id})
        }
        ("POST", ["notes", id, "trash"]) => {
            #[derive(Deserialize)]
            struct Input {
                trashed: bool,
            }
            let x: Input = req.input()?;
            note(tx, id)?;
            tx.execute(
                &format!("UPDATE notes SET trashed = ?2, updated_at = {NOW} WHERE id = ?1"),
                params![id, x.trashed],
            )?;
            note(tx, id)?.json()
        }
        ("GET", ["notes", id, "versions"]) => {
            note(tx, id)?;
            let mut stmt = tx.prepare(
                "SELECT version, title, body FROM versions WHERE note_id = ?1 ORDER BY version DESC",
            )?;
            let rows = stmt.query_map([id], |r| {
                Ok(
                    json!({"version": r.get::<_, i64>(0)?, "title": r.get::<_, String>(1)?,
                          "body": r.get::<_, String>(2)?}),
                )
            })?;
            Value::Array(rows.collect::<rusqlite::Result<_>>()?)
        }
        // A single local user: the lease is always granted.
        ("POST", ["notes", id, "edit-leases"]) | ("PUT", ["notes", id, "edit-leases", _]) => {
            let n = note(tx, id)?;
            if n.trashed || n.approval_required {
                return Err(conflict_error("지금은 편집할 수 없는 노트입니다."));
            }
            let lease = parts.get(3).map_or_else(new_id, |l| l.to_string());
            json!({"id": lease, "fencing": 1, "version": n.version})
        }
        ("DELETE", ["notes", _, "edit-leases", _]) => json!({"released": true}),
        ("GET", ["notes", id, "attachments"]) => attachments(tx, id)?,
        ("GET", ["notes", id, "attachments", file]) => return download(tx, id, file).map(Some),
        ("GET", ["notes", _, "shares" | "proposals"]) => json!([]),

        ("GET", ["drafts"]) => {
            let mut stmt = tx.prepare("SELECT target, body FROM drafts")?;
            let rows = stmt.query_map([], |r| {
                Ok(json!({"target": r.get::<_, String>(0)?, "body": r.get::<_, String>(1)?}))
            })?;
            Value::Array(rows.collect::<rusqlite::Result<_>>()?)
        }
        ("PUT", ["drafts"]) => {
            #[derive(Deserialize)]
            struct Input {
                target: String,
                body: String,
            }
            let x: Input = req.input()?;
            if x.body.is_empty() {
                tx.execute("DELETE FROM drafts WHERE target = ?1", [&x.target])?;
                json!({"target": x.target, "deleted": true})
            } else {
                tx.execute(
                    "INSERT OR REPLACE INTO drafts VALUES(?1, ?2)",
                    [&x.target, &x.body],
                )?;
                json!({"target": x.target, "body": x.body})
            }
        }

        ("GET", ["catalog", view @ ("items" | "tree")]) => {
            let trashed = req.flag("include_trashed");
            let q = req.query.get("q").map(|q| q.trim().to_lowercase());
            let items: Vec<Value> = notes(tx, None)?
                .iter()
                .filter(|n| trashed || !n.trashed)
                .filter(|n| {
                    q.as_ref()
                        .is_none_or(|q| n.title.to_lowercase().contains(q))
                })
                .map(Note::catalog)
                .collect();
            if *view == "tree" {
                json!({"items": items})
            } else {
                json!({"total": items.len(), "items": items, "tags": []})
            }
        }
        ("GET", ["catalog", "views"]) => json!({"views": []}),
        ("POST", ["catalog", "notes", id, "move"]) => {
            #[derive(Deserialize)]
            struct Input {
                vault_path: Option<String>,
                title: Option<String>,
            }
            let x: Input = req.input()?;
            note(tx, id)?;
            if let Some(title) = x.title.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
                tx.execute(
                    &format!("UPDATE notes SET title = ?2, updated_at = {NOW} WHERE id = ?1"),
                    [id, title],
                )?;
            }
            if let Some(path) = x.vault_path {
                let mut path = path.trim_matches('/').to_string();
                if !path.is_empty() && !path.to_lowercase().ends_with(".md") {
                    path += ".md";
                }
                tx.execute(
                    "UPDATE notes SET vault_path = nullif(?2, '') WHERE id = ?1",
                    [id, path.as_str()],
                )?;
            }
            note(tx, id)?.catalog()
        }

        ("GET", ["servers"]) => json!([{"id": SERVER, "name": "시험 서버", "owner_id": ME}]),
        ("GET", ["servers", SERVER]) => json!({
            "members": [{"id": ME, "username": "tester", "display_name": "시험 사용자",
                         "role_title": "리드", "daily_capacity_hours": 8.0}],
            "projects": [],
            "channels": [{"id": CHANNEL, "name": "일반", "project_id": null}],
            "tasks": [], "activity": [],
        }),
        ("GET", ["servers", SERVER, "agents" | "handoffs"]) => json!([]),
        ("GET", ["servers", SERVER, "channels", CHANNEL, "messages"]) => {
            let mut stmt = tx.prepare(&format!(
                "SELECT * FROM (SELECT {MESSAGE_COLUMNS} FROM messages \
                 WHERE ?1 IS NULL OR body LIKE ?1 ESCAPE '\\' ORDER BY seq DESC LIMIT 200) ORDER BY seq"
            ))?;
            let rows = stmt.query_map([req.pattern()], message)?;
            Value::Array(rows.collect::<rusqlite::Result<_>>()?)
        }
        ("POST", ["servers", SERVER, "channels", CHANNEL, "messages"]) => post_message(tx, req)?,
        ("POST", ["servers", SERVER, "channels", CHANNEL, "read"]) => json!({}),

        ("GET", ["notifications"]) | ("POST", ["notifications", "read" | "read-all"]) => {
            empty_notifications()
        }
        ("GET", ["notifications", "summary"]) => empty_notifications(),
        ("GET", ["social", "friends"]) => json!({"friends": []}),
        ("GET", ["social", "requests"]) => json!({"incoming": [], "outgoing": []}),
        ("GET", ["social", "blocks"]) => json!({"blocks": []}),
        ("GET", ["social", "conversations"]) => json!({"conversations": []}),
        ("GET" | "PATCH", ["social", "presence"])
        | ("POST", ["social", "presence", "heartbeat"]) => {
            json!({"mode": "auto", "status": "online"})
        }
        ("GET", ["workspace"]) => json!({
            "workspaces": [{"id": WORKSPACE, "name": "내 워크스페이스", "sort_key": 0}],
            "folders": [], "tasks": [],
        }),
        ("GET", ["workspace", "folders"]) => json!({"folders": []}),
        ("GET", ["workspace", "tasks"]) => json!({"tasks": []}),
        (
            "GET",
            [
                "servers",
                SERVER,
                "channels",
                CHANNEL,
                "messages",
                _,
                "files",
            ],
        ) => {
            json!({"files": [], "can_upload": false})
        }
        ("GET", ["servers", SERVER, "agent-settings"]) => json!({
            "server_id": SERVER, "max_agents_per_user": 0, "rate_limit_per_min": 0,
            "max_consecutive_agent_turns": 0, "max_handoff_depth": 0, "kill_switch": false,
        }),
        ("GET", ["me", "settings"]) => {
            let profile = me(tx)?;
            json!({"preferences": profile["preferences"], "profile": profile, "sessions": []})
        }
        ("GET", ["support", "grants"]) => json!({"grants": []}),
        ("GET", ["support", "operators"]) => json!({"operators": []}),
        ("GET", ["search", "scopes"]) => json!({"servers": []}),
        ("GET", ["search" | "bookmarks"]) => json!({"items": [], "has_more": false}),
        _ => return Ok(None),
    };
    Ok(Some(Response::json(200, &value)))
}

impl Core {
    /// `path` begins with /api/ and includes the query.
    pub fn api(
        &self,
        method: &str,
        path: &str,
        headers: &HashMap<String, String>,
        body: &[u8],
    ) -> Response {
        let (path, query) = path.split_once('?').unwrap_or((path, ""));
        let req = Request {
            method,
            query: form_urlencoded::parse(query.as_bytes())
                .into_owned()
                .collect(),
            headers,
            body,
        };
        let parts: Vec<&str> = path
            .strip_prefix("/api/v1/")
            .map_or_else(Vec::new, |p| p.split('/').collect());
        match self.write(|tx| route(tx, &parts, &req)) {
            Ok(Some(response)) => response,
            Ok(None) => {
                eprintln!("unhandled {method} {path}");
                let status = if method == "GET" { 404 } else { 501 };
                Response::json(
                    status,
                    &json!({"error": "시험 앱에서 지원하지 않는 기능입니다."}),
                )
            }
            Err(e) => Response::json(e.status, &json!({"error": e.message})),
        }
    }
}
