use axum::Json;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::platform::{App, Error, auth, bad, conflict, forbidden, missing};

#[derive(Deserialize)]
pub(super) struct MoveEntryInput {
    #[serde(default)]
    parent_id: Option<Option<Uuid>>,
    #[serde(default)]
    name: Option<String>,
}

fn map_lifecycle_sql_err(err: sqlx::Error) -> Error {
    if let sqlx::Error::Database(ref db_err) = err {
        let code_cow = db_err.code();
        let code = code_cow.as_deref().unwrap_or("");
        let msg = db_err.message();
        if code == "23505" {
            return conflict("같은 위치에 동일한 이름의 항목이 이미 존재합니다.");
        }
        if code == "P0002" || msg.contains("vault_entry_not_found") {
            return missing();
        }
        if msg.contains("vault_move_cycle") {
            return conflict("폴더를 자기 자신 또는 하위 폴더로 이동할 수 없습니다.");
        }
        if msg.contains("vault_parent_not_folder") {
            return conflict("파일을 상위 폴더로 사용할 수 없습니다.");
        }
        if msg.contains("vault_parent_trashed") || msg.contains("vault_entry_trashed") {
            return conflict("휴지통 상태의 항목이나 상위 폴더에서는 수행할 수 없습니다.");
        }
        if msg.contains("vault_entry_tombstoned") {
            return conflict("이미 영구 삭제된 항목(툼스톤)은 복원할 수 없습니다.");
        }
        if msg.contains("vault_entry_not_trashed") {
            return conflict("휴지통에 있는 항목만 영구 삭제할 수 있습니다.");
        }
        if msg.contains("projected_note_read_only") {
            return forbidden();
        }
        if msg.contains("vault_path_too_deep") || msg.contains("vault_path_too_long") {
            return bad("이동 결과 경로가 허용 깊이 또는 길이를 초과했습니다.");
        }
    }
    err.into()
}

pub(super) async fn move_entry(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
    Json(input): Json<MoveEntryInput>,
) -> Result<Json<Value>, Error> {
    if let Some(ref name) = input.name {
        synalogue_vault_core::validate_name(name)
            .map_err(|_| bad("파일 또는 폴더 이름이 올바르지 않습니다."))?;
    }

    let (set_parent, new_parent_id) = match input.parent_id {
        Some(p) => (true, p),
        None => (false, None),
    };

    let (mut tx, _uid) = auth(&a, &h).await?;
    let moved: Value = sqlx::query_scalar(
        r#"SELECT jsonb_build_object(
               'id', m.id,
               'vault_id', m.vault_id,
               'parent_id', m.parent_id,
               'name', m.name,
               'kind', m.kind,
               'version', m.version,
               'size_bytes', COALESCE(octet_length(m.content), 0)::bigint,
               'updated_at', m.updated_at,
               'path', app.vault_entry_full_path(m.id)
           )
           FROM app.move_vault_entry($1, $2, $3, $4) m"#,
    )
    .bind(id)
    .bind(set_parent)
    .bind(new_parent_id)
    .bind(input.name.as_deref())
    .fetch_one(&mut *tx)
    .await
    .map_err(map_lifecycle_sql_err)?;

    tx.commit().await?;
    Ok(Json(moved))
}

pub(super) async fn trash_entry(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, _uid) = auth(&a, &h).await?;
    let count: i32 = sqlx::query_scalar("SELECT app.trash_vault_entry_tree($1, 30)")
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(map_lifecycle_sql_err)?;
    tx.commit().await?;
    Ok(Json(json!({
        "id": id,
        "trashed": true,
        "affected_entries": count,
        "retention_days": 30
    })))
}

pub(super) async fn restore_entry(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, _uid) = auth(&a, &h).await?;
    let count: i32 = sqlx::query_scalar("SELECT app.restore_vault_entry_tree($1)")
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(map_lifecycle_sql_err)?;
    tx.commit().await?;
    Ok(Json(json!({
        "id": id,
        "restored": true,
        "affected_entries": count
    })))
}

pub(super) async fn purge_entry(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, _uid) = auth(&a, &h).await?;
    let count: i32 = sqlx::query_scalar("SELECT app.purge_vault_entry_tree($1)")
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(map_lifecycle_sql_err)?;
    tx.commit().await?;
    Ok(Json(json!({
        "id": id,
        "purged": true,
        "affected_entries": count
    })))
}
