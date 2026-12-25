//! Token-frugal note access for agents: search -> outline -> read_section.
//! The tool shapes are the contract; ranking (today keyword, possibly vectors later) is not.

use serde_json::{Value, json};
use uuid::Uuid;

use crate::platform::{Actor, AgentContext, Error, Tx, bad, forbidden, missing};

/// A note longer than this is not returned whole by `read_note`.
pub(super) const WHOLE_NOTE_TOKENS: usize = 2000;
const SEARCH_TOKENS: usize = 1200;
const SNIPPET_CHARS: usize = 160;
const MAX_SECTIONS: usize = 100;

/// Rough estimate: four ASCII characters or one other character (Hangul) per token.
pub(super) fn tokens(text: &str) -> usize {
    let (ascii, other) =
        text.chars().fold(
            (0, 0),
            |(a, o), c| {
                if c.is_ascii() { (a + 1, o) } else { (a, o + 1) }
            },
        );
    other + usize::div_ceil(ascii, 4)
}

pub(super) struct Section {
    /// 0 for the text before the first heading.
    level: usize,
    heading: String,
    /// Byte range including subsections.
    start: usize,
    end: usize,
    /// End of this section's own text.
    own_end: usize,
}

/// ATX headings outside code fences. Ids are positions in this list.
pub(super) fn sections(body: &str) -> Vec<Section> {
    let mut out = vec![Section {
        level: 0,
        heading: String::new(),
        start: 0,
        end: body.len(),
        own_end: body.len(),
    }];
    let mut fence: Option<&str> = None;
    let mut at = 0;
    let mut open: Vec<usize> = Vec::new();
    for line in body.split_inclusive('\n') {
        let start = at;
        at += line.len();
        let text = line.trim();
        if let Some(mark) = fence {
            if text.starts_with(mark) {
                fence = None;
            }
            continue;
        }
        if let Some(mark) = ["```", "~~~"].into_iter().find(|m| text.starts_with(m)) {
            fence = Some(mark);
            continue;
        }
        let level = text.chars().take_while(|c| *c == '#').count();
        if level == 0 || level > 6 || !text[level..].starts_with(' ') {
            continue;
        }
        out.last_mut().expect("preamble").own_end = start;
        if out.len() == 1 {
            out[0].end = start;
        }
        while let Some(&last) = open.last().filter(|&&i| out[i].level >= level) {
            out[last].end = start;
            open.pop();
        }
        open.push(out.len());
        out.push(Section {
            level,
            heading: text[level..].trim().to_string(),
            start,
            end: body.len(),
            own_end: body.len(),
        });
    }
    out
}

fn outline_json(body: &str) -> (Vec<Value>, bool) {
    let all = sections(body);
    let list = all
        .iter()
        .enumerate()
        // An empty preamble is noise unless it is all there is.
        .filter(|(_, s)| s.level > 0 || all.len() == 1 || !body[..s.end].trim().is_empty())
        .take(MAX_SECTIONS)
        .map(|(id, s)| {
            json!({
                "id": id.to_string(),
                "level": s.level,
                "heading": s.heading.chars().take(80).collect::<String>(),
                "tokens": tokens(&body[s.start..s.end]),
            })
        })
        .collect();
    (list, all.len() > MAX_SECTIONS)
}

/// Replace one section (heading and subsections included) with `text`.
pub(super) fn replace_section(body: &str, id: &str, text: &str) -> Result<String, Error> {
    let all = sections(body);
    let s = find_section(&all, id)?;
    let mut out = String::with_capacity(body.len() + text.len());
    out.push_str(&body[..s.start]);
    out.push_str(text);
    if s.end < body.len() && !text.is_empty() && !text.ends_with('\n') {
        out.push('\n');
    }
    out.push_str(&body[s.end..]);
    Ok(out)
}

fn find_section<'a>(all: &'a [Section], id: &str) -> Result<&'a Section, Error> {
    id.parse::<usize>()
        .ok()
        .and_then(|i| all.get(i))
        .ok_or_else(|| bad("없는 섹션입니다. outline으로 섹션 id를 확인하세요."))
}

/// Longest first, so "에서" is tried before "에".
const PARTICLES: &[&str] = &[
    "에서", "으로", "에게", "까지", "부터", "처럼", "은", "는", "이", "가", "을", "를", "의", "에",
    "로", "와", "과", "도", "만",
];

/// Lowercased query words, Korean particles removed when at least two characters remain.
/// Matching is by substring, so removing one can only widen the results.
pub(super) fn terms(query: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for word in query.to_lowercase().split_whitespace() {
        let stem = PARTICLES
            .iter()
            .find_map(|p| word.strip_suffix(p))
            .filter(|s| s.chars().count() >= 2)
            .unwrap_or(word);
        if !out.iter().any(|t| t == stem) && out.len() < 8 {
            out.push(stem.to_string());
        }
    }
    out
}

