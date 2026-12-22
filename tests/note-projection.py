#!/usr/bin/env python3
import http.cookiejar
import json
import os
import subprocess
import urllib.error
import urllib.request

BASE = os.environ["TEST_LIMIT_BASE_URL"] + "/api/v1"
DB = os.environ["TEST_DB_CONTAINER"]
SERVER_SECRET = os.environ["TEST_DB_SERVER_SECRET"]
LEGACY_NOTE = os.environ["LEGACY_NOTE_ID"]
LEGACY_TRASHED = os.environ["LEGACY_TRASHED_NOTE"]
LEGACY_VAULT = os.environ["LEGACY_VAULT_ID"]
LEGACY_USER = os.environ["LEGACY_USER_ID"]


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
        parse=True,
    ):
        headers = {"X-SynaLogue": "1", **(headers or {})}
        data = raw
        if payload is not None:
            data = json.dumps(payload).encode()
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(
            BASE + path, data=data, headers=headers, method=method
        )
        try:
            with self.opener.open(req, timeout=120) as response:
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


def entry_for_note(note_id):
    return sql_ok(f"SELECT entry_id FROM app.note_entries WHERE note_id='{note_id}';")


def entry_content(entry_id):
    return sql_ok(f"SELECT encode(content,'hex') FROM app.vault_entries WHERE id='{entry_id}';")


def note_body_hex(note_id):
    return sql_ok(
        f"SELECT encode(convert_to(body,'UTF8'),'hex') FROM app.notes WHERE id='{note_id}';"
    )


# Backfilled legacy note: stable path, current bytes, prior history and quota.
legacy_entry = entry_for_note(LEGACY_NOTE)
assert legacy_entry and legacy_entry != ""
legacy_name = sql_ok(f"SELECT name FROM app.vault_entries WHERE id='{legacy_entry}';")
assert legacy_name.startswith("Legacy Note-") and legacy_name.endswith(".md"), legacy_name
assert sql_ok(
    f"SELECT kind||'/'||version||'/'||(trashed_at IS NULL) FROM app.vault_entries WHERE id='{legacy_entry}';"
) == "file/3/true"
assert entry_content(legacy_entry) == note_body_hex(LEGACY_NOTE)
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entry_versions WHERE entry_id='{legacy_entry}';"
) == "2"
legacy_used_before_edit = int(
    sql_ok(
        f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{LEGACY_USER}';"
    )
)
sql_ok(
    f"UPDATE app.user_storage_quotas SET quota_bytes=2000000000 WHERE user_id='{LEGACY_USER}';"
)
sql_ok(
    f"UPDATE app.notes SET body=repeat('새',1000), version=version+1 WHERE id='{LEGACY_NOTE}';"
)
assert sql_ok(f"SELECT version FROM app.vault_entries WHERE id='{legacy_entry}';") == "4"
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entry_versions WHERE entry_id='{legacy_entry}';"
) == "3"
assert entry_content(legacy_entry) == sql_ok(
    f"SELECT encode(convert_to(body,'UTF8'),'hex') FROM app.notes WHERE id='{LEGACY_NOTE}';"
)
legacy_used_after_edit = int(
    sql_ok(
        f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{LEGACY_USER}';"
    )
)
assert legacy_used_after_edit - legacy_used_before_edit == 3000, (
    legacy_used_before_edit,
    legacy_used_after_edit,
)
assert sql_ok(
    f"SELECT name FROM app.vault_entries WHERE id=(SELECT parent_id FROM app.vault_entries WHERE id='{legacy_entry}');"
) == f"SynaLogue Notes {LEGACY_VAULT}"
assert sql_ok(
    f"SELECT note_version FROM app.note_entries WHERE note_id='{LEGACY_NOTE}';"
) == "4"

