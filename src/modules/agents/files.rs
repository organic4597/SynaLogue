//! Agent file tools: `.md` upload, list and read.
//!
//! An agent creates notes only inside 문서함 folders its owner granted, and
//! reaches notes by those folders or explicitly allowed IDs. Nothing creates a
//! folder. Channel attachments follow the channel/project scope. No delete.

use serde_json::{Value, json};
use uuid::Uuid;

use super::queue::enqueue_message_events;
use super::registry::{
    agent_note_predicate, enforce_agent_channel_scope, enforce_agent_note_scope,
    enforce_agent_rate_limit,
};
use crate::modules::documents::catalog::validate_vault_rel_path;
use crate::modules::team::files::attach_channel_file;
use crate::platform::{Actor, AgentContext, Error, Tx, bad, conflict, forbidden, missing};

pub(super) const MAX_AGENT_FILE_BYTES: usize = 1024 * 1024;

fn require(agent: &AgentContext, scope: &str) -> Result<(), Error> {
    if agent.has_scope(scope) {
        Ok(())
    } else {
        Err(forbidden())
    }
}

/// `.md` name and plain UTF-8 text: the only thing an agent may upload.
fn markdown(args: &Value) -> Result<(&str, &str, &str), Error> {
    let name = args
        .get("filename")
        .and_then(Value::as_str)
        .ok_or_else(|| bad("filename이 필요합니다."))?;
    let hidden = |c: char| {
        c.is_control()
            || matches!(c, '/' | '\\' | '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}')
    };
    let stem = name
        .len()
        .checked_sub(3)
        .filter(|&cut| name.is_char_boundary(cut) && name[cut..].eq_ignore_ascii_case(".md"))
        .map(|cut| &name[..cut]);
    let Some(stem) = stem else {
        return Err(bad("에이전트는 .md 파일만 올릴 수 있습니다."));
    };
    if stem.trim().is_empty()
        || name.trim() != name
        || name.starts_with('.')
        || name.len() > 255
        || stem.chars().count() > 200
        || name.chars().any(hidden)
        || synalogue_vault_core::validate_name(name).is_err()
    {
        return Err(bad("올바른 파일 이름이 아닙니다."));
    }
    let content = args
        .get("content")
        .and_then(Value::as_str)
        .ok_or_else(|| bad("content가 필요합니다."))?;
    if content.is_empty() || content.len() > MAX_AGENT_FILE_BYTES {
        return Err(bad("파일 내용은 1바이트 이상 1MiB 이하여야 합니다."));
    }
    if content.starts_with("%PDF-")
        || content
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r'))
    {
        return Err(bad("텍스트가 아닌 내용은 올릴 수 없습니다."));
    }
    Ok((name, stem, content))
}

fn optional_uuid(args: &Value, key: &str) -> Result<Option<Uuid>, Error> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_str()
            .and_then(|s| Uuid::parse_str(s.trim()).ok())
            .map(Some)
            .ok_or_else(|| bad("UUID 형식이 올바르지 않습니다.")),
    }
}

/// Insert a channel message authored by this agent. Callers enforce scope and limits.
pub(super) async fn post_channel_message(
    tx: &mut Tx,
    actor: &Actor,
    sid: Uuid,
    cid: Uuid,
    body: &str,
    reply_to: Option<Uuid>,
) -> Result<(Uuid, i64, Vec<Uuid>), Error> {
    let agent_id = actor.agent_id().ok_or_else(forbidden)?;
    let archived: Option<bool> = sqlx::query_scalar(
        "SELECT COALESCE(p.archived, false)
         FROM app.team_channels c
         LEFT JOIN app.team_projects p ON p.id = c.project_id
         WHERE c.id = $1 AND c.server_id = $2",
    )
    .bind(cid)
    .bind(sid)
    .fetch_optional(&mut **tx)
    .await?;
    match archived {
        None => return Err(missing()),
        Some(true) => return Err(conflict("보관된 프로젝트는 읽기 전용입니다.")),
        Some(false) => {}
    }

    let seq: i64 = sqlx::query_scalar(
        "INSERT INTO app.team_channel_seqs (channel_id, last_seq)
         VALUES ($1, 1)
         ON CONFLICT (channel_id)
         DO UPDATE SET last_seq = app.team_channel_seqs.last_seq + 1
         RETURNING last_seq",
    )
    .bind(cid)
    .fetch_one(&mut **tx)
    .await?;

    let msg_id: Uuid = sqlx::query_scalar(
        "INSERT INTO app.team_messages
           (server_id, channel_id, author_id, agent_session_id, body, reply_to, client_id, seq)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id",
    )
    .bind(sid)
    .bind(cid)
    .bind(actor.user_id)
    .bind(agent_id)
    .bind(body)
    .bind(reply_to)
    .bind(Uuid::new_v4())
    .bind(seq)
    .fetch_one(&mut **tx)
    .await?;

    let notified = enqueue_message_events(
        tx,
        sid,
        cid,
        msg_id,
        reply_to,
        actor.user_id,
        Some(agent_id),
        body,
    )
    .await?;
    Ok((msg_id, seq, notified))
}

