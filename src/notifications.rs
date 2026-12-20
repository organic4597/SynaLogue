use crate::platform::{App, Error, auth, bad, missing};
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/notifications", get(list_notifications))
        .route("/notifications/summary", get(notifications_summary))
        .route("/notifications/read", post(set_read_state))
        .route("/notifications/read-all", post(mark_all_read))
        .route("/notifications/mutes", get(list_muted_channels))
        .route(
            "/notifications/mutes/{channel_id}",
            put(mute_channel).delete(unmute_channel),
        )
}

#[derive(Deserialize, Default)]
struct ListQuery {
    kind: Option<String>,
    unread_only: Option<bool>,
    include_muted: Option<bool>,
    limit: Option<i64>,
}

#[derive(Deserialize)]
struct SetReadInput {
    kind: String,
    source_id: Uuid,
    is_read: bool,
}

#[derive(Deserialize, Default)]
struct ReadAllInput {
    kind: Option<String>,
    channel_id: Option<Uuid>,
    include_muted: Option<bool>,
}

macro_rules! unified_sql {
    ($tail:expr) => {
        concat!(
            r#"
WITH me AS (
    SELECT up.user_id, up.username
    FROM app.user_profiles up
    WHERE up.user_id = app.current_user_id()
),
mention_items AS (
    SELECT
        'mention'::text AS kind,
        m.id AS source_id,
        m.server_id,
        m.channel_id,
        c.name AS channel_name,
        m.author_id AS actor_id,
        NULL::text AS title,
        left(m.body, 200) AS body,
        NULL::text AS status,
        m.created_at::timestamptz AS occurred_at,
        ('#서버/' || m.server_id::text) AS link
    FROM app.team_messages m
    JOIN me ON true
    JOIN app.team_channels c
      ON c.id = m.channel_id
     AND c.server_id = m.server_id
    WHERE m.author_id <> me.user_id
      AND me.username <> ''
      AND m.body ~* (
          '(^|[^A-Za-z0-9_-])@'
          || me.username
          || '($|[^A-Za-z0-9_-])'
      )
),
reply_items AS (
    SELECT
        'reply'::text AS kind,
        m.id AS source_id,
        m.server_id,
        m.channel_id,
        c.name AS channel_name,
        m.author_id AS actor_id,
        left(parent.body, 80) AS title,
        left(m.body, 200) AS body,
        NULL::text AS status,
        m.created_at::timestamptz AS occurred_at,
        ('#서버/' || m.server_id::text) AS link
    FROM app.team_messages m
    JOIN app.team_messages parent
      ON parent.id = m.reply_to
    JOIN app.team_channels c
      ON c.id = m.channel_id
     AND c.server_id = m.server_id
    WHERE parent.author_id = app.current_user_id()
      AND m.author_id <> app.current_user_id()
),
task_items AS (
    SELECT
        'task'::text AS kind,
        t.id AS source_id,
        t.server_id,
        t.channel_id,
        c.name AS channel_name,
        tm.author_id AS actor_id,
        t.title AS title,
        left(coalesce(tm.body, t.title), 200) AS body,
        t.status AS status,
        coalesce(
            tm.created_at::timestamptz,
            uuid_extract_timestamp(t.id),
            to_timestamp(0)
        ) AS occurred_at,
        CASE
            WHEN t.server_id IS NOT NULL THEN '#서버/' || t.server_id::text
            ELSE '#대화'
        END AS link
    FROM app.team_tasks t
    LEFT JOIN app.team_channels c
      ON c.id = t.channel_id
    LEFT JOIN app.team_messages tm
      ON tm.id = t.message_id
    WHERE t.assignee_id = app.current_user_id()
      AND (t.channel_id IS NULL OR c.id IS NOT NULL)
),
friend_items AS (
    SELECT
        'friend_request'::text AS kind,
        fr.id AS source_id,
        NULL::uuid AS server_id,
        NULL::uuid AS channel_id,
        NULL::text AS channel_name,
        fr.sender_id AS actor_id,
        NULL::text AS title,
        NULL::text AS body,
        fr.status AS status,
        coalesce(uuid_extract_timestamp(fr.id), to_timestamp(0)) AS occurred_at,
        '#대화'::text AS link
    FROM app.social_friend_requests fr
    WHERE fr.recipient_id = app.current_user_id()
      AND lower(fr.status) = 'pending'
),
unified AS (
    SELECT * FROM mention_items
    UNION ALL
    SELECT * FROM reply_items
    UNION ALL
    SELECT * FROM task_items
    UNION ALL
    SELECT * FROM friend_items
),
enriched AS (
    SELECT
        u.kind,
        u.source_id,
        u.server_id,
        u.channel_id,
        u.channel_name,
        u.actor_id,
        ap.username AS actor_username,
        ap.display_name AS actor_display_name,
        u.title,
        u.body,
        u.status,
        u.occurred_at,
        u.link,
        coalesce(st.is_read, false) AS is_read,
        (cm.channel_id IS NOT NULL) AS muted
    FROM unified u
    LEFT JOIN app.user_profiles ap
      ON ap.user_id = u.actor_id
    LEFT JOIN app.notification_item_states st
      ON st.user_id = app.current_user_id()
     AND st.kind = u.kind
     AND st.source_id = u.source_id
    LEFT JOIN app.notification_channel_mutes cm
      ON cm.user_id = app.current_user_id()
     AND cm.channel_id = u.channel_id
)"#,
            $tail
        )
    };
}

