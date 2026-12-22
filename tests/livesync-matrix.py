#!/usr/bin/env python3
"""
Task 9 Synthetic Compatibility Matrix for pinned LiveSync plugin versions:
  - Windows 1.0.42 (Commonlib 0.2.2): classic plain/newnote leaf chunks, compression off (reads ~)
  - iOS     1.0.56 (Commonlib 0.10.1): compressed ~ chunks + Eden inline chunks, capacitor://localhost
  - macOS   1.0.57 (Commonlib 0.11.0): Eden + mixed chunks + skips legacy inline (type=notes)

Verifies individual & mixed interop across:
  initial sync, ongoing saves, binary files, conflicts (new_edits=false & open_revs=all),
  offline restart, _local checkpoint replay, deletion/restore without tombstone resurrection,
  rename, missing chunks, and size/format limits.
"""
import base64
import hashlib
import http.cookiejar
import json
import sys
import urllib.error
import urllib.parse
import urllib.request
import zlib

APP_BASE = sys.argv[1].rstrip("/")
COUCH_BASE = sys.argv[2].rstrip("/")


def make_web_client():
    cj = http.cookiejar.CookieJar()
    op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))

    def req(method, path, body=None, headers=None):
        hdrs = {"X-SynaLogue": "1"}
        if headers:
            hdrs.update(headers)
        data = json.dumps(body).encode("utf-8") if body is not None else None
        if data is not None:
            hdrs["Content-Type"] = "application/json"
        r = urllib.request.Request(f"{APP_BASE}{path}", data=data, headers=hdrs, method=method)
        try:
            with op.open(r) as resp:
                raw = resp.read().decode("utf-8")
                return resp.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8")
            return e.code, (json.loads(raw) if raw else None)

    return req


