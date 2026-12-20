use crate::platform::{App, Error, auth, bad, conflict, forbidden, missing};
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/support/operators", get(list_operators))
        .route("/support/grants", get(list_grants).post(create_grant))
        .route("/support/grants/{id}/revoke", post(revoke_grant))
        .route("/support/grants/{id}/note", get(read_granted_note))
}

#[derive(Deserialize)]
struct ListQuery {
    role: Option<String>,
}

#[derive(Deserialize)]
struct CreateGrantInput {
    note_id: Uuid,
    operator_username: String,
    #[serde(default)]
    reason: String,
    ttl_minutes: Option<i32>,
}

async fn fetch_grant(
    tx: &mut Transaction<'static, Postgres>,
    uid: Uuid,
    id: Uuid,
) -> Result<Value, Error> {
    sqlx::query_scalar::<_, Value>(
        "SELECT jsonb_build_object(
            'id', g.id, 'note_id', g.note_id,
            'note_title', CASE WHEN g.requester_id = $1 THEN n.title ELSE NULL END,
            'note_trashed', CASE WHEN g.requester_id = $1 THEN (n.trashed_at IS NOT NULL) ELSE NULL END,
            'requester_id', g.requester_id, 'requester_username', rp.username, 'requester_display_name', rp.display_name,
            'operator_id', g.operator_id, 'operator_username', op.username, 'operator_display_name', op.display_name,
            'reason', g.reason, 'created_at', g.created_at, 'expires_at', g.expires_at, 'revoked_at', g.revoked_at,
            'status', CASE WHEN g.revoked_at IS NOT NULL THEN 'revoked' WHEN g.expires_at <= now() THEN 'expired' ELSE 'active' END,
            'role', CASE WHEN g.requester_id = $1 THEN 'requester' ELSE 'operator' END
        )
        FROM app.support_grants g
        JOIN app.user_profiles rp ON rp.user_id = g.requester_id
        JOIN app.user_profiles op ON op.user_id = g.operator_id
        LEFT JOIN app.notes n ON n.id = g.note_id AND g.requester_id = $1
        WHERE g.id = $2",
    )
    .bind(uid)
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(missing)
}

async fn list_operators(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let operators = sqlx::query_scalar::<_, Value>(
        "SELECT coalesce(jsonb_agg(
            jsonb_build_object('id', p.user_id, 'username', p.username, 'display_name', p.display_name)
            ORDER BY p.username
        ), '[]'::jsonb)
        FROM app.user_profiles p
        WHERE p.operator = true AND p.user_id <> $1",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({ "operators": operators })))
}

async fn list_grants(
    State(a): State<App>,
    h: HeaderMap,
    Query(q): Query<ListQuery>,
) -> Result<Json<Value>, Error> {
    let role_filter = match q.role.as_deref() {
        None | Some("") => "all",
        Some("requester") => "requester",
        Some("operator") => "operator",
        _ => return Err(bad("올바르지 않은 역할 필터입니다.")),
    };
    let (mut tx, uid) = auth(&a, &h).await?;
    let grants = sqlx::query_scalar::<_, Value>(
        "SELECT coalesce(jsonb_agg(
            jsonb_build_object(
                'id', g.id, 'note_id', g.note_id,
                'note_title', CASE WHEN g.requester_id = $1 THEN n.title ELSE NULL END,
                'note_trashed', CASE WHEN g.requester_id = $1 THEN (n.trashed_at IS NOT NULL) ELSE NULL END,
                'requester_id', g.requester_id, 'requester_username', rp.username, 'requester_display_name', rp.display_name,
                'operator_id', g.operator_id, 'operator_username', op.username, 'operator_display_name', op.display_name,
                'reason', g.reason, 'created_at', g.created_at, 'expires_at', g.expires_at, 'revoked_at', g.revoked_at,
                'status', CASE WHEN g.revoked_at IS NOT NULL THEN 'revoked' WHEN g.expires_at <= now() THEN 'expired' ELSE 'active' END,
                'role', CASE WHEN g.requester_id = $1 THEN 'requester' ELSE 'operator' END
            ) ORDER BY g.created_at DESC
        ), '[]'::jsonb)
        FROM app.support_grants g
        JOIN app.user_profiles rp ON rp.user_id = g.requester_id
        JOIN app.user_profiles op ON op.user_id = g.operator_id
        LEFT JOIN app.notes n ON n.id = g.note_id AND g.requester_id = $1
        WHERE ($2 = 'all' OR ($2 = 'requester' AND g.requester_id = $1) OR ($2 = 'operator' AND g.operator_id = $1))",
    )
    .bind(uid)
    .bind(role_filter)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({ "grants": grants })))
}

