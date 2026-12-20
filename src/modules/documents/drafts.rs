use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::platform::{App, Error, auth, bad};

use super::notes::{MAX_BODY_BYTES, MAX_TARGET_CHARS};

#[derive(Deserialize)]
pub(super) struct UpsertDraftInput {
    target: String,
    body: String,
}

pub(super) async fn list_drafts(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let drafts: Value = sqlx::query_scalar::<_, Value>(
        "SELECT coalesce( \
             jsonb_agg( \
                 jsonb_build_object( \
                     'target', d.target, \
                     'body', d.body \
                 ) \
                 ORDER BY d.updated_at DESC, d.target ASC \
             ), \
             '[]'::jsonb \
         ) \
         FROM app.note_drafts d \
         WHERE d.user_id = $1 \
           AND (d.expires_at IS NULL OR d.expires_at > now())",
    )
    .bind(uid)
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(drafts))
}

pub(super) async fn upsert_draft(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<UpsertDraftInput>,
) -> Result<Json<Value>, Error> {
    let target = x.target.trim().to_string();
    if target.is_empty() || target.chars().count() > MAX_TARGET_CHARS {
        return Err(bad("임시저장 대상이 올바르지 않습니다."));
    }
    if x.body.len() > MAX_BODY_BYTES {
        return Err(bad("임시저장 본문 크기가 허용 한도를 초과했습니다."));
    }

    let (mut tx, uid) = auth(&a, &h).await?;

    if x.body.is_empty() {
        sqlx::query("DELETE FROM app.note_drafts WHERE user_id = $1 AND target = $2")
            .bind(uid)
            .bind(&target)
            .execute(&mut *tx)
            .await?;

        tx.commit().await?;
        return Ok(Json(json!({
            "target": target,
            "deleted": true
        })));
    }

    let never_expires = target.starts_with("conflict:");

    sqlx::query(
        "INSERT INTO app.note_drafts (user_id, target, body, expires_at, updated_at) \
         VALUES ( \
             $1, $2, $3, \
             CASE WHEN $4 THEN NULL ELSE now() + interval '30 days' END, \
             now() \
         ) \
         ON CONFLICT (user_id, target) \
         DO UPDATE SET \
             body = EXCLUDED.body, \
             expires_at = EXCLUDED.expires_at, \
             updated_at = now()",
    )
    .bind(uid)
    .bind(&target)
    .bind(&x.body)
    .bind(never_expires)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!({
        "target": target,
        "body": x.body
    })))
}
