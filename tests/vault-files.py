#!/usr/bin/env python3
import http.cookiejar
import json
import os
import subprocess
import urllib.error
import urllib.parse
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor

BASE = os.environ["TEST_LIMIT_BASE_URL"] + "/api/v1"
DB = os.environ["TEST_DB_CONTAINER"]
SERVER_SECRET = os.environ["TEST_DB_SERVER_SECRET"]
MIB = 1024 * 1024


def header(headers, name):
    return next((v for k, v in headers.items() if k.lower() == name.lower()), None)


class Client:
    def __init__(self):
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(self.jar)
        )

    def request(
        self,
        path,
        payload=None,
        raw=None,
        headers=None,
        method=None,
        syn=True,
        parse=True,
    ):
        headers = dict(headers or {})
        if syn:
            headers["X-SynaLogue"] = "1"
        data = raw
        if payload is not None:
            data = json.dumps(payload).encode()
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(
            BASE + path, data=data, headers=headers, method=method
        )
        try:
            with self.opener.open(req, timeout=180) as response:
                body = response.read()
                status = response.status
                response_headers = dict(response.headers)
        except urllib.error.HTTPError as exc:
            body = exc.read()
            status = exc.code
            response_headers = dict(exc.headers)
        if not parse:
            return status, response_headers, body
        try:
            return status, response_headers, json.loads(body or b"{}")
        except Exception:
            return status, response_headers, body


def signup(email, username):
    client = Client()
    status, _, body = client.request(
        "/signup",
        {
            "email": email,
            "username": username,
            "display_name": username,
            "password": "test-pass-long-password",
            "invite": "dev-only",
        },
    )
    assert status == 200, (status, body)
    return client


def sql(statement, role="synalogue_owner", uid=None, secret=None):
    prefix = f"SET ROLE {role};"
    if uid:
        prefix += f"SELECT set_config('app.user_id','{uid}',false);"
    if secret:
        prefix += f"SELECT set_config('app.server_secret','{secret}',false);"
    return subprocess.run(
        [
            "docker",
            "exec",
            "-i",
            DB,
            "psql",
            "-XqAt",
            "-v",
            "ON_ERROR_STOP=1",
            "-U",
            "postgres",
            "-c",
            prefix + statement,
        ],
        capture_output=True,
        text=True,
    )


def sql_ok(statement, **kwargs):
    result = sql(statement, **kwargs)
    assert result.returncode == 0, (statement, result.stdout, result.stderr)
    lines = [line for line in result.stdout.splitlines() if line.strip()]
    return lines[-1] if lines else ""


def sql_fail(statement, **kwargs):
    result = sql(statement, **kwargs)
    assert result.returncode != 0, (statement, result.stdout)
    return result


def user_id(email):
    return sql_ok(f"SELECT id FROM app.users WHERE email='{email}';")


def vault_id(uid):
    return sql_ok(
        f"SELECT id FROM app.vaults WHERE owner_user_id='{uid}' ORDER BY id LIMIT 1;"
    )


def create_entry(client, parent_id, name, kind):
    status, headers, body = client.request(
        "/vault/entries",
        {"parent_id": parent_id, "name": name, "kind": kind},
    )
    assert status == 201, (status, body)
    assert body["name"] == name and body["kind"] == kind
    assert body["version"] == 1
    assert header(headers, "ETag") == '"1"'
    assert header(headers, "Location") == f"/api/v1/vault/entries/{body['id']}"
    return body


def put_content(client, entry_id, data, version, headers=None):
    request_headers = {"If-Match": f'"{version}"', **(headers or {})}
    return client.request(
        f"/vault/entries/{entry_id}/content",
        raw=data,
        headers=request_headers,
        method="PUT",
    )


def get_content(client, entry_id):
    return client.request(f"/vault/entries/{entry_id}/content", parse=False)


def clone_client(source):
    clone = Client()
    for cookie in source.jar:
        clone.jar.set_cookie(cookie)
    return clone


owner = signup("vault-owner@example.test", "vault_owner")
owner_uid = user_id("vault-owner@example.test")
owner_vault = vault_id(owner_uid)
other = signup("vault-other@example.test", "vault_other")
other_uid = user_id("vault-other@example.test")
other_vault = vault_id(other_uid)
other_folder = create_entry(other, None, "other-folder", "folder")
other_file = create_entry(other, other_folder["id"], "other.bin", "file")
status, _, _ = put_content(other, other_file["id"], b"history", 1)
assert status == 200, status

