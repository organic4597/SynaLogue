#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

secret=$(openssl rand -hex 24)
server_secret=$(openssl rand -hex 32)
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
server_log=$(mktemp "${TMPDIR:-/tmp}/note-projection-server.XXXXXX.log")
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
for file in migrations/00{01..24}_*.sql; do
  sql -1 -c 'SET ROLE synalogue_owner' -f - < "$file" >/dev/null
done

legacy_user=00000000-0000-7000-8000-0000000000c1
legacy_vault=00000000-0000-7000-8000-0000000000c2
legacy_note=00000000-0000-7000-8000-0000000000c3
legacy_trashed=00000000-0000-7000-8000-0000000000c4
sql -c "SET ROLE synalogue_owner;
INSERT INTO app.users(id,email,password_hash) VALUES ('$legacy_user','legacy-projection@example.test','legacy');
INSERT INTO app.user_storage_quotas(user_id,quota_bytes,used_bytes,reserved_bytes) VALUES ('$legacy_user',1000,100,0);
INSERT INTO app.vaults(id,owner_user_id) VALUES ('$legacy_vault','$legacy_user');
INSERT INTO app.notes(id,vault_id,owner_id,title,body,version) VALUES ('$legacy_note','$legacy_vault','$legacy_user','Legacy Note',repeat('가',300000),3);
INSERT INTO app.note_versions(note_id,note_owner_id,version,title,body,author_id) VALUES
 ('$legacy_note','$legacy_user',1,'Legacy Note',repeat('a',1000),'$legacy_user'),
 ('$legacy_note','$legacy_user',2,'Legacy Note',repeat('b',2000),'$legacy_user'),
 ('$legacy_note','$legacy_user',3,'Legacy Note',repeat('가',300000),'$legacy_user');
INSERT INTO app.notes(id,vault_id,owner_id,title,body,version,trashed_at) VALUES ('$legacy_trashed','$legacy_vault','$legacy_user','Trashed Legacy',repeat('r',5000),2,now());
INSERT INTO app.note_versions(note_id,note_owner_id,version,title,body,author_id) VALUES
 ('$legacy_trashed','$legacy_user',1,'Trashed Legacy',repeat('s',1000),'$legacy_user'),
 ('$legacy_trashed','$legacy_user',2,'Trashed Legacy',repeat('r',5000),'$legacy_user');
INSERT INTO app.vault_entries(vault_id,owner_id,parent_id,name,kind,content,version) VALUES
 ('$legacy_vault','$legacy_user',NULL,'existing.bin','file',convert_to(repeat('z',100),'UTF8'),1);" >/dev/null
projected=$(sql -c "SET ROLE synalogue_owner; SELECT octet_length(body) FROM app.notes WHERE id='$legacy_note';")
projected=$((projected + 1000 + 2000 + 5000 + 1000))
expected_used=$((200 + projected))
expected_quota=$expected_used

sql -1 -c 'SET ROLE synalogue_owner' -f - < migrations/0025_note_projection.sql >/dev/null

used=$(sql -c "SET ROLE synalogue_owner; SELECT used_bytes FROM app.user_storage_quotas WHERE user_id='$legacy_user';")
quota=$(sql -c "SET ROLE synalogue_owner; SELECT quota_bytes FROM app.user_storage_quotas WHERE user_id='$legacy_user';")
[ "$used" = "$expected_used" ] || { echo "FAIL: projected used $used != $expected_used" >&2; exit 1; }
[ "$quota" = "$expected_quota" ] || { echo "FAIL: projected quota $quota != $expected_quota" >&2; exit 1; }
audit=$(sql -c "SET ROLE synalogue_owner; SELECT previous_quota_bytes||'/'||new_quota_bytes||'/'||previous_used_bytes||'/'||new_used_bytes||'/'||projected_bytes FROM app.note_projection_quota_audit WHERE user_id='$legacy_user';")
[ "$audit" = "1000/$expected_quota/200/$expected_used/$projected" ] || { echo "FAIL: audit $audit" >&2; exit 1; }

# Finish migrating to current schema before booting the current server binary.
for file in migrations/*.sql; do
  num=$(basename "$file" | cut -d_ -f1); (( 10#$num <= 25 )) && continue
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
export TEST_LIMIT_BASE_URL="http://$SYNALOGUE_ADDR"
export TEST_DB_CONTAINER="$db"
export TEST_DB_SERVER_SECRET="$server_secret"
export LEGACY_NOTE_ID="$legacy_note"
export LEGACY_TRASHED_NOTE="$legacy_trashed"
export LEGACY_USER_ID="$legacy_user"
export LEGACY_VAULT_ID="$legacy_vault"
export LEGACY_PROJECTED_BYTES="$projected"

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

python3 tests/note-projection.py

kill "$pid"
wait "$pid" || true
pid=
echo 'PASS: notes project into stable read-only vault entries with audited quota'