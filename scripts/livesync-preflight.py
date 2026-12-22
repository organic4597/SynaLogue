#!/usr/bin/env python3
"""
SynaLogue LiveSync Read-Only Inventory & Resumable Verified Migration Tool (Task 8).

Safety guarantees:
- NEVER modifies the source CouchDB database (read-only GET/POST _all_docs/_changes only).
- NEVER prints credentials, tokens, or Authorization headers to stdout, stderr, or reports.
- NEVER truncates bodies, strips YAML, auto-converts legacy inline notes, or resurrects
  soft-deleted (`deleted: true`) or CouchDB `_deleted: true` tombstones.
- Explicitly classifies and reports encrypted, legacy inline (`type=notes`), system/config,
  missing-chunk, oversize (>16 MiB .md / >100 MiB other), and unsupported records.
- Resumable import mode uses SQLite checkpoints + `_bulk_docs` (`new_edits=false`) preserving
  source revisions and verifies SHA-256 byte equality for every imported document.
"""

from __future__ import annotations
import argparse
import base64
import hashlib
import json
import os
import sqlite3
import sys
import urllib.error
import urllib.parse
import urllib.request
import zlib
from collections import Counter

MAX_MD_BYTES = 16 * 1024 * 1024
MAX_OTHER_BYTES = 100 * 1024 * 1024

SYSTEM_PREFIXES = ("_design/", "_local/", "h:++", "ps:", "ix:", "cc:", "s:", "vf:", "i:")
SYSTEM_EXACT = {"obsydian_livesync_version", "_milestone"}
ENCRYPTED_PREFIXES = ("h:%", "/%", "f:%", "h:=%")


def build_auth_header(user_env: str | None, pass_env: str | None, token_env: str | None) -> dict[str, str]:
    if token_env:
        tok = os.environ.get(token_env, "").strip()
        if not tok:
            raise SystemExit(f"ERROR: environment variable {token_env} is empty or unset")
        return {"Authorization": f"Bearer {tok}"}
    if user_env or pass_env:
        u = os.environ.get(user_env or "", "")
        p = os.environ.get(pass_env or "", "")
        if not u or not p:
            raise SystemExit("ERROR: source/target basic auth environment variables must be set")
        raw = base64.b64encode(f"{u}:{p}".encode("utf-8")).decode("ascii")
        return {"Authorization": f"Basic {raw}"}
    return {}


def http_json(method: str, url: str, auth_hdrs: dict[str, str], payload: object | None = None):
    headers = dict(auth_hdrs)
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        return e.code, raw


def decompress_chunk(raw_data: str, max_bytes: int) -> str:
    if not raw_data.startswith("~"):
        if len(raw_data.encode("utf-8")) > max_bytes:
            raise ValueError("decompression_limit_exceeded")
        return raw_data
    comp = base64.b64decode(raw_data[1:])
    for wbits in (15 + 32, 15, -15):
        try:
            d = zlib.decompressobj(wbits)
            out = d.decompress(comp, max_bytes + 1)
            if len(out) > max_bytes or not d.eof:
                raise ValueError("decompression_limit_exceeded")
            return out.decode("utf-8")
        except zlib.error:
            continue
    raise ValueError("invalid_compressed_chunk")


def classify_doc(doc: dict) -> tuple[str, str]:
    doc_id = str(doc.get("_id", ""))
    if doc.get("_deleted") is True:
        return "deleted_tombstone", "couch_deleted"
    if doc_id in SYSTEM_EXACT or any(doc_id.startswith(p) for p in SYSTEM_PREFIXES):
        return "system_metadata", doc_id
    data_str = doc.get("data") if isinstance(doc.get("data"), str) else ""
    path_str = doc.get("path") if isinstance(doc.get("path"), str) else ""
    if (
        any(doc_id.startswith(p) for p in ENCRYPTED_PREFIXES)
        or doc.get("e_") is True
        or data_str.startswith("%=")
        or data_str.startswith("%~")
        or path_str.startswith("/%")
    ):
        return "encrypted", "encrypted_payload_or_id"
    if doc.get("deleted") is True:
        return "deleted_tombstone", "livesync_soft_deleted"
    dtype = str(doc.get("type", ""))
    if dtype == "leaf":
        return "leaf", ""
    if dtype == "notes" or (dtype in ("plain", "newnote") and "children" not in doc and "data" in doc):
        return "legacy_inline", "legacy_inline_type_notes"
    if dtype == "plain":
        return "plain", ""
    if dtype == "newnote":
        return "newnote", ""
    return "unsupported", f"unknown_type:{dtype}"


