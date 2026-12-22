#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

docker info >/dev/null 2>&1 || { echo "Docker is required for tests/livesync-preflight.sh" >&2; exit 1; }

free_port() {
  python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'
}

APP_PORT="$(free_port)"
COUCH_PORT="$(free_port)"
secret="ls_pf_pw_$$_$RANDOM"
server_secret="ls-pf-secret-0123456789abcdef-$$-$RANDOM"
TMP_DIR="$(mktemp -d)"
server_log="$TMP_DIR/server.log"
db=""
pid=""

cleanup() {
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  if [ -n "$db" ]; then
    docker rm -f "$db" >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

db=$(docker run --rm -d -p 127.0.0.1::5432 --tmpfs /var/lib/postgresql:rw -e POSTGRES_PASSWORD="$secret" postgres:18.7-alpine)
for _ in $(seq 1 60); do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done

sql() { docker exec -i "$db" psql -XqAt -v ON_ERROR_STOP=1 -U postgres "$@"; }
sql -c "CREATE ROLE synalogue_app LOGIN PASSWORD '$secret'; CREATE ROLE synalogue_owner NOLOGIN; GRANT CREATE ON DATABASE postgres TO synalogue_owner;" >/dev/null
for file in migrations/*.sql; do
  sql -1 -c 'SET ROLE synalogue_owner' -f - < "$file" >/dev/null
done
sql -c "SET ROLE synalogue_owner; SELECT app.set_server_secret('$server_secret')" >/dev/null
sql <<'SQL' >/dev/null
WITH issuer AS (INSERT INTO app.users DEFAULT VALUES RETURNING id)
INSERT INTO app.signup_invites(code_hash,max_uses,expires_at,created_by)
SELECT sha256('dev-only'),10,now()+interval '1 day',id FROM issuer;
SQL

port_db=$(docker port "$db" 5432/tcp)
export DATABASE_URL="postgres://synalogue_app:$secret@$port_db/postgres"
export SYNALOGUE_DB_SERVER_SECRET="$server_secret"
export SYNALOGUE_COOKIE_SECURE=0
export SYNALOGUE_ADDR="127.0.0.1:$APP_PORT"
export SYNALOGUE_COUCH_ADDR="127.0.0.1:$COUCH_PORT"
export SYNALOGUE_COUCH_ORIGINS="app://obsidian.md"
export OAUTH_ORIGIN="http://$SYNALOGUE_ADDR"
export GOOGLE_CLIENT_ID=local-test GOOGLE_CLIENT_SECRET=local-secret
export GITHUB_CLIENT_ID=local-test GITHUB_CLIENT_SECRET=local-secret

cargo build --offline -q
target/debug/synalogue >"$server_log" 2>&1 &
pid=$!
for _ in $(seq 1 80); do
  c1=$(curl -s -o /dev/null -w '%{http_code}' "http://$SYNALOGUE_ADDR/api/v1/me" || true)
  c2=$(curl -s -o /dev/null -w '%{http_code}' "http://$SYNALOGUE_COUCH_ADDR/_up" || true)
  if [ "$c1" = "401" ] && [ "$c2" = "200" ]; then break; fi
  sleep 0.2
done

python3 - "$ROOT" "http://$SYNALOGUE_ADDR" "http://$SYNALOGUE_COUCH_ADDR" "$TMP_DIR" <<'PY'
import base64, hashlib, http.cookiejar, json, os, subprocess, sys, urllib.request, zlib

ROOT, APP, COUCH, TMP = sys.argv[1:5]

def make_user(uname):
    cj = http.cookiejar.CookieJar()
    op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
    def w(method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        hdrs = {"X-SynaLogue": "1", "Content-Type": "application/json"}
        req = urllib.request.Request(f"{APP}{path}", data=data, headers=hdrs, method=method)
        with op.open(req) as r:
            return json.loads(r.read().decode())
    w("POST", "/api/v1/signup", {
        "username": uname, "display_name": uname,
        "email": f"{uname}@example.test", "password": "preflight-password-1234", "invite": "dev-only"
    })
    return w("POST", "/api/v1/me/sync-credentials", {"label": uname})

src = make_user("pf_src")
dst = make_user("pf_dst")

# Seed source DB with: valid plain (compressed ~ chunk), valid binary newnote,
# soft-deleted tombstone, legacy inline, encrypted, and system metadata.
text = "# 한글 프리플라이트\r\n원본 바이트 보존 테스트\r\n"
comp_data = "~" + base64.b64encode(zlib.compress(text.encode("utf-8"))).decode("ascii")
cid_txt = "h:" + hashlib.sha256(comp_data.encode()).hexdigest()[:32]
bin_raw = bytes([0x89, 0x50, 0x4E, 0x47, 0x00, 0xFF, 0x10, 0x20])
b64_bin = base64.b64encode(bin_raw).decode("ascii")
cid_bin = "h:" + hashlib.sha256(b64_bin.encode()).hexdigest()[:32]

docs = [
    {"_id": cid_txt, "type": "leaf", "data": comp_data},
    {"_id": "/_notes/한글.md", "type": "plain", "path": "_notes/한글.md", "children": [cid_txt], "size": len(text.encode())},
    {"_id": cid_bin, "type": "leaf", "data": b64_bin},
    {"_id": "assets/pic.png", "type": "newnote", "path": "assets/pic.png", "children": [cid_bin], "size": len(bin_raw)},
    {"_id": "deleted_old.md", "type": "plain", "path": "deleted_old.md", "deleted": True, "children": []},
    {"_id": "legacy_inline.md", "type": "notes", "path": "legacy_inline.md", "data": "old inline"},
    {"_id": "h:%secretchunk", "type": "leaf", "data": "%=cipher", "e_": True},
    {"_id": "obsydian_livesync_version", "version": 13},
]
req = urllib.request.Request(
    f"{COUCH}/{src['db_name']}/_bulk_docs",
    data=json.dumps({"docs": docs}).encode(),
    headers={"Authorization": f"Bearer {src['token']}", "Content-Type": "application/json"},
    method="POST",
)
with urllib.request.urlopen(req) as r:
    assert r.status == 201

env = dict(os.environ)
env["PF_SRC_TOKEN"] = src["token"]
env["PF_DST_TOKEN"] = dst["token"]

# 1. Read-only inventory
inv_report = os.path.join(TMP, "inv.json")
out = subprocess.check_output([
    "python3", os.path.join(ROOT, "scripts/livesync-preflight.py"),
    "--mode", "inventory",
    "--source-url", COUCH, "--source-db", src["db_name"],
    "--source-token-env", "PF_SRC_TOKEN",
    "--report", inv_report,
], env=env, text=True)
assert src["token"] not in out, "SECRET LEAKED IN INVENTORY OUTPUT!"
inv = json.loads(out)
assert inv["verified_active_entries"] == 2, inv
assert inv["counts"]["deleted_tombstone"] == 1, inv
assert inv["counts"]["legacy_inline"] == 1, inv
assert inv["counts"]["encrypted"] == 1, inv
assert inv["counts"]["system_metadata"] == 1, inv

# 2. Resumable verified import (run 1 imports 2, run 2 resumes & skips 2!)
ckpt = os.path.join(TMP, "ckpt.db")
imp1 = json.loads(subprocess.check_output([
    "python3", os.path.join(ROOT, "scripts/livesync-preflight.py"),
    "--mode", "import",
    "--source-url", COUCH, "--source-db", src["db_name"], "--source-token-env", "PF_SRC_TOKEN",
    "--target-url", COUCH, "--target-db", dst["db_name"], "--target-token-env", "PF_DST_TOKEN",
    "--checkpoint-db", ckpt,
], env=env, text=True))
assert imp1["imported_verified"] == 2 and imp1["resumed_skipped"] == 0, imp1
assert len(imp1["explicitly_reported_issues"]) == 2, imp1  # encrypted + legacy_inline

imp2 = json.loads(subprocess.check_output([
    "python3", os.path.join(ROOT, "scripts/livesync-preflight.py"),
    "--mode", "import",
    "--source-url", COUCH, "--source-db", src["db_name"], "--source-token-env", "PF_SRC_TOKEN",
    "--target-url", COUCH, "--target-db", dst["db_name"], "--target-token-env", "PF_DST_TOKEN",
    "--checkpoint-db", ckpt,
], env=env, text=True))
assert imp2["imported_verified"] == 0 and imp2["resumed_skipped"] == 2, imp2

# Verify deleted_old.md was NOT resurrected into destination!
req_ch = urllib.request.Request(
    f"{COUCH}/{dst['db_name']}/_changes?since=0",
    headers={"Authorization": f"Bearer {dst['token']}"},
)
with urllib.request.urlopen(req_ch) as r:
    dst_ids = {row["id"] for row in json.loads(r.read().decode())["results"]}
assert "deleted_old.md" not in dst_ids, dst_ids
assert "/_notes/한글.md" in dst_ids and "assets/pic.png" in dst_ids, dst_ids
print("ALL_PREFLIGHT_CHECKS_PASSED")
PY
echo "PASS: livesync-preflight"
