use crate::platform::{App, Error, auth, bad, conflict, forbidden, missing};
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::{get, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use sqlx::{Postgres, Transaction};
use std::collections::HashSet;
use uuid::Uuid;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/catalog/items", get(list_items))
        .route("/catalog/tree", get(get_tree))
        .route(
            "/catalog/notes/{id}",
            get(get_note_catalog)
                .put(upsert_note_catalog)
                .patch(upsert_note_catalog)
                .delete(reset_note_catalog),
        )
        .route("/catalog/views", get(list_views).post(create_view))
        .route(
            "/catalog/views/{id}",
            put(update_view).patch(update_view).delete(delete_view),
        )
}

fn de_opt_field<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::deserialize(deserializer)?))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ListItemsQuery {
    q: Option<String>,
    status: Option<String>,
    tag: Option<String>,
    due: Option<String>,
    parent_id: Option<String>,
    subtree_id: Option<String>,
    include_trashed: bool,
    sort: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct TreeQuery {
    include_trashed: bool,
}

#[derive(Deserialize)]
struct CatalogUpdateInput {
    #[serde(default, deserialize_with = "de_opt_field")]
    parent_note_id: Option<Option<Uuid>>,
    position: Option<i32>,
    status: Option<String>,
    #[serde(default, deserialize_with = "de_opt_field")]
    due_date: Option<Option<String>>,
    tags: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct SavedViewCreateInput {
    name: String,
    #[serde(default)]
    query_text: String,
    status_filter: Option<String>,
    tag_filter: Option<String>,
    due_filter: Option<String>,
    parent_note_id: Option<Uuid>,
    #[serde(default)]
    include_trashed: bool,
    sort_by: Option<String>,
}

#[derive(Deserialize)]
struct SavedViewUpdateInput {
    name: Option<String>,
    query_text: Option<String>,
    #[serde(default, deserialize_with = "de_opt_field")]
    status_filter: Option<Option<String>>,
    #[serde(default, deserialize_with = "de_opt_field")]
    tag_filter: Option<Option<String>>,
    due_filter: Option<String>,
    #[serde(default, deserialize_with = "de_opt_field")]
    parent_note_id: Option<Option<Uuid>>,
    include_trashed: Option<bool>,
    sort_by: Option<String>,
}

fn validate_status(raw: &str) -> Result<&'static str, Error> {
    match raw.trim() {
        "none" => Ok("none"),
        "todo" => Ok("todo"),
        "in_progress" => Ok("in_progress"),
        "done" => Ok("done"),
        "archived" => Ok("archived"),
        _ => Err(bad("상태 값이 올바르지 않습니다.")),
    }
}

fn validate_due_filter(raw: &str) -> Result<&'static str, Error> {
    match raw.trim() {
        "" | "all" => Ok("all"),
        "overdue" => Ok("overdue"),
        "today" => Ok("today"),
        "upcoming" => Ok("upcoming"),
        "has_due" => Ok("has_due"),
        "no_due" => Ok("no_due"),
        _ => Err(bad("마감일 필터 값이 올바르지 않습니다.")),
    }
}

fn validate_sort(raw: &str) -> Result<(&'static str, &'static str), Error> {
    match raw.trim() {
        "" | "updated_desc" => Ok(("updated_desc", "n.updated_at DESC, n.id DESC")),
        "updated_asc" => Ok(("updated_asc", "n.updated_at ASC, n.id ASC")),
        "title_asc" => Ok(("title_asc", "lower(n.title) ASC, n.id ASC")),
        "title_desc" => Ok(("title_desc", "lower(n.title) DESC, n.id DESC")),
        "due_asc" => Ok((
            "due_asc",
            "c.due_date ASC NULLS LAST, n.updated_at DESC, n.id DESC",
        )),
        "due_desc" => Ok((
            "due_desc",
            "c.due_date DESC NULLS LAST, n.updated_at DESC, n.id DESC",
        )),
        "position_asc" => Ok((
            "position_asc",
            "COALESCE(c.position, 0) ASC, lower(n.title) ASC, n.id ASC",
        )),
        _ => Err(bad("정렬 기준이 올바르지 않습니다.")),
    }
}

