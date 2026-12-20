#!/usr/bin/env bash
# Only the disposable cluster from tests/web.sh. The test runner removes it on exit.
set -euo pipefail
db=${1:?test container ID required}
[[ $db =~ ^[0-9a-f]{64}$ ]]
[[ $(docker inspect -f '{{index .HostConfig.Tmpfs "/var/lib/postgresql"}}' "$db") == rw ]]
run(){ docker exec -i -u postgres "$db" "$@"; }
sql(){ run psql -XqAt -v ON_ERROR_STOP=1 -d "$@"; }
[[ $(sql postgres -c "SELECT count(*) FROM pg_roles WHERE rolname='synalogue_owner' AND NOT rolcanlogin") == 1 ]]
copy=postgres
replica=$(docker run -d --rm --network none --tmpfs /var/lib/postgresql:rw -e POSTGRES_PASSWORD="$(openssl rand -hex 24)" postgres:18.7-alpine)
trap 'docker stop -t 2 "$replica" >/dev/null' EXIT
for i in {1..60}; do
 if docker exec "$replica" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
 sleep .5
done
docker exec -u postgres "$replica" psql -Xq -v ON_ERROR_STOP=1 -c 'CREATE ROLE synalogue_owner NOLOGIN; CREATE ROLE synalogue_app LOGIN;'
run pg_dump -Fc postgres | docker exec -i -u postgres "$replica" pg_restore --exit-on-error --dbname="$copy"
manifest(){
 sql "$1" <<'SQL'
SELECT relname,relrowsecurity,relforcerowsecurity FROM pg_class
 WHERE relnamespace='app'::regnamespace AND relkind='r' ORDER BY relname;
SELECT tablename,policyname,roles,cmd,qual,with_check FROM pg_policies
 WHERE schemaname='app' ORDER BY tablename,policyname;
SELECT format('SELECT %L, count(*), sha256(convert_to(coalesce(string_agg(h,'' '' ORDER BY h),''''),''UTF8'')) FROM (SELECT encode(sha256(convert_to(to_jsonb(t)::text,''UTF8'')),''hex'') h FROM app.%I t) rows',tablename,tablename)
FROM pg_tables WHERE schemaname='app' ORDER BY tablename \gexec
SQL
}
src=$(manifest postgres)
db=$replica
dst=$(manifest "$copy")
[[ -n $src && $src == "$dst" ]]
[[ $(sql "$copy" -c 'SET ROLE synalogue_app; SELECT count(*) FROM app.vaults') == 0 ]]
files=$(sql "$copy" -c 'SELECT count(*) FROM app.team_files')
[[ $files -gt 0 ]]
echo 'PASS: restored app rows, binary contents, RLS flags, policies and default denial'
