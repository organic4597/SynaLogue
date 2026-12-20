#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
(cd web && npm run build)
secret=$(openssl rand -hex 24)
server_secret=$(openssl rand -hex 32)
db=$(docker run --rm -d -p 127.0.0.1::5432 --tmpfs /var/lib/postgresql:rw -e POSTGRES_PASSWORD="$secret" postgres:18.7-alpine)
cleanup(){
  if [[ -n ${pid:-} ]]; then kill "$pid" 2>/dev/null || true; fi
  docker stop -t 3 "$db" >/dev/null
}
trap cleanup EXIT
for attempt in {1..60}; do
 if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
 sleep .5
done
sql(){ docker exec -i "$db" psql -XqAt -v ON_ERROR_STOP=1 -U postgres "$@"; }
sql -c "CREATE ROLE synalogue_app LOGIN PASSWORD '$secret'; CREATE ROLE synalogue_owner NOLOGIN; GRANT CREATE ON DATABASE postgres TO synalogue_owner;"
for file in migrations/*.sql; do
 echo "$file"
 sql -1 -c 'SET ROLE synalogue_owner' -f - < "$file"
done
sql -c "SET ROLE synalogue_owner; SELECT app.set_server_secret('$server_secret')"
sql <<'SQL'
WITH issuer AS (INSERT INTO app.users DEFAULT VALUES RETURNING id)
INSERT INTO app.signup_invites(code_hash,max_uses,expires_at,created_by)
SELECT sha256('dev-only'),100,now()+interval '1 day',id FROM issuer;
SQL
port=$(docker port "$db" 5432/tcp)
export DATABASE_URL="postgres://synalogue_app:$secret@$port/postgres"
export SYNALOGUE_DB_SERVER_SECRET="$server_secret"
export SYNALOGUE_COOKIE_SECURE=0
export SYNALOGUE_ADDR=127.0.0.1:39743
export OAUTH_ORIGIN="http://$SYNALOGUE_ADDR"
export GOOGLE_CLIENT_ID=local-test GOOGLE_CLIENT_SECRET=local-secret
export GITHUB_CLIENT_ID=local-test GITHUB_CLIENT_SECRET=local-secret
cargo build --locked -q
start(){
target/debug/synalogue & pid=$!
for attempt in {1..50}; do
 kill -0 "$pid"
 if curl -sf "http://$SYNALOGUE_ADDR/" >/dev/null; then break; fi
 sleep .2
done
kill -0 "$pid"
curl -fsS "http://$SYNALOGUE_ADDR/" >/dev/null
}
start
for user in operator operator2; do
curl -fsS -o /dev/null -H 'X-SynaLogue: 1' -H 'Content-Type: application/json' -d '{"invite":"dev-only","username":"'"$user"'","email":"'"$user"'@example.test","password":"test-pass-long-password","display_name":"운영자"}' "http://$SYNALOGUE_ADDR/api/v1/signup"
  ident=$(sql -c "UPDATE app.user_profiles SET operator=true WHERE username='$user' RETURNING replace(user_id::text,'-','')")
  [[ $ident =~ ^[0-9a-f]{32}$ ]]
  export "SYNALOGUE_TOTP_$ident=MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U"
done
kill "$pid"
wait "$pid" || true
start
(cd web && npm test -- --workers=1 "$@")
bash tests/restore.sh "$db"