pub(super) async fn upload(
    tx: &mut Tx,
    actor: &Actor,
    args: &Value,
) -> Result<(Value, Vec<Uuid>), Error> {
    let agent = actor.agent.as_ref().ok_or_else(forbidden)?;
    require(agent, "files:write")?;
    let (name, stem, content) = markdown(args)?;
    let folder = match args.get("folder") {
        None | Some(Value::Null) => None,
        Some(v) => Some(v.as_str().ok_or_else(|| bad("folder는 문자열입니다."))?),
    };
    match optional_uuid(args, "channel_id")? {
        Some(_) if folder.is_some() => Err(bad("folder와 channel_id 중 하나만 지정하세요.")),
        Some(cid) => attach(tx, actor, agent, cid, name, content, args).await,
        None => {
            let note = save_note(tx, actor, folder, stem, content, false).await?;
            Ok((note, Vec::new()))
        }
    }
}

async fn attach(
    tx: &mut Tx,
    actor: &Actor,
    agent: &AgentContext,
    cid: Uuid,
    name: &str,
    content: &str,
    args: &Value,
) -> Result<(Value, Vec<Uuid>), Error> {
    let sid = agent.server_id;
    let reply_to = optional_uuid(args, "reply_to")?;
    let body = args
        .get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map_or_else(|| format!("파일 첨부: {name}"), str::to_string);
    if body.chars().count() > 10_000 {
        return Err(bad("메시지는 10000자 이하이어야 합니다."));
    }
    // An attachment is a message, so both scopes are needed.
    enforce_agent_channel_scope(tx, actor, sid, cid, "chat:write").await?;
    enforce_agent_rate_limit(tx, actor).await?;
    super::registry::enforce_agent_turn_limit(tx, actor, sid, cid, reply_to).await?;

    // The sequence row lock taken here also serializes the duplicate check.
    let (mid, seq, notified) = post_channel_message(tx, actor, sid, cid, &body, reply_to).await?;
    let duplicate: bool = sqlx::query_scalar(
        "SELECT EXISTS (
           SELECT 1 FROM app.team_files f
           JOIN app.team_messages m ON m.id = f.message_id
           WHERE f.channel_id = $1 AND f.agent_session_id = $2 AND lower(f.filename) = lower($3)
             AND f.sha256 = encode(sha256($4), 'hex') AND m.deleted_at IS NULL)",
    )
    .bind(cid)
    .bind(agent.session_id)
    .bind(name)
    .bind(content.as_bytes())
    .fetch_one(&mut **tx)
    .await?;
    if duplicate {
        return Err(conflict(
            "같은 이름과 내용의 파일을 이 채널에 이미 올렸습니다.",
        ));
    }
    let file_id = attach_channel_file(
        tx,
        sid,
        cid,
        mid,
        actor.user_id,
        agent.session_id,
        name,
        "text/markdown",
        content.as_bytes(),
    )
    .await?;
    let mut notify = vec![cid];
    notify.extend(notified);
    Ok((
        json!({
            "file_id": file_id,
            "channel_id": cid,
            "message_id": mid,
            "seq": seq,
            "filename": name,
            "link": format!("#서버/{sid}/{cid}"),
        }),
        notify,
    ))
}

