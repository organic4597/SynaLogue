#!/usr/bin/env python3
import http.cookiejar
import json
import os
import urllib.error
import urllib.request

BASE = os.environ["TEST_LIMIT_BASE_URL"] + "/api/v1"
MIB = 1024 * 1024
LIMIT = 16 * MIB
ENVELOPE = 100_728_832

jar = http.cookiejar.CookieJar()
client = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))


def request(path, payload=None, raw=None, headers=None, method=None):
    headers = {"X-SynaLogue": "1", **(headers or {})}
    data = raw
    if payload is not None:
        data = json.dumps(payload).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    try:
        with client.open(req, timeout=120) as response:
            body = response.read()
            return response.status, dict(response.headers), json.loads(body or b"{}")
    except urllib.error.HTTPError as exc:
        body = exc.read()
        try:
            body = json.loads(body)
        except Exception:
            pass
        return exc.code, dict(exc.headers), body


def create_note(title, body, approval_required=False):
    status, _, note = request(
        "/notes",
        {"title": title, "body": body, "approval_required": approval_required},
    )
    assert status == 200, (title, status)
    assert len(note["body"]) == len(body)
    return note


def acquire_lease(note_id):
    status, _, lease = request(f"/notes/{note_id}/edit-leases", {}, method="POST")
    assert status == 200, status
    return lease


def update_note(note_id, title, body, lease, key):
    headers = {
        "If-Match": f'"{lease["version"]}"',
        "X-Edit-Lease": f'{lease["id"]}:{lease["fencing"]}',
        "Idempotency-Key": key,
    }
    return request(
        f"/notes/{note_id}",
        {"title": title, "body": body},
        headers=headers,
        method="PUT",
    )


status, _, _ = request(
    "/signup",
    {
        "email": "limit@example.test",
        "username": "limit_user",
        "display_name": "Limit Test",
        "password": "test-pass-long-password",
        "invite": "dev-only",
    },
)
assert status == 200, status

one_mib = "x" * MIB
plain_16mib = "x" * LIMIT
escaped_16mib = "\u0001" * LIMIT
over_16mib = "x" * (LIMIT + 1)

create_note("1 MiB note", one_mib)
create_note("16 MiB plain", plain_16mib)
create_note("16 MiB escaped", escaped_16mib)
status, _, notes = request("/notes")
assert status == 200 and len(notes) >= 3, (status, len(notes))

status, _, _ = request("/notes", {"title": "over limit", "body": over_16mib})
assert status == 400, status

# Drafts are PUT-only; a 16 MiB body must round-trip and the next byte fail.
status, _, draft = request(
    "/drafts", {"target": "limit-test", "body": plain_16mib}, method="PUT"
)
assert status == 200, status
assert len(draft["body"]) == LIMIT
status, _, drafts = request("/drafts")
assert status == 200 and any(item["target"] == "limit-test" for item in drafts), status
status, _, _ = request(
    "/drafts", {"target": "limit-test", "body": over_16mib}, method="PUT"
)
assert status == 400, status

# Approval-required notes accept a 16 MiB proposal but reject 16 MiB + 1.
approval_note = create_note("approval limit", "base", approval_required=True)
status, _, proposal = request(
    f"/notes/{approval_note['id']}/proposals",
    {"title": "16 MiB proposal", "body": plain_16mib, "version": 1},
)
assert status == 200, status
assert len(proposal["body"]) == LIMIT
status, _, _ = request(
    f"/notes/{approval_note['id']}/proposals",
    {"title": "oversized", "body": over_16mib, "version": 1},
)
assert status == 400, status

# A rejected update must not advance the note or its history.
update_target = create_note("update target", one_mib)
lease = acquire_lease(update_target["id"])
status, _, _ = update_note(
    update_target["id"], "update target", over_16mib, lease, "oversize-update"
)
assert status == 400, status
status, _, before = request(f"/notes/{update_target['id']}")
assert status == 200 and before["version"] == 1, (status, before.get("version"))
assert len(before["body"]) == MIB

status, _, updated = update_note(
    update_target["id"], "update target", plain_16mib, lease, "valid-update"
)
assert status == 200 and updated["version"] == 2, (status, updated.get("version"))
status, _, versions = request(f"/notes/{update_target['id']}/versions")
assert status == 200, status
assert [v["version"] for v in versions] == [2, 1], [v["version"] for v in versions]
assert len(versions[0]["body"]) == LIMIT
assert len(versions[1]["body"]) == MIB

# Small control endpoints must keep the normal 2 MiB extractor limit.
control = create_note("control target", "safe")
status, _, _ = request(
    f"/notes/{control['id']}/trash",
    {"trashed": True, "padding": "x" * (2 * MIB)},
)
assert status == 413, status
status, _, control_after = request(f"/notes/{control['id']}")
assert status == 200 and control_after["trashed"] is False, (status, control_after)

# The envelope is a hard streaming bound, not merely a logical body check.
status, _, _ = request(
    "/notes",
    raw=b" " * (ENVELOPE + 1),
    headers={"Content-Type": "application/json"},
)
assert status == 413, status

print("PASS: public API enforces logical 16 MiB and bounded JSON envelope")