#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
(cd web && npm run build)
secret=$(openssl rand -hex 24)
server_secret=$(openssl rand -hex 32)
db=$(docker run --rm -d -p 127.0.0.1::5432 --tmpfs /var/lib/postgresql:rw -e POSTGRES_PASSWORD="$secret" postgres:18.7-alpine)
cleanup(){
  if [[ -n ${pid:-} ]]; then kill "$pid" 2>/dev/null || true; fi
  if [[ -n ${secure_pid:-} ]]; then kill "$secure_pid" 2>/dev/null || true; fi
  rm -f "${tmp:-}" "${headers:-}"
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
SELECT sha256('dev-only'),1000,now()+interval '1 day',id FROM issuer;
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

# HTTP contract characterization: keep these assertions stable across the
# backend module refactor. They intentionally check shape, not exact copy.
base="http://$SYNALOGUE_ADDR"
tmp=$(mktemp)
headers=$(mktemp)
code=$(curl -sS -o "$tmp" -w '%{http_code}' "$base/api/v1/me")
[[ $code == 401 ]]
grep -q '"error"' "$tmp"
code=$(curl -sS -o "$tmp" -w '%{http_code}' "$base/api/v1/me?optional=1")
[[ $code == 200 ]]
grep -qx 'null' "$tmp"
code=$(curl -sS -o "$tmp" -w '%{http_code}' -H 'Content-Type: application/json' -d '{}' "$base/api/v1/login")
[[ $code == 403 ]]
grep -q '"error"' "$tmp"
code=$(curl -sS -o "$tmp" -w '%{http_code}' -H 'X-SynaLogue: 1' -H 'Content-Type: application/json' \
  -d '{"invite":"dev-only","username":"operator","email":"operator@example.test","password":"test-pass-long-password","display_name":"duplicate"}' \
  "$base/api/v1/signup")
[[ $code == 409 ]]
grep -q '"error"' "$tmp"
curl -sS -D "$headers" -o /dev/null "$base/api/v1/me"
grep -qi '^X-Content-Type-Options: nosniff' "$headers"
grep -qi '^X-Frame-Options: DENY' "$headers"
grep -qi '^Referrer-Policy: no-referrer' "$headers"
curl -sS -D "$headers" -o /dev/null "$base/"
grep -qi '^Content-Type: text/html' "$headers"
grep -qi '^Content-Security-Policy:' "$headers"
grep -qi 'script-src.*static.cloudflareinsights.com' "$headers"
curl -fsS -o /dev/null "$base/favicon.svg"
echo 'PASS: HTTP contract characterization'

(cd web && npm test -- --workers=1 "$@")

# Public HTTPS origin, Secure cookie, and browser security headers. This uses
# the same DB on a second loopback instance with production-like settings.
secure_port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
SYNALOGUE_ADDR="127.0.0.1:$secure_port" SYNALOGUE_COOKIE_SECURE=1 \
SYNALOGUE_PUBLIC_ORIGIN=https://synalogue.pyochang.online \
  target/debug/synalogue & secure_pid=$!
for attempt in {1..50}; do
  kill -0 "$secure_pid"
  if curl -sf http://127.0.0.1:$secure_port/ >/dev/null; then break; fi
  sleep .2
done
kill -0 "$secure_pid"
curl -fsS http://127.0.0.1:$secure_port/ >/dev/null

headers=$(mktemp)
curl -fsS -D "$headers" -o /dev/null http://127.0.0.1:$secure_port/
grep -qi '^X-Content-Type-Options: nosniff' "$headers"
grep -qi '^X-Frame-Options: DENY' "$headers"
grep -qi '^Referrer-Policy: no-referrer' "$headers"
grep -qi '^Content-Security-Policy: frame-ancestors '\''none'\''' "$headers"
grep -qi '^Strict-Transport-Security: max-age=31536000' "$headers"

ws_code(){
  curl -s -o /dev/null -w '%{http_code}' --max-time 2 \
    -H 'Host: synalogue.pyochang.online' \
    -H "Origin: $1" \
    -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
    -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
    http://127.0.0.1:$secure_port/api/v1/events
}
[[ $(ws_code https://synalogue.pyochang.online) == 401 ]]
[[ $(ws_code http://synalogue.pyochang.online) == 403 ]]

curl -fsS -o /dev/null -D "$headers" \
  -H 'X-SynaLogue: 1' -H 'Content-Type: application/json' \
  -d '{"email":"operator@example.test","password":"test-pass-long-password"}' \
  http://127.0.0.1:$secure_port/api/v1/login
grep -qi '^Set-Cookie:.*Secure' "$headers"
cookie=$(sed -n 's/^[Ss]et-[Cc]ookie: \(syna=[^;]*\).*/\1/p' "$headers" | tr -d '\r' | head -1)
[[ $cookie == syna=* ]]
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 1 \
  -H 'Host: synalogue.pyochang.online' \
  -H 'Origin: https://synalogue.pyochang.online' \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
  -H "Cookie: $cookie" \
  http://127.0.0.1:$secure_port/api/v1/events || true)
[[ $code == 101 ]]
rm -f "$headers"
kill "$secure_pid"
wait "$secure_pid" 2>/dev/null || true
secure_pid=
echo 'PASS: public HTTPS origin, Secure cookie, security headers, authenticated WebSocket'

if [[ ${SYNALOGUE_SKIP_RESTORE:-0} == 1 ]]; then
  echo 'SKIP: isolated restore for targeted Playwright run'
else
  bash tests/restore.sh "$db"
fi
