#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

secret=$(openssl rand -hex 24)
server_secret=$(openssl rand -hex 32)
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
server_log=$(mktemp "${TMPDIR:-/tmp}/couch-store-server.XXXXXX.log")
db=
pid=
cleanup() {
  rc=$?
  if [ "$rc" -ne 0 ] && [ -f "$server_log" ]; then
    echo '--- synalogue server log (tail) ---' >&2
    tail -n 100 "$server_log" >&2 || true
  fi
  if [[ $db =~ ^[0-9a-f]{64}$ ]]; then
    docker stop -t 3 "$db" >/dev/null 2>&1 || true
  fi
  if [[ $pid =~ ^[0-9]+$ ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -f "$server_log"
  exit "$rc"
}
trap cleanup EXIT

db=$(docker run --rm -d -p 127.0.0.1::5432 --tmpfs /var/lib/postgresql:rw -e POSTGRES_PASSWORD="$secret" postgres:18.7-alpine)
for attempt in {1..60}; do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
  sleep .5
done
docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null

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
export SYNALOGUE_ADDR="127.0.0.1:$port"
export OAUTH_ORIGIN="http://$SYNALOGUE_ADDR"
export GOOGLE_CLIENT_ID=local-test GOOGLE_CLIENT_SECRET=local-secret
export GITHUB_CLIENT_ID=local-test GITHUB_CLIENT_SECRET=local-secret
export TEST_COUCH_BASE_URL="http://$SYNALOGUE_ADDR"
export TEST_DB_CONTAINER="$db"
export TEST_DB_SERVER_SECRET="$server_secret"
export TEST_SERVER_LOG="$server_log"

cargo build --locked -q
target/debug/synalogue >"$server_log" 2>&1 &
pid=$!
ready=0
for attempt in {1..100}; do
  if ! kill -0 "$pid" 2>/dev/null; then echo 'FAIL: server exited' >&2; exit 1; fi
  code=$(curl -s -o /dev/null -w '%{http_code}' "$TEST_COUCH_BASE_URL/api/v1/me" || true)
  if [ "$code" = "401" ]; then ready=1; break; fi
  sleep .2
done
[ "$ready" -eq 1 ] || { echo 'FAIL: server not ready' >&2; exit 1; }

# Step 1: HTTP credential lifecycle, cross-vault/user RLS denial, and leak checks (prints tokens for Step 2)
eval "$(python3 tests/couch-store.py --phase setup)"

# Step 2: Run Rust PostgreSQL revision store & checkpoint integration test against the ephemeral DB
export TEST_COUCH_DATABASE_URL="$DATABASE_URL"
cargo test --locked full_revision_store_and_checkpoint_contract -- --ignored --nocapture

# Step 3: Post-store revocation, user suspension, deletion denial, and log-leak verification
python3 tests/couch-store.py --phase teardown

echo 'PASS: couch-store (Task 5 revision store, RLS, and scoped credentials)'
