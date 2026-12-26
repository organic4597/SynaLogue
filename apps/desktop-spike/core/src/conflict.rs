use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};

use crate::{Core, Error, NOW, Result, seed};

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Choice {
    Local,
    Server,
    Both,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    pub note_id: String,
    pub title: String,
    pub local_title: String,
    pub local_body: String,
    pub server_title: String,
    pub server_body: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recovery {
    pub id: String,
    pub note_id: String,
    pub title: String,
    pub body: String,
    pub created_at: String,
}

pub(crate) fn keep(tx: &Transaction, note_id: &str, title: &str, body: &str) -> Result<()> {
    tx.execute(
        &format!("INSERT INTO recovery VALUES(?1, ?2, ?3, ?4, {NOW})"),
        params![crate::new_id(), note_id, title, body],
    )?;
    Ok(())
}

/// Replaces a note's text as a new version.
pub(crate) fn save(tx: &Transaction, id: &str, title: &str, body: &str) -> Result<()> {
    tx.execute(
        &format!(
            "UPDATE notes SET title = ?2, body = ?3, version = version + 1, updated_at = {NOW} WHERE id = ?1"
        ),
        params![id, title, body],
    )?;
    tx.execute(
        "INSERT INTO versions SELECT id, version, title, body FROM notes WHERE id = ?1",
        [id],
    )?;
    Ok(())
}

fn resolve(tx: &Transaction, note_id: &str, choice: Choice) -> Result<()> {
    let (title, body, server_title, server_body): (String, String, String, String) = tx
        .query_row(
            "SELECT n.title, n.body, c.title, c.body FROM conflicts c JOIN notes n ON n.id = c.note_id \
             WHERE c.note_id = ?1",
            [note_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?
        .ok_or_else(|| Error::new(404, "해결할 충돌이 없습니다."))?;
    match choice {
        Choice::Local => keep(tx, note_id, &server_title, &server_body)?,
        Choice::Server => {
            keep(tx, note_id, &title, &body)?;
            save(tx, note_id, &server_title, &server_body)?;
        }
        Choice::Both => {
            let date: String = tx.query_row("SELECT date('now','localtime')", [], |r| r.get(0))?;
            seed::insert_note(tx, &format!("{title} (이 PC 사본 {date})"), &body, 0)?;
            save(tx, note_id, &server_title, &server_body)?;
        }
    }
    tx.execute("DELETE FROM conflicts WHERE note_id = ?1", [note_id])?;
    Ok(())
}

impl Core {
    /// Makes the local and server text of "충돌 시험" differ. Returns the note id.
    pub fn conflict_create(&self) -> Result<String> {
        self.write(|tx| {
            let found: Option<String> = tx
                .query_row(
                    "SELECT id FROM notes WHERE title = ?1 AND trashed = 0 ORDER BY created_at LIMIT 1",
                    [seed::CONFLICT_TITLE],
                    |r| r.get(0),
                )
                .optional()?;
            let id = match found {
                Some(id) => id,
                None => seed::insert_note(tx, seed::CONFLICT_TITLE, "시험용 문서입니다.\n", 0)?,
            };
            let pending: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM conflicts WHERE note_id = ?1)",
                [&id],
                |r| r.get(0),
            )?;
            // An unresolved conflict stays as it is, so nothing typed since is overwritten.
            if !pending {
                let (title, body): (String, String) = tx.query_row(
                    "SELECT title, body FROM notes WHERE id = ?1",
                    [&id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                tx.execute(
                    "INSERT INTO conflicts VALUES(?1, ?2, ?3)",
                    params![id, title, format!("{body}\n\n서버에서 고친 줄\n")],
                )?;
                save(tx, &id, &title, &format!("{body}\n\n이 PC에서 고친 줄\n"))?;
            }
            Ok(id)
        })
    }

    pub fn conflict_list(&self) -> Result<Vec<Conflict>> {
        let db = self.conn();
        let mut stmt = db.prepare(
            "SELECT n.id, n.title, n.body, c.title, c.body FROM conflicts c JOIN notes n ON n.id = c.note_id",
        )?;
        let rows = stmt.query_map([], |r| {
            let title: String = r.get(1)?;
            Ok(Conflict {
                note_id: r.get(0)?,
                title: title.clone(),
                local_title: title,
                local_body: r.get(2)?,
                server_title: r.get(3)?,
                server_body: r.get(4)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn conflict_resolve(&self, note_id: &str, choice: Choice) -> Result<()> {
        self.write(|tx| resolve(tx, note_id, choice))
    }

    pub fn recovery_list(&self) -> Result<Vec<Recovery>> {
        let db = self.conn();
        let mut stmt = db.prepare(
            "SELECT id, note_id, title, body, created_at FROM recovery ORDER BY created_at DESC, id DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(Recovery {
                id: r.get(0)?,
                note_id: r.get(1)?,
                title: r.get(2)?,
                body: r.get(3)?,
                created_at: r.get(4)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}