fn parse_optional_kind(raw: Option<&str>) -> Result<Option<&'static str>, Error> {
    match raw.map(str::trim) {
        None | Some("") | Some("all") => Ok(None),
        Some("mention") => Ok(Some("mention")),
        Some("reply") => Ok(Some("reply")),
        Some("task") => Ok(Some("task")),
        Some("friend_request") => Ok(Some("friend_request")),
        _ => Err(bad("올바르지 않은 알림 유형입니다.")),
    }
}

fn parse_required_kind(raw: &str) -> Result<&'static str, Error> {
    match raw.trim() {
        "mention" => Ok("mention"),
        "reply" => Ok("reply"),
        "task" => Ok("task"),
        "friend_request" => Ok("friend_request"),
        _ => Err(bad("올바르지 않은 알림 유형입니다.")),
    }
}

async fn fetch_summary(tx: &mut Transaction<'static, Postgres>) -> Result<Value, Error> {
    let summary = sqlx::query_scalar::<_, Value>(unified_sql!(
        r#",
summary AS (
    SELECT
        count(*) FILTER (WHERE NOT is_read AND NOT muted)::bigint AS unread_count,
        count(*) FILTER (WHERE NOT is_read AND muted)::bigint AS muted_unread_count,
        count(*) FILTER (WHERE NOT is_read AND NOT muted AND kind = 'mention')::bigint AS mention_unread,
        count(*) FILTER (WHERE NOT is_read AND NOT muted AND kind = 'reply')::bigint AS reply_unread,
        count(*) FILTER (WHERE NOT is_read AND NOT muted AND kind = 'task')::bigint AS task_unread,
        count(*) FILTER (WHERE NOT is_read AND NOT muted AND kind = 'friend_request')::bigint AS friend_unread
    FROM enriched
)
SELECT jsonb_build_object(
    'unread_count', s.unread_count,
    'muted_unread_count', s.muted_unread_count,
    'counts', jsonb_build_object(
        'all', s.unread_count,
        'mention', s.mention_unread,
        'reply', s.reply_unread,
        'task', s.task_unread,
        'friend_request', s.friend_unread
    ),
    'synced_at', to_jsonb(now())
)
FROM summary s
"#
    ))
    .fetch_one(&mut **tx)
    .await?;
    Ok(summary)
}

