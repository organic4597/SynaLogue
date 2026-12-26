#!/usr/bin/env python3
"""LiveSync data-loss regressions, driven only through the web API and the CouchDB HTTP adapter.

psql is used to read server state and to simulate the passage of time or an exhausted
quota, never to stand in for an application write.
argv: APP_BASE COUCH_BASE DB_CONTAINER [case-name-substring ...]
"""
import base64
import hashlib
import json
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import uuid

APP, COUCH, PG = sys.argv[1].rstrip("/"), sys.argv[2].rstrip("/"), sys.argv[3]
ONLY = sys.argv[4:]


def http(base, method, path, body=None, headers=None):
    hdrs = dict(headers or {})
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        hdrs["Content-Type"] = "application/json"
    req = urllib.request.Request(base + path, data=data, headers=hdrs, method=method)
    try:
        resp = urllib.request.urlopen(req, timeout=30)
    except urllib.error.HTTPError as e:
        resp = e
    raw = resp.read().decode()
    try:
        parsed = json.loads(raw) if raw else None
    except ValueError:
        parsed = raw
    return resp.status, parsed, resp.headers


def psql(sql):
    return subprocess.check_output(
        ["docker", "exec", PG, "psql", "-U", "postgres", "-d", "postgres", "-Atc", sql], text=True
    ).strip()


def chunk(text):
    return {"_id": "h:" + hashlib.sha256(text.encode()).hexdigest()[:32], "type": "leaf", "data": text}


def entry(doc_id, text, **extra):
    return {"_id": doc_id, "type": "plain", "path": doc_id, "children": [chunk(text)["_id"]],
            "size": len(text.encode()), **extra}


class User:
    def __init__(self, sync=True):
        self.name = "u" + uuid.uuid4().hex[:12]
        self.cookie = None
        st, body = self.web("POST", "/api/v1/signup", {
            "invite": "dev-only", "username": self.name, "email": self.name + "@example.test",
            "password": "test-pass-long-password", "display_name": self.name})
        assert st in (200, 201), (st, body)
        self.id = self.web("GET", "/api/v1/me")[1]["id"]
        if sync:
            st, cred = self.web("POST", "/api/v1/me/sync-credentials", {"label": "regression"})
            assert st in (200, 201), (st, cred)
            self.token, self.db = cred["token"], cred["db_name"]

    # -- web API -------------------------------------------------------------
    def web(self, method, path, body=None, headers=None):
        hdrs = {"X-SynaLogue": "1", **(headers or {})}
        if self.cookie:
            hdrs["Cookie"] = self.cookie
        st, parsed, resp = http(APP, method, path, body, hdrs)
        cookie = resp.get("Set-Cookie")
        if cookie and cookie.startswith("syna="):
            self.cookie = cookie.split(";")[0]
        return st, parsed

    def create(self, title, body, **extra):
        st, note = self.web("POST", "/api/v1/notes", {"title": title, "body": body, **extra})
        assert st in (200, 201), (title, st, note)
        return note["id"]

    def note(self, note_id):
        st, note = self.web("GET", f"/api/v1/notes/{note_id}")
        assert st == 200, (st, note)
        return note

    def notes(self):
        st, notes = self.web("GET", "/api/v1/notes")
        assert st == 200, (st, notes)
        return notes

    def lease(self, note_id):
        st, lease = self.web("POST", f"/api/v1/notes/{note_id}/edit-leases", {})
        assert st in (200, 201), (st, lease)
        return lease

    def save(self, note_id, body, lease, title=None, by=None):
        who = by or self
        current = who.note(note_id)
        st, saved = who.web("PUT", f"/api/v1/notes/{note_id}",
                            {"title": title or current["title"], "body": body},
                            {"If-Match": str(current["version"]),
                             "X-Edit-Lease": f"{lease['id']}:{lease['fencing']}",
                             "Idempotency-Key": uuid.uuid4().hex})
        assert st == 200, (st, saved)
        return saved

    def release(self, note_id, lease):
        st, out = self.web("DELETE", f"/api/v1/notes/{note_id}/edit-leases/{lease['id']}",
                           headers={"X-Edit-Lease": f"{lease['id']}:{lease['fencing']}"})
        assert st == 200, (st, out)

    def edit(self, note_id, body):
        lease = self.lease(note_id)
        self.save(note_id, body, lease)
        self.release(note_id, lease)

    # -- CouchDB adapter -----------------------------------------------------
    def couch(self, method, path, body=None):
        st, parsed, _ = http(COUCH, method, f"/{self.db}{path}", body,
                             {"Authorization": "Bearer " + self.token})
        return st, parsed

    def bulk(self, docs, **extra):
        st, out = self.couch("POST", "/_bulk_docs", {"docs": docs, **extra})
        assert st == 201, (st, out)
        return out

    def doc(self, doc_id):
        st, doc = self.couch("GET", "/" + urllib.parse.quote(doc_id, safe=""))
        return doc if st == 200 else None

    def text(self, doc_id):
        """Content a LiveSync device would materialise for the winning revision."""
        doc = self.doc(doc_id)
        if doc is None:
            return None
        st, rows = self.couch("POST", "/_all_docs?include_docs=true", {"keys": doc["children"]})
        assert st == 200, (st, rows)
        return "".join(r["doc"]["data"] for r in rows["rows"])

    def rev(self, doc_id):
        return self.doc(doc_id)["_rev"]

    def doc_ids(self):
        st, ch = self.couch("GET", "/_changes?since=0")
        assert st == 200, (st, ch)
        return [r["id"] for r in ch["results"] if not r["id"].startswith("h:") and not r.get("deleted")]

    def push(self, doc_id, text, parent=None):
        """Ordinary (new_edits=true) device save."""
        extra = {"_rev": parent} if parent else {}
        out = self.bulk([chunk(text), entry(doc_id, text, **extra)])
        row = [r for r in out if r["id"] == doc_id][0]
        assert row.get("ok"), row
        return row["rev"]

    def replicate(self, doc_id, text, history, deleted=False):
        """Replicator write: history is newest-first list of revision hashes."""
        doc = entry(doc_id, text, _rev=f"{len(history)}-{history[0]}",
                    _revisions={"start": len(history), "ids": history})
        if deleted:
            doc["_deleted"] = True
        self.bulk([{**chunk(text), "_rev": "1-" + hashlib.md5(text.encode()).hexdigest()}, doc],
                  new_edits=False)
        return doc["_rev"]

    def delete(self, doc_id):
        st, out = self.couch("DELETE", f"/{urllib.parse.quote(doc_id, safe='')}?rev={self.rev(doc_id)}")
        assert st == 200, (st, out)
        return out["rev"]


