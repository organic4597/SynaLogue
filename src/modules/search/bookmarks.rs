use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, missing};

use super::query::{parse_opt_uuid, parse_terms, verify_scope};

#[derive(Deserialize)]
pub(super) struct BookmarkQuery {
    q: Option<String>,
    server_id: Option<String>,
    kind: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

#[derive(Deserialize)]
pub(super) struct CreateBookmarkInput {
    kind: String,
    target_id: Uuid,
}

pub(super) async fn list_bookmarks(
    State(a): State<App>,
    h: HeaderMap,
    Query(q): Query<BookmarkQuery>,
) -> Result<Json<Value>, Error> {
    let (_phrase, terms) = parse_terms(q.q)?;
    let server_id = parse_opt_uuid(q.server_id, "올바르지 않은 서버 식별자입니다.")?;
    let kind = match q.kind.as_deref().map(str::trim) {
        None | Some("") | Some("all") => "all",
        Some("message") => "message",
        Some("task") => "task",
        Some("decision") => "decision",
        _ => return Err(bad("북마크 유형이 올바르지 않습니다.")),
    };

    let limit = q.limit.unwrap_or(50);
    if !(1..=100).contains(&limit) {
        return Err(bad("조회 개수는 1에서 100 사이여야 합니다."));
    }
    let offset = q.offset.unwrap_or(0);
    if !(0..=1000).contains(&offset) {
        return Err(bad("조회 오프셋 값이 올바르지 않습니다."));
    }

    let (mut tx, _uid) = auth(&a, &h).await?;
    verify_scope(&mut tx, server_id, None).await?;

    let mut items: Vec<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object(
           'bookmark_id', b.id,
           'bookmarked_at', b.created_at,
           'bookmarked', true,
           'kind', b.kind,
           'target_id', coalesce(b.message_id, b.task_id),
           'server_id', b.server_id,
           'server_name', s.name,
           'channel_id', b.channel_id,
           'channel_name', c.name,
           'project_id', c.project_id,
           'project_name', p.name,
           'message_id', coalesce(b.message_id, t.message_id),
           'task_id', b.task_id,
           'title', t.title,
           'snippet', left(coalesce(m.body, tm.body, ''), 280),
           'message_seq', coalesce(m.seq, tm.seq),
           'status', t.status,
           'decision', t.decision,
           'due', t.due,
           'actor_id', coalesce(m.author_id, t.created_by),
           'actor_username', coalesce(mu.username, tu.username),
           'actor_display_name', coalesce(mu.display_name, tu.display_name),
           'assignee_id', t.assignee_id,
           'assignee_username', asu.username,
           'assignee_display_name', asu.display_name,
           'created_at', coalesce(m.created_at, t.created_at),
           'href', '#서버/' || b.server_id::text || '/' || b.channel_id::text
         )
         FROM app.search_bookmarks b
         JOIN app.team_channels c
           ON c.id = b.channel_id AND c.server_id = b.server_id
         JOIN app.team_servers s
           ON s.id = b.server_id
         LEFT JOIN app.team_projects p
           ON p.id = c.project_id
         LEFT JOIN app.team_messages m
           ON b.kind = 'message' AND m.id = b.message_id AND m.channel_id = b.channel_id
         LEFT JOIN app.team_tasks t
           ON b.kind = 'task' AND t.id = b.task_id AND t.channel_id = b.channel_id
         LEFT JOIN app.team_messages tm
           ON b.kind = 'task' AND tm.id = t.message_id AND tm.channel_id = t.channel_id
         LEFT JOIN app.user_profiles mu
           ON mu.user_id = m.author_id
         LEFT JOIN app.user_profiles tu
           ON tu.user_id = t.created_by
         LEFT JOIN app.user_profiles asu
           ON asu.user_id = t.assignee_id
         WHERE b.user_id = app.current_user_id()
           AND ((b.kind = 'message' AND m.id IS NOT NULL) OR (b.kind = 'task' AND t.id IS NOT NULL))
           AND ($1::uuid IS NULL OR b.server_id = $1)
           AND (
             $2::text = 'all'
             OR ($2 = 'message' AND b.kind = 'message')
             OR ($2 = 'task' AND b.kind = 'task')
             OR ($2 = 'decision' AND b.kind = 'task' AND t.decision = true)
           )
           AND NOT EXISTS (
             SELECT 1
               FROM unnest($3::text[]) AS kw(term)
              WHERE strpos(lower(coalesce(t.title, '') || ' ' || coalesce(m.body, tm.body, '')), kw.term) = 0
           )
         ORDER BY b.created_at DESC, b.id DESC
         LIMIT $4
         OFFSET $5",
    )
    .bind(server_id)
    .bind(kind)
    .bind(&terms)
    .bind(limit + 1)
    .bind(offset)
    .fetch_all(&mut *tx)
    .await?;