# A note that was already trashed at migration time is projected but hidden.
restored_entry = entry_for_note(LEGACY_TRASHED)
assert restored_entry
assert entry_content(restored_entry) == note_body_hex(LEGACY_TRASHED)
assert sql_ok(
    f"SELECT trashed_at IS NOT NULL FROM app.vault_entries WHERE id='{restored_entry}';"
) == "t"
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entry_versions WHERE entry_id='{restored_entry}';"
) == "1"
legacy_used_before = int(
    sql_ok(
        f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{LEGACY_USER}';"
    )
)
sql_ok(
    f"UPDATE app.notes SET trashed_at=NULL WHERE id='{LEGACY_TRASHED}';",
    uid=LEGACY_USER,
    secret=SERVER_SECRET,
)
assert entry_content(restored_entry) == note_body_hex(LEGACY_TRASHED)
assert sql_ok(
    f"SELECT trashed_at IS NULL FROM app.vault_entries WHERE id='{restored_entry}';"
) == "t"
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entry_versions WHERE entry_id='{restored_entry}';"
) == "1"
assert sql_ok(
    f"SELECT note_version FROM app.note_entries WHERE note_id='{LEGACY_TRASHED}';"
) == "2"
legacy_used_after = int(
    sql_ok(
        f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{LEGACY_USER}';"
    )
)
assert legacy_used_after == legacy_used_before, (legacy_used_before, legacy_used_after)

client = signup("projection@example.test", "projection_user")
projection_uid = user_id("projection@example.test")

# API note creation projects immediately.
status, _, note = client.request(
    "/notes", {"title": "API Note", "body": "one", "approval_required": False}
)
assert status == 200, (status, note)
note_id = note["id"]
entry_id = entry_for_note(note_id)
assert entry_id
assert sql_ok(f"SELECT name FROM app.vault_entries WHERE id='{entry_id}';") == f"API Note-{note_id}.md"
status, _, content = client.request(f"/vault/entries/{entry_id}/content", parse=False)
assert status == 200 and content == b"one", (status, content)

# API note update projects content/version/history in the same transaction.
status, _, lease = client.request(f"/notes/{note_id}/edit-leases", {}, method="POST")
assert status == 200, status
status, _, updated = client.request(
    f"/notes/{note_id}",
    {"title": "API Note", "body": "two"},
    headers={
        "If-Match": '"1"',
        "X-Edit-Lease": f'{lease["id"]}:{lease["fencing"]}',
        "Idempotency-Key": "projection-update",
    },
    method="PUT",
)
assert status == 200 and updated["version"] == 2, (status, updated)
assert entry_content(entry_id) == b"two".hex()
assert sql_ok(f"SELECT version FROM app.vault_entries WHERE id='{entry_id}';") == "2"
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entry_versions WHERE entry_id='{entry_id}';"
) == "1"
assert sql_ok(
    f"SELECT note_version FROM app.note_entries WHERE note_id='{note_id}';"
) == "2"

# Projected entries are read-only through the raw file API and direct SQL.
status, _, _ = client.request(
    f"/vault/entries/{entry_id}/content",
    raw=b"bypass",
    headers={"If-Match": '"2"'},
    method="PUT",
)
assert status == 409, status
sql_fail(
    f"UPDATE app.vault_entries SET content='bypass', version=version+1 WHERE id='{entry_id}';",
    role="synalogue_app",
    uid=user_id("projection@example.test"),
    secret=SERVER_SECRET,
)
sql_fail(
    f"SELECT set_config('app.note_projection','on',false); UPDATE app.vault_entries SET content='guc-bypass', version=version+1 WHERE id='{entry_id}';",
    role="synalogue_app",
    uid=projection_uid,
    secret=SERVER_SECRET,
)

# Same-body note versions do not create fake entry versions/history.
sql_ok(f"UPDATE app.notes SET body='two', version=version+1 WHERE id='{note_id}';")
assert sql_ok(f"SELECT version FROM app.vault_entries WHERE id='{entry_id}';") == "2"
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entry_versions WHERE entry_id='{entry_id}';"
) == "1"
assert sql_ok(
    f"SELECT note_version FROM app.note_entries WHERE note_id='{note_id}';"
) == "3"

