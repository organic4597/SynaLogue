use axum::Router;
use axum::routing::{get, patch, post, put};
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

use crate::platform::{App, Error, bad, missing};

mod messages;
mod moderation;
mod reactions;
mod read;

pub(crate) fn routes() -> Router<App> {
    Router::new()
        .route("/servers/{sid}/channels/{cid}/pins", get(read::list_pins))
        .route(
            "/servers/{sid}/channels/{cid}/topics",
            get(read::list_topics),
        )
        .route(
            "/servers/{sid}/channels/{cid}/messages/{mid}/thread",
            get(read::get_thread),
        )
        .route(
            "/servers/{sid}/channels/{cid}/messages/{mid}",
            patch(messages::edit_message).delete(messages::delete_message),
        )
        .route(
            "/servers/{sid}/channels/{cid}/messages/{mid}/reactions",
            post(reactions::add_reaction).delete(reactions::remove_reaction),
        )
        .route(
            "/servers/{sid}/channels/{cid}/messages/{mid}/pin",
            put(moderation::pin_message).delete(moderation::unpin_message),
        )
        .route(
            "/servers/{sid}/channels/{cid}/messages/{mid}/topic/resolve",
            post(moderation::resolve_topic),
        )
        .route(
            "/servers/{sid}/channels/{cid}/messages/{mid}/topic/reopen",
            post(moderation::reopen_topic),
        )
}

pub(super) struct ChannelCtx {
    pub(super) archived: bool,
    pub(super) is_owner: bool,
}

pub(super) struct MessageMeta {
    pub(super) author_id: Uuid,
    pub(super) body: String,
    pub(super) deleted: bool,
}

pub(super) async fn load_channel(
    tx: &mut Transaction<'static, Postgres>,
    sid: Uuid,
    cid: Uuid,
    uid: Uuid,
) -> Result<ChannelCtx, Error> {
    let row = sqlx::query_as::<_, (bool, bool)>(
        "SELECT
            COALESCE(p.archived, false),
            EXISTS (
              SELECT 1 FROM app.team_server_owners o
               WHERE o.server_id = c.server_id AND o.owner_id = $3
            )
           FROM app.team_channels c
           LEFT JOIN app.team_projects p
             ON p.id = c.project_id AND p.server_id = c.server_id
          WHERE c.id = $1 AND c.server_id = $2",
    )
    .bind(cid)
    .bind(sid)
    .bind(uid)
    .fetch_optional(&mut **tx)
    .await?;

    let Some((archived, is_owner)) = row else {
        return Err(missing());
    };
    Ok(ChannelCtx { archived, is_owner })
}

pub(super) async fn load_message_meta(
    tx: &mut Transaction<'static, Postgres>,
    sid: Uuid,
    cid: Uuid,
    mid: Uuid,
) -> Result<MessageMeta, Error> {
    let row = sqlx::query_as::<_, (Uuid, String, bool)>(
        "SELECT author_id, body, (deleted_at IS NOT NULL)
           FROM app.team_messages
          WHERE id = $1 AND channel_id = $2 AND server_id = $3",
    )
    .bind(mid)
    .bind(cid)
    .bind(sid)
    .fetch_optional(&mut **tx)
    .await?;

    let Some((author_id, body, deleted)) = row else {
        return Err(missing());
    };
    Ok(MessageMeta {
        author_id,
        body,
        deleted,
    })
}

pub(super) async fn write_audit(
    tx: &mut Transaction<'static, Postgres>,
    actor_id: Uuid,
    action: &str,
    target_id: Uuid,
) -> Result<(), Error> {
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(actor_id)
        .bind(action)
        .bind(target_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

pub(super) fn validate_body(raw: &str) -> Result<&str, Error> {
    if raw.trim().is_empty() || raw.chars().count() > 10_000 {
        return Err(bad("메시지는 1자 이상 10,000자 이하로 입력하세요."));
    }
    Ok(raw)
}

pub(super) fn normalize_emoji(raw: &str) -> Result<String, Error> {
    let s = raw.trim();
    let count = s.chars().count();
    if count == 0 || count > 32 || s.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(bad("유효한 이모지를 입력하세요."));
    }
    Ok(s.to_owned())
}

pub(super) fn normalize_note(raw: Option<String>) -> Result<Option<String>, Error> {
    let Some(v) = raw else {
        return Ok(None);
    };
    let trimmed = v.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > 500 {
        return Err(bad("해결 메모는 500자 이하로 입력하세요."));
    }
    Ok(Some(trimmed.to_owned()))
}