fn validate_due_date(raw: &str) -> Result<String, Error> {
    let s = raw.trim();
    if s.len() != 10 {
        return Err(bad("마감일은 YYYY-MM-DD 형식이어야 합니다."));
    }
    let b = s.as_bytes();
    if b[4] != b'-' || b[7] != b'-' {
        return Err(bad("마감일은 YYYY-MM-DD 형식이어야 합니다."));
    }
    let y: i32 = s[0..4]
        .parse()
        .map_err(|_| bad("마감일 연도가 올바르지 않습니다."))?;
    let m: u32 = s[5..7]
        .parse()
        .map_err(|_| bad("마감일 월이 올바르지 않습니다."))?;
    let d: u32 = s[8..10]
        .parse()
        .map_err(|_| bad("마감일 일자가 올바르지 않습니다."))?;
    if !(1970..=2100).contains(&y) || !(1..=12).contains(&m) {
        return Err(bad("마감일 범위가 올바르지 않습니다."));
    }
    let leap = (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0);
    let max_d = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => unreachable!(),
    };
    if d == 0 || d > max_d {
        return Err(bad("마감일 일자가 올바르지 않습니다."));
    }
    Ok(s.to_string())
}

fn normalize_tags(input: Vec<String>) -> Result<Vec<String>, Error> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for raw in input {
        let t = raw.trim();
        if t.is_empty() {
            continue;
        }
        if t.chars().count() > 40 {
            return Err(bad("태그는 40자 이하로 입력해야 합니다."));
        }
        if t.chars().any(|c| c.is_control()) {
            return Err(bad("태그에 허용되지 않는 문자가 포함되어 있습니다."));
        }
        let key = t.to_lowercase();
        if seen.insert(key) {
            out.push(t.to_string());
        }
        if out.len() > 20 {
            return Err(bad("태그는 최대 20개까지 지정할 수 있습니다."));
        }
    }
    Ok(out)
}

fn validate_view_name(raw: &str) -> Result<String, Error> {
    let s = raw.trim();
    let len = s.chars().count();
    if len == 0 || len > 80 {
        return Err(bad("저장된 보기 이름은 1~80자여야 합니다."));
    }
    Ok(s.to_string())
}

async fn ensure_owned_note(
    tx: &mut Transaction<'static, Postgres>,
    note_id: Uuid,
    uid: Uuid,
) -> Result<bool, Error> {
    let row = sqlx::query(
        "SELECT owner_id, trashed_at IS NOT NULL AS trashed
         FROM app.notes
         WHERE id = $1",
    )
    .bind(note_id)
    .fetch_optional(&mut **tx)
    .await?;

    let Some(row) = row else {
        return Err(missing());
    };
    let owner_id: Uuid = row.try_get("owner_id")?;
    if owner_id != uid {
        return Err(forbidden());
    }
    let trashed: bool = row.try_get("trashed")?;
    Ok(trashed)
}

async fn lock_owner_catalog(
    tx: &mut Transaction<'static, Postgres>,
    uid: Uuid,
) -> Result<(), Error> {
    sqlx::query(
        "SELECT pg_catalog.pg_advisory_xact_lock(
             pg_catalog.hashtextextended('app.note_catalog:' || $1::text, 0)
         )",
    )
    .bind(uid)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn fetch_catalog_item(
    tx: &mut Transaction<'static, Postgres>,
    note_id: Uuid,
    uid: Uuid,
) -> Result<Value, Error> {
    sqlx::query_scalar::<_, Value>(
        "SELECT jsonb_build_object(
             'id', n.id,
             'title', n.title,
             'trashed', n.trashed_at IS NOT NULL,
             'parent_note_id', c.parent_note_id,
             'parent_title', p.title,
             'position', COALESCE(c.position, 0),
             'status', COALESCE(c.status, 'none'),
             'due_date', to_char(c.due_date, 'YYYY-MM-DD'),
             'tags', to_jsonb(COALESCE(c.tags, '{}'::text[])),
             'created_at', to_jsonb(n.created_at),
             'updated_at', to_jsonb(n.updated_at)
         )
         FROM app.notes n
         LEFT JOIN app.note_catalog c
           ON c.note_id = n.id AND c.owner_id = $2
         LEFT JOIN app.notes p
           ON p.id = c.parent_note_id AND p.owner_id = $2
         WHERE n.id = $1 AND n.owner_id = $2",
    )
    .bind(note_id)
    .bind(uid)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(missing)
}