/// The requested folder, which must be an existing one inside a grant.
async fn granted_folder(
    tx: &mut Tx,
    agent: &AgentContext,
    owner: Uuid,
    requested: Option<&str>,
) -> Result<String, Error> {
    let grants: Vec<String> =
        sqlx::query_scalar("SELECT allowed_folders FROM app.agent_sessions WHERE id = $1")
            .bind(agent.session_id)
            .fetch_one(&mut **tx)
            .await?;
    if grants.is_empty() {
        return Err(bad(
            "소유자가 이 에이전트에 지정한 문서함 폴더가 없어 문서를 만들 수 없습니다. 웹의 에이전트 설정에서 폴더를 지정해 달라고 요청하세요.",
        ));
    }
    let requested = requested
        .filter(|f| !f.trim().is_empty())
        .ok_or_else(|| bad("문서를 만들 folder를 지정하세요(list_files의 folders 참고)."))?;
    let folder = validate_vault_rel_path(requested, false)?;
    let inside = grants.iter().any(|g| {
        folder
            .strip_prefix(g.as_str())
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    });
    if !inside {
        return Err(bad(
            "소유자가 지정한 폴더 안에서만 문서를 만들 수 있습니다.",
        ));
    }
    let exists: bool = sqlx::query_scalar("SELECT app.library_folder_has_content($1, $2, '')")
        .bind(owner)
        .bind(&folder)
        .fetch_one(&mut **tx)
        .await?;
    if !exists {
        return Err(bad(
            "문서함에 없는 폴더입니다. 폴더는 자동으로 만들지 않습니다.",
        ));
    }
    Ok(folder)
}

/// Create a note inside a granted folder (`upload_file` and `create_note`).
pub(super) async fn save_note(
    tx: &mut Tx,
    actor: &Actor,
    folder: Option<&str>,
    title: &str,
    content: &str,
    approval_required: bool,
) -> Result<Value, Error> {
    let agent = actor.agent.as_ref().ok_or_else(forbidden)?;
    require(agent, "files:write")?;
    let uid = actor.user_id;
    let folder = granted_folder(tx, agent, uid, folder).await?;
    let file_name = format!("{title}.md");
    let path = format!("{folder}/{file_name}");
    if title.trim().is_empty()
        || title.starts_with('.')
        || title.contains(['/', '\\'])
        || title.chars().count() > 200
        || synalogue_vault_core::validate_name(&file_name).is_err()
        || path.len() > 1024
        || synalogue_vault_core::VaultPath::parse(&path).is_err()
    {
        return Err(bad("올바른 폴더/파일 경로 형식이 아닙니다."));
    }
    enforce_agent_rate_limit(tx, actor).await?;
    // Same lock as catalog moves, so two writers cannot take one path.
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('app.note_catalog:' || $1::text, 0))",
    )
    .bind(uid)
    .execute(&mut **tx)
    .await?;
    let taken: bool = sqlx::query_scalar(
        "SELECT EXISTS (
           SELECT 1 FROM app.couch_note_links l JOIN app.notes n ON n.id = l.note_id
           WHERE l.owner_id = $1 AND n.trashed_at IS NULL AND lower(l.path) = lower($2))",
    )
    .bind(uid)
    .bind(&path)
    .fetch_one(&mut **tx)
    .await?;
    if taken {
        return Err(conflict(
            "같은 폴더에 같은 이름의 문서가 이미 있습니다. 새로 만들지 말고 기존 문서를 고치세요.",
        ));
    }
    let vault_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM app.vaults WHERE owner_user_id = $1 ORDER BY created_at ASC LIMIT 1",
    )
    .bind(uid)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(missing)?;
    let nid: Uuid = sqlx::query_scalar(
        "INSERT INTO app.notes (vault_id, owner_id, title, body, version, approval_required)
         VALUES ($1, $2, $3, $4, 1, $5) RETURNING id",
    )
    .bind(vault_id)
    .bind(uid)
    .bind(title)
    .bind(content)
    .bind(approval_required)
    .fetch_one(&mut **tx)
    .await?;
    sqlx::query(
        "INSERT INTO app.note_versions (note_id, note_owner_id, version, title, body, author_id, agent_session_id)
         VALUES ($1, $4, 1, $2, $3, $4, $5)",
    )
    .bind(nid)
    .bind(title)
    .bind(content)
    .bind(uid)
    .bind(agent.session_id)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "INSERT INTO app.couch_note_links (vault_id, owner_id, doc_id, note_id, path, updated_at)
         VALUES ($1, $2, $3, $4, $5, now())",
    )
    .bind(vault_id)
    .bind(uid)
    .bind(format!("note:{nid}"))
    .bind(nid)
    .bind(&path)
    .execute(&mut **tx)
    .await
    .map_err(|e| match e.as_database_error() {
        Some(d) if d.is_unique_violation() => {
            conflict("같은 경로를 다른 문서(휴지통 포함)가 쓰고 있습니다.")
        }
        _ => e.into(),
    })?;
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, 'agent.file.upload', $2)")
        .bind(uid)
        .bind(nid)
        .execute(&mut **tx)
        .await?;
    crate::modules::couchdb::projection::publish_native_note_if_synced(tx, uid, nid).await?;
    Ok(json!({
        "id": nid,
        "note_id": nid,
        "title": title,
        "version": 1,
        "filename": file_name,
        "vault_path": path,
        "link": format!("#문서/{nid}"),
    }))
}

