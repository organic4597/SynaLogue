//! Pure-Rust CouchDB revision ID parsing, deterministic winner ordering,
//! and `_revisions` history chain expansion (with ancestor stub support).

use std::cmp::Ordering;
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::platform::{Error, bad};

/// Parsed CouchDB revision identifier: `<generation>-<32 lowercase hex>`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct RevisionId {
    pub(crate) generation: u32,
    pub(crate) hash: String,
}

impl RevisionId {
    pub(crate) fn parse(raw: &str) -> Result<Self, Error> {
        let (gen_str, hash_str) = raw
            .split_once('-')
            .ok_or_else(|| bad("리비전 형식이 올바르지 않습니다."))?;
        if gen_str.is_empty()
            || gen_str.starts_with('0')
            || !gen_str.bytes().all(|b| b.is_ascii_digit())
        {
            return Err(bad("리비전 세대 번호가 올바르지 않습니다."));
        }
        let generation: u32 = gen_str
            .parse()
            .map_err(|_| bad("리비전 세대 번호가 허용 범위를 벗어났습니다."))?;
        if generation == 0 {
            return Err(bad("리비전 세대 번호는 1 이상이어야 합니다."));
        }
        if hash_str.len() != 32
            || !hash_str
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(bad("리비전 해시는 32자리 소문자 16진수여야 합니다."));
        }
        Ok(Self {
            generation,
            hash: hash_str.to_string(),
        })
    }

    pub(crate) fn as_string(&self) -> String {
        format!("{}-{}", self.generation, self.hash)
    }
}

impl fmt::Display for RevisionId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}-{}", self.generation, self.hash)
    }
}

/// A leaf candidate in a document's revision tree.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LeafCandidate {
    pub(crate) rev: String,
    pub(crate) depth: i32,
    pub(crate) deleted: bool,
}

/// CouchDB / PouchDB deterministic winner ordering across leaves:
/// 1. Non-deleted leaves beat deleted leaves (`deleted == false` wins).
/// 2. Greatest `depth` wins.
/// 3. Lexicographically greatest `rev` string wins.
///
/// When all leaves are deleted, the deleted leaf with greatest `(depth, rev)` wins.
pub(crate) fn compare_winner(a: &LeafCandidate, b: &LeafCandidate) -> Ordering {
    // Non-deleted beats deleted
    match (a.deleted, b.deleted) {
        (false, true) => return Ordering::Greater,
        (true, false) => return Ordering::Less,
        _ => {}
    }
    a.depth.cmp(&b.depth).then_with(|| a.rev.cmp(&b.rev))
}

pub(crate) fn pick_winner(leaves: &[LeafCandidate]) -> Option<&LeafCandidate> {
    leaves.iter().max_by(|a, b| compare_winner(a, b))
}

/// Compute a deterministic 32-char lowercase hex hash for a newly generated edit (`new_edits=true`).
pub(crate) fn next_revision_id(
    parent_rev: Option<&str>,
    deleted: bool,
    body: &Value,
    nonce: u64,
) -> Result<RevisionId, Error> {
    let next_gen = match parent_rev {
        None => 1u32,
        Some(p) => {
            let parsed = RevisionId::parse(p)?;
            parsed
                .generation
                .checked_add(1)
                .ok_or_else(|| bad("리비전 세대 한도를 초과했습니다."))?
        }
    };
    let mut hasher = Sha256::new();
    hasher.update(next_gen.to_be_bytes());
    hasher.update(parent_rev.unwrap_or("").as_bytes());
    hasher.update([u8::from(deleted)]);
    hasher.update(nonce.to_be_bytes());
    let serialized =
        serde_json::to_vec(body).map_err(|_| bad("문서 JSON 직렬화에 실패했습니다."))?;
    hasher.update(&serialized);
    let digest = hasher.finalize();
    let mut hash = String::with_capacity(32);
    for b in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(&mut hash, "{b:02x}");
    }
    Ok(RevisionId {
        generation: next_gen,
        hash,
    })
}

/// CouchDB `_revisions` wire structure: `{ "start": 3, "ids": ["ccc...", "bbb...", "aaa..."] }`.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct WireRevisions {
    pub(crate) start: u32,
    pub(crate) ids: Vec<String>,
}

/// Expanded chain entry ordered from oldest ancestor -> newest leaf.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ChainEntry {
    pub(crate) rev: String,
    pub(crate) parent_rev: Option<String>,
    pub(crate) depth: i32,
    pub(crate) is_leaf: bool,
}