async fn list_items(
    State(a): State<App>,
    h: HeaderMap,
    Query(q): Query<ListItemsQuery>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let search = q.q.as_deref().unwrap_or("").trim().to_string();
    let status_filter = match q.status.as_deref().map(str::trim) {
        None | Some("") | Some("all") => None,
        Some(s) => Some(validate_status(s)?.to_string()),
    };
    let tag_filter = q
        .tag
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let due_filter = validate_due_filter(q.due.as_deref().unwrap_or("all"))?;
    let (_, order_sql) = validate_sort(q.sort.as_deref().unwrap_or("updated_desc"))?;

    let (parent_mode, parent_uuid): (i32, Option<Uuid>) =
        match q.parent_id.as_deref().map(str::trim) {
            None | Some("") => (0, None),
            Some("root") => (1, None),
            Some(raw) => {
                let id = Uuid::parse_str(raw)
                    .map_err(|_| bad("상위 노트 ID 형식이 올바르지 않습니다."))?;
                (2, Some(id))
            }
        };

    let subtree_uuid: Option<Uuid> = match q.subtree_id.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(raw) => {
            let id = Uuid::parse_str(raw)
                .map_err(|_| bad("하위 트리 기준 노트 ID 형식이 올바르지 않습니다."))?;
            Some(id)
        }
    };

    let sql = format!(
        "WITH RECURSIVE sub(id, depth) AS (
             SELECT $9::uuid, 0
             WHERE $9::uuid IS NOT NULL
             UNION ALL
             SELECT ch.note_id, s.depth + 1
             FROM sub s
             JOIN app.note_catalog ch
               ON ch.parent_note_id = s.id
              AND ch.owner_id = $1
             WHERE s.depth < 64
         )
         SELECT jsonb_build_object(
             'id', n.id,
             'title', n.title,
             'trashed', n.trashed_at IS NOT NULL,
             'parent_note_id', c.parent_note_id,
             'parent_title', p.title,
             'position', COALESCE(c.position, 0),
             'status', COALESCE(c.status, 'none'),
             'due_date', to_char(c.due_date, 'YYYY-MM-DD'),
             'tags', to_jsonb(COALESCE(c.tags, '{{}}'::text[])),
             'created_at', to_jsonb(n.created_at),
             'updated_at', to_jsonb(n.updated_at)
         )
         FROM app.notes n
         LEFT JOIN app.note_catalog c
           ON c.note_id = n.id AND c.owner_id = $1
         LEFT JOIN app.notes p
           ON p.id = c.parent_note_id AND p.owner_id = $1
         WHERE n.owner_id = $1
           AND ($2::boolean OR n.trashed_at IS NULL)
           AND (
               $3 = ''
               OR position(lower($3) in lower(n.title)) > 0
               OR EXISTS (
                   SELECT 1
                   FROM unnest(COALESCE(c.tags, '{{}}'::text[])) t
                   WHERE position(lower($3) in lower(t)) > 0
               )
           )
           AND ($4::text IS NULL OR COALESCE(c.status, 'none') = $4)
           AND (
               $5::text IS NULL
               OR EXISTS (
                   SELECT 1
                   FROM unnest(COALESCE(c.tags, '{{}}'::text[])) t
                   WHERE lower(t) = lower($5)
               )
           )
           AND (
               $6 = 'all'
               OR ($6 = 'overdue' AND c.due_date IS NOT NULL AND c.due_date < CURRENT_DATE
                   AND COALESCE(c.status, 'none') NOT IN ('done', 'archived'))
               OR ($6 = 'today' AND c.due_date = CURRENT_DATE)
               OR ($6 = 'upcoming' AND c.due_date IS NOT NULL
                   AND c.due_date >= CURRENT_DATE AND c.due_date <= CURRENT_DATE + 7)
               OR ($6 = 'has_due' AND c.due_date IS NOT NULL)
               OR ($6 = 'no_due' AND c.due_date IS NULL)
           )
           AND (
               $7 = 0
               OR ($7 = 1 AND c.parent_note_id IS NULL)
               OR ($7 = 2 AND c.parent_note_id = $8)
           )
           AND ($9::uuid IS NULL OR n.id IN (SELECT id FROM sub))
         ORDER BY {order_sql}"
    );

    let items: Vec<Value> = sqlx::query_scalar::<_, Value>(&sql)
        .bind(uid)
        .bind(q.include_trashed)
        .bind(search)
        .bind(status_filter)
        .bind(tag_filter)
        .bind(due_filter)
        .bind(parent_mode)
        .bind(parent_uuid)
        .bind(subtree_uuid)
        .fetch_all(&mut *tx)
        .await?;

    let tags: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT t
         FROM app.note_catalog c
         JOIN app.notes n ON n.id = c.note_id AND n.owner_id = c.owner_id
         CROSS JOIN unnest(c.tags) AS t
         WHERE c.owner_id = $1
           AND ($2::boolean OR n.trashed_at IS NULL)
         ORDER BY t ASC",
    )
    .bind(uid)
    .bind(q.include_trashed)
    .fetch_all(&mut *tx)
    .await?;

    let total = items.len();
    tx.commit().await?;
    Ok(Json(json!({
        "items": items,
        "tags": tags,
        "total": total,
    })))
}