fn count_in(text: &str, terms: &[String]) -> usize {
    let low = text.to_lowercase();
    terms.iter().filter(|t| low.contains(t.as_str())).count()
}

fn snippet(text: &str, terms: &[String]) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let low = flat.to_lowercase();
    // Position in characters; lowercasing can change byte lengths.
    let hit = terms
        .iter()
        .filter_map(|t| low.find(t.as_str()))
        .min()
        .map_or(0, |at| low[..at].chars().count());
    let from = hit.saturating_sub(SNIPPET_CHARS / 4);
    let mut out: String = flat.chars().skip(from).take(SNIPPET_CHARS).collect();
    if from > 0 {
        out.insert(0, '…');
    }
    if from + SNIPPET_CHARS < flat.chars().count() {
        out.push('…');
    }
    out
}

/// Best section of a note: heading hits outweigh text hits; earlier sections win ties.
fn best_section(body: &str, terms: &[String]) -> (usize, String, String, usize) {
    let all = sections(body);
    let mut path: Vec<(usize, &str)> = Vec::new();
    let mut best = (0, String::new(), 0);
    for (id, s) in all.iter().enumerate() {
        path.retain(|(level, _)| *level < s.level);
        if s.level > 0 {
            path.push((s.level, &s.heading));
        }
        let score =
            count_in(&s.heading, terms) * 3 + count_in(&body[s.start..s.own_end], terms) * 2;
        if score > best.2 {
            let names: Vec<&str> = path.iter().map(|(_, h)| *h).collect();
            best = (id, names.join(" > "), score);
        }
    }
    let s = &all[best.0];
    (
        best.0,
        best.1,
        snippet(&body[s.start..s.own_end], terms),
        tokens(&body[s.start..s.end]),
    )
}

fn folder_of(path: Option<&str>) -> String {
    path.and_then(|p| p.rsplit_once('/'))
        .map(|(folder, _)| folder.to_string())
        .unwrap_or_default()
}

/// Folder names are vault path prefixes without leading or trailing slashes. The root
/// cannot be named, so a grant can never mean "everything".
pub(super) fn clean_folder(raw: &str) -> Result<String, Error> {
    let folder = raw.trim().trim_matches('/');
    if folder.is_empty()
        || folder.len() > 1024
        || folder.contains('\\')
        || folder.chars().any(char::is_control)
        || folder
            .split('/')
            .any(|s| s.trim() != s || matches!(s, "" | "." | ".."))
    {
        return Err(bad("폴더 경로가 올바르지 않습니다."));
    }
    Ok(folder.to_string())
}

fn like_pattern(term: &str) -> String {
    let escaped = term
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    format!("%{escaped}%")
}