# Invalid title bytes are not sanitized/truncated; a safe fallback name is used.
status, _, fallback_note = client.request(
    "/notes", {"title": "bad/name", "body": "fallback", "approval_required": False}
)
assert status == 200, (status, fallback_note)
fallback_entry = entry_for_note(fallback_note["id"])
fallback_name = sql_ok(
    f"SELECT name FROM app.vault_entries WHERE id='{fallback_entry}';"
)
assert fallback_name == f"note-{fallback_note['id']}.md", fallback_name

# Trashing hides the projection without losing bytes; restore brings it back.
sql_ok(
    f"UPDATE app.notes SET trashed_at=now() WHERE id='{note_id}';",
    role="synalogue_app",
    uid=projection_uid,
    secret=SERVER_SECRET,
)
assert sql_ok(
    f"SELECT trashed_at IS NOT NULL FROM app.vault_entries WHERE id='{entry_id}';"
) == "t"
status, _, _ = client.request(f"/vault/entries/{entry_id}/content", parse=False)
assert status == 404, status
sql_ok(
    f"UPDATE app.notes SET trashed_at=NULL WHERE id='{note_id}';",
    role="synalogue_app",
    uid=projection_uid,
    secret=SERVER_SECRET,
)
status, _, restored = client.request(f"/vault/entries/{entry_id}/content", parse=False)
assert status == 200 and restored == b"two", (status, restored)

# Direct SQL edits while trashed still update the projection and its history.
sql_ok(
    f"UPDATE app.notes SET trashed_at=now() WHERE id='{note_id}';",
    role="synalogue_app",
    uid=projection_uid,
    secret=SERVER_SECRET,
)
sql_ok(
    f"UPDATE app.notes SET body='trashed edit', version=version+1 WHERE id='{note_id}';",
    role="synalogue_app",
    uid=projection_uid,
    secret=SERVER_SECRET,
)
assert entry_content(entry_id) == b"trashed edit".hex()
assert sql_ok(
    f"SELECT note_version FROM app.note_entries WHERE note_id='{note_id}';"
) == "4"
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entry_versions WHERE entry_id='{entry_id}';"
) == "2"
sql_ok(
    f"UPDATE app.notes SET trashed_at=NULL WHERE id='{note_id}';",
    role="synalogue_app",
    uid=projection_uid,
    secret=SERVER_SECRET,
)
status, _, restored = client.request(f"/vault/entries/{entry_id}/content", parse=False)
assert status == 200 and restored == b"trashed edit", (status, restored)

# Permanent note deletion removes the projection and releases current bytes.
status, _, delete_note = client.request(
    "/notes", {"title": "Delete Me", "body": "delete me", "approval_required": False}
)
assert status == 200, (status, delete_note)
delete_entry = entry_for_note(delete_note["id"])
before_delete = int(
    sql_ok(
        f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{projection_uid}';"
    )
)
sql_ok(f"DELETE FROM app.notes WHERE id='{delete_note['id']}';")
assert sql_ok(f"SELECT count(*) FROM app.vault_entries WHERE id='{delete_entry}';") == "0"
assert sql_ok(
    f"SELECT count(*) FROM app.note_entries WHERE note_id='{delete_note['id']}';"
) == "0"
after_delete = int(
    sql_ok(
        f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{projection_uid}';"
    )
)
assert before_delete - after_delete == len(b"delete me"), (before_delete, after_delete)

# Direct SQL note inserts also project through the same trigger.
direct_id = sql_ok(
    f"INSERT INTO app.notes(vault_id,owner_id,title,body) SELECT id,owner_user_id,'Direct SQL','direct body' FROM app.vaults WHERE owner_user_id='{projection_uid}' ORDER BY id LIMIT 1 RETURNING id;"
)
direct_entry = entry_for_note(direct_id)
assert direct_entry
assert entry_content(direct_entry) == b"direct body".hex()