async fn get_tree(
    State(a): State<App>,
    h: HeaderMap,
    Query(q): Query<TreeQuery>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let items: Vec<Value> = sqlx::query_scalar::<_, Value>(
        "SELECT jsonb_build_object(
             'id', n.id,
             'title', n.title,
             'trashed', n.trashed_at IS NOT NULL,
             'parent_note_id', c.parent_note_id,
             'position', COALESCE(c.position, 0),
             'status', COALESCE(c.status, 'none'),
             'due_date', to_char(c.due_date, 'YYYY-MM-DD'),
             'tags', to_jsonb(COALESCE(c.tags, '{}'::text[])),
             'updated_at', to_jsonb(n.updated_at)
         )
         FROM app.notes n
         LEFT JOIN app.note_catalog c
           ON c.note_id = n.id AND c.owner_id = $1
         WHERE n.owner_id = $1
           AND ($2::boolean OR n.trashed_at IS NULL)
         ORDER BY c.parent_note_id NULLS FIRST,
                  COALESCE(c.position, 0) ASC,
                  lower(n.title) ASC,
                  n.id ASC",
    )
    .bind(uid)
    .bind(q.include_trashed)
    .fetch_all(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!({ "items": items })))
}

async fn get_note_catalog(
    State(a): State<App>,
    h: HeaderMap,
    Path(note_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let _ = ensure_owned_note(&mut tx, note_id, uid).await?;
    let item = fetch_catalog_item(&mut tx, note_id, uid).await?;
    tx.commit().await?;
    Ok(Json(item))
}

async fn upsert_note_catalog(
    State(a): State<App>,
    h: HeaderMap,
    Path(note_id): Path<Uuid>,
    Json(input): Json<CatalogUpdateInput>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let _ = ensure_owned_note(&mut tx, note_id, uid).await?;

    lock_owner_catalog(&mut tx, uid).await?;

    let existing = sqlx::query(
        "SELECT parent_note_id,
                position,
                status,
                to_char(due_date, 'YYYY-MM-DD') AS due_date,
                tags
         FROM app.note_catalog
         WHERE note_id = $1 AND owner_id = $2",
    )
    .bind(note_id)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?;

    let (cur_parent, cur_pos, cur_status, cur_due, cur_tags): (
        Option<Uuid>,
        i32,
        String,
        Option<String>,
        Vec<String>,
    ) = match existing {
        Some(r) => (
            r.try_get("parent_note_id")?,
            r.try_get("position")?,
            r.try_get("status")?,
            r.try_get("due_date")?,
            r.try_get("tags")?,
        ),
        None => (None, 0, "none".to_string(), None, Vec::new()),
    };

    let next_parent = match input.parent_note_id {
        Some(v) => v,
        None => cur_parent,
    };
    let next_pos = match input.position {
        Some(p) if (0..=1_000_000).contains(&p) => p,
        Some(_) => return Err(bad("정렬 순서는 0 이상 1,000,000 이하 정수여야 합니다.")),
        None => cur_pos,
    };
    let next_status = match input.status.as_deref() {
        Some(s) => validate_status(s)?.to_string(),
        None => cur_status,
    };
    let next_due = match input.due_date {
        Some(None) => None,
        Some(Some(raw)) if raw.trim().is_empty() => None,
        Some(Some(raw)) => Some(validate_due_date(&raw)?),
        None => cur_due,
    };
    let next_tags = match input.tags {
        Some(t) => normalize_tags(t)?,
        None => cur_tags,
    };

    if let Some(pid) = next_parent {
        if pid == note_id {
            return Err(conflict(
                "노트는 자기 자신을 상위 노트로 지정할 수 없습니다.",
            ));
        }
        let parent_trashed = ensure_owned_note(&mut tx, pid, uid).await?;
        if parent_trashed {
            return Err(bad("휴지통에 있는 노트는 상위 노트로 지정할 수 없습니다."));
        }

        let cycle_row = sqlx::query(
            "WITH RECURSIVE chain(id, depth) AS (
                 SELECT $1::uuid, 1
                 UNION ALL
                 SELECT c.parent_note_id, ch.depth + 1
                 FROM chain ch
                 JOIN app.note_catalog c
                   ON c.note_id = ch.id
                  AND c.owner_id = $2
                 WHERE c.parent_note_id IS NOT NULL
                   AND ch.depth < 64
             )
             SELECT EXISTS (SELECT 1 FROM chain WHERE id = $3) AS has_cycle,
                    COALESCE((SELECT MAX(depth) FROM chain), 0) AS max_depth",
        )
        .bind(pid)
        .bind(uid)
        .bind(note_id)
        .fetch_one(&mut *tx)
        .await?;

        let has_cycle: bool = cycle_row.try_get("has_cycle")?;
        let max_depth: i32 = cycle_row.try_get("max_depth")?;
        if has_cycle {
            return Err(conflict("순환 계층 구조는 허용되지 않습니다."));
        }
        if max_depth >= 32 {
            return Err(bad("노트 계층 깊이는 최대 32단계까지 허용됩니다."));
        }
    }

    sqlx::query(
        "INSERT INTO app.note_catalog (
             note_id, owner_id, parent_note_id, position, status, due_date, tags, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6::date, $7, now())
         ON CONFLICT (note_id) DO UPDATE SET
             parent_note_id = EXCLUDED.parent_note_id,
             position = EXCLUDED.position,
             status = EXCLUDED.status,
             due_date = EXCLUDED.due_date,
             tags = EXCLUDED.tags,
             updated_at = now()",
    )
    .bind(note_id)
    .bind(uid)
    .bind(next_parent)
    .bind(next_pos)
    .bind(next_status)
    .bind(next_due)
    .bind(next_tags)
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        "INSERT INTO app.audit_logs (actor_id, action, target_id)
         VALUES ($1, 'catalog.update', $2)",
    )
    .bind(uid)
    .bind(note_id)
    .execute(&mut *tx)
    .await?;

    let item = fetch_catalog_item(&mut tx, note_id, uid).await?;
    tx.commit().await?;
    Ok(Json(item))
}

