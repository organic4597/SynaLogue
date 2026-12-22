/// True common-ancestor 3-way merge with lossless conflict retention.

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MergeOutcome {
    Clean(Vec<u8>),
    Conflict {
        base: Vec<u8>,
        local: Vec<u8>,
        remote: Vec<u8>,
    },
}

pub fn merge_three_way(base: &[u8], local: &[u8], remote: &[u8], is_text: bool) -> MergeOutcome {
    if local == remote {
        return MergeOutcome::Clean(local.to_vec());
    }
    if local == base {
        return MergeOutcome::Clean(remote.to_vec());
    }
    if remote == base {
        return MergeOutcome::Clean(local.to_vec());
    }
    if !is_text {
        return MergeOutcome::Conflict {
            base: base.to_vec(),
            local: local.to_vec(),
            remote: remote.to_vec(),
        };
    }

    let (Ok(base_s), Ok(local_s), Ok(remote_s)) = (
        std::str::from_utf8(base),
        std::str::from_utf8(local),
        std::str::from_utf8(remote),
    ) else {
        return MergeOutcome::Conflict {
            base: base.to_vec(),
            local: local.to_vec(),
            remote: remote.to_vec(),
        };
    };

    let base_lines: Vec<&str> = base_s.split_inclusive('\n').collect();
    let local_lines: Vec<&str> = local_s.split_inclusive('\n').collect();
    let remote_lines: Vec<&str> = remote_s.split_inclusive('\n').collect();

    if let Some(merged) = try_non_overlapping_line_merge(&base_lines, &local_lines, &remote_lines) {
        return MergeOutcome::Clean(merged.into_bytes());
    }

    MergeOutcome::Conflict {
        base: base.to_vec(),
        local: local.to_vec(),
        remote: remote.to_vec(),
    }
}

fn diff_span(base: &[&str], side: &[&str]) -> (usize, usize, usize) {
    let min_len = base.len().min(side.len());
    let mut prefix = 0usize;
    while prefix < min_len && base[prefix] == side[prefix] {
        prefix += 1;
    }
    let mut suffix = 0usize;
    while suffix < (base.len() - prefix)
        && suffix < (side.len() - prefix)
        && base[base.len() - 1 - suffix] == side[side.len() - 1 - suffix]
    {
        suffix += 1;
    }
    (prefix, base.len() - suffix, side.len() - suffix)
}

fn try_non_overlapping_line_merge(
    base: &[&str],
    local: &[&str],
    remote: &[&str],
) -> Option<String> {
    let (l_start, l_base_end, l_side_end) = diff_span(base, local);
    let (r_start, r_base_end, r_side_end) = diff_span(base, remote);

    let (first, second) = if l_base_end < r_start {
        (
            (l_start, l_base_end, &local[l_start..l_side_end]),
            (r_start, r_base_end, &remote[r_start..r_side_end]),
        )
    } else if r_base_end < l_start {
        (
            (r_start, r_base_end, &remote[r_start..r_side_end]),
            (l_start, l_base_end, &local[l_start..l_side_end]),
        )
    } else {
        return None;
    };

    let mut out = String::new();
    for line in &base[..first.0] {
        out.push_str(line);
    }
    for line in first.2 {
        out.push_str(line);
    }
    for line in &base[first.1..second.0] {
        out.push_str(line);
    }
    for line in second.2 {
        out.push_str(line);
    }
    for line in &base[second.1..] {
        out.push_str(line);
    }
    Some(out)
}