async fn create_grant(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<CreateGrantInput>,
) -> Result<Json<Value>, Error> {
    let ttl = x.ttl_minutes.unwrap_or(120);
    if !(1..=1440).contains(&ttl) {
        return Err(bad(
            "유효 시간은 1분 이상 24시간(1440분) 이하로 설정해야 합니다.",
        ));
    }
    let reason = x.reason.trim();
    if reason.chars().count() > 500 {
        return Err(bad("사유는 500자 이하로 입력해 주세요."));
    }
    let op_username = x.operator_username.trim().to_ascii_lowercase();
    if op_username.is_empty() {
        return Err(bad("운영자 아이디를 선택해 주세요."));
    }
    let (mut tx, uid) = auth(&a, &h).await?;
    let op_row = sqlx::query("SELECT user_id, operator FROM app.user_profiles WHERE username = $1")
        .bind(&op_username)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| bad("지정한 운영자를 찾을 수 없습니다."))?;
    if !op_row.try_get::<bool, _>("operator")? {
        return Err(bad(
            "운영자 권한이 없는 사용자에게는 지원 권한을 부여할 수 없습니다.",
        ));
    }
    let operator_id: Uuid = op_row.try_get("user_id")?;
    if operator_id == uid {
        return Err(forbidden());
    }
    let note_row = sqlx::query(
        "SELECT owner_id, (trashed_at IS NOT NULL) AS trashed FROM app.notes WHERE id = $1",
    )
    .bind(x.note_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;
    if note_row.try_get::<Uuid, _>("owner_id")? != uid {
        return Err(forbidden());
    }
    if note_row.try_get::<bool, _>("trashed")? {
        return Err(bad(
            "휴지통에 있는 노트에는 지원 권한을 부여할 수 없습니다.",
        ));
    }
    let dup: bool = sqlx::query_scalar(
        "SELECT EXISTS (
            SELECT 1 FROM app.support_grants
            WHERE note_id = $1 AND requester_id = $2 AND operator_id = $3
              AND revoked_at IS NULL AND expires_at > now()
        )",
    )
    .bind(x.note_id)
    .bind(uid)
    .bind(operator_id)
    .fetch_one(&mut *tx)
    .await?;
    if dup {
        return Err(conflict(
            "해당 운영자에게 이미 활성화된 지원 권한이 있습니다.",
        ));
    }
    let grant_id: Uuid = sqlx::query_scalar(
        "INSERT INTO app.support_grants (note_id, requester_id, operator_id, reason, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5))
         RETURNING id",
    )
    .bind(x.note_id)
    .bind(uid)
    .bind(operator_id)
    .bind(reason)
    .bind(ttl)
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, 'support.grant.create', $2)")
        .bind(uid)
        .bind(grant_id)
        .execute(&mut *tx)
        .await?;
    let grant = fetch_grant(&mut tx, uid, grant_id).await?;
    tx.commit().await?;
    Ok(Json(grant))
}

async fn revoke_grant(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let row = sqlx::query("SELECT requester_id, (revoked_at IS NOT NULL) AS revoked FROM app.support_grants WHERE id = $1")
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(missing)?;
    if row.try_get::<Uuid, _>("requester_id")? != uid {
        return Err(forbidden());
    }
    if row.try_get::<bool, _>("revoked")? {
        return Err(conflict("이미 회수된 지원 권한입니다."));
    }
    let updated: Option<Uuid> = sqlx::query_scalar(
        "UPDATE app.support_grants SET revoked_at = now() WHERE id = $1 AND requester_id = $2 AND revoked_at IS NULL RETURNING id",
    )
    .bind(id)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?;
    if updated.is_none() {
        return Err(conflict("이미 회수된 지원 권한입니다."));
    }
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, 'support.grant.revoke', $2)")
        .bind(uid)
        .bind(id)
        .execute(&mut *tx)
        .await?;
    let grant = fetch_grant(&mut tx, uid, id).await?;
    tx.commit().await?;
    Ok(Json(grant))
}

async fn read_granted_note(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let is_op: bool =
        sqlx::query_scalar("SELECT operator FROM app.user_profiles WHERE user_id = $1")
            .bind(uid)
            .fetch_optional(&mut *tx)
            .await?
            .unwrap_or(false);
    if !is_op {
        return Err(forbidden());
    }
    let row = sqlx::query(
        "SELECT note_id, operator_id, (revoked_at IS NOT NULL) AS revoked, (expires_at <= now()) AS expired
         FROM app.support_grants WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;
    if row.try_get::<Uuid, _>("operator_id")? != uid
        || row.try_get::<bool, _>("revoked")?
        || row.try_get::<bool, _>("expired")?
    {
        return Err(forbidden());
    }
    let note_id: Uuid = row.try_get("note_id")?;
    sqlx::query(&format!("SET LOCAL app.support_target = '{note_id}'"))
        .execute(&mut *tx)
        .await?;
    let payload = sqlx::query_scalar::<_, Value>(
        "SELECT jsonb_build_object(
            'grant_id', g.id, 'expires_at', g.expires_at,
            'requester_username', rp.username, 'requester_display_name', rp.display_name,
            'note', jsonb_build_object('id', n.id, 'title', n.title, 'body', n.body, 'version', n.version)
        )
        FROM app.notes n
        JOIN app.support_grants g ON g.id = $1 AND g.note_id = n.id
        JOIN app.user_profiles rp ON rp.user_id = g.requester_id
        WHERE n.id = $2 AND n.trashed_at IS NULL",
    )
    .bind(id)
    .bind(note_id)
    .fetch_optional(&mut *tx)
    .await?;
    sqlx::query("SET LOCAL app.support_target = ''")
        .execute(&mut *tx)
        .await?;
    let payload = payload.ok_or_else(missing)?;
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, 'support.grant.read', $2)")
        .bind(uid)
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(payload))
}
