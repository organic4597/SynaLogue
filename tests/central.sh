#!/usr/bin/env bash
# Central sign-in: the real server and PostgreSQL against a fake central service.
# Usage: bash tests/central.sh [test-file ...]
set -euo pipefail
cd "$(dirname "$0")/.."

docker info >/dev/null 2>&1 || { echo "Docker is required for tests/central.sh" >&2; exit 1; }
password="central_pw_$$_$RANDOM"
server_secret="central-secret-0123456789abcdef-$$-$RANDOM"
db=$(docker run --rm -d -p 127.0.0.1::5432 --tmpfs /var/lib/postgresql:rw \
  -e POSTGRES_PASSWORD="$password" postgres:18.7-alpine -c max_connections=600)
trap 'docker rm -f "$db" >/dev/null 2>&1 || true' EXIT
for _ in $(seq 1 120); do
  docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 && break
  sleep 0.25
done

sql() { docker exec -i "$db" psql -XqAt -v ON_ERROR_STOP=1 -U postgres "$@"; }
sql -c "CREATE ROLE synalogue_app LOGIN PASSWORD '$password'; CREATE ROLE synalogue_owner NOLOGIN;"
# `tpl` is today's schema; every test starts from a copy of it.
sql -c "CREATE DATABASE tpl;"
sql -d tpl -c "GRANT CREATE ON DATABASE tpl TO synalogue_owner;"
for file in migrations/*.sql; do
  sql -d tpl -1 -c "SET client_min_messages=warning" -c "SET ROLE synalogue_owner" -f - < "$file" >/dev/null
done
sql -d tpl -c "SET ROLE synalogue_owner; SELECT app.set_server_secret('$server_secret')" >/dev/null
sql -d tpl <<'SQL' >/dev/null
WITH issuer AS (INSERT INTO app.users DEFAULT VALUES RETURNING id)
INSERT INTO app.signup_invites(code_hash,max_uses,expires_at,created_by)
SELECT sha256('dev-only'),1000,now()+interval '1 day',id FROM issuer;
-- The invite's issuer is not a member.
UPDATE app.users SET state='deleted', deleted_at=now();
SQL

cargo build --locked -q
export PG_CONTAINER="$db"
export PG_HOST="$(docker port "$db" 5432/tcp)"
export PG_PASSWORD="$password"
export SERVER_SECRET="$server_secret"
export BINARY="${CARGO_TARGET_DIR:-$PWD/target}/debug/synalogue"

if [ "$#" -eq 0 ]; then set -- tests/central/*.test.mjs; fi
node --test --test-concurrency=4 "$@"
echo "PASS: central"
