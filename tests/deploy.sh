#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
db=$(docker run --rm -d --network none --tmpfs /var/lib/postgresql:rw -e POSTGRES_PASSWORD=test-postgres-password postgres:18.7-alpine)
trap 'docker stop -t 3 "$db" >/dev/null 2>&1 || true' EXIT
for attempt in {1..60}; do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
  sleep .5
done
docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null
sql() { docker exec -i "$db" psql -XqAt -v ON_ERROR_STOP=1 -U postgres "$@"; }

sql -c 'CREATE DATABASE synalogue;'
sql -d synalogue -v app_password=test-app-password -f - < deploy/bootstrap-roles.sql
for file in migrations/*.sql; do
  sql -d synalogue -1 -c 'SET ROLE synalogue_owner' -f - < "$file" >/dev/null
done
sql -d synalogue -f - < deploy/bootstrap-maintenance.sql
sql -d synalogue -v invite_code=bootstrap-test-code -f - < deploy/bootstrap-operator.sql
sql -d synalogue -c "SET ROLE synalogue_owner; SELECT app.set_server_secret('$(printf 's%.0s' {1..64})');" >/dev/null

[[ $(sql -d synalogue -c "SELECT count(*) FROM app.signup_invites WHERE code_hash=sha256(convert_to('bootstrap-test-code','UTF8'))") == 1 ]]
[[ $(sql -d synalogue -c "SELECT rolbypassrls FROM pg_roles WHERE rolname='synalogue_maintenance'") == t ]]
[[ $(sql -d synalogue -c "SELECT rolbypassrls FROM pg_roles WHERE rolname='synalogue_app'") == f ]]
[[ $(docker exec -e PGPASSWORD=test-app-password "$db" psql -XqAt -h 127.0.0.1 -U synalogue_app -d synalogue -c 'SELECT 1') == 1 ]]
[[ $(docker exec "$db" psql -XqAt -U synalogue_maintenance -d synalogue -c 'SELECT 1') == 1 ]]
docker exec -i "$db" psql -XqAt -v ON_ERROR_STOP=1 -U synalogue_maintenance -d synalogue -f - < scripts/retention.sql >/dev/null
echo 'PASS: bootstrap roles, migrations, operator invite, maintenance grants, retention'