pub(super) async fn list(tx: &mut Tx, actor: &Actor, args: &Value) -> Result<Value, Error> {
    let agent = actor.agent.as_ref().ok_or_else(forbidden)?;
    require(agent, "files:read")?;
    if let Some(cid) = optional_uuid(args, "channel_id")? {
        enforce_agent_channel_scope(tx, actor, agent.server_id, cid, "chat:read").await?;
        let files: Value = sqlx::query_scalar(
            "SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.created_at DESC), '[]'::jsonb) FROM (
               SELECT f.id AS file_id, f.message_id, f.filename, f.size_bytes, f.agent_session_id,
                      f.created_at
               FROM app.team_files f
               JOIN app.team_messages m ON m.id = f.message_id AND m.deleted_at IS NULL
               WHERE f.server_id = $1 AND f.channel_id = $2
               ORDER BY f.created_at DESC LIMIT 100) x",
        )
        .bind(agent.server_id)
        .bind(cid)
        .fetch_one(&mut **tx)
        .await?;
        return Ok(json!({ "channel_id": cid, "files": files }));
    }
    let files: Value = sqlx::query_scalar(concat!(
        "SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.updated_at DESC), '[]'::jsonb) FROM (
           SELECT n.id AS file_id, n.title, l.path AS vault_path,
                  octet_length(n.body) AS size_bytes, n.updated_at
           FROM app.notes n
           LEFT JOIN app.couch_note_links l ON l.note_id = n.id AND l.owner_id = n.owner_id
           WHERE n.trashed_at IS NULL AND ",
        agent_note_predicate!(),
        " ORDER BY n.updated_at DESC LIMIT 200) x"
    ))
    .bind(&agent.allowed_note_ids)
    .bind(false)
    .bind(true)
    .bind(actor.user_id)
    .bind(agent.session_id)
    .fetch_one(&mut **tx)
    .await?;
    let folders: Vec<String> =
        sqlx::query_scalar("SELECT allowed_folders FROM app.agent_sessions WHERE id = $1")
            .bind(agent.session_id)
            .fetch_one(&mut **tx)
            .await?;
    Ok(json!({ "files": files, "folders": folders }))
}

pub(super) async fn read(tx: &mut Tx, actor: &Actor, args: &Value) -> Result<Value, Error> {
    let agent = actor.agent.as_ref().ok_or_else(forbidden)?;
    require(agent, "files:read")?;
    let id = optional_uuid(args, "file_id")?.ok_or_else(|| bad("file_id가 필요합니다."))?;
    let (filename, data): (String, Vec<u8>) = if let Some(cid) = optional_uuid(args, "channel_id")?
    {
        enforce_agent_channel_scope(tx, actor, agent.server_id, cid, "chat:read").await?;
        sqlx::query_as(
            "SELECT f.filename, CASE WHEN f.size_bytes <= $4 THEN f.data ELSE ''::bytea END
                 FROM app.team_files f
                 JOIN app.team_messages m ON m.id = f.message_id AND m.deleted_at IS NULL
                 WHERE f.id = $1 AND f.channel_id = $2 AND f.server_id = $3",
        )
        .bind(id)
        .bind(cid)
        .bind(agent.server_id)
        .bind(MAX_AGENT_FILE_BYTES as i64)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(missing)?
    } else {
        // Not there and not allowed look the same.
        enforce_agent_note_scope(tx, actor, id, false)
            .await
            .map_err(|_| missing())?;
        let (name, body): (String, String) = sqlx::query_as(
            "SELECT title || '.md', body FROM app.notes WHERE id = $1 AND trashed_at IS NULL",
        )
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(missing)?;
        (name, body.into_bytes())
    };
    let text = String::from_utf8(data)
        .ok()
        .filter(|t| !t.is_empty() && t.len() <= MAX_AGENT_FILE_BYTES && !t.contains('\0'))
        .ok_or_else(|| bad("1MiB 이하의 텍스트 파일만 읽을 수 있습니다."))?;
    Ok(json!({ "file_id": id, "filename": filename, "content": text }))
}