# Missing identity, cross-user isolation, and suspended users.
anonymous = Client()
status, _, _ = anonymous.request("/vault/entries")
assert status == 401, status
status, _, _ = owner.request(f"/vault/entries/{other_file['id']}")
assert status == 404, status
status, _, _ = owner.request(
    "/vault/entries",
    {"parent_id": other_folder["id"], "name": "stolen.md", "kind": "file"},
)
assert status == 404, status
status, _, _ = owner.request(f"/vault/entries?parent_id={other_folder['id']}")
assert status == 404, status
status, _, _ = get_content(owner, other_file["id"])
assert status == 404, status
sql_ok(f"UPDATE app.users SET state='suspended' WHERE id='{other_uid}';")
status, _, _ = other.request("/vault/entries")
assert status == 401, status
sql_ok(f"UPDATE app.users SET state='active' WHERE id='{other_uid}';")

# Real folders and exact raw bytes, including BOM/CRLF/NUL/non-UTF-8 data.
folder = create_entry(owner, None, "folder", "folder")
status, _, _ = get_content(owner, folder["id"])
assert status == 409, status
status, _, _ = put_content(owner, folder["id"], b"x", 1)
assert status == 409, status
raw = b'\xef\xbb\xbf---\r\ntitle: "test"\n---\r\n\x00\xff'
raw_file = create_entry(owner, folder["id"], "raw.md", "file")
status, headers, uploaded = put_content(owner, raw_file["id"], raw, 1)
assert status == 200 and uploaded["version"] == 2, (status, uploaded)
assert uploaded["size_bytes"] == len(raw)
assert header(headers, "ETag") == '"2"'
status, headers, downloaded = get_content(owner, raw_file["id"])
assert status == 200 and downloaded == raw, (status, len(downloaded))
assert header(headers, "Content-Type") == "application/octet-stream"
assert header(headers, "X-Content-Type-Options") == "nosniff"
assert header(headers, "Cache-Control") == "no-store"
assert header(headers, "Content-Security-Policy") == "default-src 'none'; sandbox"
assert header(headers, "Referrer-Policy") == "no-referrer"
disposition = header(headers, "Content-Disposition") or ""
assert 'filename="download.bin"' in disposition, disposition
assert "filename*=UTF-8''raw.md" in disposition, disposition
assert header(headers, "ETag") == '"2"'

korean = create_entry(owner, folder["id"], "회의록.md", "file")
status, _, _ = put_content(owner, korean["id"], "한글".encode(), 1)
assert status == 200, status
status, headers, _ = get_content(owner, korean["id"])
assert status == 200, status
korean_disposition = header(headers, "Content-Disposition") or ""
assert (
    "filename*=UTF-8''" + urllib.parse.quote("회의록.md", safe="")
    in korean_disposition
), korean_disposition

status, _, metadata = owner.request(f"/vault/entries/{raw_file['id']}")
assert status == 200 and metadata["version"] == 2
assert metadata["parent_id"] == folder["id"] and metadata["name"] == "raw.md"
previous_updated = metadata["updated_at"]
status, headers, noop = put_content(owner, raw_file["id"], raw, 2)
assert status == 200 and noop["version"] == 2, (status, noop)
assert noop["updated_at"] == previous_updated
assert header(headers, "ETag") == '"2"'
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entry_versions WHERE entry_id='{raw_file['id']}';"
) == "1"
used_after_raw = sql_ok(
    f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{owner_uid}';"
)
assert used_after_raw == str(len(raw) + len("한글".encode())), used_after_raw

