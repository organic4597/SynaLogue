#!/usr/bin/env python3
"""Isolated Task 6 CouchDB HTTP compatibility adapter verification suite."""

import base64
import http.cookiejar
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request

WEB_BASE = os.environ["TEST_WEB_BASE_URL"].rstrip("/")
COUCH_BASE = os.environ["TEST_COUCH_BASE_URL"].rstrip("/")
SERVER_LOG = os.environ["TEST_SERVER_LOG"]


class WebClient:
    def __init__(self) -> None:
        self.cj = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.cj))

    def req(self, method: str, path: str, body=None):
        headers = {"X-SynaLogue": "1"}
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        r = urllib.request.Request(f"{WEB_BASE}{path}", data=data, headers=headers, method=method)
        try:
            with self.opener.open(r, timeout=10) as resp:
                raw = resp.read().decode("utf-8")
                return resp.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8")
            return e.code, (json.loads(raw) if raw else None)


def couch_req(method: str, path: str, body=None, auth_hdr=None, origin=None, extra_headers=None):
    headers = {}
    if auth_hdr:
        headers["Authorization"] = auth_hdr
    if origin:
        headers["Origin"] = origin
    if extra_headers:
        headers.update(extra_headers)
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    r = urllib.request.Request(f"{COUCH_BASE}{path}", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(r, timeout=10) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, dict(resp.headers), (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8")
        try:
            parsed = json.loads(raw) if raw else None
        except Exception:
            parsed = raw
        return e.code, dict(e.headers), parsed


def couch_raw(method: str, path: str, body=None, auth_hdr=None, origin=None):
    headers = {}
    if auth_hdr:
        headers["Authorization"] = auth_hdr
    if origin:
        headers["Origin"] = origin
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    r = urllib.request.Request(f"{COUCH_BASE}{path}", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(r, timeout=30) as resp:
            return resp.status, dict(resp.headers), resp.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read().decode("utf-8")


def basic_auth(user: str, password: str) -> str:
    tok = base64.b64encode(f"{user}:{password}".encode("utf-8")).decode("ascii")
    return f"Basic {tok}"


def signup_with_cred(name: str):
    c = WebClient()
    st, d = c.req(
        "POST",
        "/api/v1/signup",
        {
            "username": name,
            "display_name": f"Couch {name}",
            "email": f"{name}@example.test",
            "password": "test-pass-long-password",
            "invite": "dev-only",
        },
    )
    assert st in (200, 201), f"signup failed: {st} {d}"
    st, cred = c.req("POST", "/api/v1/me/sync-credentials", {"label": f"{name} Obsidian"})
    assert st == 200, f"cred create failed: {st} {cred}"
    return c, cred


def main():
    ca, cred_a = signup_with_cred("coucha")
    _cb, cred_b = signup_with_cred("couchb")
    db_a = cred_a["db_name"]
    db_b = cred_b["db_name"]
    tok_a = cred_a["token"]
    tok_b = cred_b["token"]
    auth_basic_a = basic_auth("obsidian", tok_a)
    auth_bearer_a = f"Bearer {tok_a}"

    # 1. Root welcome, _up, _session (unauth vs auth), non-impersonation of cluster/node admin
    st, _, w = couch_req("GET", "/")
    assert st == 200 and w["couchdb"] == "Welcome", (st, w)
    st, _, u = couch_req("GET", "/_up")
    assert st == 200 and u["status"] == "ok", (st, u)
    st, _, s_anon = couch_req("GET", "/_session")
    assert st == 200 and s_anon["userCtx"]["name"] is None, s_anon
    st, _, s_auth = couch_req("GET", "/_session", auth_hdr=auth_basic_a)
    assert st == 200 and s_auth["userCtx"]["name"] == cred_a["prefix"], s_auth
    st_cluster, _, _ = couch_req("GET", "/_membership", auth_hdr=auth_basic_a)
    assert st_cluster in (403, 404), f"must not impersonate cluster endpoint: {st_cluster}"

    # 2. Strict CORS allowlist (no wildcard *)
    st_bad_orig, _, bad_body = couch_req("GET", f"/{db_a}", auth_hdr=auth_basic_a, origin="https://evil.example")
    assert st_bad_orig == 403 and bad_body["error"] == "forbidden", (st_bad_orig, bad_body)
    st_opt, opt_hdrs, _ = couch_req("OPTIONS", f"/{db_a}", origin="app://obsidian.md")
    assert st_opt == 204, st_opt
    hdr_lower = {k.lower(): v for k, v in opt_hdrs.items()}
    assert hdr_lower.get("access-control-allow-origin") == "app://obsidian.md", opt_hdrs

    # 3. Auth & foreign DB isolation
    st_noauth, _, e_noauth = couch_req("GET", f"/{db_a}")
    assert st_noauth == 401 and e_noauth["error"] == "unauthorized", (st_noauth, e_noauth)
    st_webpw, _, _ = couch_req("GET", f"/{db_a}", auth_hdr=basic_auth("coucha", "test-pass-long-password"))
    assert st_webpw == 401, f"web password must NEVER authenticate CouchDB adapter: {st_webpw}"
    st_foreign, _, e_foreign = couch_req("GET", f"/{db_b}", auth_hdr=auth_basic_a)
    assert st_foreign == 403 and e_foreign["error"] == "forbidden", (st_foreign, e_foreign)

    # 4. DB HEAD/GET/PUT + _ensure_full_commit + _compact
    st, _, _ = couch_req("HEAD", f"/{db_a}", auth_hdr=auth_basic_a)
    assert st == 200
    st, _, info = couch_req("GET", f"/{db_a}", auth_hdr=auth_bearer_a)
    assert st == 200 and info["db_name"] == db_a and info["doc_count"] == 0, info
    # PouchDB (used by LiveSync) appends a trailing slash for db.info().
    st_slash, _, info_slash = couch_req("GET", f"/{db_a}/", auth_hdr=auth_bearer_a)
    assert st_slash == 200 and info_slash == info, info_slash
    st_head_slash, _, _ = couch_req("HEAD", f"/{db_a}/", auth_hdr=auth_bearer_a)
    assert st_head_slash == 200, st_head_slash
    st_put_db, _, e_exists = couch_req("PUT", f"/{db_a}", auth_hdr=auth_basic_a)
    assert st_put_db == 412 and e_exists["error"] == "file_exists", (st_put_db, e_exists)
    st, _, fc = couch_req("POST", f"/{db_a}/_ensure_full_commit", {}, auth_hdr=auth_basic_a)
    assert st == 201 and fc["ok"] is True
    st, _, cmp_res = couch_req("POST", f"/{db_a}/_compact", {}, auth_hdr=auth_basic_a)
    assert st == 202 and cmp_res["ok"] is True

    # 5. PUT/GET/DELETE doc (including path with slashes like Obsidian LiveSync doc IDs)
    doc_path = "notes/2026/meeting.md"
    st, _, p1 = couch_req("PUT", f"/{db_a}/{doc_path}", {"type": "plain", "data": "# Hello"}, auth_hdr=auth_basic_a)
    assert st == 201 and p1["ok"] is True and p1["rev"].startswith("1-"), (st, p1)
    st, hdrs, g1 = couch_req("GET", f"/{db_a}/{doc_path}?revs=true", auth_hdr=auth_basic_a)
    assert st == 200 and g1["_id"] == doc_path and g1["_rev"] == p1["rev"], g1
    assert g1["_revisions"]["start"] == 1 and len(g1["_revisions"]["ids"]) == 1
    assert any(k.lower() == "etag" for k in hdrs)

    # Conflict on stale rev
    st_conf, _, e_conf = couch_req("PUT", f"/{db_a}/{doc_path}", {"data": "stale"}, auth_hdr=auth_basic_a)
    assert st_conf == 409 and e_conf["error"] == "conflict", (st_conf, e_conf)

    # 6. _bulk_docs (new_edits=true with per-item ok + conflict)
    st, _, b_res = couch_req(
        "POST",
        f"/{db_a}/_bulk_docs",
        {
            "new_edits": True,
            "docs": [
                {"_id": "h:chunk1", "type": "leaf", "data": "chunk-body-1"},
                {"_id": doc_path, "data": "conflict-no-rev"},
            ],
        },
        auth_hdr=auth_basic_a,
    )
    assert st == 201 and len(b_res) == 2
    assert b_res[0]["ok"] is True and b_res[0]["id"] == "h:chunk1"
    assert b_res[1]["error"] == "conflict" and b_res[1]["id"] == doc_path

    # 7. _revs_diff + _bulk_docs (new_edits=false branching replication) + open_revs=all + _bulk_get
    h1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    h2a = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbba"
    h2b = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    st, _, diff = couch_req(
        "POST",
        f"/{db_a}/_revs_diff",
        {"conflict.md": [f"2-{h2a}", f"2-{h2b}"]},
        auth_hdr=auth_basic_a,
    )
    assert st == 200 and set(diff["conflict.md"]["missing"]) == {f"2-{h2a}", f"2-{h2b}"}, diff

    st, _, rep_res = couch_req(
        "POST",
        f"/{db_a}/_bulk_docs",
        {
            "new_edits": False,
            "docs": [
                {
                    "_id": "conflict.md",
                    "_rev": f"2-{h2a}",
                    "_revisions": {"start": 2, "ids": [h2a, h1]},
                    "data": "side A",
                },
                {
                    "_id": "conflict.md",
                    "_rev": f"2-{h2b}",
                    "_revisions": {"start": 2, "ids": [h2b, h1]},
                    "data": "side B",
                },
            ],
        },
        auth_hdr=auth_basic_a,
    )
    assert st == 201 and rep_res == [], (st, rep_res)

    st, _, open_all = couch_req("GET", f"/{db_a}/conflict.md?open_revs=all&revs=true", auth_hdr=auth_basic_a)
    assert st == 200 and len(open_all) == 2
    revs_seen = {item["ok"]["_rev"] for item in open_all}
    assert revs_seen == {f"2-{h2a}", f"2-{h2b}"}, open_all

    st, _, bget = couch_req(
        "POST",
        f"/{db_a}/_bulk_get?revs=true",
        {
            "docs": [
                {"id": "conflict.md", "rev": f"2-{h2a}"},
                {"id": "nonexistent.md", "rev": f"1-{h1}"},
            ]
        },
        auth_hdr=auth_basic_a,
    )
    assert st == 200 and len(bget["results"]) == 2
    assert bget["results"][0]["docs"][0]["ok"]["data"] == "side A"
    assert bget["results"][0]["docs"][0]["ok"]["_revisions"]["start"] == 2
    assert bget["results"][0]["docs"][0]["ok"]["_revisions"]["ids"][0] == h2a
    assert bget["results"][1]["docs"][0]["error"]["error"] == "not_found"

    # 8. _local/* checkpoint durable CRUD & strict exclusion from _all_docs and _changes
    st, _, lp = couch_req(
        "PUT",
        f"/{db_a}/_local/pouch-rep-1",
        {"session_id": "s1", "last_seq": 3},
        auth_hdr=auth_basic_a,
    )
    assert st == 201 and lp["ok"] is True and lp["rev"] == "0-1", (st, lp)
    st, _, lg = couch_req("GET", f"/{db_a}/_local/pouch-rep-1", auth_hdr=auth_basic_a)
    assert st == 200 and lg["last_seq"] == 3 and lg["_id"] == "_local/pouch-rep-1", lg

    st, _, all_d = couch_req("GET", f"/{db_a}/_all_docs?include_docs=true", auth_hdr=auth_basic_a)
    assert st == 200
    all_ids = [r["id"] for r in all_d["rows"]]
    assert all(not i.startswith("_local/") for i in all_ids)
    assert set(all_ids) == {doc_path, "h:chunk1", "conflict.md"}, all_ids

    st, _, ch = couch_req("GET", f"/{db_a}/_changes?since=0&style=all_docs&include_docs=true", auth_hdr=auth_basic_a)
    assert st == 200
    assert all(not r["id"].startswith("_local/") for r in ch["results"])
    conf_row = next(r for r in ch["results"] if r["id"] == "conflict.md")
    assert len(conf_row["changes"]) == 2, conf_row
    st, _, ch_restart = couch_req("GET", f"/{db_a}/_changes?since={ch['last_seq']}", auth_hdr=auth_basic_a)
    assert st == 200 and ch_restart["results"] == []

    # LiveSync Fast Fetch reads a continuous NDJSON feed and requires revision ancestry.
    st_raw, _, raw_feed = couch_raw(
        "GET",
        f"/{db_a}/_changes?feed=continuous&include_docs=true&style=all_docs&revs=true&since=0&limit=2&heartbeat=1000",
        auth_hdr=auth_basic_a,
    )
    assert st_raw == 200, st_raw
    feed_lines = [json.loads(line) for line in raw_feed.splitlines() if line.strip()]
    assert len(feed_lines) == 3, feed_lines
    assert "last_seq" in feed_lines[-1] and "results" not in feed_lines[-1], feed_lines[-1]
    feed_rows = feed_lines[:-1]
    assert all("doc" in row and "_revisions" in row["doc"] for row in feed_rows), feed_rows
    assert all(
        row["doc"]["_revisions"]["ids"][0] == row["doc"]["_rev"].split("-", 1)[1]
        for row in feed_rows
    ), feed_rows

    # Normal changes responses keep their existing shape even if revs=true.
    st_normal, _, normal = couch_req(
        "GET",
        f"/{db_a}/_changes?since=0&include_docs=true&revs=true",
        auth_hdr=auth_basic_a,
    )
    assert st_normal == 200
    assert all("_revisions" not in row["doc"] for row in normal["results"]), normal

    # Selector-filtered changes and longpoll behavior used by PouchDB live sync.
    st_sel, _, sel = couch_req(
        "POST",
        f"/{db_a}/_changes?since=0&filter=_selector",
        {"selector": {"type": {"$ne": "leaf"}}},
        auth_hdr=auth_basic_a,
    )
    assert st_sel == 200
    assert all(row["id"] != "h:chunk1" for row in sel["results"]), sel

    st_lp, _, lp = couch_req(
        "POST",
        f"/{db_a}/_changes?since=0&feed=longpoll&heartbeat=1000",
        {"selector": {"type": {"$ne": "leaf"}}},
        auth_hdr=auth_basic_a,
    )
    assert st_lp == 200 and len(lp["results"]) > 0, lp

    started = time.monotonic()
    st_lp_empty, _, lp_empty = couch_req(
        "POST",
        f"/{db_a}/_changes?since={ch['last_seq']}&feed=longpoll&heartbeat=200",
        {"selector": {"type": {"$ne": "leaf"}}},
        auth_hdr=auth_basic_a,
    )
    elapsed = time.monotonic() - started
    assert st_lp_empty == 200 and lp_empty["results"] == [], lp_empty
    assert elapsed < 5, elapsed

    # JSONB cannot store U+0000; exact payloads must still round-trip through
    # both normal writes and replicated writes.
    st, _, nul_put = couch_req(
        "PUT",
        f"/{db_a}/nul-doc",
        {"type": "leaf", "data": "a\u0000b"},
        auth_hdr=auth_basic_a,
    )
    assert st == 201 and nul_put["ok"] is True, (st, nul_put)
    st, _, nul_get = couch_req("GET", f"/{db_a}/nul-doc", auth_hdr=auth_basic_a)
    assert st == 200 and nul_get["data"] == "a\u0000b", nul_get

    nul_rep_rev = f"1-{'d' * 32}"
    st, _, nul_bulk = couch_req(
        "POST",
        f"/{db_a}/_bulk_docs",
        {
            "new_edits": False,
            "docs": [
                {
                    "_id": "nul-replicated",
                    "_rev": nul_rep_rev,
                    "_revisions": {"start": 1, "ids": ["d" * 32]},
                    "type": "leaf",
                    "data": "x\u0000y",
                }
            ],
        },
        auth_hdr=auth_basic_a,
    )
    assert st == 201 and nul_bulk == [], (st, nul_bulk)
    st, _, nul_rep = couch_req(
        "GET",
        f"/{db_a}/nul-replicated?rev={urllib.parse.quote(nul_rep_rev)}",
        auth_hdr=auth_basic_a,
    )
    assert st == 200 and nul_rep["data"] == "x\u0000y", nul_rep

    st, _, nul_open = couch_req(
        "GET",
        f"/{db_a}/nul-replicated?open_revs=all",
        auth_hdr=auth_basic_a,
    )
    assert st == 200 and len(nul_open) == 1, nul_open
    assert nul_open[0]["ok"]["data"] == "x\u0000y", nul_open

    st, _, nul_all = couch_req(
        "POST",
        f"/{db_a}/_all_docs?include_docs=true",
        {"keys": ["nul-doc", "nul-replicated"]},
        auth_hdr=auth_basic_a,
    )
    assert st == 200, (st, nul_all)
    nul_rows = {row["id"]: row for row in nul_all["rows"]}
    assert nul_rows["nul-doc"]["doc"]["data"] == "a\u0000b", nul_rows
    assert nul_rows["nul-replicated"]["doc"]["data"] == "x\u0000y", nul_rows

    st, _, nul_changes = couch_req(
        "GET",
        f"/{db_a}/_changes?since={ch['last_seq']}&include_docs=true",
        auth_hdr=auth_basic_a,
    )
    assert st == 200, (st, nul_changes)
    nul_change_rows = {row["id"]: row for row in nul_changes["results"]}
    assert nul_change_rows["nul-doc"]["doc"]["data"] == "a\u0000b", nul_change_rows
    assert nul_change_rows["nul-replicated"]["doc"]["data"] == "x\u0000y", nul_change_rows

    # 9. DELETE doc creates tombstone -> GET without rev returns 404 deleted
    st, _, del_res = couch_req("DELETE", f"/{db_a}/{doc_path}?rev={urllib.parse.quote(p1['rev'])}", auth_hdr=auth_basic_a)
    assert st == 200 and del_res["ok"] is True
    st_gone, _, gone_body = couch_req("GET", f"/{db_a}/{doc_path}", auth_hdr=auth_basic_a)
    assert st_gone == 404 and gone_body["reason"] == "deleted", (st_gone, gone_body)

    # 9b. An agent filing a note into an allowed folder of a synced vault publishes it there.
    st, server = ca.req("POST", "/api/v1/servers", {"name": "couch agents"})
    assert st == 200, (st, server)
    st, made = ca.req("POST", f"/api/v1/servers/{server['id']}/agents",
                      {"name": "filer", "slug": "filer", "scopes": ["notes:write"]})
    assert st == 200, (st, made)
    st, _ = ca.req("PATCH", f"/api/v1/servers/{server['id']}/agents/{made['agent']['id']}",
                   {"allowed_folders": ["reports"]})
    assert st == 200, st
    st, tokens = ca.req("POST", "/api/v1/agent-sessions/exchange", {"enrollment_code": made["enrollment_code"]})
    assert st == 200, (st, tokens)
    rpc = urllib.request.Request(
        f"{WEB_BASE}/mcp",
        data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
            "name": "create_note",
            "arguments": {"title": "weekly", "body": "# done", "folder": "reports/2026"}}}).encode(),
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {tokens['access_token']}"},
    )
    with urllib.request.urlopen(rpc, timeout=10) as resp:
        result = json.loads(resp.read())["result"]
    assert not result.get("isError"), result
    st, _, docs = couch_req("GET", f"/{db_a}/_all_docs?include_docs=true", auth_hdr=auth_basic_a)
    paths = [r["doc"].get("path") for r in docs["rows"] if r.get("doc")]
    assert "reports/2026/weekly.md" in paths, paths

    # 10. Revoke credential via web API -> CouchDB listener denies immediately (401)
    st_rev, _ = ca.req("DELETE", f"/api/v1/me/sync-credentials/{cred_a['id']}")
    assert st_rev == 200
    st_after_rev, _, _ = couch_req("GET", f"/{db_a}", auth_hdr=auth_basic_a)
    assert st_after_rev == 401, f"revoked token still worked on CouchDB adapter: {st_after_rev}"

    # 11. Zero credential leakage in server log
    with open(SERVER_LOG, "r", encoding="utf-8", errors="ignore") as f:
        log_text = f.read()
    assert tok_a not in log_text and tok_b not in log_text, "CRITICAL: sync token leaked in server log!"


if __name__ == "__main__":
    main()
