#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

db=
cleanup() {
  [[ $db =~ ^[0-9a-f]{64}$ ]] || return 0
  local state
  state=$(docker inspect -f '{{index .HostConfig.Tmpfs "/var/lib/postgresql"}}/{{.HostConfig.NetworkMode}}' "$db" 2>/dev/null) || return 0
  [[ $state == rw/none ]] || return 0
  docker stop -t 3 "$db" >/dev/null
}
trap cleanup EXIT

db=$(docker run --rm -d --network none --tmpfs /var/lib/postgresql:rw -e POSTGRES_HOST_AUTH_METHOD=trust postgres:18.7-alpine)
[[ $db =~ ^[0-9a-f]{64}$ ]]
[[ $(docker inspect -f '{{index .HostConfig.Tmpfs "/var/lib/postgresql"}}' "$db") == rw ]]
[[ $(docker inspect -f '{{.HostConfig.NetworkMode}}' "$db") == none ]]

for attempt in {1..60}; do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 0.5
done
docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null

sql() { docker exec -i "$db" psql -XqAt -v ON_ERROR_STOP=1 -U postgres "$@"; }

sql <<'SQL'
CREATE ROLE synalogue_owner NOLOGIN;
GRANT CREATE ON DATABASE postgres TO synalogue_owner;
CREATE ROLE synalogue_app NOLOGIN NOBYPASSRLS;
SQL