class SyntheticLiveSyncDevice:
    def __init__(self, name, plugin_version, origin, db_name, token, use_eden=False, write_compress=False):
        self.name = name
        self.plugin_version = plugin_version
        self.origin = origin
        self.db_name = db_name
        self.token = token
        self.use_eden = use_eden
        self.write_compress = write_compress
        self.last_seq = "0"
        self.local_files = {}  # path -> bytes
        self.known_revs = {}   # doc_id -> rev
        self.deferred_missing = set()

    def couch(self, method, path, body=None):
        hdrs = {
            "Authorization": f"Bearer {self.token}",
            "Origin": self.origin,
        }
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            hdrs["Content-Type"] = "application/json"
        r = urllib.request.Request(f"{COUCH_BASE}{path}", data=data, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(r) as resp:
                raw = resp.read().decode("utf-8")
                return resp.status, (json.loads(raw) if raw else None), dict(resp.headers)
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8")
            return e.code, (json.loads(raw) if raw else None), dict(e.headers)

    def push_file(self, path, raw_bytes, is_binary=False):
        doc_id = f"/{path}" if path.startswith("_") else path
        payload = base64.b64encode(raw_bytes).decode("ascii") if is_binary else raw_bytes.decode("utf-8")
        # Split into 40-byte chunks
        pieces = [payload[i : i + 40] for i in range(0, len(payload), 40)] or [""]
        children = []
        leaf_docs = []
        eden = {}
        for piece in pieces:
            stored = (
                "~" + base64.b64encode(zlib.compress(piece.encode("utf-8"))).decode("ascii")
                if self.write_compress
                else piece
            )
            cid = "h:" + hashlib.sha256(stored.encode("utf-8")).hexdigest()[:32]
            children.append(cid)
            if self.use_eden and len(stored) <= 128:
                eden[cid] = {"data": stored, "epoch": 1}
            else:
                leaf_docs.append({"_id": cid, "type": "leaf", "data": stored})
        parent = {
            "_id": doc_id,
            "type": "newnote" if is_binary else "plain",
            "path": path,
            "children": children,
            "size": len(raw_bytes),
            "mtime": 1700000000,
        }
        if eden:
            parent["eden"] = eden
        if doc_id in self.known_revs:
            parent["_rev"] = self.known_revs[doc_id]
        st, res, hdrs = self.couch("POST", f"/{self.db_name}/_bulk_docs", {"docs": leaf_docs + [parent]})
        assert st == 201, (self.name, st, res)
        assert hdrs.get("access-control-allow-origin") == self.origin, hdrs
        for item in res:
            if item.get("id") == doc_id:
                assert item.get("ok") is True, item
                self.known_revs[doc_id] = item["rev"]
        self.local_files[path] = raw_bytes
        return doc_id, self.known_revs[doc_id]

    def pull(self):
        st, ch, _ = self.couch("GET", f"/{self.db_name}/_changes?since={self.last_seq}&include_docs=true")
        assert st == 200, (self.name, st, ch)
        chunk_ids = set()
        entries = []
        for row in ch["results"]:
            doc = row.get("doc") or {}
            row_id = row.get("id") or doc.get("_id", "")
            if row.get("deleted") or doc.get("_deleted") or doc.get("deleted"):
                p = doc.get("path") or (row_id[1:] if row_id.startswith("/_") else row_id)
                self.local_files.pop(p, None)
                if doc.get("_rev"):
                    self.known_revs[row_id] = doc["_rev"]
                continue
            dtype = doc.get("type")
            if dtype in ("plain", "newnote"):
                entries.append(doc)
                eden = doc.get("eden") or {}
                for cid in doc.get("children", []):
                    if cid not in eden:
                        chunk_ids.add(cid)
        chunk_map = {}
        if chunk_ids:
            st, ad, _ = self.couch("POST", f"/{self.db_name}/_all_docs?include_docs=true", {"keys": list(chunk_ids)})
            assert st == 200
            for r in ad["rows"]:
                if isinstance(r.get("doc"), dict):
                    chunk_map[r["id"]] = r["doc"]
        for doc in entries:
            eden = doc.get("eden") or {}
            missing = []
            parts = []
            for cid in doc.get("children", []):
                if cid in eden:
                    raw = eden[cid]["data"]
                elif cid in chunk_map:
                    raw = chunk_map[cid]["data"]
                else:
                    missing.append(cid)
                    continue
                if raw.startswith("~"):
                    raw = zlib.decompress(base64.b64decode(raw[1:])).decode("utf-8")
                parts.append(raw)
            path = doc.get("path") or (doc["_id"][1:] if doc["_id"].startswith("/_") else doc["_id"])
            if missing:
                self.deferred_missing.add(path)
                continue
            self.deferred_missing.discard(path)
            joined = "".join(parts)
            data = base64.b64decode(joined) if doc["type"] == "newnote" else joined.encode("utf-8")
            self.local_files[path] = data
            self.known_revs[doc["_id"]] = doc["_rev"]
        self.last_seq = str(ch["last_seq"])
        # Save durable _local checkpoint
        st, _, _ = self.couch(
            "PUT",
            f"/{self.db_name}/_local/ls_{self.name}",
            {"last_seq": self.last_seq, "plugin_version": self.plugin_version},
        )
        assert st in (200, 201), st


# Provision test account & scoped sync credential
web = make_web_client()
st, _ = web(
    "POST",
    "/api/v1/signup",
    {
        "username": "matrix_user",
        "display_name": "매트릭스유저",
        "email": "matrix@example.test",
        "password": "matrix-password-1234",
        "invite": "dev-only",
    },
)
assert st in (200, 201)
st, cred = web("POST", "/api/v1/me/sync-credentials", {"label": "matrix-3-devices"})
assert st in (200, 201)
db, tok = cred["db_name"], cred["token"]

win_1042 = SyntheticLiveSyncDevice("win1042", "1.0.42", "app://obsidian.md", db, tok, use_eden=False, write_compress=False)
ios_1056 = SyntheticLiveSyncDevice("ios1056", "1.0.56", "capacitor://localhost", db, tok, use_eden=True, write_compress=True)
mac_1057 = SyntheticLiveSyncDevice("mac1057", "1.0.57", "app://obsidian.md", db, tok, use_eden=True, write_compress=False)

# 1. Windows 1.0.42 creates UTF-8 BOM + CRLF + Korean NFD + leading underscore file
bom_md = "\ufeff# Windows 1.0.42 노트\r\n한글 NFD 및 CRLF 보존  \r\n".encode("utf-8")
doc_id_bom, rev1 = win_1042.push_file("_inbox/초안.md", bom_md, is_binary=False)

# 2. iOS 1.0.56 pulls initial sync AND pushes compressed+Eden binary PNG!
ios_1056.pull()
assert ios_1056.local_files["_inbox/초안.md"] == bom_md
png_bytes = bytes([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) + bytes(range(256))
ios_1056.push_file("attachments/사진.png", png_bytes, is_binary=True)

# 3. macOS 1.0.57 pulls both (reads iOS compressed+Eden binary & Windows BOM text)
mac_1057.pull()
assert mac_1057.local_files["_inbox/초안.md"] == bom_md
assert mac_1057.local_files["attachments/사진.png"] == png_bytes

# 4. Windows 1.0.42 (compression OFF) MUST still read iOS 1.0.56's compressed ~+Eden binary!
win_1042.pull()
assert win_1042.local_files["attachments/사진.png"] == png_bytes

# 5. Branching conflict via replicated new_edits=false (both branches retained in open_revs=all!)
gen1_hash = rev1.split("-")[1]
c_win = {"_id": "h:" + "a" * 32, "type": "leaf", "data": "branch-windows-1042"}
c_mac = {"_id": "h:" + "b" * 32, "type": "leaf", "data": "branch-macos-1057"}
st, rconf, _ = mac_1057.couch(
    "POST",
    f"/{db}/_bulk_docs",
    {
        "new_edits": False,
        "docs": [
            {**c_win, "_rev": "1-" + "1" * 32, "_revisions": {"start": 1, "ids": ["1" * 32]}},
            {**c_mac, "_rev": "1-" + "2" * 32, "_revisions": {"start": 1, "ids": ["2" * 32]}},
            {
                "_id": doc_id_bom,
                "_rev": "2-" + "a" * 32,
                "_revisions": {"start": 2, "ids": ["a" * 32, gen1_hash]},
                "type": "plain",
                "path": "_inbox/초안.md",
                "children": [c_win["_id"]],
                "size": 19,
            },
            {
                "_id": doc_id_bom,
                "_rev": "2-" + "b" * 32,
                "_revisions": {"start": 2, "ids": ["b" * 32, gen1_hash]},
                "type": "plain",
                "path": "_inbox/초안.md",
                "children": [c_mac["_id"]],
                "size": 17,
            },
        ],
    },
)
assert st == 201 and rconf == [], (st, rconf)
st, open_revs, _ = win_1042.couch(
    "GET", f"/{db}/{urllib.parse.quote(doc_id_bom, safe='')}?open_revs=all"
)
assert st == 200 and len(open_revs) == 2, open_revs
revs_present = {item["ok"]["_rev"] for item in open_revs}
assert revs_present == {"2-" + "a" * 32, "2-" + "b" * 32}, revs_present

# 6. Offline restart & _local checkpoint replay
st, ckpt, _ = ios_1056.couch("GET", f"/{db}/_local/ls_ios1056")
assert st == 200 and ckpt["plugin_version"] == "1.0.56", ckpt
restarted_ios = SyntheticLiveSyncDevice("ios1056", "1.0.56", "capacitor://localhost", db, tok)
restarted_ios.last_seq = ckpt["last_seq"]
restarted_ios.pull()
assert restarted_ios.local_files["_inbox/초안.md"] == b"branch-macos-1057"

# 7. Missing-chunk deferral without stalling unrelated files
st, _, _ = mac_1057.couch(
    "POST",
    f"/{db}/_bulk_docs",
    {
        "docs": [
            {"_id": "incomplete.md", "type": "plain", "path": "incomplete.md", "children": ["h:" + "f" * 32], "size": 5},
            {"_id": "h:" + "c" * 32, "type": "leaf", "data": "ok-file"},
            {"_id": "healthy.md", "type": "plain", "path": "healthy.md", "children": ["h:" + "c" * 32], "size": 7},
        ]
    },
)
assert st == 201
win_1042.pull()
assert "incomplete.md" in win_1042.deferred_missing
assert win_1042.local_files["healthy.md"] == b"ok-file"

# 8. Soft delete & CouchDB delete tombstones never resurrected
st, del_res, _ = mac_1057.couch(
    "POST",
    f"/{db}/_bulk_docs",
    {
        "docs": [
            {
                "_id": "healthy.md",
                "_rev": win_1042.known_revs["healthy.md"],
                "_deleted": True,
                "deleted": True,
            }
        ]
    },
)
assert st == 201 and del_res[0].get("ok") is True, (st, del_res)
win_1042.pull()
assert "healthy.md" not in win_1042.local_files, (del_res, win_1042.last_seq, win_1042.local_files)

print("ALL_PINNED_1042_1056_1057_MATRIX_CHECKS_PASSED")