def expire_lease(lease):
    psql(f"UPDATE app.note_edit_leases SET expires_at = now() - interval '1 second' WHERE id = '{lease['id']}'")


def eventually(check, seconds=20):
    deadline = time.time() + seconds
    while True:
        try:
            check()
            return
        except AssertionError:
            if time.time() > deadline:
                raise
            time.sleep(0.5)


def conflicts(user, note_id):
    return [n for n in user.notes() if "LiveSync 충돌" in n["title"] and n["id"] != note_id]


def trashed(note_id):
    return psql(f"SELECT trashed_at IS NOT NULL FROM app.notes WHERE id = '{note_id}'") == "t"


BASE = "L1\nL2\nL3\nL4\n"
A, B, C, D = "a" * 32, "b" * 32, "c" * 32, "d" * 32


# -- SYNC-01 / DOC-BE-01 -----------------------------------------------------
def sync01_web_save_during_lease_merges_with_deferred_remote():
    u = User()
    nid = u.create("m1", BASE)
    lease = u.lease(nid)
    u.push("m1.md", "L1\nL2\nL3\nL4-device\n", u.rev("m1.md"))
    u.save(nid, "L1-web\nL2\nL3\nL4\n", lease)
    u.release(nid, lease)
    merged = "L1-web\nL2\nL3\nL4-device\n"
    assert u.note(nid)["body"] == merged, u.note(nid)["body"]
    assert u.text("m1.md") == merged, u.text("m1.md")
    assert not conflicts(u, nid)


def sync01_overlap_keeps_web_and_publishes_one_conflict_copy():
    u = User()
    nid = u.create("m2", BASE)
    lease = u.lease(nid)
    u.push("m2.md", "L1-device\nL2\nL3\nL4\n", u.rev("m2.md"))
    u.save(nid, "L1-web\nL2\nL3\nL4\n", lease)
    u.release(nid, lease)
    assert u.note(nid)["body"] == "L1-web\nL2\nL3\nL4\n", u.note(nid)["body"]
    assert u.text("m2.md") == "L1-web\nL2\nL3\nL4\n", u.text("m2.md")
    copies = conflicts(u, nid)
    assert len(copies) == 1 and copies[0]["body"] == "L1-device\nL2\nL3\nL4\n", copies
    published = [u.text(d) for d in u.doc_ids() if "LiveSync" in d]
    assert published == ["L1-device\nL2\nL3\nL4\n"], published
    # The device pulled the result; its next save applies cleanly, without more copies.
    u.push("m2.md", "L1-web\nL2\nL3\nL4-next\n", u.rev("m2.md"))
    assert u.note(nid)["body"] == "L1-web\nL2\nL3\nL4-next\n", u.note(nid)["body"]
    assert len(conflicts(u, nid)) == 1


# -- DOC-BE-02 / SYNC-08 / SYNC-09 -------------------------------------------
def docbe02_shared_editor_save_is_published():
    owner, editor = User(), User(sync=False)
    nid = owner.create("s1", BASE)
    st, out = owner.web("POST", f"/api/v1/notes/{nid}/shares", {"username": editor.name, "edit": True})
    assert st == 200, (st, out)
    lease = editor.lease(nid)
    owner.save(nid, BASE + "editor\n", lease, by=editor)
    editor.release(nid, lease)
    assert owner.text("s1.md") == BASE + "editor\n", owner.text("s1.md")


