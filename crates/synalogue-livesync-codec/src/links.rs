//! Shared Obsidian wiki-link and embed parser, resolver, and rename rewriter (Task 8).
//!
//! Handles `[[target]]`, `[[target|alias]]`, `[[target#heading]]`, `[[target#^block-id]]`,
//! and `![[embed...]]` while ignoring fenced code blocks and inline code spans.
//! Ambiguous basename matches are always reported explicitly rather than guessed.

use synalogue_vault_core::VaultPath;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedWikiLink {
    pub start: usize,
    pub end: usize,
    pub is_embed: bool,
    pub target: String,
    pub subpath: Option<String>,
    pub alias: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkResolution {
    Resolved(VaultPath),
    Ambiguous(Vec<VaultPath>),
    Unresolved,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RewriteReport {
    pub markdown: String,
    pub rewritten_count: usize,
    pub ambiguous_warnings: Vec<String>,
}

/// Extract all Obsidian `[[...]]` and `![[...]]` links outside code fences and inline code.
pub fn parse_wiki_links(markdown: &str) -> Vec<ParsedWikiLink> {
    let bytes = markdown.as_bytes();
    let len = bytes.len();
    let mut out = Vec::new();
    let mut i = 0usize;
    let mut in_fence = false;
    let mut line_start = true;
    let mut inline_ticks: Option<usize> = None;

    while i < len {
        if line_start && inline_ticks.is_none() {
            let mut j = i;
            while j < len && (bytes[j] == b' ' || bytes[j] == b'\t') {
                j += 1;
            }
            if j + 2 < len
                && ((bytes[j] == b'`' && bytes[j + 1] == b'`' && bytes[j + 2] == b'`')
                    || (bytes[j] == b'~' && bytes[j + 1] == b'~' && bytes[j + 2] == b'~'))
            {
                in_fence = !in_fence;
                while i < len && bytes[i] != b'\n' {
                    i += 1;
                }
                if i < len {
                    i += 1;
                }
                line_start = true;
                continue;
            }
        }

        if bytes[i] == b'\n' {
            line_start = true;
            i += 1;
            continue;
        }
        line_start = false;

        if in_fence {
            i += 1;
            continue;
        }

        if bytes[i] == b'`' {
            let mut ticks = 0usize;
            while i + ticks < len && bytes[i + ticks] == b'`' {
                ticks += 1;
            }
            match inline_ticks {
                None => inline_ticks = Some(ticks),
                Some(n) if n == ticks => inline_ticks = None,
                _ => {}
            }
            i += ticks;
            continue;
        }

        if inline_ticks.is_some() {
            i += 1;
            continue;
        }

        let is_embed =
            bytes[i] == b'!' && i + 2 < len && bytes[i + 1] == b'[' && bytes[i + 2] == b'[';
        let is_link = !is_embed && i + 1 < len && bytes[i] == b'[' && bytes[i + 1] == b'[';

        if is_embed || is_link {
            let open_start = i;
            let content_start = if is_embed { i + 3 } else { i + 2 };
            let mut k = content_start;
            let mut found_end = None;
            while k + 1 < len {
                if bytes[k] == b'\n' {
                    break;
                }
                if bytes[k] == b']' && bytes[k + 1] == b']' {
                    found_end = Some(k);
                    break;
                }
                k += 1;
            }
            if let Some(content_end) = found_end {
                let inner = &markdown[content_start..content_end];
                if let Some(parsed) = parse_inner(open_start, content_end + 2, is_embed, inner) {
                    out.push(parsed);
                }
                i = content_end + 2;
                continue;
            }
        }

        i += 1;
    }

    out
}

fn parse_inner(start: usize, end: usize, is_embed: bool, inner: &str) -> Option<ParsedWikiLink> {
    let trimmed = inner.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (target_and_sub, alias) = match inner.split_once('|') {
        Some((left, right)) => (left.trim(), Some(right.to_string())),
        None => (inner.trim(), None),
    };
    let (target, subpath) = match target_and_sub.split_once('#') {
        Some((t, s)) => (t.trim().to_string(), Some(s.trim().to_string())),
        None => (target_and_sub.to_string(), None),
    };
    Some(ParsedWikiLink {
        start,
        end,
        is_embed,
        target,
        subpath,
        alias,
    })
}

fn strip_md_ext(s: &str) -> &str {
    s.strip_suffix(".md")
        .or_else(|| s.strip_suffix(".MD"))
        .unwrap_or(s)
}

fn basename_of(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// Resolve a wiki-link target against all active vault paths without normalizing Unicode.
/// Resolution order:
/// 1. Exact full path match (with or without `.md`).
/// 2. Relative path match from `source_path`'s folder.
/// 3. Basename match (reports `Ambiguous` whenever 2+ files match!).
pub fn resolve_wiki_target(
    source_path: &VaultPath,
    target: &str,
    vault_paths: &[VaultPath],
) -> LinkResolution {
    if target.is_empty() {
        return LinkResolution::Resolved(source_path.clone());
    }

    // 1. Exact full path match (exact or + ".md")
    let exact: Vec<VaultPath> = vault_paths
        .iter()
        .filter(|p| {
            let s = p.as_str();
            s == target || strip_md_ext(s) == target
        })
        .cloned()
        .collect();
    if exact.len() == 1 {
        return LinkResolution::Resolved(exact[0].clone());
    }
    if exact.len() > 1 {
        return LinkResolution::Ambiguous(exact);
    }

    // 2. Relative to source folder
    if let Some((dir, _)) = source_path.as_str().rsplit_once('/') {
        let rel = format!("{dir}/{target}");
        let rel_matches: Vec<VaultPath> = vault_paths
            .iter()
            .filter(|p| {
                let s = p.as_str();
                s == rel || strip_md_ext(s) == rel
            })
            .cloned()
            .collect();
        if rel_matches.len() == 1 {
            return LinkResolution::Resolved(rel_matches[0].clone());
        }
        if rel_matches.len() > 1 {
            return LinkResolution::Ambiguous(rel_matches);
        }
    }

    // 3. Basename match across vault (only when target has no '/')
    if !target.contains('/') {
        let base_matches: Vec<VaultPath> = vault_paths
            .iter()
            .filter(|p| {
                let base = basename_of(p.as_str());
                base == target || strip_md_ext(base) == target
            })
            .cloned()
            .collect();
        if base_matches.len() == 1 {
            return LinkResolution::Resolved(base_matches[0].clone());
        }
        if base_matches.len() > 1 {
            return LinkResolution::Ambiguous(base_matches);
        }
    }

    LinkResolution::Unresolved
}

/// Extract a heading section (`#Heading`) or block reference (`#^block-id`) from Markdown content.
pub fn resolve_subpath_excerpt<'a>(markdown: &'a str, subpath: &str) -> Option<&'a str> {
    if let Some(block_id) = subpath.strip_prefix('^') {
        let marker = format!("^{block_id}");
        for line in markdown.lines() {
            let trimmed = line.trim_end();
            if trimmed.ends_with(&marker) {
                return Some(trimmed);
            }
        }
        return None;
    }

    let wanted = subpath.trim();
    for line in markdown.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix('#') {
            let heading = rest.trim_start_matches('#').trim();
            if heading.eq_ignore_ascii_case(wanted) || heading == wanted {
                return Some(trimmed);
            }
        }
    }
    None
}