async fn list_notifications(
    State(a): State<App>,
    h: HeaderMap,
    Query(q): Query<ListQuery>,
) -> Result<Json<Value>, Error> {
    let kind = parse_optional_kind(q.kind.as_deref())?;
    let unread_only = q.unread_only.unwrap_or(false);
    let include_muted = q.include_muted.unwrap_or(false);
    let limit = q.limit.unwrap_or(50).clamp(1, 100);

    let (mut tx, _uid) = auth(&a, &h).await?;

    let payload = sqlx::query_scalar::<_, Value>(unified_sql!(
        r#",
summary AS (
    SELECT
        count(*) FILTER (WHERE NOT is_read AND NOT muted)::bigint AS unread_count,
        count(*) FILTER (WHERE NOT is_read AND muted)::bigint AS muted_unread_count,
        count(*) FILTER (WHERE NOT is_read AND NOT muted AND kind = 'mention')::bigint AS mention_unread,
        count(*) FILTER (WHERE NOT is_read AND NOT muted AND kind = 'reply')::bigint AS reply_unread,
        count(*) FILTER (WHERE NOT is_read AND NOT muted AND kind = 'task')::bigint AS task_unread,
        count(*) FILTER (WHERE NOT is_read AND NOT muted AND kind = 'friend_request')::bigint AS friend_unread
    FROM enriched
),
filtered AS (
    SELECT *
    FROM enriched
    WHERE ($1::text IS NULL OR kind = $1::text)
      AND (NOT $2::boolean OR NOT is_read)
      AND ($3::boolean OR NOT muted)
    ORDER BY occurred_at DESC, source_id DESC, kind ASC
    LIMIT $4::bigint
),
mutes AS (
    SELECT
        cm.channel_id,
        c.name AS channel_name,
        c.server_id,
        cm.muted_at
    FROM app.notification_channel_mutes cm
    JOIN app.team_channels c
      ON c.id = cm.channel_id
    WHERE cm.user_id = app.current_user_id()
    ORDER BY cm.muted_at DESC
)
SELECT jsonb_build_object(
    'items', coalesce((
        SELECT jsonb_agg(
            jsonb_build_object(
                'id', f.kind || ':' || f.source_id::text,
                'kind', f.kind,
                'source_id', f.source_id,
                'server_id', f.server_id,
                'channel_id', f.channel_id,
                'channel_name', f.channel_name,
                'actor_id', f.actor_id,
                'actor_username', f.actor_username,
                'actor_display_name', f.actor_display_name,
                'title', f.title,
                'body', f.body,
                'status', f.status,
                'link', f.link,
                'is_read', f.is_read,
                'muted', f.muted,
                'occurred_at', to_jsonb(f.occurred_at)
            ) ORDER BY f.occurred_at DESC, f.source_id DESC, f.kind ASC
        )
        FROM filtered f
    ), '[]'::jsonb),
    'unread_count', s.unread_count,
    'muted_unread_count', s.muted_unread_count,
    'counts', jsonb_build_object(
        'all', s.unread_count,
        'mention', s.mention_unread,
        'reply', s.reply_unread,
        'task', s.task_unread,
        'friend_request', s.friend_unread
    ),
    'muted_channels', coalesce((
        SELECT jsonb_agg(
            jsonb_build_object(
                'channel_id', m.channel_id,
                'channel_name', m.channel_name,
                'server_id', m.server_id,
                'muted_at', to_jsonb(m.muted_at)
            ) ORDER BY m.muted_at DESC
        )
        FROM mutes m
    ), '[]'::jsonb),
    'synced_at', to_jsonb(now())
)
FROM summary s
"#
    ))
    .bind(kind)
    .bind(unread_only)
    .bind(include_muted)
    .bind(limit)
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(payload))
}

async fn notifications_summary(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, _uid) = auth(&a, &h).await?;
    let summary = fetch_summary(&mut tx).await?;
    tx.commit().await?;
    Ok(Json(summary))
}

async fn set_read_state(
    State(a): State<App>,
    h: HeaderMap,
    Json(input): Json<SetReadInput>,
) -> Result<Json<Value>, Error> {
    let kind = parse_required_kind(&input.kind)?;
    let (mut tx, uid) = auth(&a, &h).await?;

    let visible: bool = sqlx::query_scalar(unified_sql!(
        r#"
SELECT EXISTS (
    SELECT 1
    FROM enriched
    WHERE kind = $1 AND source_id = $2
)
"#
    ))
    .bind(kind)
    .bind(input.source_id)
    .fetch_one(&mut *tx)
    .await?;

    if !visible {
        return Err(missing());
    }

    sqlx::query(
        r#"
        INSERT INTO app.notification_item_states (user_id, kind, source_id, is_read, updated_at)
        VALUES ($1, $2, $3, $4, now())
        ON CONFLICT (user_id, kind, source_id)
        DO UPDATE SET is_read = EXCLUDED.is_read, updated_at = now()
        "#,
    )
    .bind(uid)
    .bind(kind)
    .bind(input.source_id)
    .bind(input.is_read)
    .execute(&mut *tx)
    .await?;

    let summary = fetch_summary(&mut tx).await?;
    tx.commit().await?;

    Ok(Json(json!({
        "ok": true,
        "kind": kind,
        "source_id": input.source_id,
        "is_read": input.is_read,
        "unread_count": summary["unread_count"],
        "muted_unread_count": summary["muted_unread_count"],
        "counts": summary["counts"],
        "synced_at": summary["synced_at"]
    })))
}

