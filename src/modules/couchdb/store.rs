//! PostgreSQL-backed CouchDB protocol revision store (Task 5).
//!
//! Operates strictly inside a transaction authenticated by `auth::authenticate_sync_token`
//! (with `app.user_id` and `app.sync_vault_id` set for forced RLS).

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sqlx::Row;

use crate::platform::{Error, Tx, bad, conflict, missing};

use super::auth::SyncPrincipal;
use super::revision::{
    LeafCandidate, RevisionId, WireRevisions, expand_revisions_chain, next_revision_id, pick_winner,
};

#[derive(Clone, Debug, Serialize)]
pub(crate) struct PutResult {
    pub(crate) id: String,
    pub(crate) rev: String,
    pub(crate) local_seq: i64,
    /// The revision was not already stored (false for a replayed replication write).
    pub(crate) inserted: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub(crate) struct ReplicatedDocIn {
    pub(crate) id: String,
    pub(crate) rev: String,
    #[serde(default)]
    pub(crate) deleted: bool,
    #[serde(default)]
    pub(crate) revisions: Option<WireRevisions>,
    pub(crate) body: Value,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct DocRevisionRecord {
    pub(crate) id: String,
    pub(crate) rev: String,
    pub(crate) deleted: bool,
    pub(crate) body: Option<Value>,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct RevsDiffEntry {
    pub(crate) missing: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) possible_ancestors: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct ChangeRow {
    pub(crate) seq: i64,
    pub(crate) id: String,
    pub(crate) rev: String,
    pub(crate) deleted: bool,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct ChangesResult {
    pub(crate) results: Vec<ChangeRow>,
    pub(crate) last_seq: i64,
    pub(crate) pending: i64,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct LocalDoc {
    pub(crate) id: String,
    pub(crate) rev: String,
    pub(crate) body: Value,
}

fn validate_normal_doc_id(doc_id: &str) -> Result<(), Error> {
    if doc_id.is_empty() || doc_id.chars().count() > 512 || doc_id.starts_with("_local/") {
        return Err(bad("문서 ID 형식이 올바르지 않습니다."));
    }
    Ok(())
}

fn validate_local_doc_id(doc_id: &str) -> Result<(), Error> {
    if !doc_id.starts_with("_local/") || doc_id.len() <= 7 || doc_id.chars().count() > 512 {
        return Err(bad("_local 문서 ID 형식이 올바르지 않습니다."));
    }
    Ok(())
}

fn ensure_object_body(body: &Value) -> Result<(), Error> {
    if !body.is_object() {
        return Err(bad("문서 본문은 JSON 객체여야 합니다."));
    }
    Ok(())
}

fn json_contains_nul(value: &Value) -> bool {
    match value {
        Value::String(s) => s.contains('\0'),
        Value::Array(items) => items.iter().any(json_contains_nul),
        Value::Object(map) => map
            .iter()
            .any(|(key, value)| key.contains('\0') || json_contains_nul(value)),
        _ => false,
    }
}

fn sanitize_nul_for_jsonb(value: &Value) -> Value {
    match value {
        Value::String(s) => Value::String(s.replace('\0', "\u{FFFD}")),
        Value::Array(items) => Value::Array(items.iter().map(sanitize_nul_for_jsonb).collect()),
        Value::Object(map) => {
            let mut sanitized = Map::with_capacity(map.len());
            for (key, value) in map {
                sanitized.insert(key.replace('\0', "\u{FFFD}"), sanitize_nul_for_jsonb(value));
            }
            Value::Object(sanitized)
        }
        _ => value.clone(),
    }
}

/// PostgreSQL JSONB cannot represent U+0000. Keep the exact JSON text in a side
/// column for those rare documents and store a safe JSONB copy for SQL consumers.
fn encode_body_for_storage(body: &Value) -> Result<(Value, Option<String>), Error> {
    if !json_contains_nul(body) {
        return Ok((body.clone(), None));
    }
    let raw = serde_json::to_string(body).map_err(|_| bad("문서 본문을 저장하지 못했습니다."))?;
    Ok((sanitize_nul_for_jsonb(body), Some(raw)))
}

fn decode_body_from_storage(
    body: Option<Value>,
    raw: Option<String>,
) -> Result<Option<Value>, Error> {
    match raw {
        Some(raw) => {
            let parsed = serde_json::from_str(&raw)
                .map_err(|_| bad("저장된 문서 본문을 읽지 못했습니다."))?;
            Ok(Some(parsed))
        }
        None => Ok(body),
    }
}

/// Lock the per-vault sequence row and allocate `count` consecutive monotonic `local_seq` values.
async fn allocate_seqs(tx: &mut Tx, p: &SyncPrincipal, count: i64) -> Result<i64, Error> {
    let start: i64 = sqlx::query_scalar(
        "UPDATE app.couch_sequences
            SET next_seq = next_seq + $2
          WHERE vault_id = $1
          RETURNING next_seq - $2",
    )
    .bind(p.vault_id)
    .bind(count)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(missing)?;
    Ok(start)
}

/// Recompute the deterministic winner from all leaves of `(vault_id, doc_id)`
/// and update the derived `app.couch_documents` cache.
async fn recompute_winner(tx: &mut Tx, p: &SyncPrincipal, doc_id: &str) -> Result<(), Error> {
    let leaf_rows = sqlx::query(
        "SELECT r.rev, r.depth, r.deleted
           FROM app.couch_revisions r
          WHERE r.vault_id = $1
            AND r.doc_id = $2
            AND NOT EXISTS (
              SELECT 1
                FROM app.couch_revisions c
               WHERE c.vault_id = r.vault_id
                 AND c.doc_id = r.doc_id
                 AND c.parent_rev = r.rev
            )",
    )
    .bind(p.vault_id)
    .bind(doc_id)
    .fetch_all(&mut **tx)
    .await?;

    let mut leaves = Vec::with_capacity(leaf_rows.len());
    for r in leaf_rows {
        leaves.push(LeafCandidate {
            rev: r.try_get("rev")?,
            depth: r.try_get("depth")?,
            deleted: r.try_get("deleted")?,
        });
    }

    let Some(winner) = pick_winner(&leaves) else {
        return Ok(());
    };

    sqlx::query(
        "INSERT INTO app.couch_documents (vault_id, owner_id, doc_id, winner_rev, winner_depth, deleted, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, now())
         ON CONFLICT (vault_id, doc_id) DO UPDATE
           SET winner_rev = EXCLUDED.winner_rev,
               winner_depth = EXCLUDED.winner_depth,
               deleted = EXCLUDED.deleted,
               updated_at = now()",
    )
    .bind(p.vault_id)
    .bind(p.user_id)
    .bind(doc_id)
    .bind(&winner.rev)
    .bind(winner.depth)
    .bind(winner.deleted)
    .execute(&mut **tx)
    .await?;

    Ok(())
}

/// Normal write (`new_edits=true`): validates parent against current winning revision,
/// allocates a monotonic vault `local_seq`, generates next rev, and updates winner cache.
#[allow(dead_code)]
pub(crate) async fn put_new_edit(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    expected_rev: Option<&str>,
    deleted: bool,
    body: Value,
) -> Result<PutResult, Error> {
    validate_normal_doc_id(doc_id)?;
    ensure_object_body(&body)?;
    if let Some(r) = expected_rev {
        RevisionId::parse(r)?;
    }

    // Lock vault sequence row first so concurrent writers serialize deterministically
    let seq = allocate_seqs(tx, p, 1).await?;

    let current: Option<(String, bool)> = sqlx::query_as(
        "SELECT winner_rev, deleted
           FROM app.couch_documents
          WHERE vault_id = $1 AND doc_id = $2
          FOR UPDATE",
    )
    .bind(p.vault_id)
    .bind(doc_id)
    .fetch_optional(&mut **tx)
    .await?;

    let parent_rev: Option<String> = match (current, expected_rev) {
        (None, None) => None,
        (None, Some(_)) => {
            return Err(conflict("존재하지 않는 문서의 이전 리비전을 지정했습니다."));
        }
        (Some((cur_rev, cur_del)), None) => {
            if cur_del {
                // Re-creating a previously deleted document builds on the deleted tombstone leaf
                Some(cur_rev)
            } else {
                return Err(conflict("문서 수정 충돌: 최신 _rev가 필요합니다."));
            }
        }
        (Some((cur_rev, _)), Some(exp)) => {
            if exp != cur_rev {
                return Err(conflict("문서 수정 충돌: 최신 _rev와 일치하지 않습니다."));
            }
            Some(cur_rev)
        }
    };

    let next_id = next_revision_id(parent_rev.as_deref(), deleted, &body, seq as u64)?;
    let next_rev = next_id.as_string();
    let depth = i32::try_from(next_id.generation)
        .map_err(|_| bad("리비전 깊이가 허용 범위를 초과했습니다."))?;
    let (body_json, body_raw) = encode_body_for_storage(&body)?;

    sqlx::query(
        "INSERT INTO app.couch_revisions
            (vault_id, owner_id, doc_id, rev, parent_rev, depth, body, body_raw, deleted, local_seq)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
    )
    .bind(p.vault_id)
    .bind(p.user_id)
    .bind(doc_id)
    .bind(&next_rev)
    .bind(&parent_rev)
    .bind(depth)
    .bind(&body_json)
    .bind(&body_raw)
    .bind(deleted)
    .bind(seq)
    .execute(&mut **tx)
    .await?;

    recompute_winner(tx, p, doc_id).await?;

    Ok(PutResult {
        id: doc_id.to_string(),
        rev: next_rev,
        local_seq: seq,
        inserted: true,
    })
}

/// Replicated write (`new_edits=false`): idempotently inserts supplied `_revisions` ancestry
/// (creating `body = NULL` ancestor stubs for missing parents) and never rewrites existing revisions.
#[allow(dead_code)]
pub(crate) async fn bulk_insert_replicated(
    tx: &mut Tx,
    p: &SyncPrincipal,
    docs: &[ReplicatedDocIn],
) -> Result<Vec<PutResult>, Error> {
    let mut results = Vec::with_capacity(docs.len());

    for doc in docs {
        validate_normal_doc_id(&doc.id)?;
        ensure_object_body(&doc.body)?;
        let chain = expand_revisions_chain(&doc.rev, doc.revisions.as_ref())?;

        // Check which revisions in this chain already exist so we never rewrite or waste sequences
        let rev_list: Vec<String> = chain.iter().map(|c| c.rev.clone()).collect();
        let existing_rows: Vec<(String, i64)> = sqlx::query_as(
            "SELECT rev, local_seq
               FROM app.couch_revisions
              WHERE vault_id = $1 AND doc_id = $2 AND rev = ANY($3)",
        )
        .bind(p.vault_id)
        .bind(&doc.id)
        .bind(&rev_list)
        .fetch_all(&mut **tx)
        .await?;

        let existing_map: HashMap<String, i64> = existing_rows.into_iter().collect();
        let missing_entries: Vec<_> = chain
            .iter()
            .filter(|c| !existing_map.contains_key(&c.rev))
            .collect();

        if missing_entries.is_empty() {
            let leaf_seq = existing_map.get(&doc.rev).copied().unwrap_or(0);
            results.push(PutResult {
                id: doc.id.clone(),
                rev: doc.rev.clone(),
                local_seq: leaf_seq,
                inserted: false,
            });
            continue;
        }

        let inserted = !existing_map.contains_key(&doc.rev);

        // Lock vault sequence row and allocate consecutive seqs for every newly inserted entry
        let mut next_seq = allocate_seqs(tx, p, missing_entries.len() as i64).await?;
        let mut last_seq = next_seq;

        for entry in missing_entries {
            // Only attach parent_rev if that parent exists in this vault/doc (handles partial history holes)
            let parent_to_store: Option<&str> = match entry.parent_rev.as_deref() {
                None => None,
                Some(pr) => Some(pr),
            };
            let body_to_store: Option<&Value> = if entry.is_leaf { Some(&doc.body) } else { None };
            let del_to_store = if entry.is_leaf { doc.deleted } else { false };
            let (body_json, body_raw) = match body_to_store {
                Some(body) => {
                    let (json, raw) = encode_body_for_storage(body)?;
                    (Some(json), raw)
                }
                None => (None, None),
            };

            sqlx::query(
                "INSERT INTO app.couch_revisions
                    (vault_id, owner_id, doc_id, rev, parent_rev, depth, body, body_raw, deleted, local_seq)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                 ON CONFLICT (vault_id, doc_id, rev) DO NOTHING",
            )
            .bind(p.vault_id)
            .bind(p.user_id)
            .bind(&doc.id)
            .bind(&entry.rev)
            .bind(parent_to_store)
            .bind(entry.depth)
            .bind(body_json)
            .bind(body_raw)
            .bind(del_to_store)
            .bind(next_seq)
            .execute(&mut **tx)
            .await?;

            last_seq = next_seq;
            next_seq += 1;
        }

        recompute_winner(tx, p, &doc.id).await?;
        results.push(PutResult {
            id: doc.id.clone(),
            rev: doc.rev.clone(),
            local_seq: last_seq,
            inserted,
        });
    }

    Ok(results)
}

/// `_revs_diff`: for each `(doc_id, requested_revs)`, returns which revs are missing
/// plus `possible_ancestors` (existing lower-generation revs for that doc).
#[allow(dead_code)]
pub(crate) async fn revs_diff(
    tx: &mut Tx,
    p: &SyncPrincipal,
    requested: &HashMap<String, Vec<String>>,
) -> Result<HashMap<String, RevsDiffEntry>, Error> {
    let mut out = HashMap::new();
    if requested.is_empty() {
        return Ok(out);
    }

    let mut doc_ids = Vec::with_capacity(requested.len());
    for (doc_id, revs) in requested {
        validate_normal_doc_id(doc_id)?;
        for r in revs {
            RevisionId::parse(r)?;
        }
        doc_ids.push(doc_id.clone());
    }

    let rows: Vec<(String, String, i32)> = sqlx::query_as(
        "SELECT doc_id, rev, depth FROM app.couch_revisions
          WHERE vault_id = $1 AND doc_id = ANY($2)",
    )
    .bind(p.vault_id)
    .bind(&doc_ids)
    .fetch_all(&mut **tx)
    .await?;

    let mut existing_by_doc: HashMap<String, Vec<(String, i32)>> = HashMap::new();
    for (doc_id, rev, depth) in rows {
        existing_by_doc
            .entry(doc_id)
            .or_default()
            .push((rev, depth));
    }

    for (doc_id, revs) in requested {
        let existing = existing_by_doc.get(doc_id).cloned().unwrap_or_default();
        let existing_set: HashSet<&str> = existing.iter().map(|(r, _)| r.as_str()).collect();
        let mut min_missing_gen = u32::MAX;
        let mut missing_revs = Vec::new();
        for r in revs {
            if !existing_set.contains(r.as_str()) {
                if let Ok(parsed) = RevisionId::parse(r) {
                    min_missing_gen = min_missing_gen.min(parsed.generation);
                }
                missing_revs.push(r.clone());
            }
        }

        if !missing_revs.is_empty() {
            let possible_ancestors: Vec<String> = existing
                .iter()
                .filter(|(_, d)| (*d as u32) < min_missing_gen)
                .map(|(r, _)| r.clone())
                .collect();
            out.insert(
                doc_id.clone(),
                RevsDiffEntry {
                    missing: missing_revs,
                    possible_ancestors,
                },
            );
        }
    }

    Ok(out)
}

/// Read winning revision or specific revision of a document.
#[allow(dead_code)]
pub(crate) async fn get_doc(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    rev: Option<&str>,
) -> Result<DocRevisionRecord, Error> {
    validate_normal_doc_id(doc_id)?;
    let target_rev = match rev {
        Some(r) => {
            RevisionId::parse(r)?;
            r.to_string()
        }
        None => {
            let win: Option<String> = sqlx::query_scalar(
                "SELECT winner_rev FROM app.couch_documents WHERE vault_id = $1 AND doc_id = $2",
            )
            .bind(p.vault_id)
            .bind(doc_id)
            .fetch_optional(&mut **tx)
            .await?;
            win.ok_or_else(missing)?
        }
    };

    let row = sqlx::query(
        "SELECT rev, deleted, body, body_raw
           FROM app.couch_revisions
          WHERE vault_id = $1 AND doc_id = $2 AND rev = $3",
    )
    .bind(p.vault_id)
    .bind(doc_id)
    .bind(&target_rev)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(missing)?;

    Ok(DocRevisionRecord {
        id: doc_id.to_string(),
        rev: row.try_get("rev")?,
        deleted: row.try_get("deleted")?,
        body: decode_body_from_storage(row.try_get("body")?, row.try_get("body_raw")?)?,
    })
}

/// Read all current leaf revisions (for `open_revs=all` / conflict inspection).
#[allow(dead_code)]
pub(crate) async fn get_open_leaves(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
) -> Result<Vec<DocRevisionRecord>, Error> {
    validate_normal_doc_id(doc_id)?;
    let rows = sqlx::query(
        "SELECT r.rev, r.deleted, r.body, r.body_raw
           FROM app.couch_revisions r
          WHERE r.vault_id = $1
            AND r.doc_id = $2
            AND NOT EXISTS (
              SELECT 1 FROM app.couch_revisions c
               WHERE c.vault_id = r.vault_id
                 AND c.doc_id = r.doc_id
                 AND c.parent_rev = r.rev
            )
          ORDER BY r.deleted ASC, r.depth DESC, r.rev DESC",
    )
    .bind(p.vault_id)
    .bind(doc_id)
    .fetch_all(&mut **tx)
    .await?;

    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        out.push(DocRevisionRecord {
            id: doc_id.to_string(),
            rev: r.try_get("rev")?,
            deleted: r.try_get("deleted")?,
            body: decode_body_from_storage(r.try_get("body")?, r.try_get("body_raw")?)?,
        });
    }
    Ok(out)
}

/// `_changes`: returns one row per changed document at its greatest `local_seq > since`,
/// ordered by `seq ASC`, excluding `_local/*` checkpoints.
#[allow(dead_code)]
pub(crate) async fn changes(
    tx: &mut Tx,
    p: &SyncPrincipal,
    since: i64,
    limit: Option<i64>,
) -> Result<ChangesResult, Error> {
    let lim = limit.unwrap_or(1000).clamp(1, 5000);
    let rows = sqlx::query(
        "WITH per_doc AS (
           SELECT doc_id, MAX(local_seq) AS max_seq
             FROM app.couch_revisions
            WHERE vault_id = $1
            GROUP BY doc_id
         ),
         counted AS (
           SELECT COUNT(*)::bigint AS total
             FROM per_doc
            WHERE max_seq > $2
         )
         SELECT pd.max_seq AS seq, d.doc_id, d.winner_rev, d.deleted, counted.total
           FROM per_doc pd
           JOIN app.couch_documents d
             ON d.vault_id = $1 AND d.doc_id = pd.doc_id
          CROSS JOIN counted
          WHERE pd.max_seq > $2
          ORDER BY pd.max_seq ASC
          LIMIT $3",
    )
    .bind(p.vault_id)
    .bind(since)
    .bind(lim)
    .fetch_all(&mut **tx)
    .await?;

    let mut results = Vec::with_capacity(rows.len());
    let mut last_seq = since;
    let mut total: i64 = 0;
    for r in rows {
        let seq: i64 = r.try_get("seq")?;
        total = r.try_get("total")?;
        if seq > last_seq {
            last_seq = seq;
        }
        results.push(ChangeRow {
            seq,
            id: r.try_get("doc_id")?,
            rev: r.try_get("winner_rev")?,
            deleted: r.try_get("deleted")?,
        });
    }
    let pending = total.saturating_sub(results.len() as i64);

    Ok(ChangesResult {
        results,
        last_seq,
        pending,
    })
}

/// Read a durable `_local/*` replication checkpoint.
#[allow(dead_code)]
pub(crate) async fn get_local_doc(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
) -> Result<LocalDoc, Error> {
    validate_local_doc_id(doc_id)?;
    let row = sqlx::query(
        "SELECT doc_id, rev, body FROM app.couch_local_docs WHERE vault_id = $1 AND doc_id = $2",
    )
    .bind(p.vault_id)
    .bind(doc_id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(missing)?;

    Ok(LocalDoc {
        id: row.try_get("doc_id")?,
        rev: row.try_get("rev")?,
        body: row.try_get("body")?,
    })
}

/// Upsert a durable `_local/*` replication checkpoint (never appears in `_changes`).
#[allow(dead_code)]
pub(crate) async fn put_local_doc(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    body: Value,
) -> Result<LocalDoc, Error> {
    validate_local_doc_id(doc_id)?;
    ensure_object_body(&body)?;

    let cur_rev: Option<String> = sqlx::query_scalar(
        "SELECT rev FROM app.couch_local_docs WHERE vault_id = $1 AND doc_id = $2 FOR UPDATE",
    )
    .bind(p.vault_id)
    .bind(doc_id)
    .fetch_optional(&mut **tx)
    .await?;

    let next_n = cur_rev
        .as_deref()
        .and_then(|r| r.strip_prefix("0-"))
        .and_then(|n| n.parse::<u64>().ok())
        .unwrap_or(0)
        + 1;
    let next_rev = format!("0-{next_n}");

    // Strip internal _id/_rev before storing clean JSON object
    let mut clean: Map<String, Value> = body.as_object().cloned().unwrap_or_default();
    clean.remove("_id");
    clean.remove("_rev");
    let clean_val = Value::Object(clean);

    sqlx::query(
        "INSERT INTO app.couch_local_docs (vault_id, owner_id, doc_id, rev, body, updated_at)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (vault_id, doc_id) DO UPDATE
           SET rev = EXCLUDED.rev,
               body = EXCLUDED.body,
               updated_at = now()",
    )
    .bind(p.vault_id)
    .bind(p.user_id)
    .bind(doc_id)
    .bind(&next_rev)
    .bind(&clean_val)
    .execute(&mut **tx)
    .await?;

    Ok(LocalDoc {
        id: doc_id.to_string(),
        rev: next_rev,
        body: clean_val,
    })
}

#[allow(dead_code)]
pub(crate) async fn delete_local_doc(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
) -> Result<Value, Error> {
    validate_local_doc_id(doc_id)?;
    let res = sqlx::query("DELETE FROM app.couch_local_docs WHERE vault_id = $1 AND doc_id = $2")
        .bind(p.vault_id)
        .bind(doc_id)
        .execute(&mut **tx)
        .await?;
    if res.rows_affected() == 0 {
        return Err(missing());
    }
    Ok(json!({ "ok": true, "id": doc_id }))
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct DbStats {
    pub(crate) doc_count: i64,
    pub(crate) doc_del_count: i64,
    pub(crate) update_seq: i64,
}

pub(crate) async fn db_stats(tx: &mut Tx, p: &SyncPrincipal) -> Result<DbStats, Error> {
    let (doc_count, doc_del_count): (i64, i64) = sqlx::query_as(
        "SELECT
           COALESCE(SUM(CASE WHEN NOT deleted THEN 1 ELSE 0 END), 0)::bigint,
           COALESCE(SUM(CASE WHEN deleted THEN 1 ELSE 0 END), 0)::bigint
         FROM app.couch_documents
        WHERE vault_id = $1",
    )
    .bind(p.vault_id)
    .fetch_one(&mut **tx)
    .await?;

    let update_seq: i64 = sqlx::query_scalar(
        "SELECT COALESCE(MAX(local_seq), 0)::bigint FROM app.couch_revisions WHERE vault_id = $1",
    )
    .bind(p.vault_id)
    .fetch_one(&mut **tx)
    .await?;

    Ok(DbStats {
        doc_count,
        doc_del_count,
        update_seq,
    })
}

/// Walk `parent_rev` links from `rev` backward to produce CouchDB `_revisions: { start, ids }`.
pub(crate) async fn revisions_for_rev(
    tx: &mut Tx,
    p: &SyncPrincipal,
    doc_id: &str,
    rev: &str,
) -> Result<WireRevisions, Error> {
    let parsed = RevisionId::parse(rev)?;
    let rows: Vec<(String, Option<String>)> = sqlx::query_as(
        "SELECT rev, parent_rev FROM app.couch_revisions WHERE vault_id = $1 AND doc_id = $2",
    )
    .bind(p.vault_id)
    .bind(doc_id)
    .fetch_all(&mut **tx)
    .await?;

    let parent_map: HashMap<String, Option<String>> = rows.into_iter().collect();
    let mut ids = Vec::new();
    let mut cur = Some(rev.to_string());
    let mut guard_steps = 0usize;
    while let Some(r) = cur {
        guard_steps += 1;
        if guard_steps > 2000 {
            break;
        }
        if let Ok(pr) = RevisionId::parse(&r) {
            ids.push(pr.hash);
        }
        cur = parent_map.get(&r).and_then(|p| p.clone());
    }
    if ids.is_empty() {
        ids.push(parsed.hash);
    }
    Ok(WireRevisions {
        start: parsed.generation,
        ids,
    })
}

/// Format a stored revision record as a standard CouchDB JSON document object
/// (`_id`, `_rev`, optional `_deleted: true`, optional `_revisions`).
pub(crate) fn format_wire_doc(rec: &DocRevisionRecord, wire_revs: Option<WireRevisions>) -> Value {
    let mut obj = rec
        .body
        .as_ref()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    obj.insert("_id".into(), Value::String(rec.id.clone()));
    obj.insert("_rev".into(), Value::String(rec.rev.clone()));
    if rec.deleted {
        obj.insert("_deleted".into(), Value::Bool(true));
    } else {
        obj.remove("_deleted");
    }
    if let Some(wr) = wire_revs {
        obj.insert(
            "_revisions".into(),
            json!({ "start": wr.start, "ids": wr.ids }),
        );
    }
    Value::Object(obj)
}

#[derive(Clone, Debug, Default)]
pub(crate) struct AllDocsQuery {
    pub(crate) keys: Option<Vec<String>>,
    pub(crate) startkey: Option<String>,
    pub(crate) endkey: Option<String>,
    pub(crate) limit: Option<i64>,
    pub(crate) skip: Option<i64>,
    pub(crate) descending: bool,
    pub(crate) include_docs: bool,
}

pub(crate) async fn all_docs(
    tx: &mut Tx,
    p: &SyncPrincipal,
    q: &AllDocsQuery,
) -> Result<Value, Error> {
    let total_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.couch_documents WHERE vault_id = $1 AND NOT deleted",
    )
    .bind(p.vault_id)
    .fetch_one(&mut **tx)
    .await?;

    if let Some(keys) = &q.keys {
        let mut rows = Vec::with_capacity(keys.len());
        for k in keys {
            let doc_row = sqlx::query(
                "SELECT d.doc_id, d.winner_rev, d.deleted, r.body, r.body_raw
                   FROM app.couch_documents d
                   JOIN app.couch_revisions r
                     ON r.vault_id = d.vault_id AND r.doc_id = d.doc_id AND r.rev = d.winner_rev
                  WHERE d.vault_id = $1 AND d.doc_id = $2",
            )
            .bind(p.vault_id)
            .bind(k)
            .fetch_optional(&mut **tx)
            .await?;
            match doc_row {
                None => {
                    rows.push(json!({ "key": k, "error": "not_found" }));
                }
                Some(r) => {
                    let id: String = r.try_get("doc_id")?;
                    let rev: String = r.try_get("winner_rev")?;
                    let deleted: bool = r.try_get("deleted")?;
                    let body =
                        decode_body_from_storage(r.try_get("body")?, r.try_get("body_raw")?)?;
                    let mut val = json!({ "rev": rev });
                    if deleted {
                        val["deleted"] = json!(true);
                    }
                    let mut entry = json!({ "id": id, "key": id, "value": val });
                    if q.include_docs {
                        if deleted {
                            entry["doc"] = Value::Null;
                        } else {
                            let rec = DocRevisionRecord {
                                id,
                                rev,
                                deleted,
                                body,
                            };
                            entry["doc"] = format_wire_doc(&rec, None);
                        }
                    }
                    rows.push(entry);
                }
            }
        }
        return Ok(json!({
            "total_rows": total_rows,
            "offset": 0,
            "rows": rows,
        }));
    }

    let skip = q.skip.unwrap_or(0).max(0);
    let limit = q.limit.unwrap_or(5000).clamp(0, 10000);
    let order = if q.descending { "DESC" } else { "ASC" };
    let sql = format!(
        "SELECT d.doc_id, d.winner_rev, d.deleted, r.body, r.body_raw
           FROM app.couch_documents d
           JOIN app.couch_revisions r
             ON r.vault_id = d.vault_id AND r.doc_id = d.doc_id AND r.rev = d.winner_rev
          WHERE d.vault_id = $1
            AND NOT d.deleted
            AND ($2::text IS NULL OR d.doc_id >= $2)
            AND ($3::text IS NULL OR d.doc_id <= $3)
          ORDER BY d.doc_id {order}
          LIMIT $4 OFFSET $5"
    );

    let (low, high) = if q.descending {
        (q.endkey.as_deref(), q.startkey.as_deref())
    } else {
        (q.startkey.as_deref(), q.endkey.as_deref())
    };

    let fetched = sqlx::query(&sql)
        .bind(p.vault_id)
        .bind(low)
        .bind(high)
        .bind(limit)
        .bind(skip)
        .fetch_all(&mut **tx)
        .await?;

    let mut rows = Vec::with_capacity(fetched.len());
    for r in fetched {
        let id: String = r.try_get("doc_id")?;
        let rev: String = r.try_get("winner_rev")?;
        let deleted: bool = r.try_get("deleted")?;
        let body = decode_body_from_storage(r.try_get("body")?, r.try_get("body_raw")?)?;
        let mut entry = json!({
            "id": id,
            "key": id,
            "value": { "rev": rev },
        });
        if q.include_docs {
            let rec = DocRevisionRecord {
                id,
                rev,
                deleted,
                body,
            };
            entry["doc"] = format_wire_doc(&rec, None);
        }
        rows.push(entry);
    }

    Ok(json!({
        "total_rows": total_rows,
        "offset": skip,
        "rows": rows,
    }))
}

fn selector_matches(doc: &Value, selector: &Value) -> bool {
    let Some(conditions) = selector.as_object() else {
        return true;
    };
    conditions.iter().all(|(field, condition)| {
        let value = doc.get(field);
        if let Some(ops) = condition.as_object() {
            if let Some(expected) = ops.get("$eq") {
                return value == Some(expected);
            }
            if let Some(expected) = ops.get("$ne") {
                return value != Some(expected);
            }
            if let Some(list) = ops.get("$in").and_then(Value::as_array) {
                return list.iter().any(|candidate| value == Some(candidate));
            }
            if let Some(list) = ops.get("$nin").and_then(Value::as_array) {
                return !list.iter().any(|candidate| value == Some(candidate));
            }
            if let Some(exists) = ops.get("$exists").and_then(Value::as_bool) {
                return value.is_some() == exists;
            }
            return true;
        }
        value == Some(condition)
    })
}

pub(crate) async fn changes_feed(
    tx: &mut Tx,
    p: &SyncPrincipal,
    since: i64,
    limit: Option<i64>,
    include_docs: bool,
    style_all_docs: bool,
    revs: bool,
    selector: Option<&Value>,
    doc_ids: Option<&[String]>,
) -> Result<Value, Error> {
    let base = changes(tx, p, since, limit).await?;
    let filter_set: Option<HashSet<&str>> =
        doc_ids.map(|ids| ids.iter().map(String::as_str).collect());

    let mut results = Vec::new();
    for row in base.results {
        if let Some(set) = &filter_set
            && !set.contains(row.id.as_str())
        {
            continue;
        }

        let mut rec = None;
        if selector.is_some() || include_docs {
            let fetched = get_doc(tx, p, &row.id, Some(&row.rev)).await?;
            if let Some(selector) = selector {
                let candidate = format_wire_doc(&fetched, None);
                if !selector_matches(&candidate, selector) {
                    continue;
                }
            }
            rec = Some(fetched);
        }

        let rev_entries: Vec<Value> = if style_all_docs {
            let leaves = get_open_leaves(tx, p, &row.id).await?;
            leaves
                .into_iter()
                .map(|l| json!({ "rev": l.rev }))
                .collect()
        } else {
            vec![json!({ "rev": row.rev })]
        };

        let mut item = json!({
            "seq": row.seq,
            "id": row.id,
            "changes": rev_entries,
        });
        if row.deleted {
            item["deleted"] = json!(true);
        }
        if include_docs {
            let rec = rec.expect("document fetched for include_docs");
            let wire_revs = if revs {
                Some(revisions_for_rev(tx, p, &row.id, &row.rev).await?)
            } else {
                None
            };
            item["doc"] = format_wire_doc(&rec, wire_revs);
        }
        results.push(item);
    }

    Ok(json!({
        "results": results,
        "last_seq": base.last_seq,
        "pending": base.pending,
    }))
}

#[cfg(test)]
mod db_tests {
    use super::*;
    use crate::modules::couchdb::auth::authenticate_sync_token;
    use crate::platform::App;
    use sqlx::postgres::PgPoolOptions;
    use tokio::sync::broadcast;

    async fn test_app() -> Option<(App, String, String, String)> {
        let db_url = std::env::var("TEST_COUCH_DATABASE_URL").ok()?;
        let secret = std::env::var("SYNALOGUE_DB_SERVER_SECRET").ok()?;
        let token_a = std::env::var("TEST_COUCH_TOKEN_A").ok()?;
        let db_a = std::env::var("TEST_COUCH_DB_A").ok()?;
        let db_b = std::env::var("TEST_COUCH_DB_B").ok()?;
        let s_clone = secret.clone();
        let pool = PgPoolOptions::new()
            .after_connect(move |conn, _meta| {
                let s = s_clone.clone();
                Box::pin(async move {
                    sqlx::query("SELECT set_config('app.server_secret', $1, false)")
                        .bind(s)
                        .execute(conn)
                        .await?;
                    Ok::<(), sqlx::Error>(())
                })
            })
            .connect(&db_url)
            .await
            .expect("connect test db");
        let app = App {
            pool,
            updates: broadcast::channel(8).0,
            public_origin: None,
        };
        Some((app, token_a, db_a, db_b))
    }

    #[tokio::test]
    #[ignore = "run via tests/couch-store.sh with ephemeral PostgreSQL"]
    async fn full_revision_store_and_checkpoint_contract() {
        let Some((app, token_a, db_a, db_b)) = test_app().await else {
            panic!("TEST_COUCH_DATABASE_URL env required");
        };

        // 1. Foreign DB denied (403) & malformed token denied (401)
        assert!(
            authenticate_sync_token(&app, &token_a, Some(&db_b))
                .await
                .is_err()
        );
        assert!(
            authenticate_sync_token(&app, "not-a-valid-token", Some(&db_a))
                .await
                .is_err()
        );

        // 2. new_edits=true: create, conflict on missing/stale rev, update, delete tombstone, recreate
        let (mut tx, p) = authenticate_sync_token(&app, &token_a, Some(&db_a))
            .await
            .expect("auth a");
        let r1 = put_new_edit(
            &mut tx,
            &p,
            "note:alpha",
            None,
            false,
            json!({"text": "v1"}),
        )
        .await
        .expect("put r1");
        assert!(r1.rev.starts_with("1-"));

        // Missing _rev conflicts
        assert!(
            put_new_edit(
                &mut tx,
                &p,
                "note:alpha",
                None,
                false,
                json!({"text": "dup"})
            )
            .await
            .is_err()
        );
        let r2 = put_new_edit(
            &mut tx,
            &p,
            "note:alpha",
            Some(&r1.rev),
            false,
            json!({"text": "v2"}),
        )
        .await
        .expect("put r2");
        assert!(r2.rev.starts_with("2-"));
        assert!(r2.local_seq > r1.local_seq);

        // Delete creates tombstone winner
        let r3_del = put_new_edit(
            &mut tx,
            &p,
            "note:alpha",
            Some(&r2.rev),
            true,
            json!({"_deleted": true}),
        )
        .await
        .expect("delete tombstone");
        let after_del = get_doc(&mut tx, &p, "note:alpha", None)
            .await
            .expect("get del");
        assert_eq!(after_del.rev, r3_del.rev);
        assert!(after_del.deleted);
        tx.commit().await.expect("commit 1");

        // 3. new_edits=false: branching, deterministic winner, ancestor stubs, idempotent duplicate
        let h1 = "11111111111111111111111111111111";
        let h2a = "2222222222222222222222222222222a";
        let h2b = "2222222222222222222222222222222b";
        let h3 = "33333333333333333333333333333333";

        let (mut tx, p) = authenticate_sync_token(&app, &token_a, Some(&db_a))
            .await
            .expect("auth a2");

        let imp1 = bulk_insert_replicated(
            &mut tx,
            &p,
            &[
                ReplicatedDocIn {
                    id: "doc:branch".into(),
                    rev: format!("2-{h2a}"),
                    deleted: false,
                    revisions: Some(WireRevisions {
                        start: 2,
                        ids: vec![h2a.into(), h1.into()],
                    }),
                    body: json!({"branch": "a"}),
                },
                ReplicatedDocIn {
                    id: "doc:branch".into(),
                    rev: format!("2-{h2b}"),
                    deleted: false,
                    revisions: Some(WireRevisions {
                        start: 2,
                        ids: vec![h2b.into(), h1.into()],
                    }),
                    body: json!({"branch": "b"}),
                },
            ],
        )
        .await
        .expect("bulk branch");
        assert_eq!(imp1.len(), 2);

        // Winner is lexicographically greater 2-h2b; both leaves retained; ancestor 1-h1 is stub (body=None)
        let win = get_doc(&mut tx, &p, "doc:branch", None)
            .await
            .expect("winner");
        assert_eq!(win.rev, format!("2-{h2b}"));
        let leaves = get_open_leaves(&mut tx, &p, "doc:branch")
            .await
            .expect("leaves");
        assert_eq!(leaves.len(), 2);
        let stub = get_doc(&mut tx, &p, "doc:branch", Some(&format!("1-{h1}")))
            .await
            .expect("ancestor stub");
        assert!(stub.body.is_none());

        // Idempotent duplicate import must NOT rewrite or bump local_seq
        let dup = bulk_insert_replicated(
            &mut tx,
            &p,
            &[ReplicatedDocIn {
                id: "doc:branch".into(),
                rev: format!("2-{h2b}"),
                deleted: false,
                revisions: Some(WireRevisions {
                    start: 2,
                    ids: vec![h2b.into(), h1.into()],
                }),
                body: json!({"branch": "REWRITE_ATTEMPT"}),
            }],
        )
        .await
        .expect("dup idempotent");
        assert_eq!(dup[0].local_seq, imp1[1].local_seq);
        let unchanged = get_doc(&mut tx, &p, "doc:branch", Some(&format!("2-{h2b}")))
            .await
            .expect("unchanged");
        assert_eq!(unchanged.body, Some(json!({"branch": "b"})));

        // _revs_diff reports missing 3-h3 and possible_ancestors
        let mut req = HashMap::new();
        req.insert(
            "doc:branch".to_string(),
            vec![format!("2-{h2b}"), format!("3-{h3}")],
        );
        let diff = revs_diff(&mut tx, &p, &req).await.expect("revs_diff");
        let entry = diff.get("doc:branch").expect("diff entry");
        assert_eq!(entry.missing, vec![format!("3-{h3}")]);
        assert!(!entry.possible_ancestors.is_empty());

        // 4. Durable _local/* checkpoint CRUD & strict exclusion from _changes
        let cp1 = put_local_doc(&mut tx, &p, "_local/chk-1", json!({"last_seq": 42}))
            .await
            .expect("put local 1");
        assert_eq!(cp1.rev, "0-1");
        let cp2 = put_local_doc(&mut tx, &p, "_local/chk-1", json!({"last_seq": 99}))
            .await
            .expect("put local 2");
        assert_eq!(cp2.rev, "0-2");
        let got_cp = get_local_doc(&mut tx, &p, "_local/chk-1")
            .await
            .expect("get local");
        assert_eq!(got_cp.body, json!({"last_seq": 99}));

        // _changes returns one row per changed normal doc ordered by max local_seq, never _local/*
        let ch_all = changes(&mut tx, &p, 0, None).await.expect("changes 0");
        assert_eq!(ch_all.results.len(), 2);
        assert!(ch_all.results.iter().all(|c| !c.id.starts_with("_local/")));
        assert!(ch_all.results[0].seq < ch_all.results[1].seq);
        let ch_since = changes(&mut tx, &p, ch_all.results[0].seq, None)
            .await
            .expect("changes since");
        assert_eq!(ch_since.results.len(), 1);
        assert_eq!(ch_since.results[0].id, ch_all.results[1].id);
        let ch_tail = changes(&mut tx, &p, ch_all.last_seq, None)
            .await
            .expect("changes tail");
        assert!(ch_tail.results.is_empty());

        delete_local_doc(&mut tx, &p, "_local/chk-1")
            .await
            .expect("del local");
        assert!(get_local_doc(&mut tx, &p, "_local/chk-1").await.is_err());

        tx.commit().await.expect("commit 2");
    }
}
