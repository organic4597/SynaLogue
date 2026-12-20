use serde_json::Value;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

use crate::platform::{Error, bad, forbidden, missing};

pub(super) fn parse_uuid(raw: &str, msg: &'static str) -> Result<Uuid, Error> {
    Uuid::parse_str(raw.trim()).map_err(|_| bad(msg))
}

pub(super) fn parse_opt_uuid(
    raw: Option<String>,
    msg: &'static str,
) -> Result<Option<Uuid>, Error> {
    match raw {
        None => Ok(None),
        Some(s) if s.trim().is_empty() => Ok(None),
        Some(s) => Ok(Some(parse_uuid(&s, msg)?)),
    }
}

pub(super) fn parse_due(raw: Option<String>) -> Result<Option<String>, Error> {
    let Some(s) = raw else { return Ok(None) };
    let s = s.trim();
    if s.is_empty() {
        return Ok(None);
    }
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return Err(bad("마감일은 YYYY-MM-DD 형식이어야 합니다."));
    }
    let y: i32 = s[0..4]
        .parse()
        .map_err(|_| bad("마감일은 YYYY-MM-DD 형식이어야 합니다."))?;
    let m: u32 = s[5..7]
        .parse()
        .map_err(|_| bad("마감일은 YYYY-MM-DD 형식이어야 합니다."))?;
    let d: u32 = s[8..10]
        .parse()
        .map_err(|_| bad("마감일은 YYYY-MM-DD 형식이어야 합니다."))?;
    if !(1..=9999).contains(&y) || !(1..=12).contains(&m) {
        return Err(bad("유효하지 않은 마감일입니다."));
    }
    let leap = (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0);
    let max_d = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if leap {
                29
            } else {
                28
            }
        }
        _ => 0,
    };
    if d < 1 || d > max_d {
        return Err(bad("유효하지 않은 마감일입니다."));
    }
    Ok(Some(s.to_string()))
}

pub(super) fn escape_like(q: &str) -> String {
    let mut out = String::with_capacity(q.len() + 2);
    out.push('%');
    for ch in q.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('%');
    out
}

pub(super) async fn audit(
    tx: &mut Transaction<'static, Postgres>,
    uid: Uuid,
    action: &str,
    target: Uuid,
) -> Result<(), Error> {
    sqlx::query("INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES ($1, $2, $3)")
        .bind(uid)
        .bind(action)
        .bind(target)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

pub(super) async fn require_owner(
    tx: &mut Transaction<'static, Postgres>,
    sid: Uuid,
    uid: Uuid,
) -> Result<(), Error> {
    let owner_id: Option<Uuid> =
        sqlx::query_scalar("SELECT owner_id FROM app.team_servers WHERE id = $1")
            .bind(sid)
            .fetch_optional(&mut **tx)
            .await?;
    match owner_id {
        None => Err(missing()),
        Some(oid) if oid != uid => Err(forbidden()),
        Some(_) => Ok(()),
    }
}

pub(super) async fn fetch_project_json(
    tx: &mut Transaction<'static, Postgres>,
    sid: Uuid,
    pid: Uuid,
) -> Result<Value, Error> {
    sqlx::query_scalar::<_, Value>(
        "SELECT jsonb_build_object(
           'id', p.id,
           'name', p.name,
           'visibility', p.visibility,
           'quota', p.quota_bytes,
           'member_ids', COALESCE(
             (SELECT jsonb_agg(pr.user_id ORDER BY pr.user_id)
                FROM app.team_project_roster pr
               WHERE pr.project_id = p.id),
             '[]'::jsonb
           ),
           'archived', p.archived
         )
         FROM app.team_projects p
         WHERE p.id = $1 AND p.server_id = $2",
    )
    .bind(pid)
    .bind(sid)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(missing)
}
