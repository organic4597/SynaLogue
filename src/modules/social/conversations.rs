use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{Postgres, Row, Transaction};
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, conflict, forbidden, missing};

use super::shared::{check_block_status, is_friend, ordered_pair, write_audit};

#[derive(Deserialize)]
pub(super) struct DirectConversationInput {
    friend_id: Uuid,
}

#[derive(Deserialize)]
pub(super) struct CreateGroupInput {
    title: String,
    member_ids: Vec<Uuid>,
}

#[derive(Deserialize)]
pub(super) struct InviteMembersInput {
    #[serde(default)]
    user_ids: Vec<Uuid>,
    user_id: Option<Uuid>,
}

pub(super) async fn fetch_conversation_json(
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

pub(super) async fn list_conversations(
    State(a): State<App>,
    h: HeaderMap,
) -> Result<Json<Value>, Error> {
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

pub(super) async fn open_direct_conversation(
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

pub(super) async fn create_group_conversation(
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

pub(super) async fn get_conversation(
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

pub(super) async fn invite_members(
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

pub(super) async fn leave_conversation(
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

pub(super) async fn rejoin_conversation(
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