async fn reset_note_catalog(
    State(a): State<App>,
    h: HeaderMap,
    Path(note_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;
    let _ = ensure_owned_note(&mut tx, note_id, uid).await?;
    lock_owner_catalog(&mut tx, uid).await?;

    sqlx::query(
        "DELETE FROM app.note_catalog
         WHERE note_id = $1 AND owner_id = $2",
    )
    .bind(note_id)
    .bind(uid)
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        "INSERT INTO app.audit_logs (actor_id, action, target_id)
         VALUES ($1, 'catalog.reset', $2)",
    )
    .bind(uid)
    .bind(note_id)
    .execute(&mut *tx)
    .await?;

    let item = fetch_catalog_item(&mut tx, note_id, uid).await?;
    tx.commit().await?;
    Ok(Json(item))
}

async fn list_views(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let views: Vec<Value> = sqlx::query_scalar::<_, Value>(
        "SELECT jsonb_build_object(
             'id', v.id,
             'name', v.name,
             'query_text', v.query_text,
             'status_filter', v.status_filter,
             'tag_filter', v.tag_filter,
             'due_filter', v.due_filter,
             'parent_note_id', v.parent_note_id,
             'include_trashed', v.include_trashed,
             'sort_by', v.sort_by,
             'created_at', to_jsonb(v.created_at),
             'updated_at', to_jsonb(v.updated_at)
         )
         FROM app.catalog_saved_views v
         WHERE v.owner_id = $1
         ORDER BY v.updated_at DESC, v.id DESC",
    )
    .bind(uid)
    .fetch_all(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!({ "views": views })))
}

