use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde_json::Value;
use sqlx::Row;
use uuid::Uuid;

use crate::platform::{App, Error, auth, forbidden, missing};

pub(super) async fn read_granted_note(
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
