use serde_json::Value;
use sqlx::{Postgres, Transaction};

use crate::platform::{Error, bad};

macro_rules! unified_sql {
    ($tail:expr) => {
        concat!(
            r#"
WITH me AS (
    SELECT up.user_id, up.username,
        coalesce(p.notify_mentions, true) AS notify_mentions,
        coalesce(p.notify_replies, true) AS notify_replies
    FROM app.user_profiles up
    LEFT JOIN app.user_preferences p ON p.user_id = up.user_id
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
        ('#서버/' || m.server_id::text || '/' || m.channel_id::text) AS link,
        NULL::uuid AS conversation_id
    FROM app.team_messages m
    JOIN me ON true
    JOIN app.team_channels c
      ON c.id = m.channel_id
     AND c.server_id = m.server_id
    WHERE m.author_id <> me.user_id
      AND me.notify_mentions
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
        ('#서버/' || m.server_id::text || '/' || m.channel_id::text) AS link,
        NULL::uuid AS conversation_id
    FROM app.team_messages m
    JOIN app.team_messages parent
      ON parent.id = m.reply_to
    JOIN app.team_channels c
      ON c.id = m.channel_id
     AND c.server_id = m.server_id
    JOIN me ON me.notify_replies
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
            WHEN t.server_id IS NOT NULL
                THEN '#서버/' || t.server_id::text || coalesce('/' || t.channel_id::text, '')
            ELSE '#대화'
        END AS link,
        NULL::uuid AS conversation_id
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
        '#대화?tab=friends'::text AS link,
        NULL::uuid AS conversation_id
    FROM app.social_friend_requests fr
    WHERE fr.recipient_id = app.current_user_id()
      AND lower(fr.status) = 'pending'
),
social_message_items AS (
    SELECT
        'message'::text AS kind,
        m.id AS source_id,
        NULL::uuid AS server_id,
        NULL::uuid AS channel_id,
        NULL::text AS channel_name,
        m.sender_id AS actor_id,
        CASE
            WHEN c.kind = 'group' THEN coalesce(nullif(c.title, ''), '그룹 대화')
            ELSE '1:1 메시지'
        END AS title,
        left(m.body, 200) AS body,
        NULL::text AS status,
        m.created_at::timestamptz AS occurred_at,
        ('#대화/' || m.conversation_id::text) AS link,
        m.conversation_id AS conversation_id
    FROM app.social_messages m
    JOIN app.social_conversations c
      ON c.id = m.conversation_id
    JOIN app.social_conversation_members me
      ON me.conversation_id = c.id
     AND me.user_id = app.current_user_id()
     AND me.status = 'active'
    WHERE m.sender_id <> app.current_user_id()
),
group_invite_items AS (
    SELECT
        'group_invite'::text AS kind,
        c.id AS source_id,
        NULL::uuid AS server_id,
        NULL::uuid AS channel_id,
        NULL::text AS channel_name,
        m.invited_by AS actor_id,
        c.title AS title,
        NULL::text AS body,
        m.status AS status,
        m.updated_at::timestamptz AS occurred_at,
        ('#대화/' || c.id::text) AS link,
        c.id AS conversation_id
    FROM app.social_conversation_members m
    JOIN app.social_conversations c
      ON c.id = m.conversation_id
    WHERE m.user_id = app.current_user_id()
      AND m.status = 'invited'
),
friend_accept_items AS (
    SELECT
        'friend_accept'::text AS kind,
        fr.id AS source_id,
        NULL::uuid AS server_id,
        NULL::uuid AS channel_id,
        NULL::text AS channel_name,
        fr.recipient_id AS actor_id,
        NULL::text AS title,
        NULL::text AS body,
        fr.status AS status,
        coalesce(fr.responded_at, fr.created_at)::timestamptz AS occurred_at,
        ('#대화?peer=' || fr.recipient_id::text) AS link,
        NULL::uuid AS conversation_id
    FROM app.social_friend_requests fr
    WHERE fr.sender_id = app.current_user_id()
      AND fr.status = 'accepted'
),
unified AS (
    SELECT * FROM mention_items
    UNION ALL
    SELECT * FROM reply_items
    UNION ALL
    SELECT * FROM task_items
    UNION ALL
    SELECT * FROM friend_items
    UNION ALL
    SELECT * FROM social_message_items
    UNION ALL
    SELECT * FROM group_invite_items
    UNION ALL
    SELECT * FROM friend_accept_items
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
        u.conversation_id,
        CASE
            WHEN u.kind = 'group_invite'
             AND st.is_read
             AND st.updated_at < u.occurred_at
            THEN false
            ELSE coalesce(st.is_read, false)
        END AS is_read,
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
        Some("message") => Ok(Some("message")),
        Some("group_invite") => Ok(Some("group_invite")),
        Some("friend_accept") => Ok(Some("friend_accept")),
        _ => Err(bad("올바르지 않은 알림 유형입니다.")),
    }
}

pub(super) fn parse_required_kind(raw: &str) -> Result<&'static str, Error> {
    match raw.trim() {
        "mention" => Ok("mention"),
        "reply" => Ok("reply"),
        "task" => Ok("task"),
        "friend_request" => Ok("friend_request"),
        "message" => Ok("message"),
        "group_invite" => Ok("group_invite"),
        "friend_accept" => Ok("friend_accept"),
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
        count(*) FILTER (WHERE NOT is_read AND NOT muted AND kind = 'friend_request')::bigint AS friend_unread,
        count(*) FILTER (WHERE NOT is_read AND NOT muted AND kind = 'message')::bigint AS message_unread,
        count(*) FILTER (WHERE NOT is_read AND NOT muted AND kind = 'group_invite')::bigint AS group_invite_unread,
        count(*) FILTER (WHERE NOT is_read AND NOT muted AND kind = 'friend_accept')::bigint AS friend_accept_unread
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
        'friend_request', s.friend_unread,
        'message', s.message_unread,
        'group_invite', s.group_invite_unread,
        'friend_accept', s.friend_accept_unread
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