pub(super) async fn search(
    tx: &mut Tx,
    actor: &Actor,
    agent: &AgentContext,
    query: &str,
    folder: Option<&str>,
    limit: i64,
) -> Result<Value, Error> {
    if query.chars().count() > 200 {
        return Err(bad("검색어는 200자 이하로 입력해 주세요."));
    }
    let folder = folder.map(clean_folder).transpose()?;
    let limit = limit.clamp(1, 10) as usize;
    let terms = terms(query);
    let patterns: Vec<String> = terms.iter().map(|t| like_pattern(t)).collect();
    // ponytail: substring scan of the owner's notes (~50 ms per 1,000 notes). pg_trgm's index
    // is unusable under RLS; move to PGroonga if accounts grow past a few thousand notes.
    let rows: Vec<(Uuid, String, i32, String, Option<String>)> = sqlx::query_as(
        "SELECT n.id, n.title, n.version, n.body, l.path
           FROM app.notes n
           LEFT JOIN app.couch_note_links l ON l.note_id = n.id AND l.owner_id = n.owner_id
           CROSS JOIN LATERAL (
             SELECT count(*) FILTER (WHERE n.title ILIKE p) AS in_title,
                    count(*) FILTER (WHERE n.title ILIKE p OR n.body ILIKE p OR l.path ILIKE p) AS matched
               FROM unnest($1::text[]) p
           ) m
          WHERE n.trashed_at IS NULL
            AND m.matched > 0
            AND ($2::text IS NULL OR starts_with(normalize(l.path), normalize($2) || '/'))
            AND app.agent_can_see_note(n.id)
          ORDER BY m.matched DESC, m.in_title DESC, n.updated_at DESC, n.id DESC
          LIMIT 30",
    )
    .bind(&patterns)
    .bind(&folder)
    .fetch_all(&mut **tx)
    .await?;

    let mut hits: Vec<(usize, Value)> = rows
        .iter()
        .map(|(id, title, version, body, path)| {
            let (section, heading, snippet, size) = best_section(body, &terms);
            let score = count_in(&format!("{title}\n{body}"), &terms) * 10
                + count_in(title, &terms) * 5
                + count_in(&heading, &terms);
            let hit = json!({
                "note_id": id,
                "title": title,
                "version": version,
                "folder": folder_of(path.as_deref()),
                "section": section.to_string(),
                "heading": heading,
                "snippet": snippet,
                "section_tokens": size,
            });
            (score, hit)
        })
        .collect();
    hits.sort_by_key(|(score, _)| std::cmp::Reverse(*score)); // stable: SQL order breaks ties

    let found = hits.len();
    let mut spent = 0;
    let results: Vec<Value> = hits
        .into_iter()
        .map(|(_, hit)| hit)
        .take(limit)
        .take_while(|hit| {
            spent += tokens(&hit.to_string());
            spent <= SEARCH_TOKENS
        })
        .collect();

    let ids: Vec<Uuid> = results
        .iter()
        .filter_map(|r| r["note_id"].as_str()?.parse().ok())
        .collect();
    sqlx::query(
        "DELETE FROM app.agent_search_log
          WHERE agent_session_id = $1
            AND (created_at < now() - interval '90 days' OR id IN (
                  SELECT id FROM app.agent_search_log WHERE agent_session_id = $1
                   ORDER BY created_at DESC OFFSET 499))",
    )
    .bind(agent.session_id)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "INSERT INTO app.agent_search_log (owner_user_id, agent_session_id, query, result_note_ids)
         VALUES ($1, $2, $3, $4)",
    )
    .bind(actor.user_id)
    .bind(agent.session_id)
    .bind(query)
    .bind(&ids)
    .execute(&mut **tx)
    .await?;

    Ok(json!({ "more": found > results.len(), "results": results }))
}

pub(super) struct Note {
    pub(super) id: Uuid,
    pub(super) title: String,
    pub(super) body: String,
    pub(super) version: i32,
    pub(super) approval_required: bool,
    pub(super) folder: String,
}