async fn create_view(
    State(a): State<App>,
    h: HeaderMap,
    Json(input): Json<SavedViewCreateInput>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let name = validate_view_name(&input.name)?;
    let query_text = input.query_text.trim().to_string();
    if query_text.chars().count() > 200 {
        return Err(bad("검색어는 200자 이하여야 합니다."));
    }
    let status_filter = match input.status_filter.as_deref().map(str::trim) {
        None | Some("") | Some("all") => None,
        Some(s) => Some(validate_status(s)?.to_string()),
    };
    let tag_filter = match input.tag_filter.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(t) if t.chars().count() <= 40 => Some(t.to_string()),
        Some(_) => return Err(bad("태그 필터는 40자 이하여야 합니다.")),
    };
    let due_filter = validate_due_filter(input.due_filter.as_deref().unwrap_or("all"))?;
    let (sort_by, _) = validate_sort(input.sort_by.as_deref().unwrap_or("updated_desc"))?;

    if let Some(pid) = input.parent_note_id {
        let _ = ensure_owned_note(&mut tx, pid, uid).await?;
    }

    let dup: bool = sqlx::query_scalar(
        "SELECT EXISTS (
             SELECT 1 FROM app.catalog_saved_views
             WHERE owner_id = $1 AND name = $2
         )",
    )
    .bind(uid)
    .bind(&name)
    .fetch_one(&mut *tx)
    .await?;
    if dup {
        return Err(conflict("같은 이름의 저장된 보기가 이미 존재합니다."));
    }

    let view: Value = sqlx::query_scalar::<_, Value>(
        "INSERT INTO app.catalog_saved_views (
             owner_id, name, query_text, status_filter, tag_filter,
             due_filter, parent_note_id, include_trashed, sort_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING jsonb_build_object(
             'id', id,
             'name', name,
             'query_text', query_text,
             'status_filter', status_filter,
             'tag_filter', tag_filter,
             'due_filter', due_filter,
             'parent_note_id', parent_note_id,
             'include_trashed', include_trashed,
             'sort_by', sort_by,
             'created_at', to_jsonb(created_at),
             'updated_at', to_jsonb(updated_at)
         )",
    )
    .bind(uid)
    .bind(name)
    .bind(query_text)
    .bind(status_filter)
    .bind(tag_filter)
    .bind(due_filter)
    .bind(input.parent_note_id)
    .bind(input.include_trashed)
    .bind(sort_by)
    .fetch_one(&mut *tx)
    .await?;

    if let Some(id_str) = view.get("id").and_then(Value::as_str)
        && let Ok(view_id) = Uuid::parse_str(id_str)
    {
        sqlx::query(
            "INSERT INTO app.audit_logs (actor_id, action, target_id)
             VALUES ($1, 'catalog.view.create', $2)",
        )
        .bind(uid)
        .bind(view_id)
        .execute(&mut *tx)
        .await?;
    }

    tx.commit().await?;
    Ok(Json(view))
}