    let has_more = items.len() > limit as usize;
    if has_more {
        items.truncate(limit as usize);
    }

    tx.commit().await?;
    Ok(Json(json!({ "items": items, "has_more": has_more })))
}

pub(super) async fn create_bookmark(
    State(a): State<App>,
    h: HeaderMap,
    Json(input): Json<CreateBookmarkInput>,
) -> Result<Json<Value>, Error> {
    let kind = match input.kind.trim() {
        "message" => "message",
        "task" => "task",
        _ => return Err(bad("북마크 유형은 message 또는 task여야 합니다.")),
    };

    let (mut tx, uid) = auth(&a, &h).await?;

    let (server_id, channel_id, bookmark_id, created) = if kind == "message" {
        let target: Option<(Uuid, Uuid)> =
            sqlx::query_as("SELECT server_id, channel_id FROM app.team_messages WHERE id = $1")
                .bind(input.target_id)
                .fetch_optional(&mut *tx)
                .await?;
        let Some((sid, cid)) = target else {
            return Err(missing());
        };

        let inserted: Option<Uuid> = sqlx::query_scalar(
            "INSERT INTO app.search_bookmarks (user_id, server_id, channel_id, kind, message_id)
             VALUES ($1, $2, $3, 'message', $4)
             ON CONFLICT (user_id, message_id) WHERE message_id IS NOT NULL DO NOTHING
             RETURNING id",
        )
        .bind(uid)
        .bind(sid)
        .bind(cid)
        .bind(input.target_id)
        .fetch_optional(&mut *tx)
        .await?;

        if let Some(id) = inserted {
            (sid, cid, id, true)
        } else {
            let existing: Option<Uuid> = sqlx::query_scalar(
                "SELECT id FROM app.search_bookmarks
                  WHERE user_id = $1 AND kind = 'message' AND message_id = $2",
            )
            .bind(uid)
            .bind(input.target_id)
            .fetch_optional(&mut *tx)
            .await?;
            let Some(id) = existing else {
                return Err(missing());
            };
            (sid, cid, id, false)
        }
    } else {
        let target: Option<(Uuid, Uuid)> =
            sqlx::query_as("SELECT server_id, channel_id FROM app.team_tasks WHERE id = $1")
                .bind(input.target_id)
                .fetch_optional(&mut *tx)
                .await?;
        let Some((sid, cid)) = target else {
            return Err(missing());
        };

        let inserted: Option<Uuid> = sqlx::query_scalar(
            "INSERT INTO app.search_bookmarks (user_id, server_id, channel_id, kind, task_id)
             VALUES ($1, $2, $3, 'task', $4)
             ON CONFLICT (user_id, task_id) WHERE task_id IS NOT NULL DO NOTHING
             RETURNING id",
        )
        .bind(uid)
        .bind(sid)
        .bind(cid)
        .bind(input.target_id)
        .fetch_optional(&mut *tx)
        .await?;

        if let Some(id) = inserted {
            (sid, cid, id, true)
        } else {
            let existing: Option<Uuid> = sqlx::query_scalar(
                "SELECT id FROM app.search_bookmarks
                  WHERE user_id = $1 AND kind = 'task' AND task_id = $2",
            )
            .bind(uid)
            .bind(input.target_id)
            .fetch_optional(&mut *tx)
            .await?;
            let Some(id) = existing else {
                return Err(missing());
            };
            (sid, cid, id, false)
        }
    };

    if created {
        sqlx::query(
            "INSERT INTO app.audit_logs (actor_id, action, target_id)
             VALUES ($1, 'search.bookmark.create', $2)",
        )
        .bind(uid)
        .bind(bookmark_id)
        .execute(&mut *tx)
        .await?;
    }

    tx.commit().await?;
    Ok(Json(json!({
        "id": bookmark_id,
        "kind": kind,
        "target_id": input.target_id,
        "server_id": server_id,
        "channel_id": channel_id,
        "created": created
    })))
}

pub(super) async fn delete_bookmark(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let removed: Option<Uuid> = sqlx::query_scalar(
        "DELETE FROM app.search_bookmarks
          WHERE id = $1 AND user_id = $2
         RETURNING id",
    )
    .bind(id)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?;

    let Some(removed_id) = removed else {
        return Err(missing());
    };

    sqlx::query(
        "INSERT INTO app.audit_logs (actor_id, action, target_id)
         VALUES ($1, 'search.bookmark.delete', $2)",
    )
    .bind(uid)
    .bind(removed_id)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!({ "id": removed_id, "deleted": true })))
}
