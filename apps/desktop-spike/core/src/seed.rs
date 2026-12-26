use rusqlite::{Transaction, params};

use crate::{Result, new_id};

mod fixtures {
    include!(concat!(env!("OUT_DIR"), "/fixtures.rs"));
}

pub const TOTAL_NOTES: usize = 2000;
pub const BIG_TITLE: &str = "큰 문서 1MB";
pub const CONFLICT_TITLE: &str = "충돌 시험";
const PDF_TITLE: &str = "PDF 시험";

/// Inserts a note with its first version. `age` is how many seconds in the past it was edited.
pub(crate) fn insert_note(tx: &Transaction, title: &str, body: &str, age: i64) -> Result<String> {
    let id = new_id();
    tx.prepare_cached(
        "INSERT INTO notes(id, title, body, created_at, updated_at) VALUES(?1, ?2, ?3, \
         strftime('%Y-%m-%dT%H:%M:%fZ','now', ?4), strftime('%Y-%m-%dT%H:%M:%fZ','now', ?4))",
    )?
    .execute(params![id, title, body, format!("-{age} seconds")])?;
    tx.prepare_cached("INSERT INTO versions VALUES(?1, 1, ?2, ?3)")?
        .execute(params![id, title, body])?;
    Ok(id)
}

pub(crate) fn seed(tx: &Transaction) -> Result<()> {
    let first = tx.execute("INSERT OR IGNORE INTO meta VALUES('seeded', '1')", [])?;
    if first == 0 {
        return Ok(());
    }

    let mut notes: Vec<(&str, &str)> = fixtures::NOTES
        .iter()
        .map(|text| {
            let text = text.trim_start_matches('\u{feff}');
            let (line, body) = text.split_once('\n').unwrap_or((text, ""));
            (line.trim_start_matches('#').trim(), body)
        })
        .collect();
    for title in [CONFLICT_TITLE, PDF_TITLE] {
        if !notes.iter().any(|(t, _)| *t == title) {
            notes.push((title, "시험용 문서입니다.\n"));
        }
    }

    let line = "큰 문서 입력 시험용 문장입니다. The quick brown fox jumps over the lazy dog.\n\n";
    let big = line.repeat(1024 * 1024 / line.len() + 1);
    for n in 1..TOTAL_NOTES - notes.len() {
        let title = format!("시험 문서 {n:04}");
        let body = format!("# {title}\n\n목록 성능 시험용 문서입니다.\n");
        insert_note(tx, &title, &body, 86_400 + n as i64 * 60)?;
    }
    insert_note(tx, BIG_TITLE, &big, 3600)?;
    for (i, (title, body)) in notes.iter().enumerate() {
        let id = insert_note(tx, title, body, i as i64)?;
        if *title == PDF_TITLE {
            tx.execute(
                "INSERT INTO attachments VALUES(?1, ?2, 'sample.pdf', 'application/pdf', ?3, \
                 strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
                params![new_id(), id, fixtures::PDF],
            )?;
        }
    }
    tx.execute(
        "INSERT INTO messages VALUES(?1, '한글 입력 시험 채널입니다.', NULL, NULL, 1, \
         strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
        [new_id()],
    )?;
    Ok(())
}
