//! Scoped per-vault LiveSync credentials (`sls_<prefix>_<secret>`) and sync-token authentication.
//!
//! Security invariants:
//! - Plaintext token returned ONCE at creation; only SHA-256 stored in `app.sync_credentials`.
//! - Credentials are bound to one personal vault and never reuse web/admin passwords or sessions.
//! - Revocation, user suspension, or vault/user deletion denies the next request.
//! - Logs/audit entries never contain plaintext tokens or token hashes.

use axum::Json;
use axum::Router;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::routing::{delete, get};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::platform::{App, Error, Tx, access, auth, bad, forbidden, missing, unauthorized};

const TOKEN_PREFIX_TAG: &str = "sls_";

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub(crate) struct SyncPrincipal {
    pub(crate) credential_id: Uuid,
    pub(crate) user_id: Uuid,
    pub(crate) vault_id: Uuid,
    pub(crate) db_name: String,
    pub(crate) prefix: String,
}

/// Web-session management routes mounted under `/api/v1` (require normal web session + CSRF header).
pub(crate) fn management_routes() -> Router<App> {
    Router::new()
        .route(
            "/me/sync-credentials",
            get(list_credentials).post(create_credential),
        )
        .route("/me/sync-credentials/{id}", delete(revoke_credential))
}

#[derive(Deserialize)]
struct CreateCredentialIn {
    label: String,
    #[serde(default)]
    vault_id: Option<String>,
}

fn generate_sync_token() -> (String, String, Vec<u8>) {
    // 10 lowercase alphanumeric chars for opaque human-identifiable prefix
    let p_bytes = Uuid::new_v4().into_bytes();
    const ALPHABET: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut prefix = String::with_capacity(10);
    for &b in &p_bytes[..10] {
        prefix.push(ALPHABET[(b as usize) % ALPHABET.len()] as char);
    }

    // 256 bits of random secret material (two v4 UUIDs = 32 random bytes -> 43 urlsafe chars)
    let mut secret_bytes = [0u8; 32];
    secret_bytes[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    secret_bytes[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    let secret = URL_SAFE_NO_PAD.encode(secret_bytes);

    let plaintext = format!("{TOKEN_PREFIX_TAG}{prefix}_{secret}");
    let hash = Sha256::digest(plaintext.as_bytes()).to_vec();
    (plaintext, prefix, hash)
}

fn hash_sync_token(raw: &str) -> Result<Vec<u8>, Error> {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix(TOKEN_PREFIX_TAG)
        .ok_or_else(unauthorized)?;
    let (prefix, secret) = rest.split_once('_').ok_or_else(unauthorized)?;
    if !(8..=16).contains(&prefix.len())
        || !prefix
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        || secret.len() < 32
    {
        return Err(unauthorized());
    }
    Ok(Sha256::digest(trimmed.as_bytes()).to_vec())
}

/// Authenticate a raw scoped sync token (`sls_<prefix>_<secret>`) and open a transaction
/// pinned to BOTH `app.user_id` AND `app.sync_vault_id` for forced RLS isolation.
/// If `expected_db_name` is provided, rejects foreign databases with `403 Forbidden`.
#[allow(dead_code)]
pub(crate) async fn authenticate_sync_token(
    a: &App,
    raw_token: &str,
    expected_db_name: Option<&str>,
) -> Result<(Tx, SyncPrincipal), Error> {
    let token_hash = hash_sync_token(raw_token)?;
    let mut tx = a.pool.begin().await?;

    let row: Option<(Uuid, Uuid, Uuid, String, String)> = sqlx::query_as(
        "SELECT credential_id, user_id, vault_id, db_name, prefix
           FROM app.resolve_sync_credential($1)",
    )
    .bind(&token_hash)
    .fetch_optional(&mut *tx)
    .await?;

    let Some((credential_id, user_id, vault_id, db_name, prefix)) = row else {
        return Err(unauthorized());
    };

    if let Some(target_db) = expected_db_name
        && target_db != db_name
    {
        return Err(forbidden());
    }

    access::require(&mut tx, user_id).await?;

    sqlx::query(
        "SELECT set_config('app.user_id', $1::text, true),
                set_config('app.sync_vault_id', $2::text, true)",
    )
    .bind(user_id)
    .bind(vault_id)
    .execute(&mut *tx)
    .await?;

    Ok((
        tx,
        SyncPrincipal {
            credential_id,
            user_id,
            vault_id,
            db_name,
            prefix,
        },
    ))
}

async fn list_credentials(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, _uid) = auth(&a, &h).await?;
    let creds: Value = sqlx::query_scalar("SELECT app.list_my_sync_credentials()")
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({ "credentials": creds })))
}

