use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, forbidden, missing};

use super::notes::{MAX_SHARE_HOURS, insert_audit, lock_note};

#[derive(Deserialize)]
pub(super) struct UpsertShareInput {
    username: String,
    edit: bool,
    #[serde(default)]
    hours: Option<i32>,
}

#[derive(Deserialize, Default)]
pub(super) struct ShareListQuery {
    #[serde(default)]
    include_expiry: bool,
}

pub(super) async fn list_shares(
    State(a): State<App>,
    h: HeaderMap,
    Path(note_id): Path<Uuid>,
    Query(query): Query<ShareListQuery>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let owner_id: Uuid = sqlx::query_scalar("SELECT owner_id FROM app.notes WHERE id = $1")
        .bind(note_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(missing)?;

    if owner_id != uid {
        return Err(forbidden());
    }

    let share_json = if query.include_expiry {
        "jsonb_build_object( \
             'user_id', s.grantee_user_id, \
             'username', p.username, \
             'edit', s.can_edit, \
             'expires_at', s.expires_at \
         )"
    } else {
        "jsonb_build_object( \
             'user_id', s.grantee_user_id, \
             'username', p.username, \
             'edit', s.can_edit \
         )"
    };
    let shares_sql = format!(
        "SELECT coalesce( \
             jsonb_agg( \
                 {share_json} \
                 ORDER BY p.username ASC \
             ), \
             '[]'::jsonb \
         ) \
         FROM app.note_shares s \
         JOIN app.user_profiles p ON p.user_id = s.grantee_user_id \
         WHERE s.note_id = $1 \
           AND s.revoked_at IS NULL \
           AND (s.expires_at IS NULL OR s.expires_at > now())"
    );
    let shares: Value = sqlx::query_scalar::<_, Value>(&shares_sql)
        .bind(note_id)
        .fetch_one(&mut *tx)
        .await?;

    tx.commit().await?;
    Ok(Json(shares))
}

pub(super) async fn upsert_share(
    State(a): State<App>,
    h: HeaderMap,
    Path(note_id): Path<Uuid>,
    Json(x): Json<UpsertShareInput>,
) -> Result<Json<Value>, Error> {
    let username = x.username.trim().to_lowercase();
    if username.is_empty() {
        return Err(bad("공유할 사용자 이름을 입력하세요."));
    }
    if let Some(hours) = x.hours
        && !(1..=MAX_SHARE_HOURS).contains(&hours)
    {
        return Err(bad(
            "공유 만료 시간은 1시간 이상 8760시간 이하로 지정해야 합니다.",
        ));
    }

    let (mut tx, uid) = auth(&a, &h).await?;

    let note = lock_note(&mut tx, note_id).await?;
    if note.owner_id != uid {
        return Err(forbidden());
    }

    let target = sqlx::query("SELECT user_id, username FROM app.user_profiles WHERE username = $1")
        .bind(&username)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(missing)?;

    let target_user_id: Uuid = target.try_get("user_id")?;
    let target_username: String = target.try_get("username")?;

    if target_user_id == uid {
        return Err(bad("본인에게는 노트를 공유할 수 없습니다."));
    }

    sqlx::query(
        "INSERT INTO app.note_shares \
             (note_id, note_owner_id, grantee_user_id, can_edit, expires_at, revoked_at, updated_at) \
         VALUES ( \
             $1, $2, $3, $4, \
             CASE WHEN $5::int IS NULL THEN NULL ELSE now() + make_interval(hours => $5::int) END, \
             NULL, now() \
         ) \
         ON CONFLICT (note_id, grantee_user_id) \
         DO UPDATE SET \
             can_edit = EXCLUDED.can_edit, \
             expires_at = EXCLUDED.expires_at, \
             revoked_at = NULL, \
             updated_at = now()",
    )
    .bind(note_id)
    .bind(uid)
    .bind(target_user_id)
    .bind(x.edit)
    .bind(x.hours)
    .execute(&mut *tx)
    .await?;

    if !x.edit {
        sqlx::query(
            "UPDATE app.note_edit_leases \
             SET released_at = now() \
             WHERE note_id = $1 AND holder_user_id = $2 AND released_at IS NULL",
        )
        .bind(note_id)
        .bind(target_user_id)
        .execute(&mut *tx)
        .await?;
    }

    insert_audit(&mut tx, uid, "note.share.grant", note_id).await?;
    tx.commit().await?;

    Ok(Json(json!({
        "user_id": target_user_id,
        "username": target_username,
        "edit": x.edit
    })))
}

pub(super) async fn revoke_share(
    State(a): State<App>,
    h: HeaderMap,
    Path((note_id, target_user_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let note = lock_note(&mut tx, note_id).await?;
    if note.owner_id != uid {
        return Err(forbidden());
    }

    let result = sqlx::query(
        "UPDATE app.note_shares \
         SET revoked_at = now(), updated_at = now() \
         WHERE note_id = $1 AND grantee_user_id = $2 AND revoked_at IS NULL",
    )
    .bind(note_id)
    .bind(target_user_id)
    .execute(&mut *tx)
    .await?;

    if result.rows_affected() == 0 {
        return Err(missing());
    }

    sqlx::query(
        "UPDATE app.note_edit_leases \
         SET released_at = now() \
         WHERE note_id = $1 AND holder_user_id = $2 AND released_at IS NULL",
    )
    .bind(note_id)
    .bind(target_user_id)
    .execute(&mut *tx)
    .await?;

    insert_audit(&mut tx, uid, "note.share.revoke", note_id).await?;
    tx.commit().await?;

    Ok(Json(json!({ "revoked": true })))
}
