use crate::platform::{App, Error, auth, bad, conflict, forbidden, missing};
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/social/users/search", get(search_users))
        .route("/social/friends", get(list_friends))
        .route("/social/friends/{user_id}", delete(remove_friend))
        .route("/social/requests", get(list_requests).post(send_request))
        .route("/social/requests/{id}/accept", post(accept_request))
        .route("/social/requests/{id}/decline", post(decline_request))
        .route("/social/requests/{id}", delete(cancel_request))
        .route("/social/blocks", get(list_blocks).post(block_user))
        .route("/social/blocks/{user_id}", delete(unblock_user))
        .route("/social/conversations", get(list_conversations))
        .route(
            "/social/conversations/direct",
            post(open_direct_conversation),
        )
        .route(
            "/social/conversations/group",
            post(create_group_conversation),
        )
        .route("/social/conversations/{id}", get(get_conversation))
        .route("/social/conversations/{id}/invite", post(invite_members))
        .route("/social/conversations/{id}/leave", post(leave_conversation))
        .route(
            "/social/conversations/{id}/rejoin",
            post(rejoin_conversation),
        )
        .route(
            "/social/conversations/{id}/messages",
            get(poll_messages).post(send_message),
        )
}

#[derive(Deserialize)]
struct SearchUsersQuery {
    q: Option<String>,
}

#[derive(Deserialize)]
struct TargetUserInput {
    user_id: Option<Uuid>,
    username: Option<String>,
}

#[derive(Deserialize)]
struct DirectConversationInput {
    friend_id: Uuid,
}

#[derive(Deserialize)]
struct CreateGroupInput {
    title: String,
    member_ids: Vec<Uuid>,
}

#[derive(Deserialize)]
struct InviteMembersInput {
    #[serde(default)]
    user_ids: Vec<Uuid>,
    user_id: Option<Uuid>,
}

#[derive(Deserialize)]
struct PollMessagesQuery {
    after_seq: Option<i64>,
    limit: Option<i64>,
}

#[derive(Deserialize)]
struct SendMessageInput {
    body: String,
    client_msg_id: String,
    expected_audience_version: i64,
}

fn ordered_pair(a: Uuid, b: Uuid) -> (Uuid, Uuid) {
    if a < b { (a, b) } else { (b, a) }
}

async fn write_audit(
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

async fn resolve_target_user(
    tx: &mut Transaction<'static, Postgres>,
    input: &TargetUserInput,
) -> Result<Uuid, Error> {
    if let Some(id) = input.user_id {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM app.user_profiles WHERE user_id = $1)")
                .bind(id)
                .fetch_one(&mut **tx)
                .await?;
        if exists {
            return Ok(id);
        }
        return Err(missing());
    }
    if let Some(ref raw) = input.username {
        let normalized = raw.trim().to_lowercase();
        if normalized.is_empty() {
            return Err(bad("사용자 아이디를 입력해 주세요."));
        }
        let found: Option<Uuid> =
            sqlx::query_scalar("SELECT user_id FROM app.user_profiles WHERE username = $1")
                .bind(normalized)
                .fetch_optional(&mut **tx)
                .await?;
        return found.ok_or_else(missing);
    }
    Err(bad("대상 사용자 아이디 또는 식별자를 입력해 주세요."))
}

async fn check_block_status(
    tx: &mut Transaction<'static, Postgres>,
    uid: Uuid,
    other: Uuid,
) -> Result<(bool, bool), Error> {
    let row = sqlx::query(
        "SELECT
            EXISTS(SELECT 1 FROM app.social_blocks WHERE blocker_id = $1 AND blocked_id = $2) AS i_blocked,
            EXISTS(SELECT 1 FROM app.social_blocks WHERE blocker_id = $2 AND blocked_id = $1) AS they_blocked",
    )
    .bind(uid)
    .bind(other)
    .fetch_one(&mut **tx)
    .await?;
    Ok((row.get("i_blocked"), row.get("they_blocked")))
}

async fn is_friend(
    tx: &mut Transaction<'static, Postgres>,
    a: Uuid,
    b: Uuid,
) -> Result<bool, Error> {
    let (low, high) = ordered_pair(a, b);
    let ok: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM app.social_friendships WHERE user_low = $1 AND user_high = $2)",
    )
    .bind(low)
    .bind(high)
    .fetch_one(&mut **tx)
    .await?;
    Ok(ok)
}

async fn fetch_active_members_json(
    tx: &mut Transaction<'static, Postgres>,
    conv_id: Uuid,
) -> Result<Value, Error> {
    let members: Value = sqlx::query_scalar(
        "SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'user_id', m.user_id,
                    'username', p.username,
                    'display_name', p.display_name,
                    'role', m.role,
                    'status', m.status,
                    'join_seq', m.join_seq,
                    'joined_at', m.joined_at
                )
                ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END, m.joined_at ASC, p.username ASC
            ),
            '[]'::jsonb
        )
        FROM app.social_conversation_members m
        JOIN app.user_profiles p ON p.user_id = m.user_id
        WHERE m.conversation_id = $1 AND m.status = 'active'",
    )
    .bind(conv_id)
    .fetch_one(&mut **tx)
    .await?;
    Ok(members)
}

