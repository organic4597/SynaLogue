#!/usr/bin/env python3
"""Agent file tools (/mcp upload_file, list_files, read_file) and their limits."""
import http.cookiejar
import json
import os
import subprocess
import urllib.error
import urllib.request
import uuid

ROOT = os.environ["TEST_LIMIT_BASE_URL"]
DB = os.environ["TEST_DB_CONTAINER"]
PASSWORD = "test-pass-long-password"


class Client:
    def __init__(self, bearer=None):
        self.bearer = bearer
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def call(self, method, path, body=None, raw=None, headers=None):
        h = {"X-SynaLogue": "1", **(headers or {})}
        if body is not None:
            raw = json.dumps(body).encode()
            h["Content-Type"] = "application/json"
        if self.bearer:
            h["Authorization"] = "Bearer " + self.bearer
        req = urllib.request.Request(ROOT + path, data=raw, method=method, headers=h)
        try:
            res = self.opener.open(req, timeout=60)
        except urllib.error.HTTPError as exc:
            res = exc
        data = res.read()
        try:
            data = json.loads(data)
        except ValueError:
            pass
        return res.status, data

    def ok(self, method, path, body=None):
        status, data = self.call(method, path, body)
        assert status == 200, (method, path, status, data)
        return data

    def tool(self, name, **arguments):
        status, data = self.call("POST", "/mcp", {
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": name, "arguments": arguments}})
        result = data.get("result", {}) if isinstance(data, dict) else {}
        good = status == 200 and bool(result) and not result.get("isError")
        return good, result.get("structuredContent") if good else (status, data)


def sql(statement):
    return subprocess.check_output(
        ["docker", "exec", DB, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres",
         "-c", statement], text=True).strip()


def signup(name):
    client = Client()
    client.ok("POST", "/api/v1/signup", {
        "invite": "dev-only", "username": name, "email": name + "@example.test",
        "password": PASSWORD, "display_name": name})
    return client


owner, member = signup("af_owner"), signup("af_member")
sid = owner.ok("POST", "/api/v1/servers", {"name": "files"})["id"]
code = owner.ok("POST", f"/api/v1/servers/{sid}/invites")["code"]
member.ok("POST", "/api/v1/servers/join", {"code": code})
base = f"/api/v1/servers/{sid}"
general = owner.ok("GET", base)["channels"][0]["id"]


def restricted(user, name):
    project = user.ok("POST", base + "/projects", {"name": name, "visibility": "restricted", "quota": 100})
    channel = user.ok("POST", base + "/channels", {"name": name + "-ch", "project_id": project["id"]})
    return project["id"], channel["id"]


def agent(user, slug, scopes, **extra):
    body = {"name": slug, "slug": slug, **extra}
    if scopes is not None:
        body["scopes"] = scopes
    created = user.ok("POST", base + "/agents", body)
    token = Client().ok("POST", "/api/v1/agent-sessions/exchange",
                        {"enrollment_code": created["enrollment_code"]})
    return created["agent"], Client(token["access_token"])


secret_pid, secret_channel = restricted(owner, "secret")
tiny_pid, tiny_channel = restricted(owner, "tiny")
owner.ok("PATCH", base + "/agent-settings", {"max_agents_per_user": 50, "rate_limit_per_min": 600})
ALL = ["chat:read", "chat:write", "files:read", "files:write"]

# File scopes are never granted unless asked for.
default, plain = agent(owner, "defaults", None)
assert default["scopes"] == ["chat:read", "chat:write", "handoff", "notes:write"], default
for name, args in [("upload_file", {"filename": "a.md", "content": "a"}), ("list_files", {}),
                   ("read_file", {"file_id": str(uuid.uuid4())}),
                   ("upload_file", {"filename": "a.md", "content": "a", "channel_id": general})]:
    assert not plain.tool(name, **args)[0], name
print("PASS: file scopes off by default")

bot_row, bot = agent(owner, "writer", ALL, allowed_project_ids=[tiny_pid])
aid = bot_row["id"]

# Only .md names with plain text get in, for both destinations.
bad = [("a.txt", "x"), ("a.pdf", "%PDF-1.7"), ("a.md.exe", "x"), ("a", "x"), (".md", "x"),
       ("../a.md", "x"), ("d/a.md", "x"), ("a\u202e.md", "x"), ("a.md", ""), ("a.md", "a\0b"),
       ("a.md", "PK\u0003\u0004"), ("a.md", "%PDF-1.7\n"), ("a.md", "x\u0007"),
       ("a.md", "x" * (1024 * 1024 + 1))]
for destination in ({}, {"channel_id": general}):
    for name, content in bad:
        good, out = bot.tool("upload_file", filename=name, content=content, **destination)
        assert not good, (name, content[:20], out)
# Bytes that are not UTF-8, sent straight over HTTP, never reach the tool.
raw = (b'{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"upload_file",'
       b'"arguments":{"filename":"a.md","content":"\xff\xfe\x00"}}}')
status, out = bot.call("POST", "/mcp", raw=raw, headers={"Content-Type": "application/json"})
assert status == 400, (status, out)
# The people-only upload endpoints refuse an agent token.
mark = "----x"
form = (f'--{mark}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n\r\n'
        f"%PDF-1.7\r\n--{mark}--\r\n").encode()
multipart = {"Content-Type": f"multipart/form-data; boundary={mark}"}
message = owner.ok("POST", base + f"/channels/{general}/messages",
                   {"body": "m", "client_id": str(uuid.uuid4())})["id"]
for path in ("/api/v1/files", base + f"/channels/{general}/messages/{message}/files"):
    status, out = bot.call("POST", path, raw=form, headers=multipart)
    assert status == 401, (path, status, out)
assert sql("SELECT count(*) FROM app.notes") == "0" and sql("SELECT count(*) FROM app.team_files") == "0"
print("PASS: non-.md and binary rejected by the tool and over HTTP")

# A note upload lands in the agent's own folder and records the agent.
good, note = bot.tool("upload_file", filename="2026-12-26 보고.md", content="# 결과\r\n본문\t끝\n",
                      folder="주간")
assert good and note["vault_path"] == "에이전트/writer/주간/2026-12-26 보고.md", note
nid = note["note_id"]
assert owner.ok("GET", f"/api/v1/catalog/notes/{nid}")["vault_path"] == note["vault_path"]
assert sql(f"SELECT agent_session_id FROM app.note_versions WHERE note_id='{nid}'") == aid
for folder in ("..", "a/../..", "../../x"):
    assert not bot.tool("upload_file", filename="x.md", content="x", folder=folder)[0], folder
assert not bot.tool("upload_file", filename="x.md", content="x", folder="f", channel_id=general)[0]
# Duplicates never overwrite, whatever the case.
for name in ("2026-12-26 보고.md", "2026-12-26 보고.MD"):
    good, out = bot.tool("upload_file", filename=name, content="other", folder="주간")
    assert not good, out
assert bot.tool("read_file", file_id=nid)[1]["content"] == "# 결과\r\n본문\t끝\n"
assert [f["file_id"] for f in bot.tool("list_files")[1]["files"]] == [nid]
print("PASS: note upload, list, read and duplicates")

# The owner's other notes, and another owner's, stay out of reach until allowed.
mine = owner.ok("POST", "/api/v1/notes", {"title": "private", "body": "owner only"})["id"]
theirs = member.ok("POST", "/api/v1/notes", {"title": "theirs", "body": "member only"})["id"]
peer_row, peer = agent(member, "peer", ALL)
for stranger, hidden in [(bot, mine), (bot, theirs), (peer, nid), (peer, mine)]:
    assert not stranger.tool("read_file", file_id=hidden)[0], hidden
    assert hidden not in [f["file_id"] for f in stranger.tool("list_files")[1]["files"]]
owner.ok("PATCH", base + f"/agents/{aid}", {"allowed_note_ids": [mine, nid]})
assert bot.tool("read_file", file_id=mine)[1]["content"] == "owner only"
# A server owner cannot hand file access to someone else's agent.
limited, _ = agent(member, "limited", ["chat:read"])
status, _ = owner.call("PATCH", base + f"/agents/{limited['id']}", {"scopes": ["chat:read", "files:read"]})
assert status == 403, status
status, _ = owner.call("PATCH", base + f"/agents/{limited['id']}", {"allowed_note_ids": [mine]})
assert status == 403, status
member.ok("PATCH", base + f"/agents/{limited['id']}", {"scopes": ["chat:read", "files:read"]})
print("PASS: only own uploads and allowed notes")

# Channel attachments follow channel scope, quota and the agent column.
good, sent = bot.tool("upload_file", filename="note.md", content="hello", channel_id=general,
                      message="보고")
assert good, sent
assert sql(f"SELECT agent_session_id FROM app.team_files WHERE id='{sent['file_id']}'") == aid
assert sql(f"SELECT agent_session_id FROM app.team_messages WHERE id='{sent['message_id']}'") == aid
count = sql("SELECT count(*) FROM app.team_messages")
good, out = bot.tool("upload_file", filename="NOTE.md", content="hello", channel_id=general)
assert not good, out
assert sql("SELECT count(*) FROM app.team_messages") == count, "refused upload left a message"
assert bot.tool("upload_file", filename="note.md", content="changed", channel_id=general)[0]
listed = bot.tool("list_files", channel_id=general)[1]["files"]
assert sent["file_id"] in [f["file_id"] for f in listed], listed
assert bot.tool("read_file", file_id=sent["file_id"], channel_id=general)[1]["content"] == "hello"
# Outside the allowed project: nothing, for read and write alike.
good, hidden = agent(owner, "insider", ALL)[1].tool(
    "upload_file", filename="s.md", content="secret", channel_id=secret_channel)
assert good, hidden
assert not bot.tool("list_files", channel_id=secret_channel)[0]
assert not bot.tool("read_file", file_id=hidden["file_id"], channel_id=secret_channel)[0]
assert not bot.tool("read_file", file_id=hidden["file_id"], channel_id=general)[0]
assert not bot.tool("upload_file", filename="s2.md", content="x", channel_id=secret_channel)[0]
# A channel the agent's owner cannot see.
assert not peer.tool("list_files", channel_id=secret_channel)[0]
assert not peer.tool("upload_file", filename="p.md", content="x", channel_id=secret_channel)[0]
# Project quota (100 bytes).
good, out = bot.tool("upload_file", filename="big.md", content="x" * 101, channel_id=tiny_channel)
assert not good and "용량" in json.dumps(out, ensure_ascii=False), out
assert bot.tool("upload_file", filename="small.md", content="x" * 50, channel_id=tiny_channel)[0]
# Attaching needs chat:write too; reading attachments needs chat:read.
_, filer = agent(owner, "filer", ["files:read", "files:write"])
assert not filer.tool("upload_file", filename="f.md", content="x", channel_id=general)[0]
assert not filer.tool("list_files", channel_id=general)[0]
assert filer.tool("upload_file", filename="f.md", content="x")[0]
print("PASS: channel scope, quota and duplicates")

# No delete tool; rate limit and kill switch apply.
_, listing = bot.call("POST", "/mcp", {"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
names = [t["name"] for t in listing["result"]["tools"]]
assert {"upload_file", "list_files", "read_file"} <= set(names)
assert not [n for n in names if "delete" in n or "remove" in n], names
owner.ok("PATCH", base + "/agent-settings", {"rate_limit_per_min": 1})
_, slow = agent(owner, "slow", ALL)
assert slow.tool("upload_file", filename="1.md", content="x")[0]
assert not slow.tool("upload_file", filename="2.md", content="x")[0]
owner.ok("PATCH", base + "/agent-settings", {"rate_limit_per_min": 600, "kill_switch": True})
good, out = bot.tool("list_files")
assert not good and out[0] == 503, out
print("PASS: no delete, rate limit, kill switch")
