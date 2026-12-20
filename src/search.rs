use crate::platform::{App, Error, auth, bad, missing};
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::{delete, get};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/search", get(unified_search))
        .route("/search/scopes", get(list_scopes))
        .route("/bookmarks", get(list_bookmarks).post(create_bookmark))
        .route("/bookmarks/{id}", delete(delete_bookmark))
}

#[derive(Deserialize)]
struct SearchQuery {
    q: Option<String>,
    server_id: Option<String>,
    channel_id: Option<String>,
    kind: Option<String>,
    status: Option<String>,
    decision: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

#[derive(Deserialize)]
struct BookmarkQuery {
    q: Option<String>,
    server_id: Option<String>,
    kind: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

#[derive(Deserialize)]
struct CreateBookmarkInput {
    kind: String,
    target_id: Uuid,
}

fn parse_opt_uuid(raw: Option<String>, err: &'static str) -> Result<Option<Uuid>, Error> {
    match raw.as_deref().map(str::trim) {
        None | Some("") => Ok(None),
        Some(v) => Uuid::parse_str(v).map(Some).map_err(|_| bad(err)),
    }
}

fn parse_opt_bool(raw: Option<String>, err: &'static str) -> Result<Option<bool>, Error> {
    match raw.as_deref().map(str::trim) {
        None | Some("") => Ok(None),
        Some("true") | Some("1") => Ok(Some(true)),
        Some("false") | Some("0") => Ok(Some(false)),
        _ => Err(bad(err)),
    }
}

fn parse_terms(raw: Option<String>) -> Result<(String, Vec<String>), Error> {
    let text = raw.unwrap_or_default();
    let trimmed = text.trim();
    if trimmed.chars().count() > 200 {
        return Err(bad("검색어는 200자 이하로 입력해 주세요."));
    }
    let phrase = trimmed.to_lowercase();
    let terms: Vec<String> = phrase
        .split_whitespace()
        .filter(|s| !s.is_empty())
        .take(8)
        .map(str::to_owned)
        .collect();
    Ok((phrase, terms))
}

async fn verify_scope(
    tx: &mut Transaction<'static, Postgres>,
    server_id: Option<Uuid>,
    channel_id: Option<Uuid>,
) -> Result<(), Error> {
    if let Some(sid) = server_id {
        let ok: Option<i32> = sqlx::query_scalar("SELECT 1 FROM app.team_servers WHERE id = $1")
            .bind(sid)
            .fetch_optional(&mut **tx)
            .await?;
        if ok.is_none() {
            return Err(missing());
        }
    }

    if let Some(cid) = channel_id {
        let chan_sid: Option<Uuid> =
            sqlx::query_scalar("SELECT server_id FROM app.team_channels WHERE id = $1")
                .bind(cid)
                .fetch_optional(&mut **tx)
                .await?;
        let Some(chan_sid) = chan_sid else {
            return Err(missing());
        };
        if let Some(sid) = server_id {
            if sid != chan_sid {
                return Err(missing());
            }
        }
    }

    Ok(())
}

async fn list_scopes(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, _uid) = auth(&a, &h).await?;

    let servers: Value = sqlx::query_scalar(
        "SELECT coalesce(
           jsonb_agg(
             jsonb_build_object(
               'id', s.id,
               'name', s.name,
               'channels', coalesce((
                 SELECT jsonb_agg(
                   jsonb_build_object(
                     'id', c.id,
                     'name', c.name,
                     'project_id', c.project_id,
                     'project_name', p.name,
                     'archived', coalesce(p.archived, false)
                   )
                   ORDER BY c.created_at ASC, c.id ASC
                 )
                 FROM app.team_channels c
                 LEFT JOIN app.team_projects p ON p.id = c.project_id
                 WHERE c.server_id = s.id
               ), '[]'::jsonb)
             )
             ORDER BY s.created_at ASC, s.id ASC
           ),
           '[]'::jsonb
         )
         FROM app.team_servers s",
    )
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!({ "servers": servers })))
}

