#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
db=$(docker run --rm -d --network none --tmpfs /var/lib/postgresql:rw -e POSTGRES_HOST_AUTH_METHOD=trust postgres:18.7-alpine)
trap 'docker stop -t 3 "$db" >/dev/null' EXIT
sql() { docker exec -i "$db" psql -XqAt -v ON_ERROR_STOP=1 -U postgres "$@"; }
for attempt in {1..60}; do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 0.5
done
sql <<'SQL'
CREATE ROLE synalogue_owner NOLOGIN;
GRANT CREATE ON DATABASE postgres TO synalogue_owner;
CREATE ROLE synalogue_app NOLOGIN NOBYPASSRLS;
SQL
sql -1 -c 'SET ROLE synalogue_owner' -f - < migrations/0001_invites.sql
sql <<'SQL'
INSERT INTO app.users DEFAULT VALUES;
INSERT INTO app.users DEFAULT VALUES;
INSERT INTO app.signup_invites(code_hash,max_uses,expires_at,revoked_at,created_by)
SELECT sha256(convert_to(code,'UTF8')),1,deadline,revoked,id
FROM (SELECT id FROM app.users LIMIT 1) issuer CROSS JOIN (VALUES
 ('last',now()+interval '1 day',NULL::timestamptz),
 ('expired',now()-interval '1 minute',NULL),
 ('revoked',now()+interval '1 day',now())) v(code,deadline,revoked);
BEGIN;
SELECT id AS applicant FROM app.users LIMIT 1 \gset
SET LOCAL ROLE synalogue_app;
SELECT app.claim_invite(sha256('last'), :'applicant') AS ok \gset
\if :ok
ROLLBACK;
\else
DO $$ BEGIN RAISE EXCEPTION 'valid invite rejected'; END $$;
\endif
DO $$ BEGIN
  IF EXISTS (SELECT FROM app.signup_invite_redemptions) OR
     EXISTS (SELECT FROM app.signup_invites WHERE used_count <> 0)
  THEN RAISE EXCEPTION 'rollback consumed an invitation'; END IF;
END $$;
SQL
claim() {
  sql -c "BEGIN; SET LOCAL ROLE synalogue_app; SELECT app.claim_invite(sha256('last'), '$1'); SELECT pg_sleep(0.2); COMMIT;"
}
mapfile -t users < <(sql -c 'SELECT id FROM app.users ORDER BY id')
claim "${users[0]}" & first=$!
claim "${users[1]}" & second=$!
wait "$first"
wait "$second"
sql <<'SQL'
DO $$
DECLARE uid uuid := (SELECT id FROM app.users LIMIT 1);
BEGIN
  IF (SELECT sum(used_count) FROM app.signup_invites) <> 1 OR
     (SELECT count(*) FROM app.signup_invite_redemptions) <> 1 THEN
    RAISE EXCEPTION 'expected one redemption';
  END IF;
  SET LOCAL ROLE synalogue_app;
  IF app.claim_invite(sha256('expired'),uid) IS NOT FALSE
     OR app.claim_invite(sha256('revoked'),uid) IS NOT FALSE
     OR app.claim_invite(sha256('unknown'),uid) IS NOT FALSE THEN
    RAISE EXCEPTION 'invalid invite accepted';
  END IF;
END $$;
SQL
echo 'PASS: rollback, one redemption, expired/revoked/unknown denied'
sql -1 -c 'SET ROLE synalogue_owner' -f - < migrations/0002_personal_vaults.sql
sql <<'SQL'
INSERT INTO app.vaults(owner_user_id) SELECT id FROM app.users;
SELECT id AS alice FROM app.users ORDER BY id LIMIT 1 \gset
SELECT id AS bob FROM app.users ORDER BY id DESC LIMIT 1 \gset
SET ROLE synalogue_app;
BEGIN;
DO $$ BEGIN
    IF EXISTS (SELECT FROM app.vaults) THEN RAISE EXCEPTION 'missing identity exposed vaults'; END IF;
END $$;
SET LOCAL app.user_id = :'alice';
DO $$ BEGIN
    IF (SELECT count(*) FROM app.vaults) <> 1 OR
       EXISTS (SELECT FROM app.vaults WHERE owner_user_id <> current_setting('app.user_id')::uuid)
    THEN RAISE EXCEPTION 'wrong vault visibility'; END IF;
END $$;
COMMIT;
DO $$ BEGIN
    IF EXISTS (SELECT FROM app.vaults) THEN RAISE EXCEPTION 'identity leaked across transactions'; END IF;
END $$;
RESET ROLE;
UPDATE app.users SET state='suspended' WHERE id=:'bob';
BEGIN;
SET LOCAL ROLE synalogue_app;
SET LOCAL app.user_id = :'bob';
DO $$ BEGIN
    IF EXISTS (SELECT FROM app.vaults) THEN RAISE EXCEPTION 'suspended account read a vault'; END IF;
END $$;
COMMIT;
SQL
echo 'PASS: owner-only vaults, missing identity, transaction reuse and suspension'
sql -f - < tests/multi_invite.sql
echo 'PASS: multi-use invite, duplicate claimant and capacity'