# Deleting the projection root is recoverable on the next note write.
sql_ok(
    f"DELETE FROM app.vault_entries WHERE id=(SELECT parent_id FROM app.vault_entries WHERE id='{direct_entry}');"
)
sql_ok(f"UPDATE app.notes SET body='after root delete', version=version+1 WHERE id='{direct_id}';")
recreated_entry = entry_for_note(direct_id)
assert recreated_entry
assert entry_content(recreated_entry) == b"after root delete".hex()
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entries WHERE id=(SELECT parent_id FROM app.vault_entries WHERE id='{recreated_entry}');"
) == "1"

# Projection quota failures roll back the note write atomically.
deferred = signup("projection-deferred@example.test", "projection_deferred")
deferred_uid = user_id("projection-deferred@example.test")
sql_ok(f"DELETE FROM app.user_storage_quotas WHERE user_id='{deferred_uid}';")
status, _, _ = deferred.request(
    "/notes", {"title": "Deferred", "body": "later", "approval_required": False}
)
assert status == 409, status
assert sql_ok("SELECT count(*) FROM app.notes WHERE title='Deferred';") == "0"
assert sql_ok(
    f"SELECT count(*) FROM app.note_entries WHERE owner_id='{deferred_uid}';"
) == "0"
sql_ok(
    f"INSERT INTO app.user_storage_quotas(user_id,quota_bytes,used_bytes,reserved_bytes) VALUES ('{deferred_uid}',100000,0,0);"
)
status, _, deferred_note = deferred.request(
    "/notes", {"title": "Deferred", "body": "later", "approval_required": False}
)
assert status == 200, (status, deferred_note)
deferred_entry = entry_for_note(deferred_note["id"])
assert deferred_entry
assert entry_content(deferred_entry) == b"later".hex()

# Projection quota failure rolls back the note update and leaves state unchanged.
quota_note_client = signup("quota-note@example.test", "quota_note")
quota_note_uid = user_id("quota-note@example.test")
sql_ok(
    f"UPDATE app.user_storage_quotas SET quota_bytes=1000, used_bytes=0, reserved_bytes=0 WHERE user_id='{quota_note_uid}';"
)
status, _, quota_note = quota_note_client.request(
    "/notes",
    {"title": "Quota Note", "body": "a" * 600, "approval_required": False},
)
assert status == 200, (status, quota_note)
quota_note_entry = entry_for_note(quota_note["id"])
status, _, quota_lease = quota_note_client.request(
    f"/notes/{quota_note['id']}/edit-leases", {}, method="POST"
)
assert status == 200, status
status, _, _ = quota_note_client.request(
    f"/notes/{quota_note['id']}",
    {"title": "Quota Note", "body": "b" * 600},
    headers={
        "If-Match": '"1"',
        "X-Edit-Lease": f'{quota_lease["id"]}:{quota_lease["fencing"]}',
        "Idempotency-Key": "quota-note-update",
    },
    method="PUT",
)
assert status == 409, status
status, _, quota_note_after = quota_note_client.request(f"/notes/{quota_note['id']}")
assert status == 200 and quota_note_after["body"] == "a" * 600, status
assert quota_note_after["version"] == 1
assert entry_content(quota_note_entry) == (b"a" * 600).hex()
assert sql_ok(
    f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{quota_note_uid}';"
) == "600"
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entry_versions WHERE entry_id='{quota_note_entry}';"
) == "0"

# A pre-existing root-folder name collision uses a deterministic suffix.
collision = signup("projection-collision@example.test", "projection_collision")
collision_uid = user_id("projection-collision@example.test")
collision_vault = vault_id(collision_uid)
sql_ok(
    f"INSERT INTO app.vault_entries(vault_id,owner_id,parent_id,name,kind,content,version) VALUES ('{collision_vault}','{collision_uid}',NULL,'SynaLogue Notes {collision_vault}','folder',NULL,1);"
)
status, _, collision_note = collision.request(
    "/notes", {"title": "Collision", "body": "root", "approval_required": False}
)
assert status == 200, (status, collision_note)
collision_entry = entry_for_note(collision_note["id"])
assert sql_ok(
    f"SELECT name FROM app.vault_entries WHERE id=(SELECT parent_id FROM app.vault_entries WHERE id='{collision_entry}');"
) == f"SynaLogue Notes {collision_vault}-1"