# Root listing is not recursive; parent listing and keyset pagination work.
root_file = create_entry(owner, None, "root.md", "file")
child_a = create_entry(owner, folder["id"], "a.md", "file")
child_b = create_entry(owner, folder["id"], "b.md", "file")
status, _, listing = owner.request("/vault/entries")
assert status == 200, status
root_names = {entry["name"] for entry in listing["entries"]}
assert "folder" in root_names and "root.md" in root_names
assert "raw.md" not in root_names and "a.md" not in root_names
status, _, children = owner.request(f"/vault/entries?parent_id={folder['id']}")
assert status == 200, status
assert {entry["name"] for entry in children["entries"]} == {
    "raw.md",
    "a.md",
    "b.md",
    "회의록.md",
}
status, _, page1 = owner.request("/vault/entries?limit=1")
assert status == 200 and len(page1["entries"]) == 1 and page1["next_cursor"]
status, _, page2 = owner.request(
    f"/vault/entries?limit=1&after={page1['next_cursor']}"
)
assert status == 200 and len(page2["entries"]) == 1
assert page1["entries"][0]["id"] != page2["entries"][0]["id"]
for query in ("limit=0", "limit=501", "after=not-a-uuid"):
    status, _, _ = owner.request(f"/vault/entries?{query}")
    assert status == 400, (query, status)

# Names, duplicates, parent kind, and missing X-SynaLogue.
for bad_name in (
    "../escape",
    "a/b",
    ".obsidian",
    "..",
    "C:note.md",
    "\u0001control.md",
    "\u0085c1.md",
):
    status, _, _ = owner.request(
        "/vault/entries",
        {"parent_id": None, "name": bad_name, "kind": "file"},
    )
    assert status == 400, (bad_name, status)
status, _, _ = owner.request(
    "/vault/entries",
    {"parent_id": "not-a-uuid", "name": "bad-parent", "kind": "file"},
)
assert status == 400, status
create_entry(owner, None, "duplicate", "folder")
status, _, _ = owner.request(
    "/vault/entries", {"parent_id": None, "name": "duplicate", "kind": "folder"}
)
assert status == 409, status
create_entry(owner, None, "Case.md", "file")
create_entry(owner, None, "case.md", "file")
status, _, _ = owner.request(
    "/vault/entries",
    {"parent_id": root_file["id"], "name": "child.md", "kind": "file"},
)
assert status == 409, status
status, _, _ = owner.request(
    "/vault/entries",
    {"parent_id": None, "name": "no-header", "kind": "file"},
    syn=False,
)
assert status == 403, status

# Extension-specific byte limits: Markdown 16 MiB, other files 100 MiB.
markdown = create_entry(owner, None, "limit.md", "file")
status, _, _ = put_content(owner, markdown["id"], b"x" * (16 * MIB + 1), 1)
assert status == 413, status
upper_markdown = create_entry(owner, None, "limit.MD", "file")
status, _, _ = put_content(owner, upper_markdown["id"], b"x" * (16 * MIB + 1), 1)
assert status == 413, status
exact_markdown = create_entry(owner, None, "exact.md", "file")
status, _, exact_meta = put_content(owner, exact_markdown["id"], b"x" * (16 * MIB), 1)
assert status == 200 and exact_meta["size_bytes"] == 16 * MIB, (status, exact_meta)
image = create_entry(owner, None, "large.png", "file")
status, _, image_meta = put_content(owner, image["id"], b"x" * (17 * MIB), 1)
assert status == 200 and image_meta["version"] == 2, (status, image_meta)
binary = create_entry(owner, None, "huge.bin", "file")
status, _, _ = put_content(owner, binary["id"], b"x" * (100 * MIB + 1), 1)
assert status == 413, status

# Exact If-Match grammar and Content-Encoding handling.
pre = create_entry(owner, None, "precondition.md", "file")
status, _, _ = owner.request(
    f"/vault/entries/{pre['id']}/content", raw=b"a", method="PUT"
)
assert status == 428, status
for index, malformed in enumerate(
    ["W/\"1\"", "*", '"01"', "1", '"0"', '"1", "2"']
):
    status, _, _ = owner.request(
        f"/vault/entries/{pre['id']}/content",
        raw=b"a",
        headers={"If-Match": malformed},
        method="PUT",
    )
    assert status == 400, (malformed, status)
status, _, _ = put_content(owner, pre["id"], b"a", 999)
assert status == 412, status
status, _, _ = owner.request(
    f"/vault/entries/{pre['id']}/content",
    raw=b"a",
    headers={"If-Match": '"1"', "Content-Encoding": "gzip"},
    method="PUT",
)
assert status == 415, status
status, _, _ = put_content(owner, pre["id"], b"a", 1)
assert status == 200, status
status, _, _ = owner.request(
    f"/vault/entries/{pre['id']}/content",
    raw=b"b",
    headers={"If-Match": '"2"'},
    method="PUT",
    syn=False,
)
assert status == 403, status