/// Rewrite unambiguous wiki-links/embeds in `markdown` pointing to `old_path` so they point
/// to `new_path`, preserving `#heading`, `#^block`, `|alias`, and `!` embed prefixes.
/// Ambiguous links are NOT guessed and are returned in `ambiguous_warnings`.
pub fn rewrite_links_for_rename(
    source_path: &VaultPath,
    markdown: &str,
    old_path: &VaultPath,
    new_path: &VaultPath,
    vault_paths: &[VaultPath],
) -> RewriteReport {
    let links = parse_wiki_links(markdown);
    let mut result = String::with_capacity(markdown.len());
    let mut cursor = 0usize;
    let mut rewritten_count = 0usize;
    let mut ambiguous_warnings = Vec::new();

    for link in links {
        result.push_str(&markdown[cursor..link.start]);
        match resolve_wiki_target(source_path, &link.target, vault_paths) {
            LinkResolution::Resolved(ref p) if p == old_path => {
                let replacement_target = if link.target.to_ascii_lowercase().ends_with(".md")
                    || !new_path.as_str().to_ascii_lowercase().ends_with(".md")
                {
                    new_path.as_str()
                } else {
                    strip_md_ext(new_path.as_str())
                };
                if link.is_embed {
                    result.push('!');
                }
                result.push_str("[[");
                result.push_str(replacement_target);
                if let Some(sub) = &link.subpath {
                    result.push('#');
                    result.push_str(sub);
                }
                if let Some(alias) = &link.alias {
                    result.push('|');
                    result.push_str(alias);
                }
                result.push_str("]]");
                rewritten_count += 1;
            }
            LinkResolution::Ambiguous(candidates) => {
                let cands: Vec<&str> = candidates.iter().map(VaultPath::as_str).collect();
                ambiguous_warnings.push(format!(
                    "ambiguous link '{}' in '{}' matches: {}",
                    link.target,
                    source_path.as_str(),
                    cands.join(", ")
                ));
                result.push_str(&markdown[link.start..link.end]);
            }
            _ => {
                result.push_str(&markdown[link.start..link.end]);
            }
        }
        cursor = link.end;
    }
    result.push_str(&markdown[cursor..]);

    RewriteReport {
        markdown: result,
        rewritten_count,
        ambiguous_warnings,
    }
}