async fn fetch_conversation_json(
    tx: &mut Transaction<'static, Postgres>,
    uid: Uuid,
    conv_id: Uuid,
) -> Result<Option<Value>, Error> {
    let item: Option<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object(
            'id', c.id,
            'kind', c.kind,
            'title', c.title,
            'created_by', c.created_by,
            'audience_version', c.audience_version,
            'last_seq', c.last_seq,
            'my_status', me.status,
            'my_role', me.role,
            'my_join_seq', me.join_seq,
            'invited_by', me.invited_by,
            'created_at', c.created_at,
            'updated_at', c.updated_at,
            'direct_peer', CASE
                WHEN c.kind = 'direct' THEN (
                    SELECT jsonb_build_object(
                        'user_id', p.user_id,
                        'username', p.username,
                        'display_name', p.display_name
                    )
                    FROM app.user_profiles p
                    WHERE p.user_id = CASE
                        WHEN c.direct_user_low = $1 THEN c.direct_user_high
                        ELSE c.direct_user_low
                    END
                )
                ELSE NULL
            END,
            'members', CASE
                WHEN me.status = 'active' THEN COALESCE((
                    SELECT jsonb_agg(
                        jsonb_build_object(
                            'user_id', m.user_id,
                            'username', p.username,
                            'display_name', p.display_name,
                            'role', m.role,
                            'status', m.status,
                            'join_seq', m.join_seq,
                            'joined_at', m.joined_at
                        )
                        ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END, m.joined_at ASC, p.username ASC
                    )
                    FROM app.social_conversation_members m
                    JOIN app.user_profiles p ON p.user_id = m.user_id
                    WHERE m.conversation_id = c.id AND m.status = 'active'
                ), '[]'::jsonb)
                ELSE '[]'::jsonb
            END,
            'invited_members', CASE
                WHEN me.status = 'active' THEN COALESCE((
                    SELECT jsonb_agg(
                        jsonb_build_object(
                            'user_id', m.user_id,
                            'username', p.username,
                            'display_name', p.display_name,
                            'role', m.role,
                            'status', m.status,
                            'invited_by', m.invited_by,
                            'updated_at', m.updated_at
                        )
                        ORDER BY m.updated_at DESC, p.username ASC
                    )
                    FROM app.social_conversation_members m
                    JOIN app.user_profiles p ON p.user_id = m.user_id
                    WHERE m.conversation_id = c.id AND m.status = 'invited'
                ), '[]'::jsonb)
                ELSE '[]'::jsonb
            END,
            'last_message', CASE
                WHEN me.status = 'active' THEN (
                    SELECT jsonb_build_object(
                        'id', msg.id,
                        'seq', msg.seq,
                        'sender_id', msg.sender_id,
                        'sender_username', sp.username,
                        'sender_display_name', sp.display_name,
                        'body', msg.body,
                        'created_at', msg.created_at
                    )
                    FROM app.social_messages msg
                    JOIN app.user_profiles sp ON sp.user_id = msg.sender_id
                    WHERE msg.conversation_id = c.id AND msg.seq > me.join_seq
                    ORDER BY msg.seq DESC
                    LIMIT 1
                )
                ELSE NULL
            END
        )
        FROM app.social_conversations c
        JOIN app.social_conversation_members me
            ON me.conversation_id = c.id AND me.user_id = $1
        WHERE c.id = $2",
    )
    .bind(uid)
    .bind(conv_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(item)
}

async fn search_users(
    State(a): State<App>,
    h: HeaderMap,
    Query(q): Query<SearchUsersQuery>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let term = q.q.unwrap_or_default().trim().to_lowercase();
    if term.chars().count() < 2 {
        tx.commit().await?;
        return Ok(Json(json!({ "users": [] })));
    }
    let pattern = format!("{term}%");
    let users: Value = sqlx::query_scalar(
        "SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'user_id', p.user_id,
                    'username', p.username,
                    'display_name', p.display_name,
                    'is_friend', EXISTS(
                        SELECT 1 FROM app.social_friendships f
                        WHERE f.user_low = LEAST($1, p.user_id)
                          AND f.user_high = GREATEST($1, p.user_id)
                    )
                )
                ORDER BY p.username ASC
            ),
            '[]'::jsonb
        )
        FROM (
            SELECT user_id, username, display_name
            FROM app.user_profiles
            WHERE user_id <> $1
              AND (username LIKE $2 OR lower(display_name) LIKE $2)
              AND NOT EXISTS (
                  SELECT 1 FROM app.social_blocks b
                  WHERE (b.blocker_id = $1 AND b.blocked_id = app.user_profiles.user_id)
                     OR (b.blocker_id = app.user_profiles.user_id AND b.blocked_id = $1)
              )
            ORDER BY username ASC
            LIMIT 10
        ) p",
    )
    .bind(uid)
    .bind(pattern)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({ "users": users })))
}

