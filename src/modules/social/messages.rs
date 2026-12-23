use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, conflict, forbidden, missing};

use super::shared::{check_block_status, fetch_active_members_json, is_friend};

#[derive(Deserialize)]
pub(super) struct PollMessagesQuery {
    after_seq: Option<i64>,
    limit: Option<i64>,
    tail: Option<bool>,
}

#[derive(Deserialize)]
pub(super) struct SendMessageInput {
    body: String,
    client_msg_id: String,
    expected_audience_version: i64,
}

pub(super) async fn poll_messages(
    State(a): State<App>,
    h: HeaderMap,
    Path(conv_id): Path<Uuid>,
    Query(q): Query<PollMessagesQuery>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let conv_row = sqlx::query(
        "SELECT c.audience_version, c.last_seq, m.status, m.join_seq
        FROM app.social_conversations c
        JOIN app.social_conversation_members m
            ON m.conversation_id = c.id AND m.user_id = $2
        WHERE c.id = $1",
    )
    .bind(conv_id)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    let audience_version: i64 = conv_row.get("audience_version");
    let last_seq: i64 = conv_row.get("last_seq");
    let my_status: String = conv_row.get("status");
    let my_join_seq: i64 = conv_row.get("join_seq");

    if my_status != "active" {
        return Err(forbidden());
    }

    let requested_after = q.after_seq.unwrap_or(0).max(0);
    let effective_after = requested_after.max(my_join_seq);
    let limit = q.limit.unwrap_or(50).clamp(1, 100);

    let tail = q.tail.unwrap_or(false);
    let mut rows: Vec<Value> = if tail {
        sqlx::query_scalar(
            "SELECT jsonb_build_object(
                'id', msg.id,
                'conversation_id', msg.conversation_id,
                'seq', msg.seq,
                'sender_id', msg.sender_id,
                'sender_username', p.username,
                'sender_display_name', p.display_name,
                'client_msg_id', msg.client_msg_id,
                'body', msg.body,
                'created_at', msg.created_at
            )
            FROM app.social_messages msg
            JOIN app.user_profiles p ON p.user_id = msg.sender_id
            WHERE msg.conversation_id = $1
              AND msg.seq > $2
            ORDER BY msg.seq DESC
            LIMIT $3",
        )
        .bind(conv_id)
        .bind(my_join_seq)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await?
    } else {
        sqlx::query_scalar(
            "SELECT jsonb_build_object(
                'id', msg.id,
                'conversation_id', msg.conversation_id,
                'seq', msg.seq,
                'sender_id', msg.sender_id,
                'sender_username', p.username,
                'sender_display_name', p.display_name,
                'client_msg_id', msg.client_msg_id,
                'body', msg.body,
                'created_at', msg.created_at
            )
            FROM app.social_messages msg
            JOIN app.user_profiles p ON p.user_id = msg.sender_id
            WHERE msg.conversation_id = $1
              AND msg.seq > $2
            ORDER BY msg.seq ASC
            LIMIT $3",
        )
        .bind(conv_id)
        .bind(effective_after)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await?
    };

    let has_more = (rows.len() as i64) > limit;
    rows.truncate(limit as usize);
    if tail {
        rows.reverse();
    }
    let messages = rows;
    let members = fetch_active_members_json(&mut tx, conv_id).await?;

    tx.commit().await?;
    Ok(Json(json!({
        "conversation_id": conv_id,
        "audience_version": audience_version,
        "last_seq": last_seq,
        "my_join_seq": my_join_seq,
        "members": members,
        "messages": messages,
        "has_more": has_more
    })))
}

