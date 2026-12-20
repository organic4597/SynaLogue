use serde_json::Value;
use sqlx::{Postgres, Transaction};

use crate::platform::{Error, bad};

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

pub(super) use unified_sql;

pub(super) fn parse_optional_kind(raw: Option<&str>) -> Result<Option<&'static str>, Error> {
    match raw.map(str::trim) {
        None | Some("") | Some("all") => Ok(None),
        Some("mention") => Ok(Some("mention")),
        Some("reply") => Ok(Some("reply")),
        Some("task") => Ok(Some("task")),
        Some("friend_request") => Ok(Some("friend_request")),
        _ => Err(bad("올바르지 않은 알림 유형입니다.")),
    }
}

pub(super) fn parse_required_kind(raw: &str) -> Result<&'static str, Error> {
    match raw.trim() {
        "mention" => Ok("mention"),
        "reply" => Ok("reply"),
        "task" => Ok("task"),
        "friend_request" => Ok("friend_request"),
        _ => Err(bad("올바르지 않은 알림 유형입니다.")),
    }
}

pub(super) async fn fetch_summary(tx: &mut Transaction<'static, Postgres>) -> Result<Value, Error> {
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