# Same-version writers are serialized: one succeeds and the other gets 412.
concurrent_file = create_entry(owner, None, "concurrent.bin", "file")
client_a = clone_client(owner)
client_b = clone_client(owner)
with ThreadPoolExecutor(max_workers=2) as pool:
    first = pool.submit(put_content, client_a, concurrent_file["id"], b"first", 1)
    second = pool.submit(put_content, client_b, concurrent_file["id"], b"second", 1)
    statuses = sorted([first.result()[0], second.result()[0]])
assert statuses == [200, 412], statuses
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entry_versions WHERE entry_id='{concurrent_file['id']}';"
) == "1"

# Quota is charged for full new current bytes; retained history stays charged.
quota_client = signup("vault-quota@example.test", "vault_quota")
quota_uid = user_id("vault-quota@example.test")
quota_vault = vault_id(quota_uid)
sql_ok(
    f"UPDATE app.user_storage_quotas SET quota_bytes=1000, used_bytes=0, reserved_bytes=0 WHERE user_id='{quota_uid}';"
)
quota_file = create_entry(quota_client, None, "quota.bin", "file")
status, _, quota_meta = put_content(quota_client, quota_file["id"], b"a" * 600, 1)
assert status == 200 and quota_meta["version"] == 2, (status, quota_meta)
assert sql_ok(
    f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{quota_uid}';"
) == "600"
status, _, _ = put_content(quota_client, quota_file["id"], b"b" * 600, 2)
assert status == 409, status
assert sql_ok(
    f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{quota_uid}';"
) == "600"
assert sql_ok(
    f"SELECT version FROM app.vault_entries WHERE id='{quota_file['id']}';"
) == "2"
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entry_versions WHERE entry_id='{quota_file['id']}';"
) == "1"
status, _, _ = put_content(quota_client, quota_file["id"], b"a" * 600, 2)
assert status == 200, status
assert sql_ok(
    f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{quota_uid}';"
) == "600"

# A successful second non-identical version charges current + retained history.
sql_ok(
    f"UPDATE app.user_storage_quotas SET quota_bytes=5000 WHERE user_id='{quota_uid}';"
)
status, _, quota_meta = put_content(quota_client, quota_file["id"], b"b" * 600, 2)
assert status == 200 and quota_meta["version"] == 3, (status, quota_meta)
assert sql_ok(
    f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{quota_uid}';"
) == "1200"
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entry_versions WHERE entry_id='{quota_file['id']}';"
) == "2"

# Missing quota rows fail closed for both INSERT and UPDATE, HTTP and direct SQL.
sql_ok(f"DELETE FROM app.user_storage_quotas WHERE user_id='{quota_uid}';")
status, _, _ = quota_client.request(
    "/vault/entries", {"parent_id": None, "name": "no-quota", "kind": "file"}
)
assert status == 409, status
sql_fail(
    f"INSERT INTO app.vault_entries(vault_id,owner_id,name,kind,content,version) VALUES ('{quota_vault}','{quota_uid}','no-quota-sql','file','x',1);",
    role="synalogue_app",
    uid=quota_uid,
    secret=SERVER_SECRET,
)
sql_fail(
    f"UPDATE app.vault_entries SET content='changed', version=version+1 WHERE id='{quota_file['id']}';",
    role="synalogue_app",
    uid=quota_uid,
    secret=SERVER_SECRET,
)
sql_ok(
    f"INSERT INTO app.user_storage_quotas(user_id,quota_bytes,used_bytes,reserved_bytes) VALUES ('{quota_uid}',5000,1200,0);"
)

# Deleting an entry releases current + retained history exactly.
sql_ok(f"DELETE FROM app.vault_entries WHERE id='{quota_file['id']}';")
assert sql_ok(
    f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{quota_uid}';"
) == "0"
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entry_versions WHERE entry_id='{quota_file['id']}';"
) == "0"

