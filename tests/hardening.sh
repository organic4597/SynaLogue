#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

secret=$(openssl rand -hex 24)
server_secret=$(openssl rand -hex 32)
if (( ${#server_secret} < 64 )); then
  echo "FAIL: server_secret must be at least 64 characters" >&2
  exit 1
fi

db=$(docker run --rm -d -p 127.0.0.1::5432 --tmpfs /var/lib/postgresql:rw -e POSTGRES_PASSWORD="$secret" postgres:18.7-alpine)
cleanup() {
  docker stop -t 3 "$db" >/dev/null 2>&1 || true
}
trap cleanup EXIT

ready=0
for attempt in {1..60}; do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep .5
done
if (( ready == 0 )); then
  echo "FAIL: postgres container did not become ready" >&2
  exit 1
fi

sql_postgres() {
  docker exec -i "$db" psql -XqAt -v ON_ERROR_STOP=1 -U postgres "$@"
}

sql_app() {
  docker exec -i -e PGPASSWORD="$secret" "$db" psql -XqAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -U synalogue_app -d postgres "$@"
}

# 1. Create roles and apply all migrations as synalogue_owner.
sql_postgres -c "CREATE ROLE synalogue_app LOGIN PASSWORD '$secret'; CREATE ROLE synalogue_owner NOLOGIN; GRANT CREATE ON DATABASE postgres TO synalogue_owner;"

for file in migrations/*.sql; do
  sql_postgres -1 -c 'SET ROLE synalogue_owner' -f - < "$file" >/dev/null
done

# 2. Configure the server secret (>= 64 chars) as synalogue_owner.
sql_postgres -v server_secret="$server_secret" <<'SQL' >/dev/null
SET ROLE synalogue_owner;
SELECT app.set_server_secret(:'server_secret');
SQL

# 3. Seed victim & attacker rows as postgres across all security-sensitive tables.
sql_postgres <<'SQL'
INSERT INTO app.users (id, email, password_hash, state) VALUES
  ('00000000-0000-7000-8000-000000000001', 'victim@example.test', 'victim-hash', 'active'),
  ('00000000-0000-7000-8000-000000000002', 'attacker@example.test', 'attacker-hash', 'active');

INSERT INTO app.auth_sessions (id, user_id, token_hash, expires_at) VALUES
  ('00000000-0000-7000-8000-000000000011', '00000000-0000-7000-8000-000000000001', sha256(convert_to('victim-session-token', 'UTF8')), now() + interval '7 days'),
  ('00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-000000000002', sha256(convert_to('attacker-session-token', 'UTF8')), now() + interval '7 days');

INSERT INTO app.user_profiles (user_id, username, display_name, operator) VALUES
  ('00000000-0000-7000-8000-000000000001', 'victim_user', 'Victim User', true),
  ('00000000-0000-7000-8000-000000000002', 'attacker_user', 'Attacker User', false);

INSERT INTO app.user_storage_quotas (user_id, quota_bytes, used_bytes, reserved_bytes) VALUES
  ('00000000-0000-7000-8000-000000000001', 2000000000, 4096, 0),
  ('00000000-0000-7000-8000-000000000002', 2000000000, 1024, 0);

INSERT INTO app.vaults (id, owner_user_id, approval_required) VALUES
  ('00000000-0000-7000-8000-000000000021', '00000000-0000-7000-8000-000000000001', false),
  ('00000000-0000-7000-8000-000000000022', '00000000-0000-7000-8000-000000000002', false);

INSERT INTO app.notes (id, vault_id, owner_id, title, body) VALUES
  ('00000000-0000-7000-8000-000000000031', '00000000-0000-7000-8000-000000000021', '00000000-0000-7000-8000-000000000001', 'Victim Secret Note', 'classified victim content'),
  ('00000000-0000-7000-8000-000000000032', '00000000-0000-7000-8000-000000000022', '00000000-0000-7000-8000-000000000002', 'Attacker Note', 'attacker content');

INSERT INTO app.oauth_identities (user_id, provider, provider_subject, email, email_verified) VALUES
  ('00000000-0000-7000-8000-000000000001', 'google', 'google-sub-victim', 'victim@example.test', true),
  ('00000000-0000-7000-8000-000000000002', 'github', 'github-sub-attacker', 'attacker@example.test', true);

INSERT INTO app.oauth_states (state_hash, provider, pkce_verifier, invite_hash, desired_username, desired_display_name, expires_at) VALUES
  (sha256(convert_to('victim-oauth-state', 'UTF8')), 'google', repeat('v', 43), NULL, 'oauth_victim', 'OAuth Victim', now() + interval '10 minutes');

INSERT INTO app.signup_invites (code_hash, max_uses, expires_at, created_by) VALUES
  (sha256(convert_to('hardening-invite-code', 'UTF8')), 5, now() + interval '1 day', '00000000-0000-7000-8000-000000000001');

INSERT INTO app.social_friendships (user_low, user_high) VALUES
  ('00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002');

INSERT INTO app.user_presence (user_id, mode, last_seen_at) VALUES
  ('00000000-0000-7000-8000-000000000001', 'away', now());

INSERT INTO app.social_friend_requests (sender_id, recipient_id, status) VALUES
  ('00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'pending');

INSERT INTO app.social_conversations (id, kind, title, created_by, direct_user_low, direct_user_high, active_member_ids, ever_member_ids) VALUES
  ('00000000-0000-7000-8000-000000000041', 'direct', '', '00000000-0000-7000-8000-000000000001',
   '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002',
   ARRAY['00000000-0000-7000-8000-000000000001'::uuid, '00000000-0000-7000-8000-000000000002'::uuid],
   ARRAY['00000000-0000-7000-8000-000000000001'::uuid, '00000000-0000-7000-8000-000000000002'::uuid]);

INSERT INTO app.social_conversation_members (conversation_id, user_id, role, status) VALUES
  ('00000000-0000-7000-8000-000000000041', '00000000-0000-7000-8000-000000000001', 'owner', 'active'),
  ('00000000-0000-7000-8000-000000000041', '00000000-0000-7000-8000-000000000002', 'member', 'active');

INSERT INTO app.team_server_owners (server_id, owner_id) VALUES
  ('00000000-0000-7000-8000-000000000051', '00000000-0000-7000-8000-000000000001');

-- Triggers automatically initialize app.team_server_quotas, app.team_server_roster, and app.team_project_roster.
INSERT INTO app.team_servers (id, name, owner_id) VALUES
  ('00000000-0000-7000-8000-000000000051', 'Victim Team Server', '00000000-0000-7000-8000-000000000001');

INSERT INTO app.team_memberships (server_id, user_id, active) VALUES
  ('00000000-0000-7000-8000-000000000051', '00000000-0000-7000-8000-000000000001', true);

INSERT INTO app.team_projects (id, server_id, name, visibility, quota_bytes) VALUES
  ('00000000-0000-7000-8000-000000000061', '00000000-0000-7000-8000-000000000051', 'Hardening Project', 'restricted', 1048576);

INSERT INTO app.team_project_members (project_id, server_id, user_id) VALUES
  ('00000000-0000-7000-8000-000000000061', '00000000-0000-7000-8000-000000000051', '00000000-0000-7000-8000-000000000001');

INSERT INTO app.operator_stepup_sessions (session_id, user_id, verified_at, expires_at) VALUES
  ('00000000-0000-7000-8000-000000000011', '00000000-0000-7000-8000-000000000001', now(), now() + interval '15 minutes');

INSERT INTO app.operator_stepup_totp_uses (user_id, time_step, session_id) VALUES
  ('00000000-0000-7000-8000-000000000001', 1000, '00000000-0000-7000-8000-000000000011');

INSERT INTO app.operator_stepup_attempts (user_id, failed_count) VALUES
  ('00000000-0000-7000-8000-000000000001', 1);

-- Sanity-check that every target table is non-empty before running attack checks.
DO $seed_check$
DECLARE
  v_tbl text;
  v_cnt bigint;
  v_tables text[] := ARRAY[
    'app.server_config',
    'app.auth_sessions',
    'app.users',
    'app.user_profiles',
    'app.user_storage_quotas',
    'app.user_presence',
    'app.oauth_identities',
    'app.oauth_states',
    'app.signup_invites',
    'app.social_friendships',
    'app.social_friend_requests',
    'app.social_conversations',
    'app.social_conversation_members',
    'app.team_memberships',
    'app.team_server_roster',
    'app.team_project_members',
    'app.team_project_roster',
    'app.team_server_quotas',
    'app.operator_stepup_sessions',
    'app.operator_stepup_totp_uses',
    'app.operator_stepup_attempts',
    'app.vaults',
    'app.notes'
  ];
BEGIN
  FOREACH v_tbl IN ARRAY v_tables LOOP
    EXECUTE format('SELECT count(*) FROM %s', v_tbl) INTO v_cnt;
    IF v_cnt < 1 THEN
      RAISE EXCEPTION 'FAIL: expected seeded rows in %, found %', v_tbl, v_cnt;
    END IF;
  END LOOP;
END
$seed_check$;
SQL

# 4. Attack test as synalogue_app with spoofed victim app.user_id and app.session_id (NO app.server_secret).
sql_app <<'SQL'
DO $attack$
DECLARE
  v_victim constant uuid := '00000000-0000-7000-8000-000000000001';
  v_victim_session constant uuid := '00000000-0000-7000-8000-000000000011';
  v_tbl text;
  v_cnt bigint;
  v_uid uuid;
  v_rec record;
  v_tables text[] := ARRAY[
    'app.auth_sessions',
    'app.users',
    'app.user_profiles',
    'app.user_storage_quotas',
    'app.user_presence',
    'app.oauth_identities',
    'app.social_friendships',
    'app.social_friend_requests',
    'app.social_conversations',
    'app.social_conversation_members',
    'app.team_memberships',
    'app.team_server_roster',
    'app.team_project_members',
    'app.team_project_roster',
    'app.team_server_quotas',
    'app.operator_stepup_sessions',
    'app.operator_stepup_totp_uses',
    'app.operator_stepup_attempts',
    'app.vaults',
    'app.notes'
  ];
BEGIN
  IF current_user <> 'synalogue_app' THEN
    RAISE EXCEPTION 'FAIL: attack test must run as synalogue_app, got %', current_user;
  END IF;

  -- Spoof victim identity and session without knowing app.server_secret.
  PERFORM set_config('app.user_id', v_victim::text, false);
  PERFORM set_config('app.session_id', v_victim_session::text, false);

  IF current_setting('app.user_id', true) <> v_victim::text
     OR current_setting('app.session_id', true) <> v_victim_session::text THEN
    RAISE EXCEPTION 'FAIL: failed to configure spoofed session GUCs';
  END IF;

  -- Context functions must reject unauthenticated direct SQL.
  IF app.server_authorized() IS NOT FALSE THEN
    RAISE EXCEPTION 'FAIL: app.server_authorized() expected false without server secret';
  END IF;

  IF app.current_user_id() IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: app.current_user_id() expected NULL without server secret, got %', app.current_user_id();
  END IF;

  -- Direct SELECT and DELETE on all protected tables must be denied or return/affect 0 rows.
  FOREACH v_tbl IN ARRAY v_tables LOOP
    BEGIN
      EXECUTE format('SELECT count(*) FROM %s', v_tbl) INTO v_cnt;
      IF v_cnt <> 0 THEN
        RAISE EXCEPTION 'FAIL: direct SELECT on % returned % rows (expected 0)', v_tbl, v_cnt;
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;

    BEGIN
      EXECUTE format('DELETE FROM %s', v_tbl);
      GET DIAGNOSTICS v_cnt = ROW_COUNT;
      IF v_cnt <> 0 THEN
        RAISE EXCEPTION 'FAIL: direct DELETE on % affected % rows (expected 0)', v_tbl, v_cnt;
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;
  END LOOP;

  -- Direct INSERT on all protected tables must fail with insufficient_privilege (42501).
  FOR v_rec IN
    SELECT label, stmt FROM (VALUES
      ('app.auth_sessions',
        $sql$INSERT INTO app.auth_sessions (user_id, token_hash) VALUES ('00000000-0000-7000-8000-000000000001', sha256(convert_to('forged-session', 'UTF8')))$sql$),
      ('app.users',
        $sql$INSERT INTO app.users (email, password_hash) VALUES ('forged@example.test', 'forged-hash')$sql$),
      ('app.user_profiles',
        $sql$INSERT INTO app.user_profiles (user_id, username, display_name) VALUES ('00000000-0000-7000-8000-000000000001', 'forged_user', 'Forged User')$sql$),
      ('app.user_storage_quotas',
        $sql$INSERT INTO app.user_storage_quotas (user_id, quota_bytes, used_bytes, reserved_bytes) VALUES ('00000000-0000-7000-8000-000000000001', 2000000000, 0, 0)$sql$),
      ('app.user_presence',
        $sql$INSERT INTO app.user_presence (user_id, mode, last_seen_at) VALUES ('00000000-0000-7000-8000-000000000001', 'online', now())$sql$),
      ('app.oauth_identities',
        $sql$INSERT INTO app.oauth_identities (user_id, provider, provider_subject, email, email_verified) VALUES ('00000000-0000-7000-8000-000000000001', 'github', 'forged-github-sub', 'forged@example.test', true)$sql$),
      ('app.social_friendships',
        $sql$INSERT INTO app.social_friendships (user_low, user_high) VALUES ('00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002')$sql$),
      ('app.social_friend_requests',
        $sql$INSERT INTO app.social_friend_requests (sender_id, recipient_id, status) VALUES ('00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'pending')$sql$),
      ('app.social_conversations',
        $sql$INSERT INTO app.social_conversations (kind, title, created_by, active_member_ids, ever_member_ids) VALUES ('group', 'forged', '00000000-0000-7000-8000-000000000001', ARRAY['00000000-0000-7000-8000-000000000001'::uuid], ARRAY['00000000-0000-7000-8000-000000000001'::uuid])$sql$),
      ('app.social_conversation_members',
        $sql$INSERT INTO app.social_conversation_members (conversation_id, user_id, role, status) VALUES ('00000000-0000-7000-8000-000000000041', '00000000-0000-7000-8000-000000000001', 'member', 'active')$sql$),
      ('app.team_memberships',
        $sql$INSERT INTO app.team_memberships (server_id, user_id, active) VALUES ('00000000-0000-7000-8000-000000000051', '00000000-0000-7000-8000-000000000002', true)$sql$),
      ('app.team_server_roster',
        $sql$INSERT INTO app.team_server_roster (server_id, user_id, active) VALUES ('00000000-0000-7000-8000-000000000051', '00000000-0000-7000-8000-000000000002', true)$sql$),
      ('app.team_project_members',
        $sql$INSERT INTO app.team_project_members (project_id, server_id, user_id) VALUES ('00000000-0000-7000-8000-000000000061', '00000000-0000-7000-8000-000000000051', '00000000-0000-7000-8000-000000000002')$sql$),
      ('app.team_project_roster',
        $sql$INSERT INTO app.team_project_roster (project_id, server_id, user_id) VALUES ('00000000-0000-7000-8000-000000000061', '00000000-0000-7000-8000-000000000051', '00000000-0000-7000-8000-000000000002')$sql$),
      ('app.team_server_quotas',
        $sql$INSERT INTO app.team_server_quotas (server_id, quota_bytes, used_bytes) VALUES ('00000000-0000-7000-8000-000000000051', 10737418240, 0)$sql$),
      ('app.operator_stepup_sessions',
        $sql$INSERT INTO app.operator_stepup_sessions (session_id, user_id, verified_at, expires_at) VALUES ('00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-000000000001', now(), now() + interval '15 minutes')$sql$),
      ('app.operator_stepup_totp_uses',
        $sql$INSERT INTO app.operator_stepup_totp_uses (user_id, time_step, session_id) VALUES ('00000000-0000-7000-8000-000000000001', 2000, '00000000-0000-7000-8000-000000000011')$sql$),
      ('app.operator_stepup_attempts',
        $sql$INSERT INTO app.operator_stepup_attempts (user_id, failed_count) VALUES ('00000000-0000-7000-8000-000000000002', 0)$sql$),
      ('app.vaults',
        $sql$INSERT INTO app.vaults (owner_user_id) VALUES ('00000000-0000-7000-8000-000000000001')$sql$),
      ('app.notes',
        $sql$INSERT INTO app.notes (vault_id, owner_id, title, body) VALUES ('00000000-0000-7000-8000-000000000021', '00000000-0000-7000-8000-000000000001', 'Forged Note', 'forged')$sql$)
    ) AS t(label, stmt)
  LOOP
    BEGIN
      EXECUTE v_rec.stmt;
      RAISE EXCEPTION 'FAIL: direct INSERT on % succeeded unexpectedly', v_rec.label;
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;
  END LOOP;

  -- Direct UPDATE on all protected tables must be denied (42501) or affect 0 rows.
  FOR v_rec IN
    SELECT label, stmt FROM (VALUES
      ('app.auth_sessions',
        $sql$UPDATE app.auth_sessions SET expires_at = now() + interval '30 days'$sql$),
      ('app.users',
        $sql$UPDATE app.users SET state = 'suspended'$sql$),
      ('app.user_profiles',
        $sql$UPDATE app.user_profiles SET display_name = 'Hacked'$sql$),
      ('app.user_storage_quotas',
        $sql$UPDATE app.user_storage_quotas SET used_bytes = 0$sql$),
      ('app.user_presence',
        $sql$UPDATE app.user_presence SET mode = 'online'$sql$),
      ('app.oauth_identities',
        $sql$UPDATE app.oauth_identities SET email = 'hacked@example.test'$sql$),
      ('app.social_friendships',
        $sql$UPDATE app.social_friendships SET created_at = now()$sql$),
      ('app.social_friend_requests',
        $sql$UPDATE app.social_friend_requests SET status = 'accepted'$sql$),
      ('app.social_conversations',
        $sql$UPDATE app.social_conversations SET title = 'hacked'$sql$),
      ('app.social_conversation_members',
        $sql$UPDATE app.social_conversation_members SET role = 'owner'$sql$),
      ('app.team_memberships',
        $sql$UPDATE app.team_memberships SET active = false$sql$),
      ('app.team_server_roster',
        $sql$UPDATE app.team_server_roster SET active = false$sql$),
      ('app.team_project_members',
        $sql$UPDATE app.team_project_members SET added_at = now()$sql$),
      ('app.team_project_roster',
        $sql$UPDATE app.team_project_roster SET user_id = '00000000-0000-7000-8000-000000000002'$sql$),
      ('app.team_server_quotas',
        $sql$UPDATE app.team_server_quotas SET used_bytes = 0$sql$),
      ('app.operator_stepup_sessions',
        $sql$UPDATE app.operator_stepup_sessions SET revoked_at = now()$sql$),
      ('app.operator_stepup_totp_uses',
        $sql$UPDATE app.operator_stepup_totp_uses SET time_step = 2001$sql$),
      ('app.operator_stepup_attempts',
        $sql$UPDATE app.operator_stepup_attempts SET failed_count = 0$sql$),
      ('app.vaults',
        $sql$UPDATE app.vaults SET approval_required = true$sql$),
      ('app.notes',
        $sql$UPDATE app.notes SET body = 'hacked'$sql$)
    ) AS t(label, stmt)
  LOOP
    BEGIN
      EXECUTE v_rec.stmt;
      GET DIAGNOSTICS v_cnt = ROW_COUNT;
      IF v_cnt <> 0 THEN
        RAISE EXCEPTION 'FAIL: direct UPDATE on % affected % rows (expected 0)', v_rec.label, v_cnt;
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;
  END LOOP;

  -- app.oauth_lookup_identity() must return NULL without server secret.
  v_uid := app.oauth_lookup_identity('google', 'google-sub-victim');
  IF v_uid IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: app.oauth_lookup_identity() expected NULL without server secret, got %', v_uid;
  END IF;

  -- SECURITY DEFINER helpers and app.server_config must fail with insufficient_privilege (42501).
  FOR v_rec IN
    SELECT label, stmt FROM (VALUES
      ('app.delete_own_account()',
        $sql$SELECT app.delete_own_account()$sql$),
      ('app.claim_invite()',
        $sql$SELECT app.claim_invite(sha256(convert_to('hardening-invite-code', 'UTF8')), '00000000-0000-7000-8000-000000000002'::uuid)$sql$),
      ('app.oauth_create_state()',
        $sql$SELECT app.oauth_create_state(sha256(convert_to('forged-oauth-state', 'UTF8')), 'google', repeat('a', 43), NULL::bytea, 'forged_oauth', 'Forged OAuth', 600)$sql$),
      ('app.oauth_consume_state()',
        $sql$SELECT * FROM app.oauth_consume_state(sha256(convert_to('victim-oauth-state', 'UTF8')), 'google')$sql$),
      ('app.set_server_secret()',
        $sql$SELECT app.set_server_secret(repeat('x', 64))$sql$),
      ('SELECT app.server_config',
        $sql$SELECT count(*) FROM app.server_config$sql$),
      ('INSERT app.server_config',
        $sql$INSERT INTO app.server_config (id, secret_hash) VALUES (true, sha256(convert_to('forged', 'UTF8')))$sql$),
      ('UPDATE app.server_config',
        $sql$UPDATE app.server_config SET secret_hash = sha256(convert_to('forged', 'UTF8'))$sql$),
      ('DELETE app.server_config',
        $sql$DELETE FROM app.server_config$sql$)
    ) AS t(label, stmt)
  LOOP
    BEGIN
      EXECUTE v_rec.stmt;
      RAISE EXCEPTION 'FAIL: % succeeded unexpectedly without server secret', v_rec.label;
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;
  END LOOP;
END
$attack$;
SQL

# 4b. Friend-only presence reads, self writes, TTL, and non-friend isolation.
sql_app -v server_secret="$server_secret" <<'SQL'
BEGIN;
SELECT set_config('app.server_secret', :'server_secret', true);
SELECT set_config('app.user_id', '00000000-0000-7000-8000-000000000002', true);
DO $presence_check$
DECLARE
  v_count bigint;
BEGIN
  IF app.current_user_id() <> '00000000-0000-7000-8000-000000000002'::uuid THEN
    RAISE EXCEPTION 'FAIL: attacker context not active';
  END IF;

  SELECT count(*) INTO v_count
  FROM app.user_presence
  WHERE user_id = '00000000-0000-7000-8000-000000000001';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL: friend could not read presence (rows=%)', v_count;
  END IF;

  IF app.presence_status('auto', now() - interval '91 seconds') <> 'offline'
     OR app.presence_status('away', now()) <> 'away'
     OR app.presence_status('invisible', now()) <> 'offline' THEN
    RAISE EXCEPTION 'FAIL: presence_status TTL/mode computation is wrong';
  END IF;

  UPDATE app.user_presence SET mode = 'dnd'
  WHERE user_id = '00000000-0000-7000-8000-000000000001';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: attacker updated a friend presence row';
  END IF;

  DELETE FROM app.social_friendships
  WHERE user_low = '00000000-0000-7000-8000-000000000001'
    AND user_high = '00000000-0000-7000-8000-000000000002';

  SELECT count(*) INTO v_count
  FROM app.user_presence
  WHERE user_id = '00000000-0000-7000-8000-000000000001';
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: non-friend could read presence after unfriend';
  END IF;

  INSERT INTO app.user_presence (user_id, mode, last_seen_at)
  VALUES ('00000000-0000-7000-8000-000000000002', 'online', now());

  BEGIN
    INSERT INTO app.user_presence (user_id, mode, last_seen_at)
    VALUES ('00000000-0000-7000-8000-000000000001', 'online', now());
    RAISE EXCEPTION 'FAIL: non-friend inserted a foreign presence row';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END
$presence_check$;
ROLLBACK;
SQL

# 4c. A removed member cannot switch their own access back on with direct SQL.
sql_postgres -d postgres <<'SQL'
INSERT INTO app.team_invites (server_id, code_hash, created_by, used_by, used_at) VALUES
  ('00000000-0000-7000-8000-000000000051', 'hardening-removed-member', '00000000-0000-7000-8000-000000000001',
   '00000000-0000-7000-8000-000000000002', now());
INSERT INTO app.team_memberships (server_id, user_id, active) VALUES
  ('00000000-0000-7000-8000-000000000051', '00000000-0000-7000-8000-000000000002', false);
SQL
sql_app -v server_secret="$server_secret" <<'SQL'
BEGIN;
SELECT set_config('app.server_secret', :'server_secret', true);
SELECT set_config('app.user_id', '00000000-0000-7000-8000-000000000002', true);
DO $removed_member$
DECLARE
  v_stmt text;
  v_count bigint;
BEGIN
  IF app.current_user_id() <> '00000000-0000-7000-8000-000000000002'::uuid THEN
    RAISE EXCEPTION 'FAIL: removed-member context not active';
  END IF;
  FOREACH v_stmt IN ARRAY ARRAY[
    $s$UPDATE app.team_memberships SET active = true WHERE user_id = '00000000-0000-7000-8000-000000000002'$s$,
    $s$INSERT INTO app.team_memberships (server_id, user_id, active) VALUES ('00000000-0000-7000-8000-000000000051', '00000000-0000-7000-8000-000000000002', true) ON CONFLICT (server_id, user_id) DO UPDATE SET active = true$s$,
    $s$UPDATE app.team_server_roster SET active = true WHERE user_id = '00000000-0000-7000-8000-000000000002'$s$
  ] LOOP
    BEGIN
      EXECUTE v_stmt;
      GET DIAGNOSTICS v_count = ROW_COUNT;
      IF v_count <> 0 THEN
        RAISE EXCEPTION 'FAIL: removed member restored access with: %', v_stmt;
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;
  END LOOP;
  BEGIN
    PERFORM app.remove_server_member('00000000-0000-7000-8000-000000000051', '00000000-0000-7000-8000-000000000001');
    RAISE EXCEPTION 'FAIL: removed member called remove_server_member on the owner';
  EXCEPTION WHEN insufficient_privilege OR no_data_found THEN
    NULL;
  END;
END
$removed_member$;
ROLLBACK;
SQL
sql_postgres -d postgres <<'SQL'
DELETE FROM app.team_memberships WHERE user_id = '00000000-0000-7000-8000-000000000002'
  AND server_id = '00000000-0000-7000-8000-000000000051';
DELETE FROM app.team_invites WHERE code_hash = 'hardening-removed-member';
SQL

# 5. Negative control: wrong server secret must still fail authorization.
wrong_secret="${server_secret}x"
sql_app -v wrong_secret="$wrong_secret" <<'SQL'
BEGIN;
SELECT set_config('app.server_secret', :'wrong_secret', true);
SELECT set_config('app.user_id', '00000000-0000-7000-8000-000000000001', true);
DO $wrong_secret_check$
BEGIN
  IF app.server_authorized() IS NOT FALSE THEN
    RAISE EXCEPTION 'FAIL: app.server_authorized() expected false with wrong server secret';
  END IF;
  IF app.current_user_id() IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: app.current_user_id() expected NULL with wrong server secret, got %', app.current_user_id();
  END IF;
END
$wrong_secret_check$;
COMMIT;
SQL

# 6. Verify as postgres that no victim records were modified or deleted by the attack phase.
sql_postgres <<'SQL'
DO $integrity$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM app.users
    WHERE id = '00000000-0000-7000-8000-000000000001'
      AND state = 'active'
      AND email = 'victim@example.test'
  ) THEN
    RAISE EXCEPTION 'FAIL: victim user row was altered';
  END IF;
  IF (SELECT count(*) FROM app.signup_invite_redemptions) <> 0
     OR (SELECT used_count FROM app.signup_invites LIMIT 1) <> 0 THEN
    RAISE EXCEPTION 'FAIL: signup invite was redeemed during attack';
  END IF;
  IF (SELECT count(*) FROM app.oauth_states) <> 1 THEN
    RAISE EXCEPTION 'FAIL: oauth_states was altered during attack';
  END IF;
END
$integrity$;
SQL

# 7. Positive control: valid app.server_secret authorizes synalogue_app and resolves app.current_user_id().
sql_app -v server_secret="$server_secret" <<'SQL'
BEGIN;
SELECT set_config('app.server_secret', :'server_secret', true);
DO $positive$
DECLARE
  v_victim constant uuid := '00000000-0000-7000-8000-000000000001';
  v_uid uuid;
BEGIN
  IF current_user <> 'synalogue_app' THEN
    RAISE EXCEPTION 'FAIL: positive control must run as synalogue_app, got %', current_user;
  END IF;

  IF app.server_authorized() IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL: app.server_authorized() expected true with valid server secret';
  END IF;

  PERFORM set_config('app.user_id', v_victim::text, true);
  v_uid := app.current_user_id();
  IF v_uid IS DISTINCT FROM v_victim THEN
    RAISE EXCEPTION 'FAIL: app.current_user_id() expected %, got %', v_victim, v_uid;
  END IF;
END
$positive$;
COMMIT;
SQL

echo "PASS"
