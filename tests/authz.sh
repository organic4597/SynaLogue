#!/usr/bin/env bash
# Authorization / exposure regressions: isolated PostgreSQL + loopback server.
# Legacy rows are seeded before 0033 so its backfill and cleanup are verified too.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

docker info >/dev/null 2>&1 || { echo "Docker is required for tests/authz.sh" >&2; exit 1; }

free_port() {
  python3 -c "import socket; s=socket.socket(); s.bind((\"127.0.0.1\",0)); print(s.getsockname()[1]); s.close()"
}

APP_PORT="$(free_port)"
secret="authz_pw_$$_$RANDOM"
server_secret="authz-secret-0123456789abcdef-$$-$RANDOM"
TMP_DIR="$(mktemp -d)"
server_log="$TMP_DIR/server.log"
db=""
pid=""

cleanup() {
  status=$?
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  if [ -n "$db" ]; then
    docker rm -f "$db" >/dev/null 2>&1 || true
  fi
  if [ "$status" -ne 0 ] && [ -s "$server_log" ]; then tail -40 "$server_log" >&2; fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

db=$(docker run --rm -d -p 127.0.0.1::5432 --tmpfs /var/lib/postgresql:rw -e POSTGRES_PASSWORD="$secret" postgres:18.7-alpine)
ready=0
for _ in $(seq 1 120); do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.25
done
[ "$ready" = 1 ] || { echo "FAIL: postgres did not become ready" >&2; exit 1; }

sql() { docker exec -i "$db" psql -XqAt -v ON_ERROR_STOP=1 -U postgres "$@"; }
migrate() { sql -1 -c "SET client_min_messages=warning" -c "SET ROLE synalogue_owner" -f - < "$1" >/dev/null; }

sql -c "CREATE ROLE synalogue_app LOGIN PASSWORD '$secret'; CREATE ROLE synalogue_owner NOLOGIN; GRANT CREATE ON DATABASE postgres TO synalogue_owner;" >/dev/null
for file in migrations/*.sql; do
  [[ $(basename "$file") < 0033 ]] && migrate "$file"
done
sql < tests/authz-legacy-seed.sql >/dev/null
for file in migrations/*.sql; do
  [[ $(basename "$file") < 0033 ]] || migrate "$file"
done
sql -c "SET ROLE synalogue_owner; SELECT app.set_server_secret('$server_secret')" >/dev/null
sql <<"SQL" >/dev/null
WITH issuer AS (INSERT INTO app.users DEFAULT VALUES RETURNING id)
INSERT INTO app.signup_invites(code_hash,max_uses,expires_at,created_by)
SELECT sha256('dev-only'),50,now()+interval '1 day',id FROM issuer;
SQL

port_db=$(docker port "$db" 5432/tcp)
export DATABASE_URL="postgres://synalogue_app:$secret@$port_db/postgres"
export SYNALOGUE_DB_SERVER_SECRET="$server_secret"
export SYNALOGUE_COOKIE_SECURE=0
export SYNALOGUE_ADDR="127.0.0.1:$APP_PORT"

cargo build --locked -q
target/debug/synalogue >"$server_log" 2>&1 &
pid=$!

for _ in $(seq 1 80); do
  code=$(curl -s -o /dev/null -w "%{http_code}" "http://$SYNALOGUE_ADDR/api/v1/me" || true)
  [ "$code" = "401" ] && break
  sleep 0.2
done

python3 "$ROOT/tests/authz.py" "http://$SYNALOGUE_ADDR" "$db"
echo "PASS: authz"