/// Validate and expand a supplied revision + optional `_revisions` ancestry list into
/// an ordered root-to-leaf chain suitable for idempotent `new_edits=false` insertion.
pub(crate) fn expand_revisions_chain(
    leaf_rev: &str,
    revisions: Option<&WireRevisions>,
) -> Result<Vec<ChainEntry>, Error> {
    let parsed_leaf = RevisionId::parse(leaf_rev)?;
    let Some(revs) = revisions else {
        return Ok(vec![ChainEntry {
            rev: parsed_leaf.as_string(),
            parent_rev: None,
            depth: i32::try_from(parsed_leaf.generation)
                .map_err(|_| bad("리비전 깊이가 허용 범위를 초과했습니다."))?,
            is_leaf: true,
        }]);
    };

    if revs.ids.is_empty() || revs.ids.len() > 2000 {
        return Err(bad("_revisions.ids 길이가 올바르지 않습니다."));
    }
    if revs.start != parsed_leaf.generation {
        return Err(bad("_revisions.start가 _rev 세대와 일치하지 않습니다."));
    }
    if revs.ids[0] != parsed_leaf.hash {
        return Err(bad("_revisions.ids[0]가 _rev 해시와 일치하지 않습니다."));
    }
    let count = u32::try_from(revs.ids.len())
        .map_err(|_| bad("_revisions.ids 길이가 허용 범위를 초과했습니다."))?;
    if count > revs.start {
        return Err(bad("_revisions.ids 개수가 시작 세대를 초과했습니다."));
    }

    // Validate all hashes upfront and build oldest -> newest
    let mut parsed_revs: Vec<(u32, String)> = Vec::with_capacity(revs.ids.len());
    for (idx, h) in revs.ids.iter().enumerate() {
        let generation = revs.start - (idx as u32);
        let full = format!("{generation}-{h}");
        let checked = RevisionId::parse(&full)?;
        parsed_revs.push((checked.generation, checked.as_string()));
    }
    parsed_revs.reverse();

    let mut out = Vec::with_capacity(parsed_revs.len());
    let last_idx = parsed_revs.len() - 1;
    for (i, (generation, rev)) in parsed_revs.iter().enumerate() {
        let parent_rev = if i == 0 {
            None
        } else {
            Some(parsed_revs[i - 1].1.clone())
        };
        out.push(ChainEntry {
            rev: rev.clone(),
            parent_rev,
            depth: i32::try_from(*generation)
                .map_err(|_| bad("리비전 깊이가 허용 범위를 초과했습니다."))?,
            is_leaf: i == last_idx,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const H1: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const H2: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const H3: &str = "cccccccccccccccccccccccccccccccc";

    #[test]
    fn parses_and_rejects_revision_ids() {
        let ok = RevisionId::parse(&format!("12-{H1}")).expect("valid rev");
        assert_eq!(ok.generation, 12);
        assert_eq!(ok.hash, H1);

        for bad_rev in [
            "",
            "0-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "01-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "1-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "1-short",
            "abc-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaag",
        ] {
            assert!(
                RevisionId::parse(bad_rev).is_err(),
                "expected err for {bad_rev}"
            );
        }
    }

    #[test]
    fn deterministic_winner_ordering_and_deleted_leaf() {
        let live_d2_low = LeafCandidate {
            rev: format!("2-{H1}"),
            depth: 2,
            deleted: false,
        };
        let live_d2_high = LeafCandidate {
            rev: format!("2-{H2}"),
            depth: 2,
            deleted: false,
        };
        let live_d3 = LeafCandidate {
            rev: format!("3-{H1}"),
            depth: 3,
            deleted: false,
        };
        let del_d4 = LeafCandidate {
            rev: format!("4-{H3}"),
            depth: 4,
            deleted: true,
        };

        // Deeper live wins over shallower live; tie broken lexicographically
        assert_eq!(
            pick_winner(&[live_d2_low.clone(), live_d2_high.clone()]),
            Some(&live_d2_high)
        );
        assert_eq!(
            pick_winner(&[live_d2_high.clone(), live_d3.clone()]),
            Some(&live_d3)
        );
        // Non-deleted leaf beats deleted leaf in delete/edit branch conflict
        assert_eq!(
            pick_winner(&[live_d2_low.clone(), del_d4.clone()]),
            Some(&live_d2_low)
        );
        // When all leaves are deleted, deepest/lexicographically greatest deleted leaf wins
        let del_d3 = LeafCandidate {
            rev: format!("3-{H1}"),
            depth: 3,
            deleted: true,
        };
        assert_eq!(pick_winner(&[del_d3, del_d4.clone()]), Some(&del_d4));
    }

    #[test]
    fn expands_revisions_chain_and_validates_mismatches() {
        let leaf = format!("3-{H3}");
        let chain = expand_revisions_chain(
            &leaf,
            Some(&WireRevisions {
                start: 3,
                ids: vec![H3.into(), H2.into(), H1.into()],
            }),
        )
        .expect("valid chain");
        assert_eq!(chain.len(), 3);
        assert_eq!(chain[0].rev, format!("1-{H1}"));
        assert_eq!(chain[0].parent_rev, None);
        assert!(!chain[0].is_leaf);
        assert_eq!(chain[1].rev, format!("2-{H2}"));
        assert_eq!(
            chain[1].parent_rev.as_deref(),
            Some(format!("1-{H1}").as_str())
        );
        assert!(!chain[1].is_leaf);
        assert_eq!(chain[2].rev, format!("3-{H3}"));
        assert_eq!(
            chain[2].parent_rev.as_deref(),
            Some(format!("2-{H2}").as_str())
        );
        assert!(chain[2].is_leaf);

        // Partial ancestry with missing gen-1 root (ancestor hole) is valid: start=3, ids=[H3, H2]
        let hole = expand_revisions_chain(
            &leaf,
            Some(&WireRevisions {
                start: 3,
                ids: vec![H3.into(), H2.into()],
            }),
        )
        .expect("hole chain allowed");
        assert_eq!(hole.len(), 2);
        assert_eq!(hole[0].depth, 2);
        assert_eq!(hole[0].parent_rev, None);

        // Mismatched start or head hash rejected
        assert!(
            expand_revisions_chain(
                &leaf,
                Some(&WireRevisions {
                    start: 2,
                    ids: vec![H3.into()]
                })
            )
            .is_err()
        );
        assert!(
            expand_revisions_chain(
                &leaf,
                Some(&WireRevisions {
                    start: 3,
                    ids: vec![H2.into()]
                })
            )
            .is_err()
        );
    }

    #[test]
    fn generates_next_revision_id() {
        let r1 = next_revision_id(None, false, &json!({"a": 1}), 1).expect("r1");
        assert_eq!(r1.generation, 1);
        assert_eq!(r1.hash.len(), 32);
        let r2 = next_revision_id(Some(&r1.as_string()), false, &json!({"a": 2}), 2).expect("r2");
        assert_eq!(r2.generation, 2);
        assert_ne!(r1.hash, r2.hash);
    }
}
