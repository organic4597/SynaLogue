#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

secret=$(openssl rand -hex 24)
server_secret=$(openssl rand -hex 32)
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
server_log=$(mktemp "${TMPDIR:-/tmp}/note-limits-server.XXXXXX.log")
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
sql -c "CREATE ROLE synalogue_app LOGIN PASSWORD '$secret'; CREATE ROLE synalogue_owner NOLOGIN; GRANT CREATE ON DATABASE postgres TO synalogue_owner;"

# Establish the pre-0021 schema and prove the old 512 KiB bound is active.
for file in migrations/00{01..22}_*.sql; do
  sql -1 -c 'SET ROLE synalogue_owner' -f - < "$file" >/dev/null
done
sql -c "SET ROLE synalogue_owner; SELECT app.set_server_secret('$server_secret')" >/dev/null

legacy_user=00000000-0000-7000-8000-0000000000a1
legacy_vault=00000000-0000-7000-8000-0000000000a2
legacy_note=00000000-0000-7000-8000-0000000000a3
legacy_proposal=00000000-0000-7000-8000-0000000000a4
boundary_note=00000000-0000-7000-8000-0000000000b1
boundary_proposal=00000000-0000-7000-8000-0000000000b2
sql -c "SET ROLE synalogue_owner;
INSERT INTO app.users(id,email,password_hash) VALUES ('$legacy_user','legacy@example.test','legacy');
INSERT INTO app.user_storage_quotas(user_id) VALUES ('$legacy_user');
INSERT INTO app.vaults(id,owner_user_id) VALUES ('$legacy_vault','$legacy_user');
INSERT INTO app.notes(id,vault_id,owner_id,title,body) VALUES ('$legacy_note','$legacy_vault','$legacy_user','legacy note',repeat('x',524288));
INSERT INTO app.note_versions(note_id,note_owner_id,version,title,body,author_id) VALUES ('$legacy_note','$legacy_user',1,'legacy note',repeat('x',524288),'$legacy_user');
INSERT INTO app.note_proposals(id,note_id,note_owner_id,author_id,base_version,title,body) VALUES ('$legacy_proposal','$legacy_note','$legacy_user','$legacy_user',1,'legacy proposal',repeat('x',524288));
INSERT INTO app.note_drafts(user_id,target,body) VALUES ('$legacy_user','legacy-draft',repeat('x',524288));" >/dev/null

if sql -1 -c "SET ROLE synalogue_owner; INSERT INTO app.notes(id,vault_id,owner_id,title,body) VALUES ('$boundary_note','$legacy_vault','$legacy_user','too big',repeat('x',524289));" >/dev/null 2>&1; then
  echo 'FAIL: pre-0021 schema accepted a 512 KiB + 1 note' >&2
  exit 1
fi

if grep -Eiq '^[[:space:]]*(BEGIN|COMMIT)[[:space:]]*;' migrations/0023_note_body_limits.sql; then
  echo 'FAIL: migration 0021 must leave transaction control to the runner' >&2
  exit 1
fi
sql -1 -c 'SET ROLE synalogue_owner' -f - < migrations/0023_note_body_limits.sql >/dev/null

legacy_len=$(sql -c "SET ROLE synalogue_owner; SELECT octet_length(body) FROM app.notes WHERE id='$legacy_note';")
[ "$legacy_len" = 524288 ] || { echo "FAIL: legacy note changed during migration: $legacy_len" >&2; exit 1; }

sql_ok() {
  sql -c "SET ROLE synalogue_owner; BEGIN; $1; ROLLBACK;" >/dev/null
}
sql_fail() {
  if sql -c "SET ROLE synalogue_owner; BEGIN; $1; ROLLBACK;" >/dev/null 2>&1; then
    echo "FAIL: expected SQL rejection: $2" >&2
    exit 1
  fi
}