async fn unified_search(
    State(a): State<App>,
    h: HeaderMap,
    Query(q): Query<SearchQuery>,
) -> Result<Json<Value>, Error> {
    let (phrase, terms) = parse_terms(q.q)?;
    let server_id = parse_opt_uuid(q.server_id, "올바르지 않은 서버 식별자입니다.")?;
    let channel_id = parse_opt_uuid(q.channel_id, "올바르지 않은 채널 식별자입니다.")?;
    let decision_param = parse_opt_bool(q.decision, "결정 필터 값이 올바르지 않습니다.")?;

    let kind = match q.kind.as_deref().map(str::trim) {
        None | Some("") | Some("all") => "all",
        Some("message") => "message",
        Some("task") => "task",
        Some("decision") => "decision",
        _ => return Err(bad("검색 유형이 올바르지 않습니다.")),
    };

    let status_filter = match q.status.as_deref().map(str::trim) {
        None | Some("") => None,
        Some("todo") => Some("todo"),
        Some("doing") => Some("doing"),
        Some("done") => Some("done"),
        _ => return Err(bad("작업 상태 필터가 올바르지 않습니다.")),
    };

    let limit = q.limit.unwrap_or(20);
    if !(1..=50).contains(&limit) {
        return Err(bad("조회 개수는 1에서 50 사이여야 합니다."));
    }
    let offset = q.offset.unwrap_or(0);
    if !(0..=1000).contains(&offset) {
        return Err(bad("조회 오프셋 값이 올바르지 않습니다."));
    }

    let (mut tx, _uid) = auth(&a, &h).await?;
    verify_scope(&mut tx, server_id, channel_id).await?;

    let decision_filter = match (kind, decision_param) {
        ("decision", _) => Some(true),
        (_, d) => d,
    };

    let include_messages = (kind == "all" || kind == "message")
        && status_filter.is_none()
        && decision_filter.is_none();
    let include_tasks = (kind == "all" || kind == "task" || kind == "decision")
        && !(kind == "decision" && decision_param == Some(false));

    if !include_messages && !include_tasks {
        tx.commit().await?;
        return Ok(Json(json!({ "items": [], "has_more": false })));
    }

    let mut items: Vec<Value> = sqlx::query_scalar(
        "WITH hits AS (
           SELECT
             'message'::text AS kind,
             m.id AS target_id,
             m.server_id,
             s.name AS server_name,
             m.channel_id,
             c.name AS channel_name,
             c.project_id,
             p.name AS project_name,
             m.id AS message_id,
             NULL::uuid AS task_id,
             NULL::text AS title,
             m.body AS snippet,
             m.seq AS message_seq,
             NULL::text AS status,
             NULL::boolean AS decision,
             NULL::date AS due,
             m.author_id AS actor_id,
             au.username AS actor_username,
             au.display_name AS actor_display_name,
             NULL::uuid AS assignee_id,
             NULL::text AS assignee_username,
             NULL::text AS assignee_display_name,
             b.id AS bookmark_id,
             m.created_at,
             CASE
               WHEN $9 <> '' AND strpos(lower(m.body), $9) > 0 THEN 2
               ELSE 1
             END AS rank_score
           FROM app.team_messages m
           JOIN app.team_channels c
             ON c.id = m.channel_id AND c.server_id = m.server_id
           JOIN app.team_servers s
             ON s.id = m.server_id
           LEFT JOIN app.team_projects p
             ON p.id = c.project_id
           LEFT JOIN app.user_profiles au
             ON au.user_id = m.author_id
           LEFT JOIN app.search_bookmarks b
             ON b.user_id = app.current_user_id()
            AND b.kind = 'message'
            AND b.message_id = m.id
           WHERE $1::boolean
             AND ($2::uuid IS NULL OR m.server_id = $2)
             AND ($3::uuid IS NULL OR m.channel_id = $3)
             AND NOT EXISTS (
               SELECT 1
                 FROM unnest($4::text[]) AS kw(term)
                WHERE strpos(lower(m.body), kw.term) = 0
             )

           UNION ALL

           SELECT
             'task'::text AS kind,
             t.id AS target_id,
             t.server_id,
             s.name AS server_name,
             t.channel_id,
             c.name AS channel_name,
             c.project_id,
             p.name AS project_name,
             t.message_id,
             t.id AS task_id,
             t.title,
             m.body AS snippet,
             m.seq AS message_seq,
             t.status,
             t.decision,
             t.due,
             t.created_by AS actor_id,
             cu.username AS actor_username,
             cu.display_name AS actor_display_name,
             t.assignee_id,
             asu.username AS assignee_username,
             asu.display_name AS assignee_display_name,
             b.id AS bookmark_id,
             t.created_at,
             CASE
               WHEN $9 <> '' AND strpos(lower(t.title), $9) > 0 THEN 3
               ELSE 1
             END AS rank_score
           FROM app.team_tasks t
           JOIN app.team_channels c
             ON c.id = t.channel_id AND c.server_id = t.server_id
           JOIN app.team_servers s
             ON s.id = t.server_id
           LEFT JOIN app.team_projects p
             ON p.id = c.project_id
           LEFT JOIN app.team_messages m
             ON m.id = t.message_id AND m.channel_id = t.channel_id
           LEFT JOIN app.user_profiles cu
             ON cu.user_id = t.created_by
           LEFT JOIN app.user_profiles asu
             ON asu.user_id = t.assignee_id
           LEFT JOIN app.search_bookmarks b
             ON b.user_id = app.current_user_id()
            AND b.kind = 'task'
            AND b.task_id = t.id
           WHERE $5::boolean
             AND ($2::uuid IS NULL OR t.server_id = $2)
             AND ($3::uuid IS NULL OR t.channel_id = $3)
             AND ($6::text IS NULL OR t.status = $6)
             AND ($7::boolean IS NULL OR t.decision = $7)
             AND NOT EXISTS (
               SELECT 1
                 FROM unnest($4::text[]) AS kw(term)
                WHERE strpos(lower(t.title), kw.term) = 0
             )
         )
         SELECT jsonb_build_object(
           'kind', h.kind,
           'target_id', h.target_id,
           'server_id', h.server_id,
           'server_name', h.server_name,
           'channel_id', h.channel_id,
           'channel_name', h.channel_name,
           'project_id', h.project_id,
           'project_name', h.project_name,
           'message_id', h.message_id,
           'task_id', h.task_id,
           'title', h.title,
           'snippet', left(coalesce(h.snippet, ''), 280),
           'message_seq', h.message_seq,
           'status', h.status,
           'decision', h.decision,
           'due', h.due,
           'actor_id', h.actor_id,
           'actor_username', h.actor_username,
           'actor_display_name', h.actor_display_name,
           'assignee_id', h.assignee_id,
           'assignee_username', h.assignee_username,
           'assignee_display_name', h.assignee_display_name,
           'bookmarked', h.bookmark_id IS NOT NULL,
           'bookmark_id', h.bookmark_id,
           'created_at', h.created_at,
           'href', '#서버/' || h.server_id::text || '/' || h.channel_id::text
         )
         FROM hits h
         ORDER BY h.rank_score DESC, h.created_at DESC, h.target_id DESC
         LIMIT $8
         OFFSET $10",
    )
    .bind(include_messages)
    .bind(server_id)
    .bind(channel_id)
    .bind(&terms)
    .bind(include_tasks)
    .bind(status_filter)
    .bind(decision_filter)
    .bind(limit + 1)
    .bind(&phrase)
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

async fn list_bookmarks(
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

async fn create_bookmark(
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

async fn delete_bookmark(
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