# The release clamp cannot drive used_bytes negative.
clamp_file = create_entry(quota_client, None, "clamp.bin", "file")
status, _, _ = put_content(quota_client, clamp_file["id"], b"c" * 500, 1)
assert status == 200, status
sql_ok(
    f"UPDATE app.user_storage_quotas SET used_bytes=100 WHERE user_id='{quota_uid}';"
)
sql_ok(f"DELETE FROM app.vault_entries WHERE id='{clamp_file['id']}';")
assert sql_ok(
    f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{quota_uid}';"
) == "0"

# Numeric (not bigint) quota arithmetic rejects overflow-adjacent writes.
sql_ok(
    f"UPDATE app.user_storage_quotas SET quota_bytes=9223372036854775807, used_bytes=9223372036854775807, reserved_bytes=0 WHERE user_id='{quota_uid}';"
)
sql_fail(
    f"INSERT INTO app.vault_entries(vault_id,owner_id,name,kind,content,version) VALUES ('{quota_vault}','{quota_uid}','overflow','file','x',1);",
    role="synalogue_app",
    uid=quota_uid,
    secret=SERVER_SECRET,
)
assert sql_ok(
    f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{quota_uid}';"
) == "9223372036854775807"

# Direct runtime SQL: grants, triggers, RLS and server-secret enforcement.
direct_name = "sql-direct.txt"
sql_ok(
    f"INSERT INTO app.vault_entries(vault_id,owner_id,name,kind,content,version) VALUES ('{owner_vault}','{owner_uid}','{direct_name}','file','abc',1);",
    role="synalogue_app",
    uid=owner_uid,
    secret=SERVER_SECRET,
)
sql_fail(
    f"INSERT INTO app.vault_entries(vault_id,owner_id,name,kind,content,version) VALUES ('{owner_vault}','{owner_uid}','forged-version','file','abc',2);",
    role="synalogue_app",
    uid=owner_uid,
    secret=SERVER_SECRET,
)
sql_fail(
    f"UPDATE app.vault_entries SET updated_at=now() WHERE name='{direct_name}';",
    role="synalogue_app",
    uid=owner_uid,
    secret=SERVER_SECRET,
)
sql_fail(
    f"DELETE FROM app.vault_entries WHERE name='{direct_name}';",
    role="synalogue_app",
    uid=owner_uid,
    secret=SERVER_SECRET,
)
sql_ok(
    f"UPDATE app.vault_entries SET content='abcd', version=version+1 WHERE name='{direct_name}';",
    role="synalogue_app",
    uid=owner_uid,
    secret=SERVER_SECRET,
)
assert sql_ok(
    f"SELECT version FROM app.vault_entries WHERE name='{direct_name}';"
) == "2"
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entry_versions WHERE entry_id=(SELECT id FROM app.vault_entries WHERE name='{direct_name}');"
) == "1"

before_charge = int(
    sql_ok(
        f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{owner_uid}';"
    )
)
sql_ok(
    f"INSERT INTO app.vault_entries(vault_id,owner_id,name,kind,content,version) VALUES ('{owner_vault}','{owner_uid}','charge.txt','file','abc',1);",
    role="synalogue_app",
    uid=owner_uid,
    secret=SERVER_SECRET,
)
after_charge = int(
    sql_ok(
        f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{owner_uid}';"
    )
)
assert after_charge - before_charge == 3, (before_charge, after_charge)
sql_fail(
    f"INSERT INTO app.vault_entries(vault_id,owner_id,name,kind,content) VALUES ('{owner_vault}','{owner_uid}','too-big.md','file',convert_to(repeat('x',16777217),'UTF8'));",
    role="synalogue_app",
    uid=owner_uid,
    secret=SERVER_SECRET,
)
sql_fail(
    f"INSERT INTO app.vault_entry_versions(entry_id,vault_id,owner_id,version,content) VALUES ('{direct_name}','{owner_vault}','{owner_uid}',99,'forged');",
    role="synalogue_app",
    uid=owner_uid,
    secret=SERVER_SECRET,
)
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entry_versions WHERE owner_id='{other_uid}';",
    role="synalogue_app",
    uid=owner_uid,
    secret=SERVER_SECRET,
) == "0"

# Direct SQL must enforce the same name and exact byte boundaries as the API.
for name_expression in (
    "chr(1)",
    "chr(133)",
    "'.obsidian'",
    "'a/b'",
    "'a'||chr(92)||'b'",
    "'C:x'",
):
    sql_fail(
        f"INSERT INTO app.vault_entries(vault_id,owner_id,name,kind,content) VALUES ('{owner_vault}','{owner_uid}',{name_expression},'folder',NULL);"
    )