sql_ok "INSERT INTO app.notes(id,vault_id,owner_id,title,body) VALUES ('$boundary_note','$legacy_vault','$legacy_user','boundary',repeat('x',524289))"
sql_ok "INSERT INTO app.notes(id,vault_id,owner_id,title,body) VALUES ('$boundary_note','$legacy_vault','$legacy_user','boundary',repeat('x',16777216))"
sql_fail "INSERT INTO app.notes(id,vault_id,owner_id,title,body) VALUES ('$boundary_note','$legacy_vault','$legacy_user','boundary',repeat('x',16777217))" 'notes 16 MiB + 1'
sql_ok "INSERT INTO app.note_versions(note_id,note_owner_id,version,title,body,author_id) VALUES ('$legacy_note','$legacy_user',2,'boundary',repeat('x',16777216),'$legacy_user')"
sql_fail "INSERT INTO app.note_versions(note_id,note_owner_id,version,title,body,author_id) VALUES ('$legacy_note','$legacy_user',2,'boundary',repeat('x',16777217),'$legacy_user')" 'note_versions 16 MiB + 1'
sql_ok "INSERT INTO app.note_proposals(id,note_id,note_owner_id,author_id,base_version,title,body) VALUES ('$boundary_proposal','$legacy_note','$legacy_user','$legacy_user',1,'boundary',repeat('x',16777216))"
sql_fail "INSERT INTO app.note_proposals(id,note_id,note_owner_id,author_id,base_version,title,body) VALUES ('$boundary_proposal','$legacy_note','$legacy_user','$legacy_user',1,'boundary',repeat('x',16777217))" 'note_proposals 16 MiB + 1'
sql_ok "INSERT INTO app.note_drafts(user_id,target,body) VALUES ('$legacy_user','boundary-draft',repeat('x',16777216))"
sql_fail "INSERT INTO app.note_drafts(user_id,target,body) VALUES ('$legacy_user','boundary-draft',repeat('x',16777217))" 'note_drafts 16 MiB + 1'

note_version=$(sql -c "SET ROLE synalogue_owner; SELECT version FROM app.notes WHERE id='$legacy_note';")
version_rows=$(sql -c "SET ROLE synalogue_owner; SELECT count(*) FROM app.note_versions WHERE note_id='$legacy_note';")
used_bytes=$(sql -c "SET ROLE synalogue_owner; SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='$legacy_user';")
[ "$note_version" = 1 ] && [ "$version_rows" = 1 ] && [ "$used_bytes" = 0 ] || {
  echo "FAIL: rejected SQL changed note/version/quota state: $note_version $version_rows $used_bytes" >&2
  exit 1
}

# Finish migrating to current schema before booting the current server binary.
for file in migrations/*.sql; do
  num=$(basename "$file" | cut -d_ -f1); (( 10#$num <= 23 )) && continue
  sql -1 -c 'SET ROLE synalogue_owner' -f - < "$file" >/dev/null
done

sql <<'SQL' >/dev/null
WITH issuer AS (INSERT INTO app.users DEFAULT VALUES RETURNING id)
INSERT INTO app.signup_invites(code_hash,max_uses,expires_at,created_by)
SELECT sha256('dev-only'),1,now()+interval '1 day',id FROM issuer;
SQL

port_db=$(docker port "$db" 5432/tcp)
export DATABASE_URL="postgres://synalogue_app:$secret@$port_db/postgres"
export SYNALOGUE_DB_SERVER_SECRET="$server_secret"
export SYNALOGUE_COOKIE_SECURE=0
export SYNALOGUE_ADDR="127.0.0.1:$port"
export OAUTH_ORIGIN="http://$SYNALOGUE_ADDR"
export GOOGLE_CLIENT_ID=local-test GOOGLE_CLIENT_SECRET=local-secret
export GITHUB_CLIENT_ID=local-test GITHUB_CLIENT_SECRET=local-secret
export TEST_LIMIT_BASE_URL="http://$SYNALOGUE_ADDR"

cargo build --locked -q
target/debug/synalogue >"$server_log" 2>&1 &
pid=$!
ready=0
for attempt in {1..100}; do
  if ! kill -0 "$pid" 2>/dev/null; then echo 'FAIL: server exited' >&2; exit 1; fi
  code=$(curl -s -o /dev/null -w '%{http_code}' "$TEST_LIMIT_BASE_URL/api/v1/me" || true)
  if [ "$code" = 401 ]; then ready=1; break; fi
  sleep .1
done
[ "$ready" = 1 ] || { echo 'FAIL: API did not become ready' >&2; exit 1; }

python3 tests/note-limits.py

kill "$pid"
wait "$pid" || true
pid=
echo 'PASS: note, draft, proposal, version and DB enforce 16 MiB'