async fn create_credential(
    State(a): State<App>,
    h: HeaderMap,
    Json(x): Json<CreateCredentialIn>,
) -> Result<Json<Value>, Error> {
    let label = x.label.trim();
    if label.is_empty() || label.chars().count() > 80 {
        return Err(bad("자격증명 이름은 1~80자여야 합니다."));
    }

    let (mut tx, uid) = auth(&a, &h).await?;

    let vault_id: Uuid = match x.vault_id {
        Some(raw) if !raw.trim().is_empty() => {
            let parsed = Uuid::parse_str(raw.trim())
                .map_err(|_| bad("볼트 ID 형식이 올바르지 않습니다."))?;
            let owned: Option<Uuid> = sqlx::query_scalar(
                "SELECT id FROM app.vaults WHERE id = $1 AND owner_user_id = $2",
            )
            .bind(parsed)
            .bind(uid)
            .fetch_optional(&mut *tx)
            .await?;
            owned.ok_or_else(forbidden)?
        }
        _ => {
            let owned: Option<Uuid> = sqlx::query_scalar(
                "SELECT id FROM app.vaults WHERE owner_user_id = $1 ORDER BY created_at ASC LIMIT 1",
            )
            .bind(uid)
            .fetch_optional(&mut *tx)
            .await?;
            owned.ok_or_else(missing)?
        }
    };

    let db_name: String = sqlx::query_scalar("SELECT app.ensure_couch_database($1)")
        .bind(vault_id)
        .fetch_one(&mut *tx)
        .await?;

    let (plaintext, prefix, token_hash) = generate_sync_token();
    let (cred_id, created_at): (Uuid, String) = sqlx::query_as(
        "INSERT INTO app.sync_credentials (user_id, vault_id, label, token_hash, prefix)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')",
    )
    .bind(uid)
    .bind(vault_id)
    .bind(label)
    .bind(&token_hash)
    .bind(&prefix)
    .fetch_one(&mut *tx)
    .await?;

    // Audit records only credential_id — never plaintext token or token_hash.
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(uid)
        .bind("sync.credential.create")
        .bind(cred_id)
        .execute(&mut *tx)
        .await?;

    tx.commit().await?;

    Ok(Json(json!({
        "id": cred_id,
        "vault_id": vault_id,
        "db_name": db_name,
        "label": label,
        "prefix": prefix,
        "token": plaintext,
        "created_at": created_at,
    })))
}

async fn revoke_credential(
    State(a): State<App>,
    h: HeaderMap,
    Path(cred_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let updated: Option<Uuid> = sqlx::query_scalar(
        "UPDATE app.sync_credentials
            SET revoked_at = COALESCE(revoked_at, now())
          WHERE id = $1 AND user_id = $2
          RETURNING id",
    )
    .bind(cred_id)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?;

    if updated.is_none() {
        return Err(missing());
    }

    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(uid)
        .bind("sync.credential.revoke")
        .bind(cred_id)
        .execute(&mut *tx)
        .await?;

    tx.commit().await?;
    Ok(Json(json!({ "revoked": true, "id": cred_id })))
}