sql_ok(
    f"INSERT INTO app.vault_entries(vault_id,owner_id,name,kind,content) VALUES ('{owner_vault}','{owner_uid}','exact.bin','file',convert_to(repeat('x',104857600),'UTF8'));"
)
sql_fail(
    f"INSERT INTO app.vault_entries(vault_id,owner_id,name,kind,content) VALUES ('{owner_vault}','{owner_uid}','too-big.bin','file',convert_to(repeat('x',104857601),'UTF8'));"
)

# SQL ancestry guards enforce the same 64-segment and 4096-byte bounds.
parent = None
for index in range(64):
    entry_id = str(uuid.uuid4())
    parent_sql = "NULL" if parent is None else f"'{parent}'"
    sql_ok(
        f"INSERT INTO app.vault_entries(id,vault_id,owner_id,parent_id,name,kind,content) VALUES ('{entry_id}','{owner_vault}','{owner_uid}',{parent_sql},'depth-{index}','folder',NULL);"
    )
    parent = entry_id
too_deep = str(uuid.uuid4())
sql_fail(
    f"INSERT INTO app.vault_entries(id,vault_id,owner_id,parent_id,name,kind,content) VALUES ('{too_deep}','{owner_vault}','{owner_uid}','{parent}','too-deep','folder',NULL);"
)
depth_parent = parent
status, _, _ = owner.request(
    "/vault/entries",
    {"parent_id": depth_parent, "name": "api-too-deep", "kind": "folder"},
)
assert status == 400, status
parent = None
for index in range(16):
    entry_id = str(uuid.uuid4())
    parent_sql = "NULL" if parent is None else f"'{parent}'"
    name = chr(ord("a") + index) * 255
    sql_ok(
        f"INSERT INTO app.vault_entries(id,vault_id,owner_id,parent_id,name,kind,content) VALUES ('{entry_id}','{owner_vault}','{owner_uid}',{parent_sql},'{name}','folder',NULL);"
    )
    parent = entry_id
too_long = str(uuid.uuid4())
sql_fail(
    f"INSERT INTO app.vault_entries(id,vault_id,owner_id,parent_id,name,kind,content) VALUES ('{too_long}','{owner_vault}','{owner_uid}','{parent}','{'q' * 255}','folder',NULL);"
)
status, _, _ = owner.request(
    "/vault/entries",
    {"parent_id": parent, "name": "api-too-long", "kind": "folder"},
)
assert status == 400, status

assert sql_ok(
    f"SELECT count(*) FROM app.vault_entries WHERE owner_id='{other_uid}';",
    role="synalogue_app",
    uid=owner_uid,
    secret=SERVER_SECRET,
) == "0"
sql_fail(
    f"INSERT INTO app.vault_entries(vault_id,owner_id,name,kind,content) VALUES ('{other_vault}','{other_uid}','stolen','file','x');",
    role="synalogue_app",
    uid=owner_uid,
    secret=SERVER_SECRET,
)
assert sql_ok("SELECT count(*) FROM app.vault_entries;", role="synalogue_app", uid=owner_uid) == "0"
unauthenticated_delete = sql("DELETE FROM app.vaults;", role="synalogue_app", uid=owner_uid)
assert unauthenticated_delete.returncode == 0, unauthenticated_delete.stderr
assert sql_ok(f"SELECT count(*) FROM app.vaults WHERE id='{owner_vault}';") == "1"

# Account deletion cascades entries/history and leaves quota consistent.
sql_ok("SELECT app.delete_own_account();", role="synalogue_app", uid=other_uid, secret=SERVER_SECRET)
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entries WHERE owner_id='{other_uid}';"
) == "0"
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entry_versions WHERE owner_id='{other_uid}';"
) == "0"
assert sql_ok(
    f"SELECT count(*) FROM app.vaults WHERE owner_user_id='{other_uid}';"
) == "0"
assert sql_ok(
    f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{other_uid}';"
) == "0"
assert sql_ok(f"SELECT state FROM app.users WHERE id='{other_uid}';") == "deleted"

print("PASS: vault entries preserve bytes, hierarchy, versions, RLS and quota")