def docbe02_approved_proposal_is_published():
    owner, author = User(), User(sync=False)
    nid = owner.create("p1", BASE, approval_required=True)
    owner.web("POST", f"/api/v1/notes/{nid}/shares", {"username": author.name, "edit": True})
    st, prop = author.web("POST", f"/api/v1/notes/{nid}/proposals",
                          {"title": "p1", "body": BASE + "proposed\n", "version": 1})
    assert st == 200, (st, prop)
    st, out = owner.web("POST", f"/api/v1/notes/{nid}/proposals/{prop['id']}", {"approve": True})
    assert st == 200, (st, out)
    assert owner.text("p1.md") == BASE + "proposed\n", owner.text("p1.md")


def mcp_agent(u, note_ids, folder=None):
    st, server = u.web("POST", "/api/v1/servers", {"name": "docs"})
    assert st == 200, (st, server)
    st, agent = u.web("POST", f"/api/v1/servers/{server['id']}/agents",
                      {"name": "w", "slug": "writer", "scopes": ["notes:write", "files:write"],
                       "allowed_note_ids": note_ids,
                       "allowed_folders": [folder] if folder else []})
    assert st == 200, (st, agent)
    aid = next(x["id"] for x in (agent.get("agent"), agent.get("session"), agent)
               if isinstance(x, dict) and "id" in x)
    verifier = "v" * 64
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    redirect = "http://127.0.0.1:9/cb"
    st, ap = u.web("POST", "/api/v1/oauth/agent/authorize", {
        "agent_id": aid, "client_id": "r", "redirect_uri": redirect, "code_challenge": challenge})
    assert st == 200, (st, ap)
    st, tok, _ = http(APP, "POST", "/oauth/token", {
        "grant_type": "authorization_code", "code": ap["code"], "code_verifier": verifier,
        "client_id": "r", "redirect_uri": redirect}, {"X-SynaLogue": "1"})
    assert st == 200, (st, tok)

    def call(tool, args):
        st, out, _ = http(APP, "POST", "/mcp", {
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": tool, "arguments": args}},
            {"Authorization": "Bearer " + tok["access_token"]})
        assert st == 200 and "error" not in out and not out.get("result", {}).get("isError"), (st, out)
        return out

    return call


def docbe02_mcp_create_and_edit_are_published():
    u = User()
    nid = u.create("g1", "A\nB\nC\n")
    u.replicate("work/seed.md", "seed\n", [A])
    call = mcp_agent(u, [nid], "work")
    call("edit_note", {"note_id": nid, "expected_version": 1, "title": "g1", "body": "A\nB\nC\nAGENT\n"})
    assert u.text("g1.md") == "A\nB\nC\nAGENT\n", u.text("g1.md")
    u.push("g1.md", "A-device\nB\nC\nAGENT\n", u.rev("g1.md"))
    assert u.note(nid)["body"] == "A-device\nB\nC\nAGENT\n", u.note(nid)["body"]
    call("create_note", {"folder": "work", "title": "agent-made", "body": "hello\n"})
    assert u.text("work/agent-made.md") == "hello\n", u.text("work/agent-made.md")


# -- SYNC-02 / SYNC-04 -------------------------------------------------------
def sync02_stale_replay_does_not_revert():
    u = User()
    u.replicate("r1.md", "v1\n", [A])
    u.replicate("r1.md", "v2\n", [B, A])
    u.replicate("r1.md", "v3\n", [C, B, A])
    nid = [n for n in u.notes() if n["title"] == "r1"][0]["id"]
    u.replicate("r1.md", "v2\n", [B, A])
    assert u.note(nid)["body"] == "v3\n", u.note(nid)["body"]
    st, out = u.couch("PUT", "/r1.md?new_edits=false",
                      {**entry("r1.md", "v1\n"), "_rev": "1-" + A})
    assert st == 201, (st, out)
    assert u.note(nid)["body"] == "v3\n", u.note(nid)["body"]


def sync02_losing_branch_is_not_applied():
    u = User()
    root, win, lose = "1" * 32, "f" * 32, "0" * 32
    u.replicate("r2.md", "base\n", [root])
    nid = [n for n in u.notes() if n["title"] == "r2"][0]["id"]
    u.replicate("r2.md", "winner\n", [win, root])
    u.replicate("r2.md", "loser\n", [lose, root])
    assert u.text("r2.md") == "winner\n"
    assert u.note(nid)["body"] == "winner\n", u.note(nid)["body"]


def sync04_deleting_losing_leaf_keeps_note():
    u = User()
    root, win, lose, gone = "1" * 32, "f" * 32, "0" * 32, "2" * 32
    u.replicate("r3.md", "base\n", [root])
    nid = [n for n in u.notes() if n["title"] == "r3"][0]["id"]
    u.replicate("r3.md", "winner\n", [win, root])
    u.replicate("r3.md", "loser\n", [lose, root])
    u.replicate("r3.md", "loser\n", [gone, lose, root], deleted=True)
    assert not trashed(nid)
    assert u.note(nid)["body"] == "winner\n", u.note(nid)["body"]


def sync04_deleting_winning_leaf_adopts_survivor():
    u = User()
    root, win, lose, gone = "1" * 32, "f" * 32, "0" * 32, "2" * 32
    u.replicate("r4.md", "base\n", [root])
    nid = [n for n in u.notes() if n["title"] == "r4"][0]["id"]
    u.replicate("r4.md", "winner\n", [win, root])
    u.replicate("r4.md", "survivor\n", [lose, root])
    u.replicate("r4.md", "winner\n", [gone, win, root], deleted=True)
    assert not trashed(nid)
    assert u.text("r4.md") == "survivor\n"
    assert u.note(nid)["body"] == "survivor\n", u.note(nid)["body"]


# -- SYNC-05 -----------------------------------------------------------------
def sync05_delete_during_lease_applies_on_release():
    u = User()
    nid = u.create("d1", BASE)
    lease = u.lease(nid)
    u.delete("d1.md")
    assert not trashed(nid)
    u.release(nid, lease)
    assert trashed(nid)
    assert u.doc("d1.md") is None


def sync05_delete_versus_edit_keeps_the_edit():
    u = User()
    nid = u.create("d2", BASE)
    lease = u.lease(nid)
    u.delete("d2.md")
    u.save(nid, BASE + "typed\n", lease)
    u.release(nid, lease)
    assert not trashed(nid)
    assert u.note(nid)["body"] == BASE + "typed\n"
    assert u.text("d2.md") == BASE + "typed\n", u.text("d2.md")


def sync05_recreated_file_leaves_the_trash():
    u = User()
    u.push("d3.md", "first\n")
    nid = [n for n in u.notes() if n["title"] == "d3"][0]["id"]
    u.delete("d3.md")
    assert trashed(nid)
    u.push("d3.md", "again\n")
    assert not trashed(nid)
    assert u.note(nid)["body"] == "again\n", u.note(nid)["body"]


# -- SYNC-06 / DOC-BE-04 ------------------------------------------------------
def sync06_expired_lease_applies_without_release():
    u = User()
    nid = u.create("e1", BASE)
    lease = u.lease(nid)
    u.push("e1.md", BASE + "device\n", u.rev("e1.md"))
    expire_lease(lease)

    def applied():
        assert u.note(nid)["body"] == BASE + "device\n", u.note(nid)["body"]

    eventually(applied)


def sync06_stale_deferred_change_never_reverts_newer_content():
    u = User()
    nid = u.create("e2", BASE)
    lease = u.lease(nid)
    first = u.push("e2.md", "one\n", u.rev("e2.md"))
    expire_lease(lease)
    u.push("e2.md", "two\n", first)
    u.release(nid, u.lease(nid))
    time.sleep(6)
    assert u.note(nid)["body"] == "two\n", u.note(nid)["body"]
    assert u.text("e2.md") == "two\n"


def sync06_shared_editor_release_applies():
    owner, editor = User(), User(sync=False)
    nid = owner.create("e3", BASE)
    owner.web("POST", f"/api/v1/notes/{nid}/shares", {"username": editor.name, "edit": True})
    lease = editor.lease(nid)
    owner.push("e3.md", BASE + "device\n", owner.rev("e3.md"))
    editor.release(nid, lease)
    assert owner.note(nid)["body"] == BASE + "device\n", owner.note(nid)["body"]


def sync06_web_trash_keeps_the_pending_remote_edit():
    u = User()
    nid = u.create("e4", BASE)
    u.lease(nid)
    u.push("e4.md", BASE + "device\n", u.rev("e4.md"))
    st, out = u.web("POST", f"/api/v1/notes/{nid}/trash", {"trashed": True})
    assert st == 200, (st, out)
    assert u.note(nid)["body"] == BASE + "device\n", u.note(nid)["body"]
    assert u.doc("e4.md") is None


# -- SYNC-07 / DOC-BE-03 ------------------------------------------------------
def sync07_same_title_twice():
    u = User()
    first = u.create("새 문서", "one\n")
    second = u.create("새 문서", "two\n")
    third = u.create("새 문서", "three\n")
    paths = [u.note(n)["vault_path"] for n in (first, second, third)]
    assert paths[0] == "새 문서.md" and len(set(paths)) == 3, paths
    assert [u.text(p) for p in paths] == ["one\n", "two\n", "three\n"]
    u.edit(second, "two-edited\n")
    assert u.note(second)["vault_path"] == paths[1]
    assert [u.text(p) for p in paths] == ["one\n", "two-edited\n", "three\n"]


def sync07_collisions_never_overwrite_other_files():
    u = User()
    u.push("Plan.md", "device file\n")
    lower = u.create("plan", "web note\n")
    assert u.note(lower)["vault_path"].lower() != "plan.md", u.note(lower)["vault_path"]
    assert u.text("Plan.md") == "device file\n"
    # A live document that never became a note (its chunks have not arrived).
    u.bulk([entry("late.md", "late device file\n")])
    web = u.create("late", "web late\n")
    assert u.note(web)["vault_path"] != "late.md"
    u.bulk([chunk("late device file\n")])
    assert u.text("late.md") == "late device file\n", u.text("late.md")
    titles = {n["body"] for n in u.notes()}
    assert {"late device file\n", "web late\n"} <= titles, titles
    # A trashed note keeps owning its path.
    old = u.create("bin", "old\n")
    u.web("POST", f"/api/v1/notes/{old}/trash", {"trashed": True})
    new = u.create("bin", "new\n")
    assert u.note(new)["vault_path"] != "bin.md"
    st, out = u.web("POST", f"/api/v1/notes/{old}/trash", {"trashed": False})
    assert st == 200, (st, out)
    assert u.text("bin.md") == "old\n"


# -- SYNC-03 / DOC-BE-05 ------------------------------------------------------
def fill_quota(u):
    psql(f"UPDATE app.user_storage_quotas SET used_bytes = quota_bytes - reserved_bytes - 100 WHERE user_id = '{u.id}'")


def free_quota(u):
    psql(f"UPDATE app.user_storage_quotas SET used_bytes = 0 WHERE user_id = '{u.id}'")


def sync03_success_means_the_upload_was_committed():
    u = User()
    text = "x" * 4000
    u.bulk([entry("q1.md", text)])
    fill_quota(u)
    u.bulk([chunk(text)])
    assert u.doc(chunk(text)["_id"]) is not None, "201 returned but the chunk was not stored"
    assert u.doc("q1.md") is not None
    other = "y" * 4000
    st, out = u.couch("PUT", "/q2.md?new_edits=false", {**entry("q2.md", other), "_rev": "1-" + D})
    assert st == 201, (st, out)
    u.bulk([chunk(other)])
    out = u.bulk([chunk("z" * 4000), entry("q3.md", "z" * 4000)])
    assert all(r.get("ok") for r in out), out
    for doc_id in ("q2.md", "q3.md"):
        assert u.doc(doc_id) is not None, f"201 returned but {doc_id} was not stored"


def docbe05_failed_projection_is_recorded_and_retried():
    u = User()
    nid = u.create("f1", BASE)
    text = "w" * 4000
    fill_quota(u)
    u.push("f1.md", text, u.rev("f1.md"))
    status = psql(f"SELECT status || ' ' || detail FROM app.couch_projection_queue WHERE owner_id = '{u.id}' AND doc_id = 'f1.md'")
    assert status.startswith("pending failed"), repr(status)
    # A web save must not bury the revision that could not be applied yet.
    free_quota(u)
    psql(f"UPDATE app.couch_projection_queue SET updated_at = now() - interval '1 hour' WHERE owner_id = '{u.id}'")

    def applied():
        assert u.note(nid)["body"] == text, u.note(nid)["body"][:40]

    eventually(applied)


# -- SYNC-12 ------------------------------------------------------------------
def sync12_repeated_chunk_ids_are_bounded():
    u = User()
    text = "a" * 1_000_000
    u.bulk([chunk(text)])
    huge = entry("big.md", text)
    huge["children"] = huge["children"] * 100_000
    started = time.time()
    u.bulk([huge])
    assert time.time() - started < 20
    status = psql(f"SELECT status FROM app.couch_projection_queue WHERE owner_id = '{u.id}' AND doc_id = 'big.md'")
    assert status == "rejected", status
    assert not [n for n in u.notes() if n["title"] == "big"]


# -- losing branches ------------------------------------------------------------
def offline_fork(u):
    """A device goes offline at revision R, then the web saves twice."""
    nid = u.create("fork", BASE)
    r = u.rev("fork.md").split("-")[1]
    u.edit(nid, "web1\n" + BASE)
    w1 = u.rev("fork.md").split("-")[1]
    u.edit(nid, "web2\n" + BASE)
    return nid, r, w1


def copy_texts(u, note_id):
    return sorted(u.note(n["id"])["body"] for n in conflicts(u, note_id))


def sync13_offline_edit_that_loses_is_preserved():
    u = User()
    nid, r, _ = offline_fork(u)
    winner = u.rev("fork.md")
    device = BASE + "offline device line\n"
    u.replicate("fork.md", device, ["d" * 32, r])
    assert u.note(nid)["body"] == "web2\n" + BASE
    assert u.rev("fork.md") == winner and u.text("fork.md") == "web2\n" + BASE
    assert copy_texts(u, nid) == [device], "device text is not on the web"
    [copy] = conflicts(u, nid)
    assert u.text(u.note(copy["id"])["vault_path"]) == device, "copy was not published"
    status = psql(f"SELECT status FROM app.couch_projection_queue WHERE owner_id = '{u.id}' AND remote_rev = '2-{'d' * 32}'")
    assert status == "conflict", status


def sync13_no_copy_without_new_text():
    u = User()
    nid, r, _ = offline_fork(u)
    u.edit(nid, "web3\n" + BASE)  # keeps the web ahead of the depth-3 pushes below
    device = BASE + "offline device line\n"
    u.replicate("fork.md", device, ["d" * 32, r])
    assert len(conflicts(u, nid)) == 1
    before = sorted(u.doc_ids())
    u.replicate("fork.md", device, ["d" * 32, r])  # replay
    u.replicate("fork.md", device, ["d" * 32, r])
    u.replicate("fork.md", BASE, [r])  # ancestor
    u.replicate("fork.md", device, ["e" * 32, r])  # same text, another revision
    u.replicate("fork.md", device, ["9" * 32, "d" * 32, r])  # re-saved unchanged
    u.replicate("fork.md", BASE, ["c" * 32, r])  # an earlier version of the note
    u.replicate("fork.md", "web3\n" + BASE, ["b" * 32, r])  # identical to the note
    assert len(conflicts(u, nid)) == 1, copy_texts(u, nid)
    assert sorted(u.doc_ids()) == before, (before, u.doc_ids())
    assert u.note(nid)["body"] == "web3\n" + BASE


def sync13_resolving_the_losing_leaf_adds_nothing():
    u = User()
    nid, r, _ = offline_fork(u)
    winner = u.rev("fork.md")
    device = BASE + "offline device line\n"
    u.replicate("fork.md", device, ["d" * 32, r])
    u.replicate("fork.md", device, ["f" * 32, "d" * 32, r], deleted=True)
    u.replicate("fork.md", device, ["f" * 32, "d" * 32, r], deleted=True)
    assert len(conflicts(u, nid)) == 1
    assert u.rev("fork.md") == winner and u.note(nid)["body"] == "web2\n" + BASE
    # A file deleted offline is not text to preserve, and does not trash the live note.
    u.replicate("fork.md", "gone\n", ["8" * 32, r], deleted=True)
    assert len(conflicts(u, nid)) == 1 and u.rev("fork.md") == winner
    assert [n for n in u.notes() if n["id"] == nid]


def sync13_keeping_the_losing_side_adds_nothing():
    u = User()
    nid, r, w1 = offline_fork(u)
    w2 = u.rev("fork.md").split("-")[1]
    device = BASE + "offline device line\n"
    u.replicate("fork.md", device, ["d" * 32, r])
    u.replicate("fork.md", "web2\n" + BASE, ["1" * 32, w2, w1, r], deleted=True)
    assert u.rev("fork.md") == "2-" + "d" * 32, "the server wrote over the chosen revision"
    assert u.note(nid)["body"] == device
    assert len(conflicts(u, nid)) == 1


def sync13_chunk_arriving_later_still_preserves():
    u = User()
    nid, r, _ = offline_fork(u)
    device = BASE + "late chunk line\n"
    u.bulk([entry("fork.md", device, _rev="2-" + "d" * 32,
                  _revisions={"start": 2, "ids": ["d" * 32, r]})], new_edits=False)
    assert not conflicts(u, nid)
    u.bulk([{**chunk(device), "_rev": "1-" + "a" * 32}], new_edits=False)
    assert copy_texts(u, nid) == [device]


def sync13_losing_branch_under_a_lease():
    u = User()
    nid = u.create("held", BASE)
    r = u.rev("held.md").split("-")[1]
    lease = u.lease(nid)
    first, second = BASE + "first device\n", BASE + "second device\n"
    u.replicate("held.md", first, ["a" * 32, r])  # deferred behind the lease
    assert not conflicts(u, nid)
    u.replicate("held.md", second, ["b" * 32, r])  # overtakes it
    assert copy_texts(u, nid) == [first], "the overtaken deferred edit was dropped"
    assert u.note(nid)["body"] == BASE
    u.replicate("held.md", BASE + "third device\n", ["0" * 32, r])  # loses on arrival
    assert copy_texts(u, nid) == [first, BASE + "third device\n"]
    u.release(nid, lease)
    assert u.note(nid)["body"] == second
    assert len(conflicts(u, nid)) == 2


def sync13_two_new_files_under_one_name():
    u = User()
    u.replicate("both.md", "from laptop\n", ["a" * 32])
    u.replicate("both.md", "from phone\n", ["b" * 32])
    u.replicate("both.md", "from tablet\n", ["0" * 32])
    bodies = sorted(u.note(n["id"])["body"] for n in u.notes())
    assert "from laptop\n" in bodies and "from phone\n" in bodies and "from tablet\n" in bodies, bodies


def sync13_failed_preservation_is_retried():
    u = User()
    nid, r, _ = offline_fork(u)
    device = BASE + "x" * 4000 + "\n"
    fill_quota(u)
    u.replicate("fork.md", device, ["d" * 32, r])
    status = psql(f"SELECT status || ' ' || detail FROM app.couch_projection_queue WHERE owner_id = '{u.id}' AND remote_rev = '2-{'d' * 32}'")
    assert status.startswith("pending failed"), repr(status)
    free_quota(u)
    psql(f"UPDATE app.couch_projection_queue SET updated_at = now() - interval '1 hour' WHERE owner_id = '{u.id}'")

    def copied():
        assert copy_texts(u, nid) == [device]

    eventually(copied)


# -- unreadable (rejected) winners ----------------------------------------------
def seal(u, doc_id, parent, mark="e"):
    """An encrypted device revision on top of `parent`, which the server cannot read."""
    rev = "2-" + mark * 32
    u.bulk([entry(doc_id, "ciphertext", _rev=rev, e_=True,
                  _revisions={"start": 2, "ids": [mark * 32, parent.split("-")[1]]})], new_edits=False)
    return u.doc(doc_id)


def sync14_unreadable_winner_does_not_block_web_edits():
    u = User()
    nid = u.create("sealed", BASE)
    original = seal(u, "sealed.md", u.rev("sealed.md"))
    assert original["e_"] is True
    u.edit(nid, "after\n")
    path = u.note(nid)["vault_path"]
    assert path != "sealed.md", "the web edit never left the server"
    assert u.text(path) == "after\n"
    assert u.doc("sealed.md") == original, "the unreadable revision was overwritten"
    u.edit(nid, "after twice\n")
    assert u.note(nid)["vault_path"] == path and u.text(path) == "after twice\n"
    assert sorted(u.doc_ids()) == sorted(["sealed.md", path])
    status = psql(f"SELECT status || ' ' || detail FROM app.couch_projection_queue WHERE owner_id = '{u.id}' AND remote_rev = '{original['_rev']}'")
    assert status.startswith("rejected") and path in status, status
    # The device keeps working with both files.
    u.push(path, "after twice\ndevice\n", u.rev(path))
    assert u.note(nid)["body"] == "after twice\ndevice\n"
    u.push("sealed.md", "readable again\n", original["_rev"])
    assert u.note(nid)["body"] == "after twice\ndevice\n"
    assert "readable again\n" in [u.note(n["id"])["body"] for n in u.notes()]


def sync14_web_edit_during_a_lease_is_published():
    u = User()
    nid = u.create("sealed", BASE)
    lease = u.lease(nid)
    original = seal(u, "sealed.md", u.rev("sealed.md"))
    u.save(nid, "typed\n", lease)
    path = u.note(nid)["vault_path"]
    assert path != "sealed.md" and u.text(path) == "typed\n"
    u.release(nid, lease)
    assert u.doc("sealed.md") == original
    assert u.note(nid)["body"] == "typed\n" and len(u.doc_ids()) == 2


def sync14_readable_edit_under_an_unreadable_one_is_kept():
    u = User()
    nid = u.create("sealed", BASE)
    lease = u.lease(nid)
    readable = BASE + "typed on the phone\n"
    u.replicate("sealed.md", readable, ["a" * 32, u.rev("sealed.md").split("-")[1]])
    u.bulk([entry("sealed.md", "ciphertext", _rev="3-" + "e" * 32, e_=True,
                  _revisions={"start": 3, "ids": ["e" * 32, "a" * 32]})], new_edits=False)
    u.release(nid, lease)
    assert copy_texts(u, nid) == [readable], "a readable device edit is nowhere on the web"


def sync14_trash_and_restore_leave_the_unreadable_file():
    u = User()
    nid = u.create("sealed", BASE)
    original = seal(u, "sealed.md", u.rev("sealed.md"))
    st, out = u.web("POST", f"/api/v1/notes/{nid}/trash", {"trashed": True})
    assert st == 200, (st, out)
    assert u.doc("sealed.md") == original, "trash deleted content the web never showed"
    st, out = u.web("POST", f"/api/v1/notes/{nid}/trash", {"trashed": False})
    assert st == 200, (st, out)
    path = u.note(nid)["vault_path"]
    assert path != "sealed.md" and u.text(path) == BASE
    assert u.doc("sealed.md") == original


# -- web save and device push at the same time ---------------------------------
def sync_concurrent_web_and_device_writes_do_not_deadlock():
    u = User()
    nid = u.create("busy", BASE)
    errors = []

    def run(step):
        try:
            for i in range(150):
                step(i)
        except Exception as exc:  # surfaced below
            errors.append(str(exc)[:200])

    def web(i):
        try:
            u.edit(nid, f"web{i}\nL2\nL3\nL4\n")
        except AssertionError as exc:
            # The device can move the note between this test's read and write.
            if "(409," not in str(exc):
                raise

    def device(i):
        try:
            u.push("busy.md", f"L1\nL2\nL3\ndevice{i}\n", u.rev("busy.md"))
        except AssertionError as exc:
            # An ordinary CouchDB revision conflict: the web published first.
            if "conflict" not in str(exc):
                raise

    threads = [threading.Thread(target=run, args=(step,)) for step in (web, device)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors, errors
    failures = psql(f"SELECT count(*) FROM app.couch_projection_queue WHERE owner_id = '{u.id}' AND detail LIKE 'failed%'")
    assert failures == "0", failures


def sync_concurrent_device_uploads_and_web_writers_do_not_deadlock():
    u = User()
    ids = [u.create(f"writer{n}", BASE) for n in range(4)]
    errors, done = [], threading.Event()

    def web(n):
        try:
            for i in range(60):
                u.edit(ids[n], f"save {i} by {n}\n")
        except Exception as exc:  # surfaced below
            errors.append(str(exc)[:200])

    def device():
        try:
            i = 0
            while not done.is_set() and i < 600:
                u.push(f"upload{i}.md", f"uploaded {i}\n")
                i += 1
        except Exception as exc:
            errors.append(str(exc)[:200])

    writers = [threading.Thread(target=web, args=(n,)) for n in range(4)]
    uploader = threading.Thread(target=device)
    for t in [uploader, *writers]:
        t.start()
    for t in writers:
        t.join()
    done.set()
    uploader.join()
    assert not errors, errors[:3]
    failures = psql(f"SELECT count(*) FROM app.couch_projection_queue WHERE owner_id = '{u.id}' AND detail LIKE 'failed%'")
    assert failures == "0", failures


# -- concurrent note creation and the vault row lock ----------------------------
def concurrently(*workers):
    errors = []

    def run(work):
        try:
            work()
        except Exception as exc:  # surfaced by the caller
            errors.append(str(exc)[:200])

    threads = [threading.Thread(target=run, args=(work,)) for work in workers]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    return errors


def creators(u):
    """Two web tabs and two agents, each creating notes."""
    seed = u.create("seed", BASE)
    st, out = u.web("POST", f"/api/v1/catalog/notes/{seed}/move", {"vault_path": "work/seed.md"})
    assert st == 200, (st, out)
    agents = [mcp_agent(u, [], "work"), mcp_agent(u, [], "work")]

    def web(n):
        return lambda: [u.create(f"web{n}-{i}", BASE) for i in range(12)]

    def agent(n):
        return lambda: [agents[n]("create_note", {"folder": "work", "title": f"agent{n}-{i}", "body": BASE}) for i in range(12)]

    return [web(0), web(1), agent(0), agent(1)]


def sync_concurrent_creators_with_livesync_off_do_not_deadlock():
    u = User(sync=False)
    errors = concurrently(*creators(u))
    assert not errors, errors[:3]
    assert len(u.notes()) == 49, len(u.notes())


def sync_concurrent_creators_with_livesync_on_do_not_deadlock():
    u = User()

    def device():
        for i in range(30):
            u.push(f"device{i}.md", f"uploaded {i}\n")

    errors = concurrently(*creators(u), device)
    assert not errors, errors[:3]
    assert len(u.notes()) == 79 and len(u.doc_ids()) == 79, (len(u.notes()), len(u.doc_ids()))


def sync_concurrent_vault_entries_and_note_saves_do_not_deadlock():
    u = User()
    ids = [u.create(f"saved{n}", BASE) for n in range(2)]

    def save(n):
        return lambda: [u.edit(ids[n], f"save {i}\n") for i in range(60)]

    def upload(n):
        def work():
            for i in range(150):
                st, out = u.web("POST", "/api/v1/vault/entries",
                                {"parent_id": None, "name": f"e{n}-{i}", "kind": "file"})
                assert st == 201, (st, out)
        return work

    errors = concurrently(save(0), save(1), upload(0), upload(1))
    assert not errors, errors[:3]


failed = []
for name, fn in list(globals().items()):
    if not (name.startswith(("sync", "docbe")) and callable(fn)):
        continue
    if ONLY and not any(part in name for part in ONLY):
        continue
    try:
        fn()
        print("PASS", name, flush=True)
    except Exception as exc:  # report every regression, not only the first
        failed.append(name)
        line = traceback.extract_tb(exc.__traceback__)[-1]
        where = [f for f in traceback.extract_tb(exc.__traceback__) if f.name == name]
        print("FAIL", name, f"line {where[-1].lineno if where else line.lineno}:",
              type(exc).__name__, str(exc)[:200], flush=True)
if failed:
    sys.exit(f"{len(failed)} regression(s) failed")
print("ALL_LIVESYNC_REGRESSION_CHECKS_PASSED")