async fn list_friends(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let friends: Value = sqlx::query_scalar(
        "SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'user_id', p.user_id,
                    'username', p.username,
                    'display_name', p.display_name,
                    'since', f.created_at
                )
                ORDER BY p.display_name ASC, p.username ASC
            ),
            '[]'::jsonb
        )
        FROM app.social_friendships f
        JOIN app.user_profiles p
            ON p.user_id = CASE WHEN f.user_low = $1 THEN f.user_high ELSE f.user_low END
        WHERE f.user_low = $1 OR f.user_high = $1",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({ "friends": friends })))
}

async fn remove_friend(
    State(a): State<App>,
    h: HeaderMap,
    Path(target_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    if target_id == uid {
        return Err(bad("유효하지 않은 대상입니다."));
    }
    let (low, high) = ordered_pair(uid, target_id);
    let res =
        sqlx::query("DELETE FROM app.social_friendships WHERE user_low = $1 AND user_high = $2")
            .bind(low)
            .bind(high)
            .execute(&mut *tx)
            .await?;
    if res.rows_affected() == 0 {
        return Err(missing());
    }
    write_audit(&mut tx, uid, "social.friend_remove", target_id).await?;
    tx.commit().await?;
    Ok(Json(json!({ "removed": true, "user_id": target_id })))
}

async fn list_requests(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let incoming: Value = sqlx::query_scalar(
        "SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'id', r.id,
                    'status', r.status,
                    'created_at', r.created_at,
                    'user_id', p.user_id,
                    'username', p.username,
                    'display_name', p.display_name
                )
                ORDER BY r.created_at DESC
            ),
            '[]'::jsonb
        )
        FROM app.social_friend_requests r
        JOIN app.user_profiles p ON p.user_id = r.sender_id
        WHERE r.recipient_id = $1 AND r.status = 'pending'",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;

    let outgoing: Value = sqlx::query_scalar(
        "SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'id', r.id,
                    'status', r.status,
                    'created_at', r.created_at,
                    'user_id', p.user_id,
                    'username', p.username,
                    'display_name', p.display_name
                )
                ORDER BY r.created_at DESC
            ),
            '[]'::jsonb
        )
        FROM app.social_friend_requests r
        JOIN app.user_profiles p ON p.user_id = r.recipient_id
        WHERE r.sender_id = $1 AND r.status = 'pending'",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!({ "incoming": incoming, "outgoing": outgoing })))
}

async fn send_request(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<TargetUserInput>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let target_id = resolve_target_user(&mut tx, &x).await?;
    if target_id == uid {
        return Err(bad("자기 자신에게는 친구 요청을 보낼 수 없습니다."));
    }
    let (i_blocked, they_blocked) = check_block_status(&mut tx, uid, target_id).await?;
    if i_blocked {
        return Err(conflict("차단한 사용자입니다. 먼저 차단을 해제해 주세요."));
    }
    if they_blocked {
        return Err(forbidden());
    }
    if is_friend(&mut tx, uid, target_id).await? {
        return Err(conflict("이미 친구로 등록된 사용자입니다."));
    }
    let existing_sender: Option<Uuid> = sqlx::query_scalar(
        "SELECT sender_id
        FROM app.social_friend_requests
        WHERE status = 'pending'
          AND LEAST(sender_id, recipient_id) = LEAST($1, $2)
          AND GREATEST(sender_id, recipient_id) = GREATEST($1, $2)",
    )
    .bind(uid)
    .bind(target_id)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(sender) = existing_sender {
        if sender == uid {
            return Err(conflict("이미 친구 요청을 보냈습니다."));
        }
        return Err(conflict(
            "상대방이 이미 친구 요청을 보냈습니다. 받은 요청을 수락해 주세요.",
        ));
    }

    let req_json: Value = sqlx::query_scalar(
        "WITH ins AS (
            INSERT INTO app.social_friend_requests (sender_id, recipient_id)
            VALUES ($1, $2)
            RETURNING id, sender_id, recipient_id, status, created_at
        )
        SELECT jsonb_build_object(
            'id', ins.id,
            'status', ins.status,
            'created_at', ins.created_at,
            'user_id', p.user_id,
            'username', p.username,
            'display_name', p.display_name
        )
        FROM ins
        JOIN app.user_profiles p ON p.user_id = ins.recipient_id",
    )
    .bind(uid)
    .bind(target_id)
    .fetch_one(&mut *tx)
    .await?;

    write_audit(&mut tx, uid, "social.friend_request", target_id).await?;
    tx.commit().await?;
    Ok(Json(json!({ "request": req_json })))
}