async fn mark_all_read(
    State(a): State<App>,
    h: HeaderMap,
    body: Option<Json<ReadAllInput>>,
) -> Result<Json<Value>, Error> {
    let input = body.map(|Json(v)| v).unwrap_or_default();
    let kind = parse_optional_kind(input.kind.as_deref())?;
    let include_muted = input.include_muted.unwrap_or(false);

    let (mut tx, uid) = auth(&a, &h).await?;

    let updated: i64 = sqlx::query_scalar(unified_sql!(
        r#",
targets AS (
    SELECT kind, source_id
    FROM enriched
    WHERE NOT is_read
      AND ($1::text IS NULL OR kind = $1::text)
      AND ($2::uuid IS NULL OR channel_id = $2::uuid)
      AND ($3::boolean OR NOT muted)
),
upserted AS (
    INSERT INTO app.notification_item_states (user_id, kind, source_id, is_read, updated_at)
    SELECT app.current_user_id(), t.kind, t.source_id, true, now()
    FROM targets t
    ON CONFLICT (user_id, kind, source_id)
    DO UPDATE SET is_read = true, updated_at = now()
    RETURNING 1
)
SELECT count(*)::bigint FROM upserted
"#
    ))
    .bind(kind)
    .bind(input.channel_id)
    .bind(include_muted)
    .fetch_one(&mut *tx)
    .await?;

    if updated > 0 {
        sqlx::query(
            r#"
            INSERT INTO app.audit_logs (actor_id, action, target_id)
            VALUES ($1, 'notification.read_all', $2)
            "#,
        )
        .bind(uid)
        .bind(input.channel_id.unwrap_or(uid))
        .execute(&mut *tx)
        .await?;
    }

    let summary = fetch_summary(&mut tx).await?;
    tx.commit().await?;

    Ok(Json(json!({
        "ok": true,
        "updated": updated,
        "unread_count": summary["unread_count"],
        "muted_unread_count": summary["muted_unread_count"],
        "counts": summary["counts"],
        "synced_at": summary["synced_at"]
    })))
}

async fn list_muted_channels(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, _uid) = auth(&a, &h).await?;

    let muted_channels = sqlx::query_scalar::<_, Value>(
        r#"
        SELECT coalesce(
            jsonb_agg(
                jsonb_build_object(
                    'channel_id', m.channel_id,
                    'channel_name', c.name,
                    'server_id', c.server_id,
                    'muted_at', to_jsonb(m.muted_at)
                ) ORDER BY m.muted_at DESC
            ),
            '[]'::jsonb
        )
        FROM app.notification_channel_mutes m
        JOIN app.team_channels c
          ON c.id = m.channel_id
        WHERE m.user_id = app.current_user_id()
        "#,
    )
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!({ "muted_channels": muted_channels })))
}

async fn mute_channel(
    State(a): State<App>,
    h: HeaderMap,
    Path(channel_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let channel = sqlx::query_scalar::<_, Value>(
        r#"
        SELECT jsonb_build_object(
            'channel_id', c.id,
            'channel_name', c.name,
            'server_id', c.server_id
        )
        FROM app.team_channels c
        WHERE c.id = $1
        "#,
    )
    .bind(channel_id)
    .fetch_optional(&mut *tx)
    .await?;

    let Some(channel) = channel else {
        return Err(missing());
    };

    let inserted = sqlx::query(
        r#"
        INSERT INTO app.notification_channel_mutes (user_id, channel_id, muted_at)
        VALUES ($1, $2, now())
        ON CONFLICT (user_id, channel_id) DO NOTHING
        "#,
    )
    .bind(uid)
    .bind(channel_id)
    .execute(&mut *tx)
    .await?;

    if inserted.rows_affected() > 0 {
        sqlx::query(
            r#"
            INSERT INTO app.audit_logs (actor_id, action, target_id)
            VALUES ($1, 'notification.channel_mute', $2)
            "#,
        )
        .bind(uid)
        .bind(channel_id)
        .execute(&mut *tx)
        .await?;
    }

    let summary = fetch_summary(&mut tx).await?;
    tx.commit().await?;

    Ok(Json(json!({
        "ok": true,
        "channel_id": channel["channel_id"],
        "channel_name": channel["channel_name"],
        "server_id": channel["server_id"],
        "muted": true,
        "unread_count": summary["unread_count"],
        "muted_unread_count": summary["muted_unread_count"],
        "counts": summary["counts"],
        "synced_at": summary["synced_at"]
    })))
}

async fn unmute_channel(
    State(a): State<App>,
    h: HeaderMap,
    Path(channel_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let deleted = sqlx::query(
        r#"
        DELETE FROM app.notification_channel_mutes
        WHERE user_id = $1 AND channel_id = $2
        "#,
    )
    .bind(uid)
    .bind(channel_id)
    .execute(&mut *tx)
    .await?;

    if deleted.rows_affected() > 0 {
        sqlx::query(
            r#"
            INSERT INTO app.audit_logs (actor_id, action, target_id)
            VALUES ($1, 'notification.channel_unmute', $2)
            "#,
        )
        .bind(uid)
        .bind(channel_id)
        .execute(&mut *tx)
        .await?;
    }

    let summary = fetch_summary(&mut tx).await?;
    tx.commit().await?;

    Ok(Json(json!({
        "ok": true,
        "channel_id": channel_id,
        "muted": false,
        "removed": deleted.rows_affected() > 0,
        "unread_count": summary["unread_count"],
        "muted_unread_count": summary["muted_unread_count"],
        "counts": summary["counts"],
        "synced_at": summary["synced_at"]
    })))
}
