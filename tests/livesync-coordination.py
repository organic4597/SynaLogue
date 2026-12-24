#!/usr/bin/env python3
import base64
import hashlib
import http.cookiejar
import json
import os
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

APP_BASE = sys.argv[1].rstrip("/")
COUCH_BASE = sys.argv[2].rstrip("/")
PG_CONTAINER = sys.argv[3]

cj = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))


def web_req(method, path, body=None, headers=None):
    hdrs = {"X-SynaLogue": "1"}
    if headers:
        hdrs.update(headers)
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        hdrs["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{APP_BASE}{path}", data=data, headers=hdrs, method=method)
    try:
        with opener.open(req) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8")
        return e.code, (json.loads(raw) if raw else None)


def couch_req(method, path, token, body=None):
    hdrs = {"Authorization": f"Bearer {token}"}
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        hdrs["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{COUCH_BASE}{path}", data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8")
        return e.code, (json.loads(raw) if raw else None)


def chunk_doc(text):
    h = hashlib.sha256(text.encode("utf-8")).hexdigest()[:32]
    return {"_id": f"h:{h}", "type": "leaf", "data": text}


def psql_query(sql):
    out = subprocess.check_output(
        ["docker", "exec", PG_CONTAINER, "psql", "-U", "postgres", "-d", "postgres", "-Atc", sql],
        text=True,
    )
    return out.strip()


# 1. Sign up user & create scoped sync credential (provisions app.couch_databases)
st, user = web_req(
    "POST",
    "/api/v1/signup",
    {
        "username": "lscoord1",
        "display_name": "코디네이션테스터",
        "email": "lscoord1@example.test",
        "password": "coord-password-1234",
        "invite": "dev-only",
    },
)
assert st in (200, 201), (st, user)

st, cred = web_req("POST", "/api/v1/me/sync-credentials", {"label": "obsidian-test"})
assert st in (200, 201), (st, cred)
token = cred["token"]
db_name = cred["db_name"]

# 2. Native create + edit lease + autosave during active lease MUST publish immediately to CouchDB _changes
st, note = web_req(
    "POST",
    "/api/v1/notes",
    {"title": "협업문서", "body": "line1\nline2\nline3\nline4\n"},
)
assert st in (200, 201), (st, note)
note_id = note["id"]

st, lease = web_req("POST", f"/api/v1/notes/{note_id}/edit-leases", {})
assert st in (200, 201), (st, lease)
lease_hdr = f"{lease['id']}:{lease['fencing']}"

st, updated = web_req(
    "PUT",
    f"/api/v1/notes/{note_id}",
    {"title": "협업문서", "body": "line1-web\nline2\nline3\nline4\n"},
    {
        "If-Match": "1",
        "X-Edit-Lease": lease_hdr,
        "Idempotency-Key": "coord-autosave-1",
    },
)
assert st == 200 and updated["version"] == 2, (st, updated)

# Verify CouchDB _changes ALREADY contains the autosaved document while lease is still active!
st, changes = couch_req("GET", f"/{db_name}/_changes?since=0&include_docs=true", token)
assert st == 200, (st, changes)
parent_docs = [r["doc"] for r in changes["results"] if r["id"] == "협업문서.md"]
assert len(parent_docs) == 1, changes
parent_rev = parent_docs[0]["_rev"]
assert parent_docs[0]["type"] == "plain"
# Reassemble its chunks from CouchDB to prove the autosaved body was published immediately
chunk_ids = parent_docs[0]["children"]
assert len(chunk_ids) >= 1
st, all_chunks = couch_req(
    "POST", f"/{db_name}/_all_docs?include_docs=true", token, {"keys": chunk_ids}
)
assert st == 200
published_text = "".join(r["doc"]["data"] for r in all_chunks["rows"])
assert published_text == "line1-web\nline2\nline3\nline4\n", repr(published_text)

# 3. Incoming remote LiveSync edit arrives WHILE web still holds the edit lease!
#    Simulate web having unsaved or newer local edits vs remote non-overlapping edit on line4:
#    First web edits line1 again (v3), while remote edits line4 off base!
#    Let's test: base is "line1-web\nline2\nline3\nline4\n".
#    Web edits line1 -> "line1-web-v3\nline2\nline3\nline4\n" (v3, still holding lease!).
#    Wait: publishing v3 updates base_body to v3. So first push remote edit off v2 while lease is held!
remote_body = "line1-web\nline2\nline3\nline4-remote\n"
rc = chunk_doc(remote_body)
st, bulk = couch_req(
    "POST",
    f"/{db_name}/_bulk_docs",
    token,
    {
        "docs": [
            rc,
            {
                "_id": "협업문서.md",
                "_rev": parent_rev,
                "type": "plain",
                "path": "협업문서.md",
                "children": [rc["_id"]],
                "size": len(remote_body.encode("utf-8")),
            },
        ]
    },
)
assert st == 201, (st, bulk)
remote_rev = [x["rev"] for x in bulk if x["id"] == "협업문서.md"][0]

# Native note MUST NOT be overwritten while active edit lease is held!
st, during_lease = web_req("GET", f"/api/v1/notes/{note_id}")
assert st == 200
assert during_lease["body"] == "line1-web\nline2\nline3\nline4\n", during_lease
assert during_lease["version"] == 2

q_status = psql_query(
    f"SELECT status FROM app.couch_projection_queue WHERE doc_id = '협업문서.md' AND remote_rev = '{remote_rev}'"
)
assert q_status == "deferred_lease", repr(q_status)

# 4. Missing-chunk doc defers cleanly without blocking unrelated file!
missing_parent = {
    "_id": "missing_doc.md",
    "type": "plain",
    "path": "missing_doc.md",
    "children": ["h:deadbeefdeadbeefdeadbeefdeadbeef"],
    "size": 10,
}
unrelated_chunk = chunk_doc("정상 독립 문서 내용")
unrelated_parent = {
    "_id": "unrelated.md",
    "type": "plain",
    "path": "unrelated.md",
    "children": [unrelated_chunk["_id"]],
    "size": len("정상 독립 문서 내용".encode("utf-8")),
}
st, b2 = couch_req(
    "POST",
    f"/{db_name}/_bulk_docs",
    token,
    {"docs": [missing_parent, unrelated_chunk, unrelated_parent]},
)
assert st == 201, (st, b2)

# Unrelated file created immediately in app.notes, while missing_doc.md is deferred_chunks
st, notes_list = web_req("GET", "/api/v1/notes")
assert st == 200
titles = {n["title"]: n["body"] for n in notes_list}
assert titles.get("unrelated") == "정상 독립 문서 내용", titles
assert "missing_doc" not in titles
miss_status = psql_query(
    "SELECT status FROM app.couch_projection_queue WHERE doc_id = 'missing_doc.md'"
)
assert miss_status == "deferred_chunks", repr(miss_status)

# Now deliver the missing chunk -> missing_doc.md projects automatically!
st, b3 = couch_req(
    "POST",
    f"/{db_name}/_bulk_docs",
    token,
    {"docs": [{"_id": "h:deadbeefdeadbeefdeadbeefdeadbeef", "type": "leaf", "data": "늦게 도착한 청크"}]},
)
assert st == 201, (st, b3)
st, notes_list = web_req("GET", "/api/v1/notes")
titles = {n["title"]: n["body"] for n in notes_list}
assert titles.get("missing_doc") == "늦게 도착한 청크", titles

# 5. Encrypted & legacy inline docs are recorded explicitly as rejected (never silently dropped/converted)
st, b4 = couch_req(
    "POST",
    f"/{db_name}/_bulk_docs",
    token,
    {
        "docs": [
            {"_id": "h:%enc123", "type": "leaf", "data": "%=ciphertext", "e_": True},
            {"_id": "legacy.md", "type": "notes", "path": "legacy.md", "data": "inline old"},
        ]
    },
)
assert st == 201, (st, b4)
rej_count = psql_query(
    "SELECT count(*) FROM app.couch_projection_queue WHERE status = 'rejected' AND doc_id IN ('h:%enc123', 'legacy.md')"
)
assert rej_count == "2", repr(rej_count)

# 6. Release edit lease -> deferred_lease drains cleanly and updates native note to v3!
st, rel = web_req(
    "DELETE",
    f"/api/v1/notes/{note_id}/edit-leases/{lease['id']}",
    None,
    {"X-Edit-Lease": lease_hdr},
)
assert st == 200 and rel["released"] is True, (st, rel)

st, after_release = web_req("GET", f"/api/v1/notes/{note_id}")
assert st == 200
assert after_release["body"] == "line1-web\nline2\nline3\nline4-remote\n", after_release
assert after_release["version"] == 3, after_release

# 7. Overlapping conflict creates lossless conflict sibling note without clobbering native note!
#    Acquire lease -> remote edits line1 -> local edits line1 differently (simulated via direct DB or overlapping remote)
st, lease2 = web_req("POST", f"/api/v1/notes/{note_id}/edit-leases", {})
lease2_hdr = f"{lease2['id']}:{lease2['fencing']}"
# Remote pushes overlapping line1 edit while lease2 is held
conf_remote_body = "line1-REMOTE-CONFLICT\nline2\nline3\nline4-remote\n"
crc = chunk_doc(conf_remote_body)
st, b5 = couch_req(
    "POST",
    f"/{db_name}/_bulk_docs",
    token,
    {
        "docs": [
            crc,
            {
                "_id": "협업문서.md",
                "_rev": remote_rev,
                "type": "plain",
                "path": "협업문서.md",
                "children": [crc["_id"]],
                "size": len(conf_remote_body.encode("utf-8")),
            },
        ]
    },
)
assert st == 201, (st, b5)

# Meanwhile the web editor, still holding the lease, saves an overlapping line1 edit
# through the real API. The pending remote revision must not become its ancestor.
st, saved2 = web_req(
    "PUT",
    f"/api/v1/notes/{note_id}",
    {"title": "협업문서", "body": "line1-WEB-CONFLICT\nline2\nline3\nline4-remote\n"},
    {"If-Match": "3", "X-Edit-Lease": lease2_hdr, "Idempotency-Key": "coord-conflict-1"},
)
assert st == 200 and saved2["version"] == 4, (st, saved2)
st, rel2 = web_req(
    "DELETE",
    f"/api/v1/notes/{note_id}/edit-leases/{lease2['id']}",
    None,
    {"X-Edit-Lease": lease2_hdr},
)
assert st == 200, (st, rel2)

st, notes_after_conflict = web_req("GET", "/api/v1/notes")
orig = [n for n in notes_after_conflict if n["id"] == note_id][0]
conflicts = [n for n in notes_after_conflict if "LiveSync 충돌" in n["title"]]
assert orig["body"] == "line1-WEB-CONFLICT\nline2\nline3\nline4-remote\n", orig
assert len(conflicts) == 1 and conflicts[0]["body"] == conf_remote_body, conflicts
# Both sides converge: the device sees the web text, and its own text as a new file.
st, winner = couch_req("GET", f"/{db_name}/{urllib.parse.quote('협업문서.md')}", token)
st, rows = couch_req("POST", f"/{db_name}/_all_docs?include_docs=true", token, {"keys": winner["children"]})
assert "".join(r["doc"]["data"] for r in rows["rows"]) == orig["body"], winner

# 8. Native trash/restore/permanent-delete must publish CouchDB tombstones.
st, trash_note = web_req(
    "POST",
    "/api/v1/notes",
    {"title": "삭제동기화", "body": "delete me\n"},
)
assert st in (200, 201), (st, trash_note)
trash_id = trash_note["id"]

st, trash_changes = couch_req("GET", f"/{db_name}/_changes?since=0&include_docs=true", token)
assert st == 200
trash_docs = [r["doc"] for r in trash_changes["results"] if r["id"] == "삭제동기화.md"]
assert len(trash_docs) == 1, trash_changes
trash_rev = trash_docs[0]["_rev"]

st, trash_resp = web_req("POST", f"/api/v1/notes/{trash_id}/trash", {"trashed": True})
assert st == 200 and trash_resp["trashed"] is True, (st, trash_resp)
couch_deleted = psql_query(
    "SELECT deleted FROM app.couch_documents WHERE doc_id = '삭제동기화.md'"
)
assert couch_deleted == "t", repr(couch_deleted)
st, gone = couch_req(
    "GET", f"/{db_name}/{urllib.parse.quote('삭제동기화.md')}", token
)
assert st == 404 and gone["reason"] == "deleted", (st, gone)

st, restore_resp = web_req("POST", f"/api/v1/notes/{trash_id}/trash", {"trashed": False})
assert st == 200 and restore_resp["trashed"] is False, (st, restore_resp)
couch_deleted = psql_query(
    "SELECT deleted FROM app.couch_documents WHERE doc_id = '삭제동기화.md'"
)
assert couch_deleted == "f", repr(couch_deleted)
st, restored = couch_req(
    "GET", f"/{db_name}/{urllib.parse.quote('삭제동기화.md')}", token
)
assert st == 200 and restored["path"] == "삭제동기화.md", restored
assert restored["_rev"] != trash_rev, restored

st, _ = web_req("POST", f"/api/v1/notes/{trash_id}/trash", {"trashed": True})
assert st == 200
st, del_resp = web_req("DELETE", f"/api/v1/notes/{trash_id}")
assert st == 200 and del_resp["deleted"] is True, (st, del_resp)
couch_deleted = psql_query(
    "SELECT deleted FROM app.couch_documents WHERE doc_id = '삭제동기화.md'"
)
assert couch_deleted == "t", repr(couch_deleted)

# A legacy note already in app.notes.trashed_at must still get a tombstone when
# permanent deletion removes the note row and its link.
st, legacy = web_req(
    "POST",
    "/api/v1/notes",
    {"title": "legacy-trash", "body": "legacy\n"},
)
assert st in (200, 201), (st, legacy)
legacy_id = legacy["id"]
owner_uid = psql_query("SELECT id FROM app.users WHERE email = 'lscoord1@example.test'")
server_secret = os.environ["SYNALOGUE_DB_SERVER_SECRET"]
psql_query(
    f"SELECT set_config('app.server_secret', '{server_secret}', false); "
    f"SELECT set_config('app.user_id', '{owner_uid}', false); "
    f"UPDATE app.notes SET trashed_at = now() WHERE id = '{legacy_id}'"
)
st, legacy_del = web_req("DELETE", f"/api/v1/notes/{legacy_id}")
assert st == 200 and legacy_del["deleted"] is True, (st, legacy_del)
legacy_deleted = psql_query(
    "SELECT deleted FROM app.couch_documents WHERE doc_id = 'legacy-trash.md'"
)
assert legacy_deleted == "t", repr(legacy_deleted)

# 9. Moving a synced note changes its path-derived doc_id. The next native save
# must not violate (vault_id, note_id), and LiveSync must receive the old-path tombstone.
st, movable = web_req(
    "POST",
    "/api/v1/notes",
    {"title": "이동동기화", "body": "before\n"},
)
assert st in (200, 201), (st, movable)
movable_id = movable["id"]

st, moved = web_req(
    "POST",
    f"/api/v1/catalog/notes/{movable_id}/move",
    {"vault_path": "archive/이동동기화.md"},
)
assert st == 200, (st, moved)
assert moved["vault_path"] == "archive/이동동기화.md", moved

st, moved_lease = web_req(
    "POST", f"/api/v1/notes/{movable_id}/edit-leases", {}
)
assert st in (200, 201), (st, moved_lease)

st, saved = web_req(
    "PUT",
    f"/api/v1/notes/{movable_id}",
    {"title": "이동동기화", "body": "after\n"},
    {
        "If-Match": "1",
        "X-Edit-Lease": f"{moved_lease['id']}:{moved_lease['fencing']}",
        "Idempotency-Key": "coord-move-1",
    },
)
assert st == 200, (st, saved)
assert saved["version"] == 2, saved

link = psql_query(
    f"SELECT doc_id || '|' || path FROM app.couch_note_links "
    f"WHERE note_id = '{movable_id}'"
)
assert link == "archive/이동동기화.md|archive/이동동기화.md", link

old_deleted = psql_query(
    "SELECT deleted FROM app.couch_documents WHERE doc_id = '이동동기화.md'"
)
new_deleted = psql_query(
    "SELECT deleted FROM app.couch_documents "
    "WHERE doc_id = 'archive/이동동기화.md'"
)
assert old_deleted == "t", old_deleted
assert new_deleted == "f", new_deleted

print("ALL_LIVESYNC_COORDINATION_CHECKS_PASSED")