async fn accept_request(
    State(a): State<App>,
    h: HeaderMap,
    Path(req_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let row = sqlx::query(
        "SELECT sender_id, recipient_id, status
        FROM app.social_friend_requests
        WHERE id = $1
        FOR UPDATE",
    )
    .bind(req_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    let sender_id: Uuid = row.get("sender_id");
    let recipient_id: Uuid = row.get("recipient_id");
    let status: String = row.get("status");

    if recipient_id != uid {
        return Err(forbidden());
    }
    if status != "pending" {
        return Err(conflict("이미 처리된 친구 요청입니다."));
    }
    let (i_blocked, they_blocked) = check_block_status(&mut tx, uid, sender_id).await?;
    if i_blocked || they_blocked {
        return Err(forbidden());
    }

    sqlx::query(
        "UPDATE app.social_friend_requests
        SET status = 'accepted', responded_at = now()
        WHERE id = $1",
    )
    .bind(req_id)
    .execute(&mut *tx)
    .await?;

    let (low, high) = ordered_pair(sender_id, recipient_id);
    sqlx::query(
        "INSERT INTO app.social_friendships (user_low, user_high)
        VALUES ($1, $2)
        ON CONFLICT (user_low, user_high) DO NOTHING",
    )
    .bind(low)
    .bind(high)
    .execute(&mut *tx)
    .await?;

    let friend: Value = sqlx::query_scalar(
        "SELECT jsonb_build_object(
            'user_id', p.user_id,
            'username', p.username,
            'display_name', p.display_name,
            'since', f.created_at
        )
        FROM app.social_friendships f
        JOIN app.user_profiles p ON p.user_id = $3
        WHERE f.user_low = $1 AND f.user_high = $2",
    )
    .bind(low)
    .bind(high)
    .bind(sender_id)
    .fetch_one(&mut *tx)
    .await?;

    write_audit(&mut tx, uid, "social.friend_accept", sender_id).await?;
    tx.commit().await?;
    Ok(Json(json!({ "accepted": true, "friend": friend })))
}

async fn decline_request(
    State(a): State<App>,
    h: HeaderMap,
    Path(req_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let row = sqlx::query(
        "SELECT sender_id, recipient_id, status
        FROM app.social_friend_requests
        WHERE id = $1
        FOR UPDATE",
    )
    .bind(req_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    let sender_id: Uuid = row.get("sender_id");
    let recipient_id: Uuid = row.get("recipient_id");
    let status: String = row.get("status");

    if recipient_id != uid {
        return Err(forbidden());
    }
    if status != "pending" {
        return Err(conflict("이미 처리된 친구 요청입니다."));
    }

    sqlx::query(
        "UPDATE app.social_friend_requests
        SET status = 'declined', responded_at = now()
        WHERE id = $1",
    )
    .bind(req_id)
    .execute(&mut *tx)
    .await?;

    write_audit(&mut tx, uid, "social.friend_decline", sender_id).await?;
    tx.commit().await?;
    Ok(Json(json!({ "declined": true, "id": req_id })))
}

async fn cancel_request(
    State(a): State<App>,
    h: HeaderMap,
    Path(req_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let row = sqlx::query(
        "SELECT sender_id, recipient_id, status
        FROM app.social_friend_requests
        WHERE id = $1
        FOR UPDATE",
    )
    .bind(req_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    let sender_id: Uuid = row.get("sender_id");
    let recipient_id: Uuid = row.get("recipient_id");
    let status: String = row.get("status");

    if sender_id != uid && recipient_id != uid {
        return Err(forbidden());
    }
    if status != "pending" {
        return Err(conflict("이미 처리된 친구 요청입니다."));
    }

    let next_status = if sender_id == uid {
        "canceled"
    } else {
        "declined"
    };
    sqlx::query(
        "UPDATE app.social_friend_requests
        SET status = $2, responded_at = now()
        WHERE id = $1",
    )
    .bind(req_id)
    .bind(next_status)
    .execute(&mut *tx)
    .await?;

    let other = if sender_id == uid {
        recipient_id
    } else {
        sender_id
    };
    write_audit(&mut tx, uid, "social.friend_request_cancel", other).await?;
    tx.commit().await?;
    Ok(Json(
        json!({ "canceled": true, "id": req_id, "status": next_status }),
    ))
}

async fn list_blocks(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let blocks: Value = sqlx::query_scalar(
        "SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'user_id', p.user_id,
                    'username', p.username,
                    'display_name', p.display_name,
                    'created_at', b.created_at
                )
                ORDER BY b.created_at DESC
            ),
            '[]'::jsonb
        )
        FROM app.social_blocks b
        JOIN app.user_profiles p ON p.user_id = b.blocked_id
        WHERE b.blocker_id = $1",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({ "blocks": blocks })))
}

async fn block_user(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<TargetUserInput>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let target_id = resolve_target_user(&mut tx, &x).await?;
    if target_id == uid {
        return Err(bad("자기 자신은 차단할 수 없습니다."));
    }

    sqlx::query(
        "INSERT INTO app.social_blocks (blocker_id, blocked_id)
        VALUES ($1, $2)
        ON CONFLICT (blocker_id, blocked_id) DO NOTHING",
    )
    .bind(uid)
    .bind(target_id)
    .execute(&mut *tx)
    .await?;

    let (low, high) = ordered_pair(uid, target_id);
    sqlx::query("DELETE FROM app.social_friendships WHERE user_low = $1 AND user_high = $2")
        .bind(low)
        .bind(high)
        .execute(&mut *tx)
        .await?;

    sqlx::query(
        "UPDATE app.social_friend_requests
        SET status = 'declined', responded_at = now()
        WHERE status = 'pending'
          AND ((sender_id = $1 AND recipient_id = $2) OR (sender_id = $2 AND recipient_id = $1))",
    )
    .bind(uid)
    .bind(target_id)
    .execute(&mut *tx)
    .await?;

    let blocked: Value = sqlx::query_scalar(
        "SELECT jsonb_build_object(
            'user_id', p.user_id,
            'username', p.username,
            'display_name', p.display_name,
            'created_at', b.created_at
        )
        FROM app.social_blocks b
        JOIN app.user_profiles p ON p.user_id = b.blocked_id
        WHERE b.blocker_id = $1 AND b.blocked_id = $2",
    )
    .bind(uid)
    .bind(target_id)
    .fetch_one(&mut *tx)
    .await?;

    write_audit(&mut tx, uid, "social.block", target_id).await?;
    tx.commit().await?;
    Ok(Json(json!({ "blocked": blocked })))
}

async fn unblock_user(
    State(a): State<App>,
    h: HeaderMap,
    Path(target_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let res =
        sqlx::query("DELETE FROM app.social_blocks WHERE blocker_id = $1 AND blocked_id = $2")
            .bind(uid)
            .bind(target_id)
            .execute(&mut *tx)
            .await?;
    if res.rows_affected() == 0 {
        return Err(missing());
    }
    write_audit(&mut tx, uid, "social.unblock", target_id).await?;
    tx.commit().await?;
    Ok(Json(json!({ "unblocked": true, "user_id": target_id })))
}

async fn list_conversations(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let conversations: Value = sqlx::query_scalar(
        "SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'id', c.id,
                    'kind', c.kind,
                    'title', c.title,
                    'created_by', c.created_by,
                    'audience_version', c.audience_version,
                    'last_seq', c.last_seq,
                    'my_status', me.status,
                    'my_role', me.role,
                    'my_join_seq', me.join_seq,
                    'invited_by', me.invited_by,
                    'created_at', c.created_at,
                    'updated_at', c.updated_at,
                    'direct_peer', CASE
                        WHEN c.kind = 'direct' THEN (
                            SELECT jsonb_build_object(
                                'user_id', p.user_id,
                                'username', p.username,
                                'display_name', p.display_name
                            )
                            FROM app.user_profiles p
                            WHERE p.user_id = CASE
                                WHEN c.direct_user_low = $1 THEN c.direct_user_high
                                ELSE c.direct_user_low
                            END
                        )
                        ELSE NULL
                    END,
                    'members', CASE
                        WHEN me.status = 'active' THEN COALESCE((
                            SELECT jsonb_agg(
                                jsonb_build_object(
                                    'user_id', m.user_id,
                                    'username', p.username,
                                    'display_name', p.display_name,
                                    'role', m.role,
                                    'status', m.status,
                                    'join_seq', m.join_seq,
                                    'joined_at', m.joined_at
                                )
                                ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END, m.joined_at ASC, p.username ASC
                            )
                            FROM app.social_conversation_members m
                            JOIN app.user_profiles p ON p.user_id = m.user_id
                            WHERE m.conversation_id = c.id AND m.status = 'active'
                        ), '[]'::jsonb)
                        ELSE '[]'::jsonb
                    END,
                    'invited_members', CASE
                        WHEN me.status = 'active' THEN COALESCE((
                            SELECT jsonb_agg(
                                jsonb_build_object(
                                    'user_id', m.user_id,
                                    'username', p.username,
                                    'display_name', p.display_name,
                                    'role', m.role,
                                    'status', m.status,
                                    'invited_by', m.invited_by,
                                    'updated_at', m.updated_at
                                )
                                ORDER BY m.updated_at DESC, p.username ASC
                            )
                            FROM app.social_conversation_members m
                            JOIN app.user_profiles p ON p.user_id = m.user_id
                            WHERE m.conversation_id = c.id AND m.status = 'invited'
                        ), '[]'::jsonb)
                        ELSE '[]'::jsonb
                    END,
                    'last_message', CASE
                        WHEN me.status = 'active' THEN (
                            SELECT jsonb_build_object(
                                'id', msg.id,
                                'seq', msg.seq,
                                'sender_id', msg.sender_id,
                                'sender_username', sp.username,
                                'sender_display_name', sp.display_name,
                                'body', msg.body,
                                'created_at', msg.created_at
                            )
                            FROM app.social_messages msg
                            JOIN app.user_profiles sp ON sp.user_id = msg.sender_id
                            WHERE msg.conversation_id = c.id AND msg.seq > me.join_seq
                            ORDER BY msg.seq DESC
                            LIMIT 1
                        )
                        ELSE NULL
                    END
                )
                ORDER BY c.updated_at DESC, c.id DESC
            ),
            '[]'::jsonb
        )
        FROM app.social_conversations c
        JOIN app.social_conversation_members me
            ON me.conversation_id = c.id AND me.user_id = $1",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({ "conversations": conversations })))
}

async fn open_direct_conversation(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<DirectConversationInput>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    if x.friend_id == uid {
        return Err(bad("자기 자신과는 1:1 대화를 시작할 수 없습니다."));
    }
    let (i_blocked, they_blocked) = check_block_status(&mut tx, uid, x.friend_id).await?;
    if i_blocked || they_blocked {
        return Err(forbidden());
    }
    if !is_friend(&mut tx, uid, x.friend_id).await? {
        return Err(bad("수락된 친구와만 1:1 대화를 시작할 수 있습니다."));
    }

    let (low, high) = ordered_pair(uid, x.friend_id);
    let existing = sqlx::query(
        "SELECT id, last_seq
        FROM app.social_conversations
        WHERE direct_user_low = $1 AND direct_user_high = $2
        FOR UPDATE",
    )
    .bind(low)
    .bind(high)
    .fetch_optional(&mut *tx)
    .await?;

    let conv_id: Uuid = if let Some(row) = existing {
        let id: Uuid = row.get("id");
        let last_seq: i64 = row.get("last_seq");
        let my_status: Option<String> = sqlx::query_scalar(
            "SELECT status FROM app.social_conversation_members
            WHERE conversation_id = $1 AND user_id = $2
            FOR UPDATE",
        )
        .bind(id)
        .bind(uid)
        .fetch_optional(&mut *tx)
        .await?;

        if my_status.as_deref() == Some("left") {
            sqlx::query(
                "UPDATE app.social_conversation_members
                SET status = 'active', join_seq = $3, joined_at = now(), left_at = NULL, updated_at = now()
                WHERE conversation_id = $1 AND user_id = $2",
            )
            .bind(id)
            .bind(uid)
            .bind(last_seq)
            .execute(&mut *tx)
            .await?;

            sqlx::query(
                "UPDATE app.social_conversations
                SET active_member_ids = array_append(array_remove(active_member_ids, $2), $2),
                    audience_version = audience_version + 1,
                    updated_at = now()
                WHERE id = $1",
            )
            .bind(id)
            .bind(uid)
            .execute(&mut *tx)
            .await?;

            write_audit(&mut tx, uid, "social.conversation_rejoin", id).await?;
        }
        id
    } else {
        let members = vec![low, high];
        let id: Uuid = sqlx::query_scalar(
            "INSERT INTO app.social_conversations
                (kind, title, created_by, direct_user_low, direct_user_high, active_member_ids, ever_member_ids)
            VALUES ('direct', '', $1, $2, $3, $4, $4)
            RETURNING id",
        )
        .bind(uid)
        .bind(low)
        .bind(high)
        .bind(&members)
        .fetch_one(&mut *tx)
        .await?;

        sqlx::query(
            "INSERT INTO app.social_conversation_members (conversation_id, user_id, role, status, join_seq)
            VALUES ($1, $2, 'owner', 'active', 0), ($1, $3, 'member', 'active', 0)",
        )
        .bind(id)
        .bind(uid)
        .bind(x.friend_id)
        .execute(&mut *tx)
        .await?;

        write_audit(&mut tx, uid, "social.direct_create", id).await?;
        id
    };

    let conv = fetch_conversation_json(&mut tx, uid, conv_id)
        .await?
        .ok_or_else(missing)?;
    tx.commit().await?;
    Ok(Json(json!({ "conversation": conv })))
}

async fn create_group_conversation(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<CreateGroupInput>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let title = x.title.trim();
    if title.is_empty() || title.chars().count() > 100 {
        return Err(bad("그룹 대화 이름은 1~100자 이내로 입력해 주세요."));
    }

    let mut invitees: Vec<Uuid> = Vec::new();
    for m in x.member_ids {
        if m != uid && !invitees.contains(&m) {
            invitees.push(m);
        }
    }
    if invitees.is_empty() {
        return Err(bad("그룹 대화에 초대할 친구를 1명 이상 선택해 주세요."));
    }
    if invitees.len() > 50 {
        return Err(bad("한 번에 초대할 수 있는 친구는 최대 50명입니다."));
    }

    for &target in &invitees {
        let (i_blocked, they_blocked) = check_block_status(&mut tx, uid, target).await?;
        if i_blocked || they_blocked || !is_friend(&mut tx, uid, target).await? {
            return Err(bad("수락된 친구만 그룹 대화에 초대할 수 있습니다."));
        }
    }

    let active_members = vec![uid];
    let mut ever_members = Vec::with_capacity(invitees.len() + 1);
    ever_members.push(uid);
    ever_members.extend_from_slice(&invitees);

    let conv_id: Uuid = sqlx::query_scalar(
        "INSERT INTO app.social_conversations
            (kind, title, created_by, active_member_ids, invited_member_ids, ever_member_ids)
        VALUES ('group', $1, $2, $3, $4, $5)
        RETURNING id",
    )
    .bind(title)
    .bind(uid)
    .bind(&active_members)
    .bind(&invitees)
    .bind(&ever_members)
    .fetch_one(&mut *tx)
    .await?;

    sqlx::query(
        "INSERT INTO app.social_conversation_members (conversation_id, user_id, role, status, join_seq)
        VALUES ($1, $2, 'owner', 'active', 0)",
    )
    .bind(conv_id)
    .bind(uid)
    .execute(&mut *tx)
    .await?;

    for &target in &invitees {
        sqlx::query(
            "INSERT INTO app.social_conversation_members (conversation_id, user_id, role, status, join_seq, invited_by)
            VALUES ($1, $2, 'member', 'invited', 0, $3)",
        )
        .bind(conv_id)
        .bind(target)
        .bind(uid)
        .execute(&mut *tx)
        .await?;
    }

    write_audit(&mut tx, uid, "social.group_create", conv_id).await?;
    let conv = fetch_conversation_json(&mut tx, uid, conv_id)
        .await?
        .ok_or_else(missing)?;
    tx.commit().await?;
    Ok(Json(json!({ "conversation": conv })))
}

async fn get_conversation(
    State(a): State<App>,
    h: HeaderMap,
    Path(conv_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let conv = fetch_conversation_json(&mut tx, uid, conv_id)
        .await?
        .ok_or_else(missing)?;
    tx.commit().await?;
    Ok(Json(json!({ "conversation": conv })))
}

async fn invite_members(
    State(a): State<App>,
    h: HeaderMap,
    Path(conv_id): Path<Uuid>,
    Json(x): Json<InviteMembersInput>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let mut targets: Vec<Uuid> = Vec::new();
    if let Some(single) = x.user_id {
        if single != uid {
            targets.push(single);
        }
    }
    for id in x.user_ids {
        if id != uid && !targets.contains(&id) {
            targets.push(id);
        }
    }
    if targets.is_empty() {
        return Err(bad("초대할 친구를 선택해 주세요."));
    }
    if targets.len() > 50 {
        return Err(bad("한 번에 초대할 수 있는 친구는 최대 50명입니다."));
    }

    let conv_row = sqlx::query(
        "SELECT kind, last_seq
        FROM app.social_conversations
        WHERE id = $1
        FOR UPDATE",
    )
    .bind(conv_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    let kind: String = conv_row.get("kind");
    let last_seq: i64 = conv_row.get("last_seq");
    if kind != "group" {
        return Err(bad("1:1 대화에는 다른 사용자를 초대할 수 없습니다."));
    }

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

    let mut added: Vec<Uuid> = Vec::new();
    for &target in &targets {
        let (i_blocked, they_blocked) = check_block_status(&mut tx, uid, target).await?;
        if i_blocked || they_blocked || !is_friend(&mut tx, uid, target).await? {
            return Err(bad("수락된 친구만 그룹 대화에 초대할 수 있습니다."));
        }
        let existing_status: Option<String> = sqlx::query_scalar(
            "SELECT status FROM app.social_conversation_members
            WHERE conversation_id = $1 AND user_id = $2
            FOR UPDATE",
        )
        .bind(conv_id)
        .bind(target)
        .fetch_optional(&mut *tx)
        .await?;

        if matches!(existing_status.as_deref(), Some("active") | Some("invited")) {
            continue;
        }
        added.push(target);
    }

    if added.is_empty() {
        return Err(conflict(
            "선택한 친구가 이미 대화에 참여 중이거나 초대 대기 중입니다.",
        ));
    }

    sqlx::query(
        "UPDATE app.social_conversations
        SET invited_member_ids = (
                SELECT ARRAY(SELECT DISTINCT unnest(invited_member_ids || $2::uuid[]))
            ),
            ever_member_ids = (
                SELECT ARRAY(SELECT DISTINCT unnest(ever_member_ids || $2::uuid[]))
            ),
            updated_at = now()
        WHERE id = $1",
    )
    .bind(conv_id)
    .bind(&added)
    .execute(&mut *tx)
    .await?;

    for &target in &added {
        sqlx::query(
            "INSERT INTO app.social_conversation_members (conversation_id, user_id, role, status, join_seq, invited_by)
            VALUES ($1, $2, 'member', 'invited', $3, $4)
            ON CONFLICT (conversation_id, user_id) DO UPDATE
            SET status = 'invited',
                join_seq = EXCLUDED.join_seq,
                invited_by = EXCLUDED.invited_by,
                left_at = NULL,
                updated_at = now()",
        )
        .bind(conv_id)
        .bind(target)
        .bind(last_seq)
        .bind(uid)
        .execute(&mut *tx)
        .await?;
    }

    write_audit(&mut tx, uid, "social.group_invite", conv_id).await?;
    let conv = fetch_conversation_json(&mut tx, uid, conv_id)
        .await?
        .ok_or_else(missing)?;
    tx.commit().await?;
    Ok(Json(
        json!({ "conversation": conv, "invited_count": added.len() }),
    ))
}

async fn leave_conversation(
    State(a): State<App>,
    h: HeaderMap,
    Path(conv_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let exists: Option<Uuid> =
        sqlx::query_scalar("SELECT id FROM app.social_conversations WHERE id = $1 FOR UPDATE")
            .bind(conv_id)
            .fetch_optional(&mut *tx)
            .await?;
    if exists.is_none() {
        return Err(missing());
    }

    let my_status: Option<String> = sqlx::query_scalar(
        "SELECT status FROM app.social_conversation_members
        WHERE conversation_id = $1 AND user_id = $2
        FOR UPDATE",
    )
    .bind(conv_id)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?;

    let was_active = match my_status.as_deref() {
        None => return Err(forbidden()),
        Some("left") => return Err(conflict("이미 나간 대화입니다.")),
        Some("active") => true,
        Some("invited") => false,
        _ => return Err(forbidden()),
    };

    sqlx::query(
        "UPDATE app.social_conversation_members
        SET status = 'left', left_at = now(), updated_at = now()
        WHERE conversation_id = $1 AND user_id = $2",
    )
    .bind(conv_id)
    .bind(uid)
    .execute(&mut *tx)
    .await?;

    let audience_version: i64 = if was_active {
        sqlx::query_scalar(
            "UPDATE app.social_conversations
            SET active_member_ids = array_remove(active_member_ids, $2),
                invited_member_ids = array_remove(invited_member_ids, $2),
                audience_version = audience_version + 1,
                updated_at = now()
            WHERE id = $1
            RETURNING audience_version",
        )
        .bind(conv_id)
        .bind(uid)
        .fetch_one(&mut *tx)
        .await?
    } else {
        sqlx::query_scalar(
            "UPDATE app.social_conversations
            SET invited_member_ids = array_remove(invited_member_ids, $2),
                updated_at = now()
            WHERE id = $1
            RETURNING audience_version",
        )
        .bind(conv_id)
        .bind(uid)
        .fetch_one(&mut *tx)
        .await?
    };

    let audit_action = if was_active {
        "social.conversation_leave"
    } else {
        "social.group_invite_decline"
    };
    write_audit(&mut tx, uid, audit_action, conv_id).await?;
    tx.commit().await?;
    Ok(Json(json!({
        "conversation_id": conv_id,
        "status": "left",
        "audience_version": audience_version
    })))
}

async fn rejoin_conversation(
    State(a): State<App>,
    h: HeaderMap,
    Path(conv_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let conv_row = sqlx::query(
        "SELECT kind, last_seq, direct_user_low, direct_user_high, active_member_ids
        FROM app.social_conversations
        WHERE id = $1
        FOR UPDATE",
    )
    .bind(conv_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    let kind: String = conv_row.get("kind");
    let last_seq: i64 = conv_row.get("last_seq");
    let active_member_ids: Vec<Uuid> = conv_row.get("active_member_ids");

    let member_row = sqlx::query(
        "SELECT status, invited_by FROM app.social_conversation_members
        WHERE conversation_id = $1 AND user_id = $2
        FOR UPDATE",
    )
    .bind(conv_id)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?;

    let (my_status, invited_by): (String, Option<Uuid>) = match member_row {
        None => return Err(forbidden()),
        Some(row) => (row.get("status"), row.get("invited_by")),
    };

    if my_status == "active" {
        return Err(conflict("이미 참여 중인 대화입니다."));
    }

    if kind == "direct" {
        if my_status != "left" {
            return Err(forbidden());
        }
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
    } else {
        if my_status != "invited" {
            return Err(forbidden());
        }
        let has_block: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                SELECT 1
                FROM app.social_blocks b
                WHERE (b.blocker_id = $1 AND (b.blocked_id = ANY($2) OR b.blocked_id = $3))
                   OR (b.blocked_id = $1 AND (b.blocker_id = ANY($2) OR b.blocker_id = $3))
            )",
        )
        .bind(uid)
        .bind(&active_member_ids)
        .bind(invited_by)
        .fetch_one(&mut *tx)
        .await?;
        if has_block {
            return Err(forbidden());
        }
    }

    sqlx::query(
        "UPDATE app.social_conversation_members
        SET status = 'active',
            join_seq = $3,
            joined_at = now(),
            left_at = NULL,
            updated_at = now()
        WHERE conversation_id = $1 AND user_id = $2",
    )
    .bind(conv_id)
    .bind(uid)
    .bind(last_seq)
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        "UPDATE app.social_conversations
        SET active_member_ids = array_append(array_remove(active_member_ids, $2), $2),
            ever_member_ids = array_append(array_remove(ever_member_ids, $2), $2),
            invited_member_ids = array_remove(invited_member_ids, $2),
            audience_version = audience_version + 1,
            updated_at = now()
        WHERE id = $1",
    )
    .bind(conv_id)
    .bind(uid)
    .execute(&mut *tx)
    .await?;

    let audit_action = if my_status == "invited" {
        "social.group_invite_accept"
    } else {
        "social.conversation_rejoin"
    };
    write_audit(&mut tx, uid, audit_action, conv_id).await?;
    let conv = fetch_conversation_json(&mut tx, uid, conv_id)
        .await?
        .ok_or_else(missing)?;
    tx.commit().await?;
    Ok(Json(json!({ "conversation": conv })))
}

async fn poll_messages(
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

    let rows: Vec<Value> = sqlx::query_scalar(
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
    .await?;

    let has_more = (rows.len() as i64) > limit;
    let messages: Vec<Value> = rows.into_iter().take(limit as usize).collect();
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

async fn send_message(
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
