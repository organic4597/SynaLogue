use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, conflict, forbidden, missing};

use super::shared::{
    TargetUserInput, check_block_status, is_friend, ordered_pair, resolve_target_user, write_audit,
};

#[derive(Deserialize)]
pub(super) struct SearchUsersQuery {
    q: Option<String>,
}

pub(super) async fn search_users(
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

pub(super) async fn list_friends(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let friends: Value = sqlx::query_scalar(
        "SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'user_id', p.user_id,
                    'username', p.username,
                    'display_name', p.display_name,
                    'since', f.created_at,
                    'presence', app.presence_status(up.mode, up.last_seen_at)
                )
                ORDER BY p.display_name ASC, p.username ASC
            ),
            '[]'::jsonb
        )
        FROM app.social_friendships f
        JOIN app.user_profiles p
            ON p.user_id = CASE WHEN f.user_low = $1 THEN f.user_high ELSE f.user_low END
        LEFT JOIN app.user_presence up ON up.user_id = p.user_id
        WHERE f.user_low = $1 OR f.user_high = $1",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({ "friends": friends })))
}

pub(super) async fn remove_friend(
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

pub(super) async fn list_requests(
    State(a): State<App>,
    h: HeaderMap,
) -> Result<Json<Value>, Error> {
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

pub(super) async fn send_request(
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

pub(super) async fn accept_request(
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

pub(super) async fn decline_request(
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

pub(super) async fn cancel_request(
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