# Proposal approval projects through the same note authority and quota path.
proposal_owner = signup("proposal-owner@example.test", "proposal_owner")
proposal_editor = signup("proposal-editor@example.test", "proposal_editor")
status, _, proposal_note = proposal_owner.request(
    "/notes",
    {"title": "Approval", "body": "v1", "approval_required": True},
)
assert status == 200, (status, proposal_note)
status, _, _ = proposal_owner.request(
    f"/notes/{proposal_note['id']}/shares",
    {"username": "proposal_editor", "edit": True},
)
assert status == 200, status
status, _, proposal = proposal_editor.request(
    f"/notes/{proposal_note['id']}/proposals",
    {"title": "Approval", "body": "v2", "version": 1},
)
assert status == 200, (status, proposal)
status, _, _ = proposal_owner.request(
    f"/notes/{proposal_note['id']}/proposals/{proposal['id']}",
    {"approve": True},
)
assert status == 200, status
proposal_entry = entry_for_note(proposal_note["id"])
assert entry_content(proposal_entry) == b"v2".hex()
assert sql_ok(
    f"SELECT version FROM app.vault_entries WHERE id='{proposal_entry}';"
) == "2"
assert sql_ok(
    f"SELECT count(*) FROM app.vault_entry_versions WHERE entry_id='{proposal_entry}';"
) == "1"
assert sql_ok(
    f"SELECT note_version FROM app.note_entries WHERE note_id='{proposal_note['id']}';"
) == "2"

# Shared editors do not need their own quota row; the note owner is charged.
shared_owner = signup("shared-owner@example.test", "shared_owner")
shared_editor = signup("shared-editor@example.test", "shared_editor")
shared_owner_uid = user_id("shared-owner@example.test")
shared_editor_uid = user_id("shared-editor@example.test")
status, _, shared_note = shared_owner.request(
    "/notes", {"title": "Shared", "body": "shared", "approval_required": False}
)
assert status == 200, (status, shared_note)
status, _, _ = shared_owner.request(
    f"/notes/{shared_note['id']}/shares",
    {"username": "shared_editor", "edit": True},
)
assert status == 200, status
shared_used_before = int(
    sql_ok(
        f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{shared_owner_uid}';"
    )
)
sql_ok(f"DELETE FROM app.user_storage_quotas WHERE user_id='{shared_editor_uid}';")
sql_ok(
    f"UPDATE app.notes SET body='shared edit', version=version+1 WHERE id='{shared_note['id']}';",
    role="synalogue_app",
    uid=shared_editor_uid,
    secret=SERVER_SECRET,
)
shared_entry = entry_for_note(shared_note["id"])
assert entry_content(shared_entry) == b"shared edit".hex()
shared_used_after = int(
    sql_ok(
        f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{shared_owner_uid}';"
    )
)
assert shared_used_after - shared_used_before == len(b"shared edit"), (
    shared_used_before,
    shared_used_after,
)
assert sql_ok(
    f"SELECT count(*) FROM app.user_storage_quotas WHERE user_id='{shared_editor_uid}';"
) == "0"

# List endpoints retain their shape without a server-side jsonb aggregate.
status, _, notes = client.request("/notes")
assert status == 200 and isinstance(notes, list), status
status, _, versions = client.request(f"/notes/{note_id}/versions")
assert status == 200 and isinstance(versions, list), status
status, _, drafts = client.request("/drafts")
assert status == 200 and isinstance(drafts, list), status
status, _, proposals = client.request(f"/notes/{note_id}/proposals")
assert status == 200 and isinstance(proposals, list), status

print("PASS: notes project into stable read-only vault entries with audited quota")