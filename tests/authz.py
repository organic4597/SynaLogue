#!/usr/bin/env python3
"""HTTP-level authorization / exposure regressions (run through tests/authz.sh)."""
import base64
import datetime
import hashlib
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid

BASE, DB = sys.argv[1], sys.argv[2]
PASSWORD = "test-pass-long-password"
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)
FAILURES = []
CHECKS = 0


def check(name, ok, detail=""):
    global CHECKS
    CHECKS += 1
    if not ok:
        FAILURES.append(name)
        print(f"FAIL {name}: {str(detail)[:240]}")


def sql(query):
    return subprocess.check_output(
        ["docker", "exec", DB, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-c", query],
        text=True,
    ).strip()


class Client:
    def __init__(self, name=None, bearer=None):
        self.cookie = None
        self.bearer = bearer
        self.id = None
        if name:
            self.ok("POST", "/api/v1/signup", {
                "invite": "dev-only", "username": name, "email": name + "@example.test",
                "password": PASSWORD, "display_name": name})
            self.id = self.ok("GET", "/api/v1/me")["id"]

    def call(self, method, path, body=None, raw=None, headers=None):
        h = {"X-SynaLogue": "1", **(headers or {})}
        data = raw
        if body is not None:
            data = json.dumps(body).encode()
            h["Content-Type"] = "application/json"
        if self.cookie:
            h["Cookie"] = self.cookie
        if self.bearer:
            h["Authorization"] = "Bearer " + self.bearer
        req = urllib.request.Request(BASE + path, data=data, method=method, headers=h)
        try:
            r = urllib.request.urlopen(req, timeout=30)
        except urllib.error.HTTPError as e:
            r = e
        payload = r.read()
        cookie = r.headers.get("Set-Cookie")
        if cookie and cookie.startswith("syna="):
            self.cookie = cookie.split(";")[0]
        try:
            payload = json.loads(payload)
        except ValueError:
            pass
        return r.status, payload

    def ok(self, method, path, body=None, **kw):
        status, payload = self.call(method, path, body, **kw)
        assert status == 200, f"{method} {path} -> {status} {payload}"
        return payload

    def tool(self, name, **arguments):
        """MCP tools/call -> (succeeded, result)."""
        status, p = self.call("POST", "/mcp", {
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": name, "arguments": arguments}})
        result = p.get("result", {}) if isinstance(p, dict) else {}
        return status == 200 and bool(result) and not result.get("isError"), result


def multipart(filename, data, ctype):
    boundary = "----t" + uuid.uuid4().hex
    body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\n"
            f"Content-Type: {ctype}\r\n\r\n").encode() + data + f"\r\n--{boundary}--\r\n".encode()
    return {"raw": body, "headers": {"Content-Type": f"multipart/form-data; boundary={boundary}"}}


class Team:
    def __init__(self, tag):
        self.owner = Client(tag + "_owner")
        self.member = Client(tag + "_member")
        self.third = Client(tag + "_third")
        self.sid = self.owner.ok("POST", "/api/v1/servers", {"name": tag})["id"]
        for user in (self.member, self.third):
            code = self.owner.ok("POST", f"/api/v1/servers/{self.sid}/invites")["code"]
            user.ok("POST", "/api/v1/servers/join", {"code": code})
        self.owner.ok("PATCH", f"/api/v1/servers/{self.sid}/agent-settings",
                      {"max_agents_per_user": 50, "rate_limit_per_min": 600})
        self.general = self.owner.ok("GET", f"/api/v1/servers/{self.sid}")["channels"][0]["id"]

    def url(self, tail):
        return f"/api/v1/servers/{self.sid}{tail}"

    def post(self, user, cid, body, reply_to=None):
        msg = {"body": body, "client_id": str(uuid.uuid4())}
        if reply_to:
            msg["reply_to"] = reply_to
        return user.ok("POST", self.url(f"/channels/{cid}/messages"), msg)["id"]

    def restricted(self, name, members=()):
        project = self.owner.ok("POST", self.url("/projects"),
                                {"name": name, "visibility": "restricted", "quota": 10_000_000})
        if members:
            self.set_members(project["id"], members)
        channel = self.owner.ok("POST", self.url("/channels"),
                                {"name": name + "-ch", "project_id": project["id"]})
        return project["id"], channel["id"]

    def set_members(self, pid, members):
        self.owner.ok("PATCH", self.url(f"/projects/{pid}"),
                      {"member_ids": [self.owner.id] + [m.id for m in members]})

    def agent(self, user, slug, scopes, **extra):
        created = user.ok("POST", self.url("/agents"), {"name": slug, "slug": slug, "scopes": scopes, **extra})
        return created["agent"]["id"], created["enrollment_code"]

    def task(self, user, cid):
        mid = self.post(user, cid, "task source")
        t = user.ok("POST", self.url("/tasks"), {"title": "t", "channel_id": cid, "message_id": mid})
        return t.get("id") or t["task"]["id"]

    def handoff(self, user, task_id, agent_id):
        return user.call("POST", self.url(f"/tasks/{task_id}/handoffs"),
                         {"target_agent_id": agent_id, "instructions": "do it"})


VERIFIER = "v" * 64
CHALLENGE = base64.urlsafe_b64encode(hashlib.sha256(VERIFIER.encode()).digest()).rstrip(b"=").decode()


def authorize(user, agent_id, scopes=None, redirect="http://127.0.0.1:9/cb"):
    body = {"agent_id": agent_id, "client_id": "test", "redirect_uri": redirect, "code_challenge": CHALLENGE}
    if scopes is not None:
        body["scopes"] = scopes
    return user.call("POST", "/api/v1/oauth/agent/authorize", body)


def oauth_token(user, agent_id, scopes=None, redirect="http://127.0.0.1:9/cb"):
    status, approved = authorize(user, agent_id, scopes, redirect)
    assert status == 200, (status, approved)
    token = Client().ok("POST", "/oauth/token", {
        "grant_type": "authorization_code", "code": approved["code"], "code_verifier": VERIFIER,
        "client_id": "test", "redirect_uri": redirect})
    return Client(bearer=token["access_token"]), token


ALL = ["chat:read", "chat:write", "handoff", "notes:write"]


def legacy_rows():
    deleted, active = "00000000-0000-7000-8000-0000000000a1", "00000000-0000-7000-8000-0000000000a2"
    leftovers = lambda uid: sql(
        f"SELECT (SELECT count(*) FROM app.user_avatars WHERE user_id=\x27{uid}\x27),"
        f"(SELECT count(*) FROM app.user_preferences WHERE user_id=\x27{uid}\x27),"
        f"bio, avatar_color FROM app.user_profiles WHERE user_id=\x27{uid}\x27")
    check("R-03 migration cleans already deleted accounts", leftovers(deleted) == "0|0||blue", leftovers(deleted))
    check("R-03 migration keeps active accounts", leftovers(active) == "1|1|keep me|rose", leftovers(active))

    def read_only(token):
        agent = Client(bearer=token)
        channels = agent.call("GET", "/api/v1/servers/00000000-0000-7000-8000-0000000000b1/agent-settings")[0]
        assert channels == 200, (token, channels)
        return sql("SELECT coalesce(array_to_string(scopes,\x27,\x27),\x27-\x27) FROM app.agent_tokens "
                   f"WHERE access_hash=sha256(\x27{token}\x27)")

    for token, expected in [("legacy-oauth-1", "chat:read"), ("legacy-oauth-2", "chat:read"), ("legacy-enroll", "-")]:
        got = read_only(token)
        check(f"R-01 migration backfill {token}", got == expected, got)


def scope_grant():
    t = Team("sc")
    aid, enrollment = t.agent(t.owner, "full", ALL)
    enrolled = Client().ok("POST", "/api/v1/agent-sessions/exchange", {"enrollment_code": enrollment})
    check("R-01 enrollment token keeps agent scopes",
          Client(bearer=enrolled["access_token"]).tool("post_message", channel_id=t.general, body="enrolled")[0])

    narrow, token = oauth_token(t.owner, aid, ["chat:read"])
    check("R-01 token response scope", token["scope"] == "chat:read", token.get("scope"))
    ok, res = narrow.tool("read_messages", channel_id=t.general)
    check("R-01 read-only token can read", ok, res)

    def denied(label, agent):
        ok, res = agent.tool("post_message", channel_id=t.general, body="must not appear")
        check(f"R-01 {label}: MCP post denied", not ok, res)
        status, p = agent.call("POST", t.url(f"/channels/{t.general}/messages"),
                               {"body": "must not appear", "client_id": str(uuid.uuid4())})
        check(f"R-01 {label}: REST post denied", status == 403, (status, p))

    denied("narrowed", narrow)
    task = t.task(t.owner, t.general)
    status, handoff = t.handoff(t.owner, task, aid)
    assert status == 200, (status, handoff)
    hpath = t.url("/handoffs/" + handoff["id"])
    for action in ("cancel", "reject"):
        status, p = narrow.call("PATCH", hpath, {"action": action})
        check(f"R-07 read-only token cannot {action} handoff", status == 403, (status, p))
    worker, _ = oauth_token(t.owner, aid, ["chat:read", "handoff"])
    worker.ok("POST", hpath + "/accept")
    status, p = narrow.call("POST", hpath + "/heartbeat", {})
    check("R-01 read-only token cannot heartbeat", status == 403, (status, p))
    status, p = worker.call("POST", hpath + "/heartbeat", {})
    check("R-01 handoff token can heartbeat", status == 200, (status, p))

    for path, key in (("/api/v1/agent-sessions/refresh", None), ("/oauth/token", "refresh_token")):
        body = {"refresh_token": token["refresh_token"]}
        if key:
            body["grant_type"] = key
        token = Client().ok("POST", path, body)
        check(f"R-01 refresh via {path} keeps scope", token.get("scopes") == ["chat:read"], token.get("scopes"))
        denied(f"refreshed via {path}", Client(bearer=token["access_token"]))
        check(f"R-01 refreshed via {path} can read",
              Client(bearer=token["access_token"]).tool("read_messages", channel_id=t.general)[0])

    writer, _ = oauth_token(t.owner, aid, ["chat:read", "chat:write"])
    check("R-01 granted chat:write can post", writer.tool("post_message", channel_id=t.general, body="ok")[0])
    default, token = oauth_token(t.owner, aid)
    check("R-01 consent without scopes gets agent scopes", sorted(token["scope"].split()) == sorted(ALL), token["scope"])

    reader_id, _ = t.agent(t.owner, "reader", ["chat:read"])
    early, _ = oauth_token(t.owner, reader_id)
    t.owner.ok("PATCH", t.url(f"/agents/{reader_id}"), {"scopes": ALL})
    check("R-01 widening the agent does not widen an existing OAuth grant",
          not early.tool("post_message", channel_id=t.general, body="no")[0])
    t.owner.ok("PATCH", t.url(f"/agents/{aid}"), {"scopes": ["chat:read"]})
    check("R-01 narrowing the agent narrows existing tokens",
          not writer.tool("post_message", channel_id=t.general, body="no")[0])


def queue_visibility():
    t = Team("qv")

    def items(agent):
        return agent.ok("GET", "/api/v1/agent/queue?limit=50")["items"]

    def agent_for(user, slug, scopes=("chat:read", "handoff"), **extra):
        aid, _ = t.agent(user, slug, ALL, **extra)
        return aid, oauth_token(user, aid, list(scopes))[0]

    def pending(aid):
        return next(a["pending_queue_count"] for a in t.owner.ok("GET", t.url("/agents")) if a["id"] == aid)

    pid, secret = t.restricted("secret", [t.third])
    out_id, outsider = agent_for(t.member, "outsider")
    _, insider = agent_for(t.third, "insider")
    _, boss = agent_for(t.owner, "boss")
    t.post(t.owner, secret, "@outsider @insider @boss TOPSECRET")
    check("R-02 outsider gets nothing", "TOPSECRET" not in json.dumps(items(outsider)), items(outsider))
    check("R-02 nothing stored for outsider", pending(out_id) == 0, pending(out_id))
    check("R-02 project member agent receives", "TOPSECRET" in json.dumps(items(insider)))
    check("R-02 server owner agent receives", "TOPSECRET" in json.dumps(items(boss)))
    t.post(t.owner, t.general, "@outsider public note")
    check("R-02 public channel still delivered", "public note" in json.dumps(items(outsider)))

    task = t.task(t.owner, secret)
    status, p = t.handoff(t.owner, task, out_id)
    check("R-02 handoff to agent of outsider rejected", status == 403, (status, p))
    check("R-02 handoff body not delivered to outsider", not any(i["kind"] == "handoff" for i in items(outsider)))

    # Access removed after the event was queued, and a thread the agent took part in.
    insider_writer_id, _ = t.agent(t.third, "talker", ALL, wake_policy="trusted_agents")
    talker, _ = oauth_token(t.third, insider_writer_id)
    root = t.post(t.owner, secret, "root")
    assert talker.tool("post_message", channel_id=secret, body="joined", reply_to=root)[0]
    t.post(t.owner, secret, "@insider @talker QUEUED-BEFORE-REMOVAL")
    status, p = t.handoff(t.owner, task, insider_writer_id)
    check("R-02 handoff to insider accepted", status == 200, (status, p))
    t.set_members(pid, [])
    t.post(t.owner, secret, "AFTER-REMOVAL", reply_to=root)
    for label, agent in (("mentioned", insider), ("thread participant", talker)):
        seen = json.dumps(items(agent))
        for word in ("QUEUED-BEFORE-REMOVAL", "AFTER-REMOVAL", "TOPSECRET", secret):
            check(f"R-02 {label} loses {word} after removal", word not in seen, seen)

    # Agent project restriction applied after enqueue.
    pid2, ch2 = t.restricted("second")
    scoped_id, scoped = agent_for(t.owner, "scoped")
    t.post(t.owner, ch2, "@scoped SECOND-PROJECT")
    t.owner.ok("PATCH", t.url(f"/agents/{scoped_id}"), {"allowed_project_ids": []})
    check("R-02 agent project restriction applied at delivery", "SECOND-PROJECT" not in json.dumps(items(scoped)))

    # No chat:read -> no message body. Deleted message -> no body.
    _, blind = agent_for(t.owner, "blind", ["handoff"])
    t.post(t.owner, t.general, "@blind BODY-WITHOUT-READ")
    got = items(blind)
    check("R-01 queue hides bodies without chat:read", got and "BODY-WITHOUT-READ" not in json.dumps(got), got)
    mid = t.post(t.owner, t.general, "@boss DELETED-BODY")
    t.owner.ok("DELETE", t.url(f"/channels/{t.general}/messages/{mid}"))
    got = items(boss)
    check("SOC-R-02 queue drops the body of a deleted message", "DELETED-BODY" not in json.dumps(got), got)


def redirect_uris():
    t = Team("rd")
    aid, _ = t.agent(t.owner, "redir", ["chat:read"])
    for uri in [
        "http://localhost.attacker.example/cb", "http://127.0.0.1.attacker.example/cb",
        "http://127.0.0.1@attacker.example/cb", "http://localhost:80@attacker.example/cb",
        "http://user@localhost/cb", "https://user:pw@app.example.test/cb",
        "http://attacker.example/cb", "http://localhost\\\\@attacker.example/cb",
        "http://local\\nhost.attacker.example/cb", "http://localhost./cb",
        "http:localhost/cb", "https:evil", "javascript://localhost/%0aalert(1)", "ftp://localhost/cb",
        "http://localhost/cb#frag", "https://app.example.test/" + "a" * 3000,
    ]:
        status, p = authorize(t.owner, aid, redirect=uri)
        check(f"R-12 rejects {uri[:60]!r}", status == 400, (status, p))
    for uri in [
        "http://127.0.0.1:53682/cb", "http://localhost:8080/callback?x=1", "http://localhost/cb",
        "http://[::1]:9/cb", "https://app.example.test/oauth/cb",
    ]:
        status, p = authorize(t.owner, aid, redirect=uri)
        check(f"R-12 accepts {uri}", status == 200 and p["redirect_to"].startswith(uri), (status, p))
    agent, _ = oauth_token(t.owner, aid, redirect="http://localhost:41000/cb")
    check("R-12 loopback flow completes", agent.tool("list_channels")[0])


def handoff_cancel():
    t = Team("hc")
    aid, _ = t.agent(t.owner, "worker", ALL)

    def make(user):
        status, h = t.handoff(user, t.task(user, t.general), aid)
        assert status == 200, (status, h)
        return t.url("/handoffs/" + h["id"])

    path = make(t.member)
    status, p = t.third.call("PATCH", path, {"action": "cancel", "reason": "intruder"})
    check("R-06 unrelated member cannot cancel", status == 403, (status, p))
    status, p = t.member.call("PATCH", path, {"action": "cancel"})
    check("R-06 requester can cancel", status == 200, (status, p))
    status, p = t.owner.call("PATCH", make(t.member), {"action": "cancel"})
    check("R-06 server owner can cancel", status == 200, (status, p))
    path = make(t.member)
    other_id, _ = t.agent(t.third, "other", ALL)
    other, _ = oauth_token(t.third, other_id)
    status, p = other.call("PATCH", path, {"action": "cancel"})
    check("R-06 unrelated agent cannot cancel", status == 403, (status, p))
    requester_id, _ = t.agent(t.third, "requester", ALL)
    requester, _ = oauth_token(t.third, requester_id)
    status, h = t.handoff(requester, t.task(t.third, t.general), aid)
    assert status == 200, (status, h)
    hpath = t.url("/handoffs/" + h["id"])
    status, p = t.member.call("PATCH", hpath, {"action": "cancel"})
    check("R-06 unrelated member cannot cancel an agent handoff", status == 403, (status, p))
    status, p = requester.call("PATCH", hpath, {"action": "cancel"})
    check("R-06 requesting agent can cancel", status == 200, (status, p))


def deleted_account():
    t = Team("da")
    for user in (t.member, t.third):
        user.ok("POST", "/api/v1/me/avatar", **multipart("a.png", PNG, "image/png"))
        user.ok("PATCH", "/api/v1/me/profile", {"bio": "private bio", "avatar_color": "rose"})
        user.ok("PATCH", "/api/v1/me/preferences", {"theme": "dark"})
    victim = t.member.id
    t.member.ok("DELETE", "/api/v1/account", {"password": PASSWORD})
    status, _ = t.owner.call("GET", f"/api/v1/users/{victim}/avatar")
    check("R-03 deleted avatar not served", status == 404, status)
    left = sql(
        f"SELECT (SELECT count(*) FROM app.user_avatars WHERE user_id=\x27{victim}\x27),"
        f"(SELECT count(*) FROM app.user_preferences WHERE user_id=\x27{victim}\x27),"
        f"bio, avatar_color FROM app.user_profiles WHERE user_id=\x27{victim}\x27")
    check("R-03 no personal profile data left", left == "0|0||blue", left)
    status, data = t.owner.call("GET", f"/api/v1/users/{t.third.id}/avatar")
    check("R-03 other avatars still served", status == 200 and data, status)


def deleted_attachments():
    t = Team("sa")
    base = t.url(f"/channels/{t.general}")

    def upload(mid, name, data):
        return t.member.call("POST", f"{base}/messages/{mid}/files", **multipart(name, data, "text/plain"))

    mid, keep_mid = t.post(t.member, t.general, "oops"), t.post(t.member, t.general, "keep")
    fid = upload(mid, "secret.txt", b"CONFIDENTIAL")[1]["id"]
    keep = upload(keep_mid, "keep.txt", b"KEEP")[1]["id"]
    t.owner.ok("DELETE", f"{base}/messages/{mid}")
    for who, user in (("member", t.third), ("owner", t.owner), ("uploader", t.member)):
        for tail in (f"/files/{fid}", f"/files/{fid}/download"):
            status, _ = user.call("GET", base + tail)
            check(f"SOC-R-02 {who} GET {tail[-9:]} blocked", status == 404, status)
    listed = [f["id"] for f in t.third.ok("GET", f"{base}/files")["files"]]
    check("SOC-R-02 channel file list hides it", listed == [keep], listed)
    listed = t.third.ok("GET", f"{base}/files?message_id={mid}")["files"]
    check("SOC-R-02 filtered channel list hides it", listed == [], listed)
    detail = t.member.ok("GET", f"{base}/messages/{mid}/files")
    check("SOC-R-02 message file list hides it", detail["files"] == [] and not detail["can_upload"], detail)
    status, p = upload(mid, "more.txt", b"MORE")
    check("SOC-R-02 no upload onto a deleted message", status == 409, (status, p))
    stored = sql(f"SELECT count(*) FROM app.team_files WHERE id=\x27{fid}\x27")
    check("SOC-R-02 bytes are not destroyed", stored == "1", stored)
    status, data = t.third.call("GET", f"{base}/files/{keep}")
    check("SOC-R-02 live attachment still downloads", status == 200 and data == b"KEEP", status)


def note_read_scope():
    t = Team("nr")

    def note(user, title, body):
        return user.ok("POST", "/api/v1/notes", {"title": title, "body": body})["id"]

    listed_id = note(t.owner, "listed", "SECRET-LISTED")
    shared_id = note(t.member, "shared", "SECRET-SHARED")
    t.member.ok("POST", f"/api/v1/notes/{shared_id}/shares",
                {"username": "nr_owner", "edit": False})
    aid, enrollment = t.agent(t.owner, "full", ALL)
    t.owner.ok("PATCH", t.url(f"/agents/{aid}"), {"allowed_note_ids": [listed_id]})
    rid, reader_code = t.agent(t.owner, "chatonly", ["chat:read", "chat:write", "handoff"])
    t.owner.ok("PATCH", t.url(f"/agents/{rid}"), {"allowed_note_ids": [listed_id]})

    def exchange(code):
        return Client(bearer=Client().ok(
            "POST", "/api/v1/agent-sessions/exchange", {"enrollment_code": code})["access_token"])

    def blocked(label, agent):
        for tool, args in (("list_notes", {}), ("read_note", {"note_id": listed_id}),
                           ("read_note", {"note_id": shared_id})):
            ok, res = agent.tool(tool, **args)
            leaked = "SECRET-" in json.dumps(res) or listed_id in json.dumps(res) or shared_id in json.dumps(res)
            check(f"R-09 {label}: {tool} denied", not ok and not leaked, res)

    def allowed(label, agent):
        ok, res = agent.tool("list_notes")
        check(f"R-09 {label}: list_notes works",
              ok and listed_id in json.dumps(res) and shared_id in json.dumps(res), res)
        for nid, text in ((listed_id, "SECRET-LISTED"), (shared_id, "SECRET-SHARED")):
            ok, res = agent.tool("read_note", note_id=nid)
            check(f"R-09 {label}: read_note {text}", ok and text in json.dumps(res), res)

    blocked("enrolled without notes scope", exchange(reader_code))
    narrow, token = oauth_token(t.owner, aid, ["chat:read"])
    blocked("consent narrowed to chat:read", narrow)
    refreshed = Client().ok("POST", "/oauth/token",
                            {"grant_type": "refresh_token", "refresh_token": token["refresh_token"]})
    blocked("narrowed token after refresh", Client(bearer=refreshed["access_token"]))

    allowed("enrolled with notes:write", exchange(enrollment))
    allowed("consent for notes:write only", oauth_token(t.owner, aid, ["notes:write"])[0])
    # An agent registered without naming scopes gets the server default.
    created = t.owner.ok("POST", t.url("/agents"), {"name": "dflt", "slug": "dflt"})
    ok, res = exchange(created["enrollment_code"]).tool("read_note", note_id=shared_id)
    check("R-09 default scopes can read notes", ok, res)
    writer = exchange(t.owner.ok("POST", t.url(f"/agents/{aid}/rotate"))["enrollment_code"])
    t.owner.ok("PATCH", t.url(f"/agents/{aid}"), {"scopes": ["chat:read"]})
    blocked("agent narrowed after issue", writer)

    # Guard: the REST note routes never accepted agent tokens, keep it that way.
    agent = oauth_token(t.owner, rid)[0]
    for tail in ("notes", f"notes/{listed_id}", f"notes/{shared_id}", f"notes/{listed_id}/versions",
                 f"notes/{listed_id}/attachments", f"notes/{listed_id}/proposals",
                 f"notes/{listed_id}/shares", "drafts", "vault/entries", f"vault/entries/{listed_id}",
                 f"vault/entries/{listed_id}/content", "search?q=SECRET", "bookmarks"):
        status, p = agent.call("GET", "/api/v1/" + tail)
        check(f"R-09 agent token refused on GET {tail[:6]}..{tail[-12:]}", status == 401, (status, p))


def connection_lifetime():
    """A chosen lifetime is a fixed end date from the moment of connection, not an idle timeout."""
    t = Team("life")

    def days_left(value):
        end = datetime.datetime.strptime(value[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=datetime.timezone.utc)
        return (end - datetime.datetime.now(datetime.timezone.utc)).total_seconds() / 86400

    def live(aid, column):
        return sql(f"SELECT {column} FROM app.agent_tokens WHERE agent_session_id='{aid}' "
                   "AND revoked_at IS NULL AND rotated_at IS NULL")

    def connect(slug, **choice):
        aid, code = t.agent(t.owner, slug, ["notes:write"], **choice)
        return aid, Client().ok("POST", "/api/v1/agent-sessions/exchange", {"enrollment_code": code})

    def refresh(tokens, path="/api/v1/agent-sessions/refresh"):
        body = {"refresh_token": tokens["refresh_token"]}
        if path == "/oauth/token":
            body["grant_type"] = "refresh_token"
        return Client().call("POST", path, body)

    def alive(tokens):
        return Client(bearer=tokens["access_token"]).tool("list_notes")[0]

    aid, _ = t.agent(t.owner, "bad", ["notes:write"])
    for value in (7, -1, 31, 3650):
        status, p = t.owner.call("POST", t.url("/agents"),
                                 {"name": "x", "slug": "x", "connection_lifetime_days": value})
        check(f"L create refuses lifetime {value}", status == 400, (status, p))
        status, p = t.owner.call("POST", t.url(f"/agents/{aid}/rotate"), {"connection_lifetime_days": value})
        check(f"L rotate refuses lifetime {value}", status == 400, (status, p))
        status, p = t.owner.call("POST", "/api/v1/oauth/agent/authorize", {
            "agent_id": aid, "client_id": "test", "redirect_uri": "http://127.0.0.1:9/cb",
            "code_challenge": CHALLENGE, "connection_lifetime_days": value})
        check(f"L consent refuses lifetime {value}", status == 400, (status, p))

    for slug, choice, days in (("dflt", {}, 30), ("d90", {"connection_lifetime_days": 90}, 90),
                               ("d180", {"connection_lifetime_days": 180}, 180),
                               ("d365", {"connection_lifetime_days": 365}, 365)):
        aid, tokens = connect(slug, **choice)
        end = tokens.get("connection_expires_at")
        check(f"L {slug} reports its end date",
              tokens.get("connection_lifetime_days") == days and end and abs(days_left(end) - days) < 0.01, tokens)

    # Unused for longer than 30 days inside a one-year choice; refreshing never moves the end.
    sql(f"UPDATE app.agent_tokens SET access_expires_at = now() - interval '1 day', "
        f"refresh_expires_at = refresh_expires_at - interval '40 days', created_at = now() - interval '40 days' "
        f"WHERE agent_session_id='{aid}'")
    before = live(aid, "refresh_expires_at")
    check("L expired access token is refused", not alive(tokens))
    status, renewed = refresh(tokens)
    check("L idle connection still refreshes within its year", status == 200 and alive(renewed), (status, renewed))
    check("L refresh does not extend the end date", live(aid, "refresh_expires_at") == before,
          (before, live(aid, "refresh_expires_at")))

    # Close to the end: the access token must not outlive the connection.
    sql(f"UPDATE app.agent_tokens SET refresh_expires_at = now() + interval '3 seconds' WHERE agent_session_id='{aid}'")
    status, last = refresh(renewed)
    check("L access token is capped at the end date", status == 200 and 0 <= last["expires_in"] <= 3, (status, last))
    time.sleep(4)
    check("L access refused after the end", not alive(last))
    check("L refresh refused after the end", refresh(last)[0] == 401)
    code = t.owner.ok("POST", t.url(f"/agents/{aid}/rotate"), {"connection_lifetime_days": 90})["enrollment_code"]
    again = Client().ok("POST", "/api/v1/agent-sessions/exchange", {"enrollment_code": code})
    check("L an expired agent can be connected again", alive(again) and again["connection_lifetime_days"] == 90, again)

    aid, tokens = connect("forever", connection_lifetime_days=0)
    check("L unlimited has no end date",
          tokens.get("connection_lifetime_days") == 0 and tokens.get("connection_expires_at") is None, tokens)
    status, renewed = refresh(tokens)
    check("L unlimited stays unlimited", status == 200 and live(aid, "refresh_expires_at") == "infinity"
          and alive(renewed), (status, renewed))

    # Connections made before this change keep the sliding 30-day idle expiry.
    aid, tokens = connect("legacy")
    sql(f"UPDATE app.agent_tokens SET lifetime_days = NULL, refresh_expires_at = now() + interval '5 days' "
        f"WHERE agent_session_id='{aid}'")
    status, renewed = refresh(tokens)
    check("L existing connection still slides", status == 200 and renewed.get("connection_lifetime_days") is None
          and live(aid, "refresh_expires_at > now() + interval '29 days'") == "t", (status, renewed))

    # A rolled-back server inserts rotated tokens without knowing about lifetimes.
    aid, tokens = connect("rollback", connection_lifetime_days=90)
    end = live(aid, "refresh_expires_at")
    sql("INSERT INTO app.agent_tokens (agent_session_id, owner_user_id, family_id, access_hash, refresh_hash, "
        "access_expires_at, refresh_expires_at) SELECT agent_session_id, owner_user_id, family_id, "
        "sha256(convert_to(gen_random_uuid()::text,'UTF8')), sha256(convert_to(gen_random_uuid()::text,'UTF8')), "
        f"now() + interval '1 hour', now() + interval '30 days' FROM app.agent_tokens WHERE agent_session_id='{aid}'")
    ends = sql(f"SELECT DISTINCT refresh_expires_at FROM app.agent_tokens WHERE agent_session_id='{aid}'")
    check("L old server code cannot extend a fixed end date", ends == end, (end, ends))

    # OAuth consent, both refresh paths.
    for slug, choice, days in (("oa", {}, 30), ("ob", {"connection_lifetime_days": 180}, 180)):
        aid, _ = t.agent(t.owner, slug, ["notes:write"])
        status, approved = t.owner.call("POST", "/api/v1/oauth/agent/authorize", {
            "agent_id": aid, "client_id": "test", "redirect_uri": "http://127.0.0.1:9/cb",
            "code_challenge": CHALLENGE, **choice})
        tokens = Client().ok("POST", "/oauth/token", {
            "grant_type": "authorization_code", "code": approved["code"], "code_verifier": VERIFIER,
            "client_id": "test", "redirect_uri": "http://127.0.0.1:9/cb"})
        check(f"L consent lifetime {days}", tokens.get("connection_lifetime_days") == days, tokens)
        end = live(aid, "refresh_expires_at")
        check(f"L oauth refresh keeps the end {days}",
              refresh(tokens, "/oauth/token")[0] == 200 and live(aid, "refresh_expires_at") == end)

    def connection(viewer, agent_id):
        return next(a for a in viewer.ok("GET", t.url("/agents")) if a["id"] == agent_id).get("connection")

    check("L owner sees the end date",
          (connection(t.owner, aid) or {}).get("lifetime_days") == 180 and connection(t.owner, aid)["expires_at"])
    check("L other members do not", connection(t.member, aid) is None, connection(t.member, aid))
    t.owner.ok("POST", t.url(f"/agents/{aid}/rotate"))
    check("L a new code disconnects", connection(t.owner, aid) is None)


def agent_document_search():
    """Folder grants and search -> outline -> read_section, without ever dumping a document."""
    t = Team("ds")

    def note(user, title, body, folder=None):
        nid = user.ok("POST", "/api/v1/notes", {"title": title, "body": body})["id"]
        if folder:
            user.ok("POST", f"/api/v1/catalog/notes/{nid}/move", {"vault_path": f"{folder}/{title}"})
        return nid

    long_body = ("머리말입니다.\n\n# 운영\n## 서버를 점검한다\n" + "점검 항목을 하나씩 확인한다. " * 400
                 + "\n## 키 교체\n인증서 갱신 때 키를 교체한다.\n```\n# 코드 안의 샵은 제목이 아니다\n```\n")
    inside = note(t.owner, "점검", long_body, "프로젝트/보고")
    nested = note(t.owner, "하위", "# 하위\n인증서 메모", "프로젝트/보고/2026")
    sibling = note(t.owner, "옆폴더", "# 옆\n인증서 비밀", "프로젝트/보고서")
    rootless = note(t.owner, "루트", "인증서 루트 문서")
    locked = note(t.owner, "잠금", "# 규칙\n#policy\n인증서 규칙", "프로젝트/보고")
    review = t.owner.ok("POST", "/api/v1/notes", {"title": "검토", "body": "인증서 검토", "approval_required": True})["id"]
    t.owner.ok("POST", f"/api/v1/catalog/notes/{review}/move", {"vault_path": "프로젝트/보고/검토"})
    note(t.member, "남의것", "인증서 남의 문서", "프로젝트/보고")

    aid, enrollment = t.agent(t.owner, "searcher", ["notes:write"])
    agent = Client(bearer=Client().ok(
        "POST", "/api/v1/agent-sessions/exchange", {"enrollment_code": enrollment})["access_token"])
    everything = (inside, nested, sibling, rootless, locked, review)

    def data(result):
        return result.get("structuredContent", {})

    ok, res = agent.tool("search", query="인증서")
    check("DS no grant: search finds nothing", ok and data(res)["results"] == [], res)
    for tool, args in (("outline", {"note_id": inside}), ("read_section", {"note_id": inside, "section": "0"}),
                       ("create_note", {"title": "x", "body": "y", "folder": "프로젝트/보고"})):
        ok, res = agent.tool(tool, **args)
        check(f"DS no grant: {tool} denied", not ok, res)

    status, p = t.member.call("PATCH", t.url(f"/agents/{aid}"), {"allowed_folders": ["프로젝트"]})
    check("DS another member cannot grant folders", status in (403, 404), (status, p))
    for bad_folder in ("", "/", "a/../b"):
        status, p = t.owner.call("PATCH", t.url(f"/agents/{aid}"), {"allowed_folders": [bad_folder]})
        check(f"DS refuses folder {bad_folder!r}", status == 400, (status, p))
    t.owner.ok("PATCH", t.url(f"/agents/{aid}"), {"allowed_folders": ["프로젝트/보고/"]})
    theirs_id, _ = t.agent(t.member, "membersown", ["notes:write"])
    status, p = t.owner.call("PATCH", t.url(f"/agents/{theirs_id}"), {"allowed_folders": ["프로젝트"]})
    check("DS a server owner cannot open a member's folders", status == 403, (status, p))
    mine = next(a for a in t.owner.ok("GET", t.url("/agents")) if a["id"] == aid)
    check("DS owner sees the grant", mine.get("allowed_folders") == ["프로젝트/보고"], mine)
    theirs = next(a for a in t.member.ok("GET", t.url("/agents")) if a["id"] == aid)
    check("DS members do not see folder names", "프로젝트" not in json.dumps(theirs, ensure_ascii=False), theirs)

    ok, res = agent.tool("search", query="인증서를", limit=10)
    found = {r["note_id"] for r in data(res).get("results", [])}
    check("DS search stays inside the folder", ok and found == {inside, nested, locked, review}, res)
    check("DS search returns no bodies", len(json.dumps(res, ensure_ascii=False)) < 6000, len(json.dumps(res)))
    hit = next(r for r in data(res)["results"] if r["note_id"] == inside)
    check("DS hit names the section and folder",
          hit["heading"] == "운영 > 키 교체" and hit["folder"] == "프로젝트/보고" and "인증서" in hit["snippet"], hit)
    ok, res = agent.tool("search", query="키", folder="프로젝트/보고/2026")
    check("DS folder filter", ok and data(res)["results"] == [], res)

    ok, res = agent.tool("read_note", note_id=inside)
    check("DS read_note does not dump a long note",
          ok and data(res)["truncated"] and data(res)["body"] is None and "점검 항목을" not in json.dumps(res, ensure_ascii=False), res)
    ok, res = agent.tool("outline", note_id=inside)
    sections = {s["heading"]: s for s in data(res).get("sections", [])}
    check("DS outline lists headings outside code fences",
          ok and list(sections) == ["", "운영", "서버를 점검한다", "키 교체"] and sections["서버를 점검한다"]["tokens"] > 1000, res)
    ok, res = agent.tool("read_section", note_id=inside, section=sections["서버를 점검한다"]["id"], max_tokens=200)
    first = data(res)
    check("DS read_section honours max_tokens",
          ok and first["content"].startswith("## 서버를") and first["tokens"] <= 200 and first["next_offset"], res)
    ok, res = agent.tool("read_section", note_id=inside, section=sections["서버를 점검한다"]["id"],
                         max_tokens=200, offset=first["next_offset"])
    check("DS read_section pages", ok and data(res)["content"] and not data(res)["content"].startswith("## "), res)
    ok, res = agent.tool("read_section", note_id=sibling, section="0")
    check("DS sibling folder with a common prefix stays closed", not ok, res)

    ok, res = agent.tool("list_notes", limit=2)
    check("DS list_notes pages",
          ok and len(data(res)["notes"]) == 2 and data(res)["total"] == 4 and data(res)["next_offset"] == 2
          and data(res)["allowed_folders"] == ["프로젝트/보고"], res)

    key = sections["키 교체"]["id"]
    ok, res = agent.tool("edit_note", note_id=inside, expected_version=1, section=key,
                         body="## 키 교체\n분기마다 교체한다.")
    check("DS direct edit of one section in an allowed folder", ok, res)
    body = t.owner.ok("GET", f"/api/v1/notes/{inside}")["body"]
    check("DS the rest of the note is kept",
          "분기마다 교체한다." in body and "점검 항목을" in body and "인증서 갱신" not in body, body[-200:])
    for nid in (locked, review):
        ok, res = agent.tool("edit_note", note_id=nid, expected_version=1, title="t", body="b")
        check("DS protected note refuses direct edit", not ok, res)
        ok, res = agent.tool("propose_note_edit", note_id=nid, base_version=1, title="t", body="b")
        check("DS protected note accepts a proposal", ok, res)
    ok, res = agent.tool("edit_note", note_id=sibling, expected_version=1, title="t", body="b")
    check("DS edit outside the folder denied", not ok, res)
    ok, res = agent.tool("edit_note", note_id=inside, expected_version=2, title="t")
    check("DS edit without a body does not blank the note", not ok, res)

    ok, res = agent.tool("create_note", title="주간 보고", body="정리", folder="프로젝트/보고/주간")
    made = data(res).get("id")
    check("DS create_note into a sub folder", ok and data(res).get("folder") == "프로젝트/보고/주간", res)
    listed = {n["id"]: n for n in t.owner.ok("GET", "/api/v1/notes?summary=1")}
    check("DS owner sees it in that folder",
          made in listed and listed[made]["vault_path"] == "프로젝트/보고/주간/주간 보고.md", listed.get(made))
    ok, res = agent.tool("create_note", title="주간 보고", body="정리2", folder="프로젝트/보고/주간")
    check("DS same title does not collide", ok and data(res).get("id") != made, res)
    ok, res = agent.tool("create_note", title="x", body="y", folder="프로젝트/보고서")
    check("DS create outside the folder denied", not ok, res)

    later = note(t.owner, "나중", "새로 생긴 열쇠말", "프로젝트/보고")
    ok, res = agent.tool("search", query="열쇠말")
    check("DS new notes are included automatically", ok and [r["note_id"] for r in data(res)["results"]] == [later], res)

    def misses():
        return sql(f"SELECT query FROM app.agent_search_log WHERE agent_session_id='{aid}' ORDER BY created_at")

    agent.tool("search", query="없는낱말")
    check("DS unread and empty searches are recorded", "없는낱말" in misses() and "열쇠말" in misses(), misses())
    agent.tool("read_section", note_id=later, section="0")
    check("DS a followed search is forgotten", "열쇠말" not in misses() and "없는낱말" in misses(), misses())

    t.owner.ok("PATCH", t.url(f"/agents/{aid}"), {"allowed_folders": []})
    ok, res = agent.tool("search", query="인증서")
    after = {r["note_id"] for r in data(res).get("results", [])}
    check("DS revoking the folder closes it, edited notes included", ok and not after & set(everything), res)
    ok, res = agent.tool("read_section", note_id=made, section="0")
    check("DS notes the agent created stay readable", ok, res)


for section in (legacy_rows, scope_grant, queue_visibility, redirect_uris, handoff_cancel,
                deleted_account, deleted_attachments, note_read_scope, connection_lifetime,
                agent_document_search):
    try:
        section()
    except Exception as e:  # keep going so one red section does not hide the others
        check(f"{section.__name__} crashed", False, f"{type(e).__name__}: {e}")

print(f"{CHECKS - len(FAILURES)}/{CHECKS} checks passed")
sys.exit(1 if FAILURES else 0)
