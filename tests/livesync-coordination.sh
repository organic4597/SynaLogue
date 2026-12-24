#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

docker info >/dev/null 2>&1 || { echo "Docker is required for tests/livesync-coordination.sh" >&2; exit 1; }

free_port() {
  python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'
}

APP_PORT="$(free_port)"
COUCH_PORT="$(free_port)"
secret="ls_coord_pw_$$_$RANDOM"
server_secret="ls-coord-secret-0123456789abcdef-$$-$RANDOM"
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
SELECT sha256('dev-only'),1000,now()+interval '1 day',id FROM issuer;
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

ready=0
for _ in $(seq 1 80); do
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "FAIL: server exited" >&2
    cat "$server_log" >&2
    exit 1
  fi
  c1=$(curl -s -o /dev/null -w '%{http_code}' "http://$SYNALOGUE_ADDR/api/v1/me" || true)
  c2=$(curl -s -o /dev/null -w '%{http_code}' "http://$SYNALOGUE_COUCH_ADDR/_up" || true)
  if [ "$c1" = "401" ] && [ "$c2" = "200" ]; then
    ready=1
    break
  fi
  sleep 0.2
done
if [ "$ready" != "1" ]; then
  echo "FAIL: server did not become ready" >&2
  cat "$server_log" >&2
  exit 1
fi

python3 "$ROOT/tests/livesync-coordination.py" \
  "http://$SYNALOGUE_ADDR" \
  "http://$SYNALOGUE_COUCH_ADDR" \
  "$db"

python3 "$ROOT/tests/livesync-regression.py" \
  "http://$SYNALOGUE_ADDR" \
  "http://$SYNALOGUE_COUCH_ADDR" \
  "$db" "$@"

echo "PASS: livesync-coordination"
