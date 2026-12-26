#!/usr/bin/env python3
"""문서함 static files (/files) against a disposable server and database."""
import http.cookiejar
import io
import json
import os
import subprocess
import urllib.error
import urllib.request
import uuid
import zipfile

ROOT = os.environ["TEST_LIMIT_BASE_URL"]
BASE = ROOT + "/api/v1"
DB = os.environ["TEST_DB_CONTAINER"]
SERVER_SECRET = os.environ["TEST_DB_SERVER_SECRET"]
PASSWORD = "test-pass-long-password"
MIB = 1024 * 1024


class Client:
    def __init__(self):
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar())
        )

    def request(self, path, payload=None, raw=None, headers=None, method=None, syn=True):
        headers = dict(headers or {})
        if syn:
            headers["X-SynaLogue"] = "1"
        data = raw
        if payload is not None:
            data = json.dumps(payload).encode()
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
        try:
            with self.opener.open(req, timeout=180) as res:
                status, body, out = res.status, res.read(), res.headers
        except urllib.error.HTTPError as exc:
            status, body, out = exc.code, exc.read(), exc.headers
        if out.get("content-type", "").startswith("application/json") and not out.get(
            "content-disposition"
        ):
            body = json.loads(body)
        return status, out, body

    def upload(self, name, data, folder=None, syn=True, late_folder=False):
        mark = uuid.uuid4().hex
        parts = []
        if folder is not None:
            parts.append(('name="folder"', folder.encode()))
        parts.append((f'name="file"; filename="{name}"', data))
        if late_folder:
            parts.reverse()
        body = b"".join(
            f"--{mark}\r\nContent-Disposition: form-data; {disposition}\r\n"
            "Content-Type: text/html\r\n\r\n".encode() + value + b"\r\n"
            for disposition, value in parts
        ) + f"--{mark}--\r\n".encode()
        status, _, out = self.request(
            "/files",
            raw=body,
            headers={"Content-Type": f"multipart/form-data; boundary={mark}"},
            method="POST",
            syn=syn,
        )
        return status, out

    def ok(self, path, **kwargs):
        status, _, body = self.request(path, **kwargs)
        assert status == 200, (path, status, body)
        return body

    def files(self, trashed=False):
        return self.ok(f"/files?trashed={str(trashed).lower()}")

    def used(self):
        return self.files()["quota"]["used_bytes"]


def signup(username):
    client = Client()
    client.ok(
        "/signup",
        payload={
            "email": f"{username}@example.test",
            "username": username,
            "display_name": username,
            "password": PASSWORD,
            "invite": "dev-only",
        },
    )
    return client


def sql(statement):
    result = subprocess.run(
        ["docker", "exec", "-i", DB, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1",
         "-U", "postgres", "-c", statement],
        capture_output=True, text=True,
    )
    assert result.returncode == 0, (statement, result.stderr)
    lines = [line for line in result.stdout.splitlines() if line.strip()]
    return lines[-1] if lines else ""


def user_id(username):
    return sql(f"SELECT user_id FROM app.user_profiles WHERE username='{username}'")


def package(entries):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, body in entries.items():
            archive.writestr(name, body)
    return out.getvalue()


def office(part, extra=None):
    return package({"[Content_Types].xml": "<Types/>", part: "<x/>", **(extra or {})})