async fn update_view(
    State(a): State<App>,
    h: HeaderMap,
    Path(view_id): Path<Uuid>,
    Json(input): Json<SavedViewUpdateInput>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let cur = sqlx::query(
        "SELECT name, query_text, status_filter, tag_filter, due_filter,
                parent_note_id, include_trashed, sort_by
         FROM app.catalog_saved_views
         WHERE id = $1 AND owner_id = $2",
    )
    .bind(view_id)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    let next_name = match input.name.as_deref() {
        Some(n) => validate_view_name(n)?,
        None => cur.try_get("name")?,
    };
    let next_query = match input.query_text {
        Some(q) => {
            let trimmed = q.trim().to_string();
            if trimmed.chars().count() > 200 {
                return Err(bad("검색어는 200자 이하여야 합니다."));
            }
            trimmed
        }
        None => cur.try_get("query_text")?,
    };
    let next_status: Option<String> = match input.status_filter {
        Some(None) => None,
        Some(Some(s)) if matches!(s.trim(), "" | "all") => None,
        Some(Some(s)) => Some(validate_status(&s)?.to_string()),
        None => cur.try_get("status_filter")?,
    };
    let next_tag: Option<String> = match input.tag_filter {
        Some(None) => None,
        Some(Some(t)) if t.trim().is_empty() => None,
        Some(Some(t)) if t.trim().chars().count() <= 40 => Some(t.trim().to_string()),
        Some(Some(_)) => return Err(bad("태그 필터는 40자 이하여야 합니다.")),
        None => cur.try_get("tag_filter")?,
    };
    let next_due = match input.due_filter.as_deref() {
        Some(d) => validate_due_filter(d)?.to_string(),
        None => cur.try_get("due_filter")?,
    };
    let next_parent: Option<Uuid> = match input.parent_note_id {
        Some(v) => v,
        None => cur.try_get("parent_note_id")?,
    };
    let next_trashed: bool = match input.include_trashed {
        Some(v) => v,
        None => cur.try_get("include_trashed")?,
    };
    let next_sort = match input.sort_by.as_deref() {
        Some(s) => validate_sort(s)?.0.to_string(),
        None => cur.try_get("sort_by")?,
    };

    if let Some(pid) = next_parent {
        let _ = ensure_owned_note(&mut tx, pid, uid).await?;
    }

    let dup: bool = sqlx::query_scalar(
        "SELECT EXISTS (
             SELECT 1 FROM app.catalog_saved_views
             WHERE owner_id = $1 AND name = $2 AND id <> $3
         )",
    )
    .bind(uid)
    .bind(&next_name)
    .bind(view_id)
    .fetch_one(&mut *tx)
    .await?;
    if dup {
        return Err(conflict("같은 이름의 저장된 보기가 이미 존재합니다."));
    }

    let view: Value = sqlx::query_scalar::<_, Value>(
        "UPDATE app.catalog_saved_views
         SET name = $3,
             query_text = $4,
             status_filter = $5,
             tag_filter = $6,
             due_filter = $7,
             parent_note_id = $8,
             include_trashed = $9,
             sort_by = $10,
             updated_at = now()
         WHERE id = $1 AND owner_id = $2
         RETURNING jsonb_build_object(
             'id', id,
             'name', name,
             'query_text', query_text,
             'status_filter', status_filter,
             'tag_filter', tag_filter,
             'due_filter', due_filter,
             'parent_note_id', parent_note_id,
             'include_trashed', include_trashed,
             'sort_by', sort_by,
             'created_at', to_jsonb(created_at),
             'updated_at', to_jsonb(updated_at)
         )",
    )
    .bind(view_id)
    .bind(uid)
    .bind(next_name)
    .bind(next_query)
    .bind(next_status)
    .bind(next_tag)
    .bind(next_due)
    .bind(next_parent)
    .bind(next_trashed)
    .bind(next_sort)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;

    sqlx::query(
        "INSERT INTO app.audit_logs (actor_id, action, target_id)
         VALUES ($1, 'catalog.view.update', $2)",
    )
    .bind(uid)
    .bind(view_id)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(view))
}

async fn delete_view(
    State(a): State<App>,
    h: HeaderMap,
    Path(view_id): Path<Uuid>,
) -> Result<Json<Value>, Error> {
    let (mut tx, uid) = auth(&a, &h).await?;

    let deleted: Option<Uuid> = sqlx::query_scalar(
        "DELETE FROM app.catalog_saved_views
         WHERE id = $1 AND owner_id = $2
         RETURNING id",
    )
    .bind(view_id)
    .bind(uid)
    .fetch_optional(&mut *tx)
    .await?;

    let Some(id) = deleted else {
        return Err(missing());
    };

    sqlx::query(
        "INSERT INTO app.audit_logs (actor_id, action, target_id)
         VALUES ($1, 'catalog.view.delete', $2)",
    )
    .bind(uid)
    .bind(id)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(Json(json!({ "ok": true, "id": id })))
}
