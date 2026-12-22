use serde_json::Value;
use uuid::Uuid;

use crate::platform::{Error, Tx, bad, conflict, missing};

const ENTRY_JSON: &str = r#"jsonb_build_object(
    'id', e.id,
    'vault_id', e.vault_id,
    'parent_id', e.parent_id,
    'name', e.name,
    'kind', e.kind,
    'version', e.version,
    'size_bytes', COALESCE(octet_length(e.content), 0)::bigint,
    'updated_at', e.updated_at
)"#;

pub(super) async fn personal_vault(tx: &mut Tx, uid: Uuid) -> Result<Uuid, Error> {
    sqlx::query_scalar("SELECT id FROM app.vaults WHERE owner_user_id = $1 ORDER BY id ASC LIMIT 1")
        .bind(uid)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(|| conflict("개인 볼트를 찾을 수 없습니다."))
}

pub(super) async fn list(
    tx: &mut Tx,
    vault_id: Uuid,
    parent_id: Option<Uuid>,
    after: Option<Uuid>,
    limit: i64,
) -> Result<Vec<Value>, Error> {
    let sql = format!(
        r#"SELECT {ENTRY_JSON} FROM app.vault_entries e
           WHERE e.vault_id = $1
             AND (($2::uuid IS NULL AND e.parent_id IS NULL) OR e.parent_id = $2)
             AND e.trashed_at IS NULL
             AND ($3::uuid IS NULL OR e.id > $3)
           ORDER BY e.id ASC
           LIMIT $4"#
    );
    Ok(sqlx::query_scalar::<_, Value>(&sql)
        .bind(vault_id)
        .bind(parent_id)
        .bind(after)
        .bind(limit)
        .fetch_all(&mut **tx)
        .await?)
}

pub(super) async fn get(tx: &mut Tx, id: Uuid) -> Result<Value, Error> {
    let sql = format!("SELECT {ENTRY_JSON} FROM app.vault_entries e WHERE e.id = $1");
    sqlx::query_scalar::<_, Value>(&sql)
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(missing)
}

pub(super) async fn ensure_parent(
    tx: &mut Tx,
    vault_id: Uuid,
    uid: Uuid,
    parent_id: Uuid,
) -> Result<(), Error> {
    let parent_kind: Option<String> = sqlx::query_scalar(
        r#"SELECT kind FROM app.vault_entries
           WHERE id = $1 AND vault_id = $2 AND owner_id = $3"#,
    )
    .bind(parent_id)
    .bind(vault_id)
    .bind(uid)
    .fetch_optional(&mut **tx)
    .await?;
    match parent_kind.as_deref() {
        None => Err(missing()),
        Some("folder") => Ok(()),
        Some(_) => Err(conflict("파일을 상위 폴더로 사용할 수 없습니다.")),
    }
}

pub(super) async fn create(
    tx: &mut Tx,
    uid: Uuid,
    vault_id: Uuid,
    parent_id: Option<Uuid>,
    name: &str,
    kind: &str,
) -> Result<Value, Error> {
    synalogue_vault_core::validate_name(name)
        .map_err(|_| bad("파일 또는 폴더 이름이 올바르지 않습니다."))?;
    if let Some(parent_id) = parent_id {
        ensure_parent(tx, vault_id, uid, parent_id).await?;
    }

    let content: Option<Vec<u8>> = if kind == "file" {
        Some(Vec::new())
    } else {
        None
    };
    let sql = format!(
        r#"WITH inserted AS (
             INSERT INTO app.vault_entries
                 (vault_id, owner_id, parent_id, name, kind, content)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING *
         )
         SELECT {ENTRY_JSON} FROM inserted e"#
    );
    Ok(sqlx::query_scalar::<_, Value>(&sql)
        .bind(vault_id)
        .bind(uid)
        .bind(parent_id)
        .bind(name)
        .bind(kind)
        .bind(content)
        .fetch_one(&mut **tx)
        .await?)
}

pub(super) async fn content_meta(tx: &mut Tx, id: Uuid) -> Result<(String, String, i32), Error> {
    sqlx::query_as("SELECT name, kind, version FROM app.vault_entries WHERE id = $1")
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(missing)
}

pub(super) async fn is_projected(tx: &mut Tx, id: Uuid) -> Result<bool, Error> {
    Ok(
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM app.note_entries WHERE entry_id = $1)")
            .bind(id)
            .fetch_one(&mut **tx)
            .await?,
    )
}

pub(super) async fn lock_content_meta(
    tx: &mut Tx,
    id: Uuid,
) -> Result<(String, String, i32), Error> {
    sqlx::query_as("SELECT name, kind, version FROM app.vault_entries WHERE id = $1 FOR UPDATE")
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(missing)
}

pub(super) async fn load_content(
    tx: &mut Tx,
    id: Uuid,
) -> Result<(String, String, Option<Vec<u8>>, i32), Error> {
    sqlx::query_as("SELECT name, kind, content, version FROM app.vault_entries WHERE id = $1")
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(missing)
}

pub(super) async fn update_content(tx: &mut Tx, id: Uuid, content: &[u8]) -> Result<Value, Error> {
    let sql = format!(
        r#"WITH updated AS (
             UPDATE app.vault_entries
                SET content = $2, version = version + 1
              WHERE id = $1
             RETURNING *
         )
         SELECT {ENTRY_JSON} FROM updated e"#
    );
    sqlx::query_scalar::<_, Value>(&sql)
        .bind(id)
        .bind(content)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(missing)
}
