#!/usr/bin/env python3
import concurrent.futures
import http.cookiejar
import json
import subprocess
import sys
import urllib.error
import urllib.request

BASE = sys.argv[1].rstrip("/")
PG_CONTAINER = sys.argv[2]

cj = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))


def req(method, path, body=None, headers=None):
    hdrs = {"X-SynaLogue": "1"}
    if headers:
        hdrs.update(headers)
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        hdrs["Content-Type"] = "application/json"
    r = urllib.request.Request(f"{BASE}{path}", data=data, headers=hdrs, method=method)
    try:
        with opener.open(r) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8")
        return e.code, (json.loads(raw) if raw else None)


def psql(sql):
    return subprocess.check_output(
        ["docker", "exec", PG_CONTAINER, "psql", "-U", "postgres", "-d", "postgres", "-Atc", sql],
        text=True,
    ).strip()


# 1. Signup
st, _ = req(
    "POST",
    "/api/v1/signup",
    {
        "username": "lifeuser",
        "display_name": "라이프사이클",
        "email": "lifeuser@example.test",
        "password": "life-password-1234",
        "invite": "dev-only",
    },
)
assert st in (200, 201)

# 2. Create folder tree: A -> B -> file.md, and sibling folder C
st, fa = req("POST", "/api/v1/vault/entries", {"name": "폴더A", "kind": "folder"})
assert st == 201, (st, fa)
st, fb = req("POST", "/api/v1/vault/entries", {"parent_id": fa["id"], "name": "하위B", "kind": "folder"})
assert st == 201, (st, fb)
st, f1 = req("POST", "/api/v1/vault/entries", {"parent_id": fb["id"], "name": "노트.md", "kind": "file"})
assert st == 201, (st, f1)
st, fc = req("POST", "/api/v1/vault/entries", {"name": "폴더C", "kind": "folder"})
assert st == 201, (st, fc)

# 3. Folder move preserves identity (id unchanged) & updates full path
st, moved = req("PATCH", f"/api/v1/vault/entries/{fb['id']}/move", {"parent_id": fc["id"], "name": "이동된B"})
assert st == 200, (st, moved)
assert moved["id"] == fb["id"]
assert moved["parent_id"] == fc["id"]
assert moved["path"] == "폴더C/이동된B"

# 4. Cycle rejection: self-move & move parent into descendant
st, _ = req("PATCH", f"/api/v1/vault/entries/{fc['id']}/move", {"parent_id": fc["id"]})
assert st == 409, f"expected 409 self cycle, got {st}"
st, _ = req("PATCH", f"/api/v1/vault/entries/{fc['id']}/move", {"parent_id": fb["id"]})
assert st == 409, f"expected 409 descendant cycle, got {st}"

# 5. Collision rejection (renaming 폴더A -> 폴더C fails with 409)
st, _ = req("PATCH", f"/api/v1/vault/entries/{fa['id']}/move", {"name": "폴더C"})
assert st == 409, f"expected 409 collision, got {st}"

# 6. Concurrent subtree rename stress (parallel moves of nested folder & child file)
def rename_task(idx):
    target = fb["id"] if idx % 2 == 0 else f1["id"]
    new_name = f"동시_{idx}" if idx % 2 == 0 else f"문서_{idx}.md"
    return req("PATCH", f"/api/v1/vault/entries/{target}/move", {"name": new_name})

with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
    futs = [ex.submit(rename_task, i) for i in range(8)]
    results = [f.result() for f in futs]
assert all(code == 200 for code, _ in results), results

# 7. Recursive trash & restore
st, tr = req("POST", f"/api/v1/vault/entries/{fc['id']}/trash")
assert st == 200 and tr["trashed"] is True and tr["affected_entries"] == 3, (st, tr)
# Trashed entries disappear from active listing
st, active_root = req("GET", "/api/v1/vault/entries")
assert not any(e["id"] == fc["id"] for e in active_root["entries"]), active_root

# Cannot move a trashed entry
st, _ = req("PATCH", f"/api/v1/vault/entries/{fc['id']}/move", {"name": "불가"})
assert st == 409, st

# Recursive restore brings all 3 entries back cleanly
st, rst = req("POST", f"/api/v1/vault/entries/{fc['id']}/restore")
assert st == 200 and rst["restored"] is True and rst["affected_entries"] == 3, (st, rst)
st, active_root2 = req("GET", "/api/v1/vault/entries")
assert any(e["id"] == fc["id"] for e in active_root2["entries"]), active_root2

# 8. 30-day retention expiry records tombstones & blocks tombstone resurrection!
st, tr2 = req("POST", f"/api/v1/vault/entries/{fc['id']}/trash")
assert st == 200
# Simulate 31 days elapsed on purge_after as owner and run operator purge_expired_vault_entries()
psql(
    f"SET ROLE synalogue_owner; "
    f"INSERT INTO app.entry_lifecycle_guard(txid) VALUES (txid_current()); "
    f"UPDATE app.vault_entries SET purge_after = now() - interval '1 day' WHERE trashed_at IS NOT NULL; "
    f"DELETE FROM app.entry_lifecycle_guard WHERE txid = txid_current(); "
    f"SELECT app.purge_expired_vault_entries();"
)
tomb_count = psql("SELECT count(*) FROM app.vault_entry_tombstones")
assert int(tomb_count) == 3, tomb_count

# Attempting to restore a purged tombstone MUST be rejected with 409 (no resurrection!)
st, res_tomb = req("POST", f"/api/v1/vault/entries/{fc['id']}/restore")
assert st == 409, (st, res_tomb)

print("ALL_ENTRY_LIFECYCLE_CHECKS_PASSED")