/// A note the agent may use; the caller has already checked the scope.
pub(super) async fn load(tx: &mut Tx, id: Uuid) -> Result<Note, Error> {
    let row: Option<(String, String, i32, bool, Option<String>, bool)> = sqlx::query_as(
        "SELECT n.title, n.body, n.version, n.approval_required, l.path,
                app.agent_can_see_note(n.id)
           FROM app.notes n
           LEFT JOIN app.couch_note_links l ON l.note_id = n.id AND l.owner_id = n.owner_id
          WHERE n.id = $1 AND n.trashed_at IS NULL",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    let (title, body, version, approval_required, path, visible) = row.ok_or_else(missing)?;
    if !visible {
        return Err(forbidden());
    }
    Ok(Note {
        id,
        title,
        body,
        version,
        approval_required,
        folder: folder_of(path.as_deref()),
    })
}

fn header(note: &Note) -> Value {
    json!({
        "note_id": note.id,
        "title": note.title,
        "version": note.version,
        "folder": note.folder,
        "approval_required": note.approval_required,
        "protected": super::registry::is_protected_note_body(&note.body),
        "tokens": tokens(&note.body),
    })
}

pub(super) fn outline(note: &Note) -> Value {
    let (list, truncated) = outline_json(&note.body);
    let mut out = header(note);
    out["sections"] = Value::Array(list);
    out["sections_truncated"] = Value::Bool(truncated);
    out
}

/// A short note whole; a long one as its outline, so a single call never dumps it.
pub(super) fn read_note(note: &Note) -> Value {
    let long = tokens(&note.body) > WHOLE_NOTE_TOKENS;
    let mut out = if long { outline(note) } else { header(note) };
    out["id"] = json!(note.id);
    out["truncated"] = Value::Bool(long);
    out["body"] = if long {
        Value::Null
    } else {
        Value::String(note.body.clone())
    };
    if long {
        out["hint"] =
            json!("문서가 길어 본문을 생략했습니다. read_section으로 필요한 섹션만 읽으세요.");
    }
    out
}

/// `offset` and `next_offset` are character positions inside the section.
pub(super) fn read_section(
    note: &Note,
    section: &str,
    max_tokens: i64,
    offset: i64,
) -> Result<Value, Error> {
    let all = sections(&note.body);
    let s = find_section(&all, section)?;
    let text = &note.body[s.start..s.end];
    let offset = usize::try_from(offset).unwrap_or(0);
    // In quarter tokens: ASCII costs one, everything else four.
    let budget = max_tokens.clamp(100, 4000) as usize * 4;
    let mut spent = 0;
    let content: String = text
        .chars()
        .skip(offset)
        .take_while(|c| {
            spent += if c.is_ascii() { 1 } else { 4 };
            spent <= budget
        })
        .collect();
    let next = offset + content.chars().count();
    Ok(json!({
        "note_id": note.id,
        "version": note.version,
        "section": section,
        "heading": s.heading,
        "tokens": tokens(&content),
        "next_offset": (next < text.chars().count()).then_some(next),
        "content": content,
    }))
}

/// The agent read one of a search's results, so that search worked.
pub(super) async fn followed(
    tx: &mut Tx,
    agent: &AgentContext,
    note_id: Uuid,
) -> Result<(), Error> {
    sqlx::query(
        "DELETE FROM app.agent_search_log
          WHERE agent_session_id = $1 AND $2 = ANY(result_note_ids)
            AND created_at > now() - interval '1 hour'",
    )
    .bind(agent.session_id)
    .bind(note_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Give a new note a path inside `folder`, which must be within a granted folder.
pub(super) async fn place_in_folder(
    tx: &mut Tx,
    agent: &AgentContext,
    owner_id: Uuid,
    vault_id: Uuid,
    note_id: Uuid,
    title: &str,
    folder: &str,
) -> Result<(), Error> {
    let granted: bool = sqlx::query_scalar(
        "SELECT EXISTS (
           SELECT 1 FROM app.agent_sessions s, unnest(s.allowed_folders) f
            WHERE s.id = $1 AND starts_with(normalize($2) || '/', normalize(f) || '/'))",
    )
    .bind(agent.session_id)
    .bind(folder)
    .fetch_one(&mut **tx)
    .await?;
    if !granted {
        return Err(forbidden());
    }
    // Same lock as catalog moves, so two writers cannot take one path.
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('app.note_catalog:' || $1::text, 0))",
    )
    .bind(owner_id)
    .execute(&mut **tx)
    .await?;
    let name: String = title
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' => '-',
            c if c.is_control() => ' ',
            c => c,
        })
        .take(80)
        .collect();
    let name = match name.trim().trim_matches('.') {
        "" => "document",
        name => name,
    };
    let mut path = format!("{folder}/{name}.md");
    for n in 2.. {
        let taken: bool = sqlx::query_scalar(
            "SELECT EXISTS (
               SELECT 1 FROM app.couch_note_links l JOIN app.notes n ON n.id = l.note_id
                WHERE l.owner_id = $1 AND n.trashed_at IS NULL AND lower(l.path) = lower($2))",
        )
        .bind(owner_id)
        .bind(&path)
        .fetch_one(&mut **tx)
        .await?;
        if !taken {
            break;
        }
        path = format!("{folder}/{name} ({n}).md");
    }
    sqlx::query(
        "INSERT INTO app.couch_note_links (vault_id, owner_id, doc_id, note_id, path)
         VALUES ($1, $2, 'note:' || $3::text, $3, $4)",
    )
    .bind(vault_id)
    .bind(owner_id)
    .bind(note_id)
    .bind(&path)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOC: &str = "intro\n# A\na\n## B\nb\n~~~\n# not\n~~~\n# C\nc\n";

    #[test]
    fn sections_nest_and_ignore_code() {
        let all = sections(DOC);
        let got: Vec<_> = all.iter().map(|s| &DOC[s.start..s.end]).collect();
        assert_eq!(
            got,
            [
                "intro\n",
                "# A\na\n## B\nb\n~~~\n# not\n~~~\n",
                "## B\nb\n~~~\n# not\n~~~\n",
                "# C\nc\n"
            ]
        );
    }

    #[test]
    fn replacing_a_section_keeps_the_rest() {
        let out = replace_section(DOC, "2", "## B2").ok().expect("replaced");
        assert_eq!(out, "intro\n# A\na\n## B2\n# C\nc\n");
        assert!(replace_section(DOC, "9", "x").is_err());
    }

    #[test]
    fn particles_are_removed_only_from_long_enough_words() {
        assert_eq!(
            terms("서버를 회의 인증서에서 API"),
            ["서버", "회의", "인증서", "api"]
        );
    }

    #[test]
    fn folders_cannot_name_the_root_or_climb() {
        assert_eq!(clean_folder("/a/b/").ok().as_deref(), Some("a/b"));
        for raw in ["", "/", "a//b", "a/../b", "a\\b", "a/ b"] {
            assert!(clean_folder(raw).is_err(), "{raw:?}");
        }
    }
}
