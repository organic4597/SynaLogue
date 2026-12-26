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




def folder_note(user, path, body="seed"):
    nid = user.ok("POST", "/api/v1/notes", {"title": path.rsplit("/", 1)[-1][:-3], "body": body})["id"]
    user.ok("POST", f"/api/v1/catalog/notes/{nid}/move", {"vault_path": path})
    return nid


def folders(aid_):
    return sql(f"SELECT array_to_string(allowed_folders, ',') FROM app.agent_sessions WHERE id='{aid_}'")


seed = folder_note(owner, "계획/seed.md", "plan seed")
sibling = folder_note(owner, "계획2/other.md", "sibling")
deep = folder_note(owner, "계획/주간/w.md", "weekly")
outside = folder_note(owner, "비밀/s.md", "hidden")
folder_note(member, "남의/m.md", "member")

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

bot_row, bot = agent(owner, "writer", ALL, allowed_project_ids=[tiny_pid],
                     allowed_folders=["계획"])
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
assert sql("SELECT count(*) FROM app.notes") == "5" and sql("SELECT count(*) FROM app.team_files") == "0"
print("PASS: non-.md and binary rejected by the tool and over HTTP")

# Only the owner grants folders, only existing ones; nothing is created without one.
offered = owner.ok("GET", "/api/v1/me/library-folders")["folders"]
assert offered == ["계획", "계획/주간", "계획2", "비밀"], offered
for bad_folder in ("없음", "남의", "", "..", "계획/../비밀", "계"):
    status, out = owner.call("PATCH", base + f"/agents/{aid}", {"allowed_folders": [bad_folder]})
    assert status == 400, (bad_folder, status, out)
none_row, none = agent(owner, "nofolder", ALL + ["notes:write"])
for name, args in [("create_note", {"folder": "계획", "title": "x", "body": "x"}),
                   ("upload_file", {"folder": "계획", "filename": "x.md", "content": "x"})]:
    good, out = none.tool(name, **args)
    assert not good and "지정한 문서함 폴더가 없어" in json.dumps(out, ensure_ascii=False), out
assert not none.tool("read_note", note_id=seed)[0] and none.tool("list_files")[1]["files"] == []
print("PASS: no folder, no access")

listed = bot.tool("list_files")[1]
assert listed["folders"] == ["계획"]
assert {f["file_id"] for f in listed["files"]} == {seed, deep}, listed
for hidden in (sibling, outside):
    assert not bot.tool("read_file", file_id=hidden)[0]
    assert not bot.tool("read_note", note_id=hidden)[0]
    assert not bot.tool("edit_note", note_id=hidden, expected_version=1, title="x", body="x")[0]
assert bot.tool("read_note", note_id=deep)[1]["body"] == "weekly"

# Create only inside the grant, only in folders that exist.
before = sql("SELECT count(*) FROM app.notes")
for folder in (None, "", "계획2", "비밀", "..", "계획/..", "계획/../비밀", "계획/새폴더", "남의", "계"):
    where = {} if folder is None else {"folder": folder}
    assert not bot.tool("upload_file", filename="x.md", content="x", **where)[0], folder
    assert not bot.tool("create_note", title="x", body="x", **where)[0], folder
for title in ("../x", "a/b", ".x"):
    assert not bot.tool("create_note", folder="계획", title=title, body="x")[0], title
assert sql("SELECT count(*) FROM app.notes") == before
assert not bot.tool("upload_file", filename="x.md", content="x", folder="계획", channel_id=general)[0]
good, note = bot.tool("upload_file", filename="2026-12-26 보고.md", content="# 결과\r\n본문\t끝\n",
                      folder="계획/주간")
assert good and note["vault_path"] == "계획/주간/2026-12-26 보고.md", note
nid = note["note_id"]
assert sql(f"SELECT agent_session_id FROM app.note_versions WHERE note_id='{nid}'") == aid
good, made = bot.tool("create_note", folder="계획", title="초안", body="v1")
assert good, made
for name in ("2026-12-26 보고.md", "2026-12-26 보고.MD"):
    assert not bot.tool("upload_file", filename=name, content="other", folder="계획/주간")[0]
assert bot.tool("read_file", file_id=nid)[1]["content"] == "# 결과\r\n본문\t끝\n"
assert bot.tool("edit_note", note_id=made["id"], expected_version=1, title="초안", body="v2")[0]
assert not bot.tool("edit_note", note_id=made["id"], expected_version=1, title="초안", body="v3")[0]
# A second agent may share the folder; reading needs files:read, writing files:write.
_, reader = agent(owner, "reader", ["files:read"], allowed_folders=["계획"])
assert reader.tool("read_note", note_id=nid)[0]
assert not reader.tool("edit_note", note_id=made["id"], expected_version=2, title="초안", body="no")[0]
assert not reader.tool("create_note", folder="계획", title="no", body="x")[0]
print("PASS: create, edit and read inside the grant; sibling and traversal refused")