def logical_path(doc: dict) -> str:
    p = doc.get("path")
    if isinstance(p, str) and p:
        return p
    doc_id = str(doc.get("_id", ""))
    return "_" + doc_id[2:] if doc_id.startswith("/_") else doc_id


def fetch_source_snapshot(source_url: str, db: str, auth_hdrs: dict[str, str]):
    base = f"{source_url.rstrip('/')}/{urllib.parse.quote(db, safe='')}"
    st, ch = http_json("GET", f"{base}/_changes?since=0&include_docs=true", auth_hdrs)
    if st != 200 or not isinstance(ch, dict):
        raise SystemExit(f"ERROR: failed reading source _changes (status={st})")
    last_seq = str(ch.get("last_seq", "0"))
    docs = {}
    for row in ch.get("results", []):
        doc = row.get("doc")
        if isinstance(doc, dict) and "_id" in doc:
            docs[doc["_id"]] = doc
    return last_seq, docs


def reassemble_bytes(entry: dict, docs_by_id: dict[str, dict]) -> tuple[bytes | None, str | None]:
    path = logical_path(entry)
    limit = MAX_MD_BYTES if path.lower().endswith(".md") else MAX_OTHER_BYTES
    enc_limit = limit if entry.get("type") == "plain" else ((limit // 3) + 2) * 4
    eden = entry.get("eden") if isinstance(entry.get("eden"), dict) else {}
    children = entry.get("children") if isinstance(entry.get("children"), list) else []

    missing = []
    parts = []
    total_enc = 0
    for cid in children:
        if any(str(cid).startswith(p) for p in ENCRYPTED_PREFIXES):
            return None, f"encrypted_child:{cid}"
        if cid in eden and isinstance(eden[cid], dict) and isinstance(eden[cid].get("data"), str):
            raw_data = eden[cid]["data"]
        elif cid in docs_by_id:
            leaf = docs_by_id[cid]
            kind, reason = classify_doc(leaf)
            if kind == "encrypted":
                return None, f"encrypted_leaf:{cid}:{reason}"
            if kind != "leaf":
                return None, f"non_leaf_child:{cid}:{kind}"
            raw_data = str(leaf.get("data", ""))
        else:
            missing.append(str(cid))
            continue
        try:
            piece = decompress_chunk(raw_data, max(0, enc_limit - total_enc))
        except ValueError as e:
            return None, f"chunk_error:{cid}:{e}"
        total_enc += len(piece.encode("utf-8"))
        parts.append(piece)

    if missing:
        return None, f"missing_chunks:{len(missing)}"

    joined = "".join(parts)
    if entry.get("type") == "plain":
        raw_bytes = joined.encode("utf-8")
    else:
        try:
            raw_bytes = base64.b64decode("".join(joined.split()))
        except Exception as e:
            return None, f"invalid_base64:{e}"

    if len(raw_bytes) > limit:
        return None, f"oversize:{len(raw_bytes)}>{limit}"
    return raw_bytes, None


def run_inventory(args):
    auth = build_auth_header(args.source_user_env, args.source_pass_env, args.source_token_env)
    last_seq, docs = fetch_source_snapshot(args.source_url, args.source_db, auth)

    counts = Counter()
    issues = []
    active_entries = []
    total_logical_bytes = 0

    for doc_id, doc in sorted(docs.items()):
        kind, reason = classify_doc(doc)
        counts[kind] += 1
        if kind in ("encrypted", "legacy_inline", "unsupported"):
            issues.append({"doc_id": doc_id, "kind": kind, "reason": reason, "rev": doc.get("_rev")})
        elif kind in ("plain", "newnote"):
            raw, err = reassemble_bytes(doc, docs)
            if err:
                counts["active_with_error"] += 1
                issues.append({"doc_id": doc_id, "path": logical_path(doc), "kind": kind, "reason": err, "rev": doc.get("_rev")})
            else:
                assert raw is not None
                total_logical_bytes += len(raw)
                active_entries.append({
                    "doc_id": doc_id,
                    "path": logical_path(doc),
                    "type": kind,
                    "rev": doc.get("_rev"),
                    "bytes": len(raw),
                    "sha256": hashlib.sha256(raw).hexdigest(),
                })

    report = {
        "mode": "inventory",
        "source_db": args.source_db,
        "source_last_seq": last_seq,
        "total_docs": len(docs),
        "counts": dict(counts),
        "verified_active_entries": len(active_entries),
        "verified_logical_bytes": total_logical_bytes,
        "issues": issues,
    }
    if args.report:
        with open(args.report, "w", encoding="utf-8") as f:
            json.dump(report, f, ensure_ascii=False, indent=2)
    print(json.dumps(report, ensure_ascii=False, indent=2))


def init_checkpoint_db(path: str) -> sqlite3.Connection:
    conn = sqlite3.connect(path)
    conn.execute(
        """CREATE TABLE IF NOT EXISTS import_progress (
               doc_id TEXT PRIMARY KEY,
               rev TEXT NOT NULL,
               sha256 TEXT NOT NULL,
               byte_len INTEGER NOT NULL,
               status TEXT NOT NULL
           )"""
    )
    conn.execute(
        """CREATE TABLE IF NOT EXISTS import_meta (
               key TEXT PRIMARY KEY,
               value TEXT NOT NULL
           )"""
    )
    conn.commit()
    return conn


def run_import(args):
    src_auth = build_auth_header(args.source_user_env, args.source_pass_env, args.source_token_env)
    dst_auth = build_auth_header(args.target_user_env, args.target_pass_env, args.target_token_env)
    last_seq, docs = fetch_source_snapshot(args.source_url, args.source_db, src_auth)

    conn = init_checkpoint_db(args.checkpoint_db)
    already_done = {
        row[0]: row[1]
        for row in conn.execute("SELECT doc_id, rev FROM import_progress WHERE status = 'verified'")
    }

    dst_base = f"{args.target_url.rstrip('/')}/{urllib.parse.quote(args.target_db, safe='')}"
    imported = 0
    skipped_resumed = 0
    skipped_issues = []

    for doc_id, doc in sorted(docs.items()):
        kind, reason = classify_doc(doc)
        if kind in ("leaf", "system_metadata"):
            continue
        if kind == "deleted_tombstone":
            # Never resurrect soft-deleted or CouchDB deleted records.
            continue
        if kind in ("encrypted", "legacy_inline", "unsupported"):
            skipped_issues.append({"doc_id": doc_id, "kind": kind, "reason": reason})
            continue

        rev = str(doc.get("_rev", ""))
        if already_done.get(doc_id) == rev and rev:
            skipped_resumed += 1
            continue

        raw, err = reassemble_bytes(doc, docs)
        if err or raw is None:
            skipped_issues.append({"doc_id": doc_id, "path": logical_path(doc), "kind": kind, "reason": err})
            continue

        sha = hashlib.sha256(raw).hexdigest()
        batch = []
        for cid in doc.get("children", []):
            if cid in docs:
                leaf = dict(docs[cid])
                leaf.pop("_rev", None)
                batch.append(leaf)
        parent = dict(doc)
        # Preserve original revision via new_edits=false if source rev is present
        use_new_edits = True
        if rev and "-" in rev:
            gen_s, hash_s = rev.split("-", 1)
            if gen_s.isdigit() and len(hash_s) == 32:
                parent["_revisions"] = {"start": int(gen_s), "ids": [hash_s]}
                use_new_edits = False
                for leaf in batch:
                    lrev = docs[leaf["_id"]].get("_rev", "")
                    if lrev and "-" in lrev:
                        lg, lh = lrev.split("-", 1)
                        if lg.isdigit() and len(lh) == 32:
                            leaf["_rev"] = lrev
                            leaf["_revisions"] = {"start": int(lg), "ids": [lh]}
        if use_new_edits:
            parent.pop("_rev", None)
        batch.append(parent)

        st, resp = http_json(
            "POST",
            f"{dst_base}/_bulk_docs",
            dst_auth,
            {"docs": batch, "new_edits": use_new_edits},
        )
        if st not in (200, 201):
            raise SystemExit(f"ERROR: target _bulk_docs failed for {doc_id} (status={st})")

        # Read back from target and verify byte-exact SHA-256!
        st_get, target_doc = http_json(
            "GET", f"{dst_base}/{urllib.parse.quote(doc_id, safe='')}", dst_auth
        )
        if st_get != 200 or not isinstance(target_doc, dict):
            raise SystemExit(f"ERROR: verification readback failed for {doc_id} (status={st_get})")
        # Fetch target chunks to verify end-to-end target reassembly
        t_children = [c for c in target_doc.get("children", []) if c not in (target_doc.get("eden") or {})]
        t_chunks = {}
        if t_children:
            st_c, ch_resp = http_json(
                "POST", f"{dst_base}/_all_docs?include_docs=true", dst_auth, {"keys": t_children}
            )
            assert st_c == 200
            for r in ch_resp.get("rows", []):
                if isinstance(r.get("doc"), dict):
                    t_chunks[r["id"]] = r["doc"]
        t_raw, t_err = reassemble_bytes(target_doc, t_chunks)
        if t_err or t_raw is None or hashlib.sha256(t_raw).hexdigest() != sha or len(t_raw) != len(raw):
            raise SystemExit(f"ERROR: SHA-256 verification mismatch after import for {doc_id}: {t_err}")

        conn.execute(
            "INSERT OR REPLACE INTO import_progress (doc_id, rev, sha256, byte_len, status) VALUES (?, ?, ?, ?, 'verified')",
            (doc_id, rev or str(target_doc.get("_rev", "")), sha, len(raw)),
        )
        conn.commit()
        imported += 1

    conn.execute("INSERT OR REPLACE INTO import_meta (key, value) VALUES ('source_last_seq', ?)", (last_seq,))
    conn.commit()
    conn.close()

    summary = {
        "mode": "import",
        "source_db": args.source_db,
        "target_db": args.target_db,
        "source_last_seq": last_seq,
        "imported_verified": imported,
        "resumed_skipped": skipped_resumed,
        "explicitly_reported_issues": skipped_issues,
    }
    if args.report:
        with open(args.report, "w", encoding="utf-8") as f:
            json.dump(summary, f, ensure_ascii=False, indent=2)
    print(json.dumps(summary, ensure_ascii=False, indent=2))


def main():
    p = argparse.ArgumentParser(description="LiveSync read-only inventory & resumable verified importer")
    p.add_argument("--mode", choices=["inventory", "import"], required=True)
    p.add_argument("--source-url", required=True)
    p.add_argument("--source-db", required=True)
    p.add_argument("--source-user-env")
    p.add_argument("--source-pass-env")
    p.add_argument("--source-token-env")
    p.add_argument("--target-url")
    p.add_argument("--target-db")
    p.add_argument("--target-user-env")
    p.add_argument("--target-pass-env")
    p.add_argument("--target-token-env")
    p.add_argument("--checkpoint-db")
    p.add_argument("--report")
    args = p.parse_args()

    if args.mode == "inventory":
        run_inventory(args)
    else:
        if not args.target_url or not args.target_db or not args.checkpoint_db:
            raise SystemExit("ERROR: import mode requires --target-url, --target-db, and --checkpoint-db")
        run_import(args)


if __name__ == "__main__":
    main()
