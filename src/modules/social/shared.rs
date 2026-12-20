use serde::Deserialize;
use serde_json::Value;
use sqlx::{Postgres, Row, Transaction};
use uuid::Uuid;

use crate::platform::{Error, bad, missing};

#[derive(Deserialize)]
pub(super) struct TargetUserInput {
    pub(super) user_id: Option<Uuid>,
    pub(super) username: Option<String>,
}

pub(super) fn ordered_pair(a: Uuid, b: Uuid) -> (Uuid, Uuid) {
    if a < b { (a, b) } else { (b, a) }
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

pub(super) async fn resolve_target_user(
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

pub(super) async fn check_block_status(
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

pub(super) async fn is_friend(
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

pub(super) async fn fetch_active_members_json(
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