# Moving a note out ends access at once, even for its own creator and editor.
owner.ok("POST", f"/api/v1/catalog/notes/{made['id']}/move", {"vault_path": "비밀/초안.md"})
for name, args in [("read_note", {"note_id": made["id"]}), ("read_file", {"file_id": made["id"]}),
                   ("edit_note", {"note_id": made["id"], "expected_version": 2, "title": "t", "body": "b"}),
                   ("propose_note_edit", {"note_id": made["id"], "base_version": 2, "title": "t", "body": "b"})]:
    assert not bot.tool(name, **args)[0], name
assert made["id"] not in json.dumps(bot.tool("list_notes")[1])

# Explicitly allowed notes still work; another owner's stay out of reach.
mine = owner.ok("POST", "/api/v1/notes", {"title": "private", "body": "owner only"})["id"]
peer_row, peer = agent(member, "peer", ALL, allowed_folders=["남의"])
for stranger, hidden in [(bot, mine), (peer, nid), (peer, mine)]:
    assert not stranger.tool("read_file", file_id=hidden)[0], hidden
owner.ok("PATCH", base + f"/agents/{aid}", {"allowed_note_ids": [mine]})
assert bot.tool("read_file", file_id=mine)[1]["content"] == "owner only"
status, _ = member.call("PATCH", base + f"/agents/{peer_row['id']}", {"allowed_folders": ["계획"]})
assert status == 400, status
# A server owner cannot hand out, or see, someone else's folders or notes.
limited, _ = agent(member, "limited", ["chat:read"])
for change in ({"scopes": ["chat:read", "files:read"]}, {"allowed_note_ids": [mine]},
               {"allowed_folders": ["계획"]}):
    status, _ = owner.call("PATCH", base + f"/agents/{peer_row['id'] if 'allowed_folders' in change else limited['id']}", change)
    assert status == 403, (change, status)
rows = {r["id"]: r for r in owner.ok("GET", base + "/agents")}
assert rows[peer_row["id"]]["allowed_folders"] is None and rows[aid]["allowed_folders"] == ["계획"]
print("PASS: moved-out notes, other owners and the server owner")


def rename(source, target):
    owner.ok("POST", "/api/v1/catalog/folders/rename", {"from_folder": source, "to_folder": target})


# A rename keeps the grant; merging, emptying or trashing drops it for good.
rename("계획", "로드맵")
assert folders(aid) == "로드맵" and bot.tool("read_note", note_id=seed)[0]
rename("로드맵", "비밀")
assert folders(aid) == "", "merging into an existing folder must not widen the grant"
assert not bot.tool("read_note", note_id=outside)[0] and not bot.tool("read_note", note_id=seed)[0]
solo = folder_note(owner, "임시/a.md")
grant = {"allowed_folders": ["임시"]}
owner.ok("PATCH", base + f"/agents/{aid}", grant)
owner.ok("POST", f"/api/v1/catalog/notes/{solo}/move", {"vault_path": "비밀/a.md"})
assert folders(aid) == ""
folder_note(owner, "임시/new.md")
assert folders(aid) == "" and bot.tool("list_files")[1]["folders"] == []
owner.ok("PATCH", base + f"/agents/{aid}", grant)
for n in bot.tool("list_files")[1]["files"]:
    if (n["vault_path"] or "").startswith("임시/"):
        version = owner.ok("GET", f"/api/v1/notes/{n['file_id']}")["version"]
        owner.ok("POST", f"/api/v1/notes/{n['file_id']}/trash", {"trashed": True, "version": version})
assert folders(aid) == "", "trashing the last document drops the grant"
folder_note(owner, "계획/again.md")
owner.ok("PATCH", base + f"/agents/{aid}", {"allowed_folders": ["계획"]})
rename("계획", "")
assert folders(aid) == "", "a grant never becomes the root"
print("PASS: rename keeps the grant; merge, empty and root drop it")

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
assert not filer.tool("upload_file", filename="f.md", content="x")[0]
print("PASS: channel scope, quota and duplicates")

# No delete tool; rate limit and kill switch apply.
_, listing = bot.call("POST", "/mcp", {"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
names = [t["name"] for t in listing["result"]["tools"]]
assert {"upload_file", "list_files", "read_file"} <= set(names)
assert not [n for n in names if "delete" in n or "remove" in n], names
owner.ok("PATCH", base + "/agent-settings", {"rate_limit_per_min": 1})
_, slow = agent(owner, "slow", ALL)
assert slow.tool("upload_file", filename="1.md", content="x", channel_id=general)[0]
assert not slow.tool("upload_file", filename="2.md", content="x", channel_id=general)[0]
owner.ok("PATCH", base + "/agent-settings", {"rate_limit_per_min": 600, "kill_switch": True})
good, out = bot.tool("list_files")
assert not good and out[0] == 503, out
print("PASS: no delete, rate limit, kill switch")