PDF = b"%PDF-1.7\nsynthetic\n%%EOF\n"
DOCX = office("word/document.xml")
ALLOWED = {
    "a.pdf": (PDF, "application/pdf"),
    "a.png": (b"\x89PNG\r\n\x1a\nsynthetic", "image/png"),
    "a.jpg": (b"\xff\xd8\xff\xe0synthetic", "image/jpeg"),
    "a.JPEG": (b"\xff\xd8\xff\xe1synthetic", "image/jpeg"),
    "a.gif": (b"GIF89asynthetic", "image/gif"),
    "a.webp": (b"RIFF\x00\x00\x00\x00WEBPsynthetic", "image/webp"),
    "a.docx": (DOCX, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    "a.xlsx": (office("xl/workbook.xml"),
               "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    "a.pptx": (office("ppt/presentation.xml"),
               "application/vnd.openxmlformats-officedocument.presentationml.presentation"),
    "a.hwpx": (package({"mimetype": "application/hwp+zip", "Contents/content.hpf": "<x/>"}),
               "application/hwp+zip"),
}
OLE = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + bytes(504)
FORBIDDEN = {
    "run.exe": b"MZ\x90\x00",
    "run.sh": b"#!/bin/sh\n",
    "page.html": b"<script>alert(1)</script>",
    "image.svg": b"<svg onload=alert(1)/>",
    "notes.md": b"# note",
    "notes.txt": b"note",
    "bundle.zip": package({"a": "b"}),
    "macro.docm": DOCX,
    "noextension": PDF,
    ".pdf": PDF,
    "exe.pdf": b"MZ\x90\x00",
    "html.png": b"<html><script>",
    "zip.docx": package({"a": "b"}),
    "other.xlsx": DOCX,
    "installer.hwp": OLE,
    "plain.hwpx": package({"Contents/content.hpf": "<x/>"}),
    "macro.docx": office("word/document.xml", {"word/vbaProject.bin": "x"}),
    "many.docx": office("word/document.xml", {f"f{i}": "" for i in range(10_001)}),
    "bomb.docx": office("word/document.xml", {f"b{i}": bytes(65 * MIB) for i in range(8)}),
    "empty.pdf": b"",
}


alice, bob = signup("library_alice"), signup("library_bob")

# Upload, list and download every allowed type.
saved = {}
for name, (data, content_type) in ALLOWED.items():
    status, body = alice.upload(name, data, folder="Docs/Sub")
    assert status == 200, (name, status, body)
    assert set(body) == {"id", "folder", "name", "size", "content_type",
                         "created_at", "updated_at", "trashed"}, body
    assert (body["folder"], body["name"], body["size"], body["content_type"], body["trashed"]) == (
        "Docs/Sub", name, len(data), content_type, False), body
    saved[name] = body
    status, headers, raw = alice.request(f"/files/{body['id']}/content")
    assert status == 200 and raw == data, (name, status)
    assert headers["content-type"] == content_type
    assert headers["content-disposition"].startswith("attachment;")
    assert headers["x-content-type-options"] == "nosniff"
    assert "sandbox" in headers["content-security-policy"]
listing = alice.files()
assert len(listing["files"]) == len(ALLOWED)
assert listing["quota"]["max_file_bytes"] == 95 * MIB
total = sum(len(d) for d, _ in ALLOWED.values())
assert listing["quota"]["used_bytes"] == total
assert set(listing["quota"]) >= {"quota_bytes", "used_bytes", "remaining_bytes", "max_file_bytes"}
pdf = saved["a.pdf"]["id"]
print("PASS: every HTTP-constructible allowed type round-trips")

# Disguised, forbidden, macro and bomb-like uploads change nothing.
for name, data in FORBIDDEN.items():
    status, body = alice.upload(name, data)
    assert status == 400 and "error" in body, (name, status, body)
status, _ = alice.upload("huge.pdf", PDF + bytes(95 * MIB - len(PDF) + 1))
assert status == 400, status
assert alice.used() == total and len(alice.files()["files"]) == len(ALLOWED)
assert alice.upload("x.pdf", PDF, syn=False)[0] == 403
assert alice.upload("x.pdf", PDF, folder="Docs", late_folder=True)[0] == 400
assert Client().upload("x.pdf", PDF)[0] == 401
assert Client().request("/files")[0] == 401
status, edge = alice.upload("edge.pdf", PDF + bytes(95 * MIB - len(PDF)))
assert status == 200 and edge["size"] == 95 * MIB, (status, edge)
alice.ok(f"/files/{edge['id']}/trash", method="POST")
alice.ok(f"/files/{edge['id']}", method="DELETE")
print("PASS: forbidden uploads rejected, 95 MiB boundary")

# Path traversal in folder and name, on upload and rename.
for folder in ["..", "../etc", "a/../../b", "a//b", "a\x01b"]:
    assert alice.upload("t.pdf", PDF, folder=folder)[0] == 400, folder
for name in ["../t.pdf", "a/t.pdf", "C:t.pdf", "t\u202egpj.pdf"]:
    assert alice.upload(name, PDF)[0] == 400, name
    assert alice.request(f"/files/{pdf}", payload={"name": name}, method="PATCH")[0] == 400, name
assert alice.request(f"/files/{pdf}", payload={"folder": "../x"}, method="PATCH")[0] == 400
assert alice.request(f"/files/{pdf}", payload={"name": "a.png"}, method="PATCH")[0] == 400
print("PASS: path traversal and extension change rejected")

# Duplicate names are case-insensitive among live files only.
assert alice.upload("A.PDF", PDF, folder="docs/sub")[0] == 409
status, other = alice.upload("A.PDF", PDF, folder="Elsewhere")
assert status == 200
assert alice.request(f"/files/{other['id']}", payload={"folder": "Docs/Sub"}, method="PATCH")[0] == 409
renamed = alice.ok(f"/files/{other['id']}", payload={"name": "b.pdf", "folder": ""}, method="PATCH")
assert (renamed["name"], renamed["folder"]) == ("b.pdf", "")
assert alice.ok(f"/files/{pdf}", payload={"name": "A.pdf"}, method="PATCH")["name"] == "A.pdf"

# Trash, restore conflicts, and permanent delete freeing quota.
assert alice.request(f"/files/{pdf}", method="DELETE")[0] == 409
assert alice.ok(f"/files/{pdf}/trash", method="POST")["trashed"] is True
assert [f["id"] for f in alice.files(trashed=True)["files"]] == [pdf]
assert pdf not in [f["id"] for f in alice.files()["files"]]
assert alice.request(f"/files/{pdf}", payload={"name": "z.pdf"}, method="PATCH")[0] == 409
status, twin = alice.upload("a.pdf", PDF, folder="Docs/Sub")
assert status == 200
assert alice.request(f"/files/{pdf}/restore", method="POST")[0] == 409
alice.ok(f"/files/{twin['id']}/trash", method="POST")
assert alice.ok(f"/files/{pdf}/restore", method="POST")["trashed"] is False
before = alice.used()
assert alice.ok(f"/files/{twin['id']}", method="DELETE")["deleted"] is True
assert alice.used() == before - len(PDF)
assert alice.request(f"/files/{twin['id']}", method="DELETE")[0] == 404
print("PASS: duplicates, trash, restore and delete")

# Another user sees nothing and can touch nothing, by API or by SQL.
assert bob.files() ["files"] == [] and bob.used() == 0
assert bob.files(trashed=True)["files"] == []
alice.ok(f"/files/{renamed['id']}/trash", method="POST")
for target in [pdf, renamed["id"]]:
    assert bob.request(f"/files/{target}/content")[0] == 404
    assert bob.request(f"/files/{target}", payload={"name": "x.pdf"}, method="PATCH")[0] == 404
    assert bob.request(f"/files/{target}/trash", method="POST")[0] == 404
    assert bob.request(f"/files/{target}/restore", method="POST")[0] == 404
    assert bob.request(f"/files/{target}", method="DELETE")[0] == 404
bob_id = user_id("library_bob")
as_bob = (f"SET ROLE synalogue_app; SELECT set_config('app.server_secret','{SERVER_SECRET}',false);"
          f"SELECT set_config('app.user_id','{bob_id}',false);")
assert sql(as_bob + "SELECT count(*) FROM app.library_files") == "0"
assert sql(as_bob + "WITH d AS (DELETE FROM app.library_files RETURNING 1) SELECT count(*) FROM d") == "0"
assert sql("SET ROLE synalogue_app; SELECT count(*) FROM app.library_files") == "0"
assert bob.upload("a.pdf", PDF, folder="Docs/Sub")[0] == 200
print("PASS: owner-only access")

# Quota: the file that does not fit is refused and nothing is counted.
alice_id = user_id("library_alice")
used = alice.used()
sql(f"UPDATE app.user_storage_quotas SET quota_bytes={used + len(PDF)} WHERE user_id='{alice_id}'")
assert alice.upload("big.pdf", PDF + b"x")[0] == 409
assert alice.used() == used
status, fits = alice.upload("fits.pdf", PDF)
assert status == 200
assert alice.upload("full.pdf", PDF)[0] == 409
assert alice.files()["quota"]["remaining_bytes"] == 0
sql(f"UPDATE app.user_storage_quotas SET quota_bytes=1073741824 WHERE user_id='{alice_id}'")
print("PASS: quota")

# A catalog folder rename carries live and trashed files, sub-folders included.
trashed = saved["a.png"]["id"]
alice.ok(f"/files/{trashed}/trash", method="POST")
status, sibling = alice.upload("s.pdf", PDF, folder="Docs/Subway")
assert status == 200
moved = alice.ok("/catalog/folders/rename", payload={"from_folder": "Docs/Sub", "to_folder": "New/Place"})
everything = {f["id"]: f["folder"] for t in (False, True) for f in alice.files(t)["files"]}
assert everything[trashed] == everything[pdf] == "New/Place"
assert everything[sibling["id"]] == "Docs/Subway"
assert moved["moved_count"] == list(everything.values()).count("New/Place"), moved
# A name clash in the destination refuses the whole rename.
status, _ = alice.upload("A.pdf", PDF, folder="Clash")
assert status == 200
status, _, body = alice.request(
    "/catalog/folders/rename", payload={"from_folder": "New/Place", "to_folder": "clash"})
assert status == 409, (status, body)
assert {f["id"]: f["folder"] for f in alice.files()["files"]}[pdf] == "New/Place"
# Moving a folder up while the deeper one reuses a name.
for folder in ["Up", "Up/Up"]:
    assert alice.upload("same.pdf", PDF, folder=folder)[0] == 200
alice.ok("/catalog/folders/rename", payload={"from_folder": "Up", "to_folder": ""})
assert sorted(f["folder"] for f in alice.files()["files"] if f["name"] == "same.pdf") == ["", "Up"]
print("PASS: folder rename")

# The page may run WebAssembly and blob workers, and nothing looser.
status, headers, _ = Client().request("/files")
policy = headers["content-security-policy"]
assert "script-src 'self' 'wasm-unsafe-eval' " in policy, policy
assert "worker-src 'self' blob:;" in policy, policy
assert "'unsafe-eval'" not in policy

# Account deletion removes the files and their bytes.
alice.ok("/account", payload={"password": PASSWORD}, method="DELETE")
assert sql(f"SELECT count(*) FROM app.library_files WHERE owner_id='{alice_id}'") == "0"
assert sql(f"SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='{alice_id}'") == "0"
assert len(bob.files()["files"]) == 1
print("PASS: CSP and account deletion")