for file in migrations/*.sql; do
  echo "$file"
  sql -1 -c 'SET ROLE synalogue_owner' -f - < "$file"
done

sql <<'SQL'
CREATE ROLE synalogue_maintenance LOGIN BYPASSRLS;
GRANT USAGE ON SCHEMA app TO synalogue_maintenance;
GRANT SELECT, UPDATE, DELETE ON app.notes TO synalogue_maintenance;
GRANT SELECT, DELETE ON app.team_files TO synalogue_maintenance;
GRANT SELECT ON app.user_storage_quotas TO synalogue_maintenance;
GRANT UPDATE (used_bytes) ON app.user_storage_quotas TO synalogue_maintenance;
GRANT SELECT, DELETE ON app.note_drafts, app.audit_logs, app.auth_sessions TO synalogue_maintenance;
GRANT SELECT, DELETE ON app.agent_auth_codes, app.agent_tokens, app.agent_inbox_events, app.agent_rate_events TO synalogue_maintenance;
SQL

sql <<'SQL'
INSERT INTO app.users(id,email,password_hash) VALUES
 ('11111111-1111-1111-1111-111111111111','alice@example.test','x'),
 ('22222222-2222-2222-2222-222222222222','bob@example.test','x');

INSERT INTO app.vaults(id,owner_user_id) VALUES
 ('cccccccc-cccc-cccc-cccc-ccccccccccc1','11111111-1111-1111-1111-111111111111'),
 ('cccccccc-cccc-cccc-cccc-ccccccccccc2','22222222-2222-2222-2222-222222222222');

INSERT INTO app.user_storage_quotas(user_id,quota_bytes,used_bytes,reserved_bytes) VALUES
 ('11111111-1111-1111-1111-111111111111',1000,42,9),
 ('22222222-2222-2222-2222-222222222222',1000,100,11);

INSERT INTO app.notes(id,vault_id,owner_id,title,body,trashed_at) VALUES
 ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1','cccccccc-cccc-cccc-cccc-ccccccccccc1','11111111-1111-1111-1111-111111111111','old alice','x',now()-interval '31 days'),
 ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2','cccccccc-cccc-cccc-cccc-ccccccccccc1','11111111-1111-1111-1111-111111111111','recent trash','x',now()-interval '29 days'),
 ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3','cccccccc-cccc-cccc-cccc-ccccccccccc1','11111111-1111-1111-1111-111111111111','active','x',NULL),
 ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1','cccccccc-cccc-cccc-cccc-ccccccccccc2','22222222-2222-2222-2222-222222222222','old bob','x',now()-interval '30 days'-interval '1 hour');

INSERT INTO app.team_files(id,server_id,channel_id,message_id,uploader_id,filename,content_type,size_bytes,sha256,data) VALUES
 ('dddddddd-dddd-dddd-dddd-ddddddddddd1','cccccccc-cccc-cccc-cccc-ccccccccccc1',NULL,'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1','11111111-1111-1111-1111-111111111111','old1.bin','application/octet-stream',10,repeat('a',64),convert_to(repeat('a',10),'UTF8')),
 ('dddddddd-dddd-dddd-dddd-ddddddddddd2','cccccccc-cccc-cccc-cccc-ccccccccccc1',NULL,'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1','11111111-1111-1111-1111-111111111111','old2.bin','application/octet-stream',20,repeat('b',64),convert_to(repeat('b',20),'UTF8')),
 ('dddddddd-dddd-dddd-dddd-ddddddddddd3','cccccccc-cccc-cccc-cccc-ccccccccccc1',NULL,'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2','11111111-1111-1111-1111-111111111111','recent.bin','application/octet-stream',7,repeat('c',64),convert_to(repeat('c',7),'UTF8')),
 ('dddddddd-dddd-dddd-dddd-ddddddddddd4','cccccccc-cccc-cccc-cccc-ccccccccccc1',NULL,'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3','11111111-1111-1111-1111-111111111111','active.bin','application/octet-stream',5,repeat('d',64),convert_to(repeat('d',5),'UTF8')),
 ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee1','cccccccc-cccc-cccc-cccc-ccccccccccc2',NULL,'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1','22222222-2222-2222-2222-222222222222','old.bin','application/octet-stream',100,repeat('e',64),convert_to(repeat('e',100),'UTF8'));

INSERT INTO app.note_drafts(user_id,target,body,expires_at,updated_at) VALUES
 ('11111111-1111-1111-1111-111111111111','expired-draft','old',now()-interval '1 hour',now()-interval '31 days'),
 ('11111111-1111-1111-1111-111111111111','live-draft','live',now()+interval '1 day',now()),
 ('11111111-1111-1111-1111-111111111111','conflict:note-a','conflict',NULL,now()-interval '90 days'),
 ('11111111-1111-1111-1111-111111111111','conflict:note-b','conflict-old-expiry',now()-interval '1 hour',now()-interval '31 days');

INSERT INTO app.audit_logs(id,actor_id,action,target_id,occurred_at) VALUES
 ('99999999-9999-9999-9999-999999999991','11111111-1111-1111-1111-111111111111','old.audit',NULL,now()-interval '1 year'-interval '1 day'),
 ('99999999-9999-9999-9999-999999999992','11111111-1111-1111-1111-111111111111','recent.audit',NULL,now()-interval '364 days'),
 ('99999999-9999-9999-9999-999999999993','11111111-1111-1111-1111-111111111111','edge.audit',NULL,now()-interval '1 year'+interval '1 minute');

INSERT INTO app.auth_sessions(id,user_id,token_hash,expires_at) VALUES
 ('88888888-8888-8888-8888-888888888881','11111111-1111-1111-1111-111111111111',sha256(convert_to('expired-token','UTF8')),now()-interval '1 minute'),
 ('88888888-8888-8888-8888-888888888882','11111111-1111-1111-1111-111111111111',sha256(convert_to('active-token','UTF8')),now()+interval '1 day');
SQL

run_retention() {
  docker exec -i "$db" psql -XqAt -v ON_ERROR_STOP=1 -U synalogue_maintenance -d postgres -f - < scripts/retention.sql
}

verify() {
  sql <<'SQL'
DO $$
DECLARE
  alice uuid := '11111111-1111-1111-1111-111111111111';
  bob uuid := '22222222-2222-2222-2222-222222222222';
BEGIN
  IF (SELECT count(*) FROM app.notes) <> 2
     OR EXISTS (SELECT FROM app.notes WHERE id IN ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1','bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1'))
     OR NOT EXISTS (SELECT FROM app.notes WHERE id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2')
     OR NOT EXISTS (SELECT FROM app.notes WHERE id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3') THEN
    RAISE EXCEPTION 'trash retention mismatch';
  END IF;

  IF (SELECT count(*) FROM app.team_files) <> 2
     OR EXISTS (SELECT FROM app.team_files WHERE id IN ('dddddddd-dddd-dddd-dddd-ddddddddddd1','dddddddd-dddd-dddd-dddd-ddddddddddd2','eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee1'))
     OR NOT EXISTS (SELECT FROM app.team_files WHERE id = 'dddddddd-dddd-dddd-dddd-ddddddddddd3')
     OR NOT EXISTS (SELECT FROM app.team_files WHERE id = 'dddddddd-dddd-dddd-dddd-ddddddddddd4') THEN
    RAISE EXCEPTION 'attachment retention mismatch';
  END IF;

  -- 12 attachment bytes + 2 projected note bytes (recent trash + active).
  IF (SELECT used_bytes FROM app.user_storage_quotas WHERE user_id = alice) <> 14
     OR (SELECT reserved_bytes FROM app.user_storage_quotas WHERE user_id = alice) <> 9
     OR (SELECT quota_bytes FROM app.user_storage_quotas WHERE user_id = alice) <> 1000
     OR (SELECT used_bytes FROM app.user_storage_quotas WHERE user_id = bob) <> 0
     OR (SELECT reserved_bytes FROM app.user_storage_quotas WHERE user_id = bob) <> 11
     OR (SELECT quota_bytes FROM app.user_storage_quotas WHERE user_id = bob) <> 1000 THEN
    RAISE EXCEPTION 'attachment quota mismatch';
  END IF;

  IF EXISTS (SELECT FROM app.note_drafts WHERE target = 'expired-draft')
     OR (SELECT count(*) FROM app.note_drafts) <> 3
     OR NOT EXISTS (SELECT FROM app.note_drafts WHERE target = 'live-draft')
     OR NOT EXISTS (SELECT FROM app.note_drafts WHERE target = 'conflict:note-a')
     OR NOT EXISTS (SELECT FROM app.note_drafts WHERE target = 'conflict:note-b') THEN
    RAISE EXCEPTION 'draft retention mismatch';
  END IF;

  IF (SELECT count(*) FROM app.audit_logs) <> 2
     OR EXISTS (SELECT FROM app.audit_logs WHERE action = 'old.audit')
     OR NOT EXISTS (SELECT FROM app.audit_logs WHERE action = 'recent.audit')
     OR NOT EXISTS (SELECT FROM app.audit_logs WHERE action = 'edge.audit') THEN
    RAISE EXCEPTION 'audit retention mismatch';
  END IF;

  IF (SELECT count(*) FROM app.auth_sessions) <> 1
     OR NOT EXISTS (SELECT FROM app.auth_sessions WHERE id = '88888888-8888-8888-8888-888888888882') THEN
    RAISE EXCEPTION 'session retention mismatch';
  END IF;
END $$;
SQL
}

run_retention
verify
run_retention
verify
echo 'PASS: retention trash/quota, drafts/conflict, audit, sessions, idempotent'