pub(super) async fn send_message(
    State(a): State<App>,
    h: HeaderMap,
    Path(conv_id): Path<Uuid>,
    Json(x): Json<SendMessageInput>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let body = x.body.trim();
    if body.is_empty() || body.chars().count() > 4000 {
        return Err(bad("메시지 내용은 1~4000자 이내로 입력해 주세요."));
    }
    let client_msg_id = x.client_msg_id.trim();
    if client_msg_id.is_empty() || client_msg_id.chars().count() > 128 {
        return Err(bad("유효한 메시지 중복 방지 키가 필요합니다."));
    }

    let conv_row = sqlx::query(
        "SELECT kind, audience_version, last_seq, direct_user_low, direct_user_high
        FROM app.social_conversations
        WHERE id = $1
        FOR UPDATE",
    )
    .bind(conv_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    let kind: String = conv_row.get("kind");
    let audience_version: i64 = conv_row.get("audience_version");
    let last_seq: i64 = conv_row.get("last_seq");

    let my_status: Option<String> = sqlx::query_scalar(
        "SELECT status FROM app.social_conversation_members
        WHERE conversation_id = $1 AND user_id = $2",
    )
    .bind(conv_id)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?;
    if my_status.as_deref() != Some("active") {
        return Err(forbidden());
    }

    let existing_msg: Option<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object(
            'id', msg.id,
            'conversation_id', msg.conversation_id,
            'seq', msg.seq,
            'sender_id', msg.sender_id,
            'sender_username', p.username,
            'sender_display_name', p.display_name,
            'client_msg_id', msg.client_msg_id,
            'body', msg.body,
            'created_at', msg.created_at
        )
        FROM app.social_messages msg
        JOIN app.user_profiles p ON p.user_id = msg.sender_id
        WHERE msg.conversation_id = $1
          AND msg.sender_id = $2
          AND msg.client_msg_id = $3",
    )
    .bind(conv_id)
    .bind(uid)
    .bind(client_msg_id)
    .fetch_optional(&mut *tx)
    .await?;

    if let Some(msg) = existing_msg {
        tx.commit().await?;
        return Ok(Json(json!({
            "message": msg,
            "deduplicated": true,
            "audience_version": audience_version
        })));
    }

    if kind == "direct" {
        let low: Option<Uuid> = conv_row.get("direct_user_low");
        let high: Option<Uuid> = conv_row.get("direct_user_high");
        let peer = match (low, high) {
            (Some(l), Some(h)) if l == uid => h,
            (Some(l), Some(_)) => l,
            _ => return Err(missing()),
        };
        let (i_blocked, they_blocked) = check_block_status(&mut tx, uid, peer).await?;
        if i_blocked || they_blocked || !is_friend(&mut tx, uid, peer).await? {
            return Err(forbidden());
        }
    }

    if x.expected_audience_version != audience_version {
        return Err(conflict(
            "대화 참여자가 변경되었습니다. 변경된 참여자 목록을 확인한 뒤 다시 전송해 주세요.",
        ));
    }

    let next_seq = last_seq + 1;
    let insert_res: Result<Value, sqlx::Error> = sqlx::query_scalar(
        "WITH ins AS (
            INSERT INTO app.social_messages (conversation_id, seq, sender_id, client_msg_id, body)
            VALUES ($1, $2, $3, $4, $5)
            RETURNING id, conversation_id, seq, sender_id, client_msg_id, body, created_at
        )
        SELECT jsonb_build_object(
            'id', ins.id,
            'conversation_id', ins.conversation_id,
            'seq', ins.seq,
            'sender_id', ins.sender_id,
            'sender_username', p.username,
            'sender_display_name', p.display_name,
            'client_msg_id', ins.client_msg_id,
            'body', ins.body,
            'created_at', ins.created_at
        )
        FROM ins
        JOIN app.user_profiles p ON p.user_id = ins.sender_id",
    )
    .bind(conv_id)
    .bind(next_seq)
    .bind(uid)
    .bind(client_msg_id)
    .bind(body)
    .fetch_one(&mut *tx)
    .await;

    let msg = match insert_res {
        Ok(m) => m,
        Err(sqlx::Error::Database(ref e)) if e.code().as_deref() == Some("23505") => {
            return Err(conflict("이미 사용된 메시지 중복 방지 키입니다."));
        }
        Err(e) => return Err(e.into()),
    };

    sqlx::query(
        "UPDATE app.social_conversations
        SET last_seq = $2, updated_at = now()
        WHERE id = $1",
    )
    .bind(conv_id)
    .bind(next_seq)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!({
        "message": msg,
        "deduplicated": false,
        "audience_version": audience_version
    })))
}
