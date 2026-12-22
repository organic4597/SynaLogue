#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
cargo build --locked -q
secret=$(openssl rand -hex 24)
server_secret=$(openssl rand -hex 32)
db=$(docker run --rm -d --name "synalogue-perf-$$" -p 127.0.0.1::5432 --tmpfs /var/lib/postgresql:rw -e POSTGRES_PASSWORD="$secret" postgres:18.7-alpine)
pid=
cleanup(){
  if [[ -n ${pid:-} ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  docker stop -t 3 "$db" >/dev/null 2>&1 || true
}
trap cleanup EXIT
for attempt in {1..60}; do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep .5
done
sql(){ docker exec -i "$db" psql -XqAt -v ON_ERROR_STOP=1 -U postgres "$@"; }
sql -c "CREATE ROLE synalogue_app LOGIN PASSWORD '$secret'; CREATE ROLE synalogue_owner NOLOGIN; GRANT CREATE ON DATABASE postgres TO synalogue_owner;"
for file in migrations/*.sql; do
  sql -1 -c 'SET ROLE synalogue_owner' -f - < "$file" >/dev/null
done
sql -c "SET ROLE synalogue_owner; SELECT app.set_server_secret('$server_secret')"

sql <<'SQL'
CREATE TABLE public.perf_ctx(k text PRIMARY KEY, v text);
INSERT INTO public.perf_ctx VALUES
 ('owner','00000000-0000-7000-8000-000000000001'),
 ('alice','00000000-0000-7000-8000-000000000002'),
 ('bob','00000000-0000-7000-8000-000000000003'),
 ('sid','00000000-0000-7000-8000-000000000021'),
 ('token', repeat('a',64));
SELECT v AS owner FROM public.perf_ctx WHERE k='owner' \gset
SELECT v AS alice FROM public.perf_ctx WHERE k='alice' \gset
SELECT v AS bob FROM public.perf_ctx WHERE k='bob' \gset
SELECT v AS sid FROM public.perf_ctx WHERE k='sid' \gset
SELECT v AS token FROM public.perf_ctx WHERE k='token' \gset
INSERT INTO app.users(id) VALUES (:'owner'::uuid), (:'alice'::uuid), (:'bob'::uuid);
INSERT INTO app.user_storage_quotas(user_id) VALUES (:'owner'::uuid), (:'alice'::uuid), (:'bob'::uuid);
INSERT INTO app.user_profiles(user_id, username, display_name) VALUES
 (:'owner'::uuid,'owner','Owner'), (:'alice'::uuid,'alice','Alice'), (:'bob'::uuid,'bob','Bob');
INSERT INTO app.vaults(id, owner_user_id) VALUES
 ('00000000-0000-7000-8000-000000000011', :'owner'::uuid),
 ('00000000-0000-7000-8000-000000000012', :'alice'::uuid);
INSERT INTO app.notes(vault_id, owner_id, title, body, updated_at)
SELECT '00000000-0000-7000-8000-000000000011'::uuid, :'owner'::uuid, 'note '||i,
       'note body '||i||' '||repeat('lorem ipsum dolor sit amet ', 24),
       timestamptz '2026-01-01 00:00:00+00' - (i||' minutes')::interval
FROM generate_series(1,300) i;
INSERT INTO app.notes(vault_id, owner_id, title, body, updated_at)
SELECT '00000000-0000-7000-8000-000000000012'::uuid, :'alice'::uuid, 'shared '||i,
       'shared body '||i||' '||repeat('consectetur adipiscing elit ', 24),
       timestamptz '2026-01-01 00:00:00+00' - (i||' minutes')::interval
FROM generate_series(1,50) i;
INSERT INTO app.note_shares(note_id, note_owner_id, grantee_user_id, can_edit)
SELECT id, owner_id, :'owner'::uuid, true FROM app.notes WHERE owner_id=:'alice'::uuid;
INSERT INTO app.team_server_owners(server_id, owner_id) VALUES (:'sid'::uuid, :'owner'::uuid);
INSERT INTO app.team_servers(id, name, owner_id, created_at)
VALUES (:'sid'::uuid, 'perf server', :'owner'::uuid, timestamptz '2026-01-01 00:00:00+00');
INSERT INTO app.team_memberships(server_id, user_id, active) VALUES
 (:'sid'::uuid, :'owner'::uuid, true), (:'sid'::uuid, :'alice'::uuid, true), (:'sid'::uuid, :'bob'::uuid, true);
INSERT INTO app.team_channels(id, server_id, name, created_at)
SELECT md5('perf-channel-'||lpad(i::text,2,'0'))::uuid, :'sid'::uuid, 'channel-'||lpad(i::text,2,'0'),
       timestamptz '2026-01-01 00:00:00+00' + (i||' seconds')::interval
FROM generate_series(1,20) i;
INSERT INTO app.team_channel_seqs(channel_id, last_seq)
SELECT id, 100 FROM app.team_channels WHERE server_id=:'sid'::uuid;
SELECT id::text AS cid FROM app.team_channels WHERE server_id=:'sid'::uuid ORDER BY name LIMIT 1 \gset
INSERT INTO public.perf_ctx VALUES ('cid', :'cid');
INSERT INTO app.auth_sessions(user_id, token_hash)
VALUES (:'owner'::uuid, sha256(convert_to(:'token', 'UTF8')));
INSERT INTO app.team_messages(id, server_id, channel_id, author_id, body, client_id, seq, created_at)
SELECT md5('perf-msg-'||c.rn||'-'||g)::uuid, :'sid'::uuid, c.id,
       CASE WHEN g % 10 = 0 THEN :'owner'::uuid WHEN g % 2 = 0 THEN :'alice'::uuid ELSE :'bob'::uuid END,
       CASE WHEN g % 20 = 1 THEN '@owner ping '||c.name||' message '||g
            ELSE 'message '||g||' in '||c.name||' '||repeat('x', 20) END,
       md5('perf-client-'||c.rn||'-'||g)::uuid, g,
       timestamptz '2026-01-01 00:00:00+00' - ((c.rn * 100 + g)||' seconds')::interval
FROM (SELECT id, name, row_number() OVER (ORDER BY name) rn FROM app.team_channels WHERE server_id=:'sid'::uuid) c
CROSS JOIN generate_series(1,100) g
WHERE NOT (g > 1 AND g % 10 = 1);
INSERT INTO app.team_messages(id, server_id, channel_id, author_id, body, client_id, seq, created_at, reply_to)
SELECT md5('perf-msg-'||c.rn||'-'||g)::uuid, :'sid'::uuid, c.id,
       CASE WHEN g % 2 = 0 THEN :'alice'::uuid ELSE :'bob'::uuid END,
       'reply message '||g||' in '||c.name||' '||repeat('y', 20),
       md5('perf-client-'||c.rn||'-'||g)::uuid, g,
       timestamptz '2026-01-01 00:00:00+00' - ((c.rn * 100 + g)||' seconds')::interval, p.id
FROM (SELECT id, name, row_number() OVER (ORDER BY name) rn FROM app.team_channels WHERE server_id=:'sid'::uuid) c
CROSS JOIN generate_series(11,100,10) g
JOIN app.team_messages p ON p.channel_id=c.id AND p.seq=g-1;
INSERT INTO app.team_tasks(server_id, channel_id, message_id, title, assignee_id, status, created_by, created_at)
SELECT :'sid'::uuid, c.id, m.id, 'task '||c.rn||'-'||g, :'owner'::uuid,
       CASE WHEN g = 1 THEN 'todo' WHEN g = 2 THEN 'doing' ELSE 'done' END,
       :'alice'::uuid, timestamptz '2026-01-01 00:00:00+00' - (g||' minutes')::interval
FROM (SELECT id, row_number() OVER (ORDER BY name) rn FROM app.team_channels WHERE server_id=:'sid'::uuid) c
JOIN LATERAL (SELECT id FROM app.team_messages WHERE channel_id=c.id AND seq=5) m ON true
CROSS JOIN generate_series(1,5) g;
INSERT INTO app.users(email) SELECT 'friend'||i||'@example.test' FROM generate_series(1,40) i;
INSERT INTO app.social_friend_requests(sender_id, recipient_id, status)
SELECT id, :'owner'::uuid, 'pending' FROM app.users WHERE email LIKE 'friend%@example.test';
INSERT INTO app.notification_channel_mutes(user_id, channel_id)
SELECT :'owner'::uuid, id FROM app.team_channels WHERE server_id=:'sid'::uuid ORDER BY name LIMIT 2;
INSERT INTO app.notification_item_states(user_id, kind, source_id, is_read)
SELECT :'owner'::uuid, 'mention', m.id, true
FROM app.team_messages m WHERE m.server_id=:'sid'::uuid AND m.body LIKE '@owner%'
ORDER BY m.channel_id, m.seq LIMIT 20;
ANALYZE;
SQL

echo "=== COUNTS ==="
sql -c "SELECT 'notes', count(*) FROM app.notes UNION ALL SELECT 'messages', count(*) FROM app.team_messages UNION ALL SELECT 'channels', count(*) FROM app.team_channels UNION ALL SELECT 'tasks', count(*) FROM app.team_tasks UNION ALL SELECT 'friend_requests', count(*) FROM app.social_friend_requests;"
echo "=== RELEVANT INDEXES ==="
sql -c "SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname='app' AND tablename IN ('notes','note_shares','team_servers','team_channels','team_messages','team_tasks','social_friend_requests','notification_item_states','notification_channel_mutes','user_profiles','auth_sessions') ORDER BY tablename, indexname;"

echo "=== EXPLAIN ANALYZE BUFFERS ==="
sql -v ON_ERROR_STOP=1 -v server_secret="$server_secret" <<'SQL'
SELECT v AS owner FROM public.perf_ctx WHERE k='owner' \gset
SELECT v AS sid FROM public.perf_ctx WHERE k='sid' \gset
SELECT v AS cid FROM public.perf_ctx WHERE k='cid' \gset
\pset pager off
-- 1. GET /api/v1/notes (no q)
\echo '--- /notes (no q)'
BEGIN;
SET LOCAL ROLE synalogue_app;
SELECT set_config('app.server_secret', :'server_secret', true) \g /dev/null
SELECT set_config('app.user_id', :'owner', true) \g /dev/null
EXPLAIN (ANALYZE, BUFFERS) SELECT coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'title', n.title, 'body', n.body, 'version', n.version, 'trashed', (n.trashed_at IS NOT NULL), 'owner', (n.owner_id = :'owner'::uuid), 'approval_required', n.approval_required, 'can_edit', (n.trashed_at IS NULL AND (n.owner_id = :'owner'::uuid OR EXISTS (SELECT 1 FROM app.note_shares s WHERE s.note_id = n.id AND s.grantee_user_id = :'owner'::uuid AND s.can_edit = true AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > now())))) ) ORDER BY n.updated_at DESC, n.id DESC), '[]'::jsonb) FROM app.notes n WHERE (NULL::text IS NULL OR n.title ILIKE NULL::text ESCAPE '\' OR n.body ILIKE NULL::text ESCAPE '\');
COMMIT;
-- 2. GET /api/v1/notes?q=note%2015
\echo '--- /notes?q=note 15'
BEGIN;
SET LOCAL ROLE synalogue_app;
SELECT set_config('app.server_secret', :'server_secret', true) \g /dev/null
SELECT set_config('app.user_id', :'owner', true) \g /dev/null
EXPLAIN (ANALYZE, BUFFERS) SELECT coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'title', n.title, 'body', n.body, 'version', n.version, 'trashed', (n.trashed_at IS NOT NULL), 'owner', (n.owner_id = :'owner'::uuid), 'approval_required', n.approval_required, 'can_edit', (n.trashed_at IS NULL AND (n.owner_id = :'owner'::uuid OR EXISTS (SELECT 1 FROM app.note_shares s WHERE s.note_id = n.id AND s.grantee_user_id = :'owner'::uuid AND s.can_edit = true AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > now())))) ) ORDER BY n.updated_at DESC, n.id DESC), '[]'::jsonb) FROM app.notes n WHERE (NULLIF('%note 15%','') IS NULL OR n.title ILIKE '%note 15%' ESCAPE '\' OR n.body ILIKE '%note 15%' ESCAPE '\');
COMMIT;
-- 3. GET /api/v1/servers
\echo '--- /servers'
BEGIN;
SET LOCAL ROLE synalogue_app;
SELECT set_config('app.server_secret', :'server_secret', true) \g /dev/null
SELECT set_config('app.user_id', :'owner', true) \g /dev/null
EXPLAIN (ANALYZE, BUFFERS) SELECT COALESCE(jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'owner_id', s.owner_id) ORDER BY s.created_at ASC, s.id ASC), '[]'::jsonb) FROM app.team_servers s;
COMMIT;
-- 4. GET /api/v1/servers/{sid}/channels/{cid}/messages
\echo '--- /messages (no q)'
BEGIN;
SET LOCAL ROLE synalogue_app;
SELECT set_config('app.server_secret', :'server_secret', true) \g /dev/null
SELECT set_config('app.user_id', :'owner', true) \g /dev/null
EXPLAIN (ANALYZE, BUFFERS) SELECT COALESCE(jsonb_agg(jsonb_build_object('id', m.id, 'author_id', m.author_id, 'body', m.body, 'reply_to', m.reply_to, 'created_at', m.created_at, 'seq', m.seq) ORDER BY m.seq ASC), '[]'::jsonb) FROM (SELECT id, author_id, body, reply_to, created_at, seq FROM app.team_messages WHERE server_id = :'sid'::uuid AND channel_id = :'cid'::uuid AND (NULL::text IS NULL OR body ILIKE NULL::text ESCAPE '\') ORDER BY seq DESC LIMIT 200) m;
COMMIT;
\echo '--- /messages?q=hello'
BEGIN;
SET LOCAL ROLE synalogue_app;
SELECT set_config('app.server_secret', :'server_secret', true) \g /dev/null
SELECT set_config('app.user_id', :'owner', true) \g /dev/null
EXPLAIN (ANALYZE, BUFFERS) SELECT COALESCE(jsonb_agg(jsonb_build_object('id', m.id, 'author_id', m.author_id, 'body', m.body, 'reply_to', m.reply_to, 'created_at', m.created_at, 'seq', m.seq) ORDER BY m.seq ASC), '[]'::jsonb) FROM (SELECT id, author_id, body, reply_to, created_at, seq FROM app.team_messages WHERE server_id = :'sid'::uuid AND channel_id = :'cid'::uuid AND ('hello'::text IS NULL OR body ILIKE 'hello'::text ESCAPE '\') ORDER BY seq DESC LIMIT 200) m;
COMMIT;
SQL

echo "=== NOTIFICATIONS EXPLAIN ==="
sql -v ON_ERROR_STOP=1 -v server_secret="$server_secret" <<'SQL'
SELECT v AS owner FROM public.perf_ctx WHERE k='owner' \gset
BEGIN;
SET LOCAL ROLE synalogue_app;
SELECT set_config('app.server_secret', :'server_secret', true) \g /dev/null
SELECT set_config('app.user_id', :'owner', true) \g /dev/null
EXPLAIN (ANALYZE, BUFFERS)
WITH me AS (
    SELECT up.user_id, up.username FROM app.user_profiles up WHERE up.user_id = app.current_user_id()
),
mention_items AS (
    SELECT 'mention'::text AS kind, m.id AS source_id, m.server_id, m.channel_id, c.name AS channel_name,
        m.author_id AS actor_id, NULL::text AS title, left(m.body, 200) AS body, NULL::text AS status,
        m.created_at::timestamptz AS occurred_at, ('#서버/' || m.server_id::text) AS link
    FROM app.team_messages m
    JOIN me ON true
    JOIN app.team_channels c ON c.id = m.channel_id AND c.server_id = m.server_id
    WHERE m.author_id <> me.user_id AND me.username <> ''
      AND m.body ~* ('(^|[^A-Za-z0-9_-])@' || me.username || '($|[^A-Za-z0-9_-])')
),
reply_items AS (
    SELECT 'reply'::text AS kind, m.id AS source_id, m.server_id, m.channel_id, c.name AS channel_name,
        m.author_id AS actor_id, left(parent.body, 80) AS title, left(m.body, 200) AS body, NULL::text AS status,
        m.created_at::timestamptz AS occurred_at, ('#서버/' || m.server_id::text) AS link
    FROM app.team_messages m
    JOIN app.team_messages parent ON parent.id = m.reply_to
    JOIN app.team_channels c ON c.id = m.channel_id AND c.server_id = m.server_id
    WHERE parent.author_id = app.current_user_id() AND m.author_id <> app.current_user_id()
),
task_items AS (
    SELECT 'task'::text AS kind, t.id AS source_id, t.server_id, t.channel_id, c.name AS channel_name,
        tm.author_id AS actor_id, t.title AS title, left(coalesce(tm.body, t.title), 200) AS body, t.status AS status,
        coalesce(tm.created_at::timestamptz, uuid_extract_timestamp(t.id), to_timestamp(0)) AS occurred_at,
        CASE WHEN t.server_id IS NOT NULL THEN '#서버/' || t.server_id::text ELSE '#대화' END AS link
    FROM app.team_tasks t
    LEFT JOIN app.team_channels c ON c.id = t.channel_id
    LEFT JOIN app.team_messages tm ON tm.id = t.message_id
    WHERE t.assignee_id = app.current_user_id() AND (t.channel_id IS NULL OR c.id IS NOT NULL)
),
friend_items AS (
    SELECT 'friend_request'::text AS kind, fr.id AS source_id, NULL::uuid AS server_id, NULL::uuid AS channel_id,
        NULL::text AS channel_name, fr.sender_id AS actor_id, NULL::text AS title, NULL::text AS body,
        fr.status AS status, coalesce(uuid_extract_timestamp(fr.id), to_timestamp(0)) AS occurred_at,
        '#대화'::text AS link
    FROM app.social_friend_requests fr
    WHERE fr.recipient_id = app.current_user_id() AND lower(fr.status) = 'pending'
),
unified AS (
    SELECT * FROM mention_items UNION ALL SELECT * FROM reply_items UNION ALL SELECT * FROM task_items UNION ALL SELECT * FROM friend_items
),
enriched AS (
    SELECT u.kind, u.source_id, u.server_id, u.channel_id, u.channel_name, u.actor_id,
        ap.username AS actor_username, ap.display_name AS actor_display_name, u.title, u.body, u.status, u.occurred_at, u.link,
        coalesce(st.is_read, false) AS is_read, (cm.channel_id IS NOT NULL) AS muted
    FROM unified u
    LEFT JOIN app.user_profiles ap ON ap.user_id = u.actor_id
    LEFT JOIN app.notification_item_states st ON st.user_id = app.current_user_id() AND st.kind = u.kind AND st.source_id = u.source_id
    LEFT JOIN app.notification_channel_mutes cm ON cm.user_id = app.current_user_id() AND cm.channel_id = u.channel_id
),
summary AS (
    SELECT count(*) FILTER (WHERE NOT is_read AND NOT muted)::bigint AS unread_count,
        count(*) FILTER (WHERE NOT is_read AND muted)::bigint AS muted_unread_count,
        count(*) FILTER (WHERE NOT is_read AND NOT muted AND kind = 'mention')::bigint AS mention_unread,
        count(*) FILTER (WHERE NOT is_read AND NOT muted AND kind = 'reply')::bigint AS reply_unread,
        count(*) FILTER (WHERE NOT is_read AND NOT muted AND kind = 'task')::bigint AS task_unread,
        count(*) FILTER (WHERE NOT is_read AND NOT muted AND kind = 'friend_request')::bigint AS friend_unread
    FROM enriched
),
filtered AS (
    SELECT * FROM enriched
    WHERE (NULL::text IS NULL OR kind = NULL::text) AND (NOT false::boolean OR NOT is_read) AND (false::boolean OR NOT muted)
    ORDER BY occurred_at DESC, source_id DESC, kind ASC LIMIT 50::bigint
),
mutes AS (
    SELECT cm.channel_id, c.name AS channel_name, c.server_id, cm.muted_at
    FROM app.notification_channel_mutes cm JOIN app.team_channels c ON c.id = cm.channel_id
    WHERE cm.user_id = app.current_user_id() ORDER BY cm.muted_at DESC
)
SELECT jsonb_build_object(
    'items', coalesce((SELECT jsonb_agg(jsonb_build_object('id', f.kind || ':' || f.source_id::text, 'kind', f.kind, 'source_id', f.source_id, 'server_id', f.server_id, 'channel_id', f.channel_id, 'channel_name', f.channel_name, 'actor_id', f.actor_id, 'actor_username', f.actor_username, 'actor_display_name', f.actor_display_name, 'title', f.title, 'body', f.body, 'status', f.status, 'link', f.link, 'is_read', f.is_read, 'muted', f.muted, 'occurred_at', to_jsonb(f.occurred_at)) ORDER BY f.occurred_at DESC, f.source_id DESC, f.kind ASC) FROM filtered f), '[]'::jsonb),
    'unread_count', s.unread_count, 'muted_unread_count', s.muted_unread_count,
    'counts', jsonb_build_object('all', s.unread_count, 'mention', s.mention_unread, 'reply', s.reply_unread, 'task', s.task_unread, 'friend_request', s.friend_unread),
    'muted_channels', coalesce((SELECT jsonb_agg(jsonb_build_object('channel_id', m.channel_id, 'channel_name', m.channel_name, 'server_id', m.server_id, 'muted_at', to_jsonb(m.muted_at)) ORDER BY m.muted_at DESC) FROM mutes m), '[]'::jsonb),
    'synced_at', to_jsonb(now())
) FROM summary s;
COMMIT;
SQL

echo "=== HTTP TIMINGS ==="
port=$(docker port "$db" 5432/tcp)
export DATABASE_URL="postgres://synalogue_app:$secret@$port/postgres"
export SYNALOGUE_DB_SERVER_SECRET="$server_secret"
export SYNALOGUE_COOKIE_SECURE=0
app_port=$(python3 - <<'PORTPY'
import socket
s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()
PORTPY
)
export SYNALOGUE_ADDR="127.0.0.1:$app_port"
export OAUTH_ORIGIN="http://$SYNALOGUE_ADDR"
export GOOGLE_CLIENT_ID=local-test GOOGLE_CLIENT_SECRET=local-secret
export GITHUB_CLIENT_ID=local-test GITHUB_CLIENT_SECRET=local-secret
target/debug/synalogue >/tmp/synalogue-perf-server.log 2>&1 & pid=$!
for attempt in {1..50}; do
  kill -0 "$pid"
  if curl -sf "http://$SYNALOGUE_ADDR/" >/dev/null; then break; fi
  sleep .2
done
kill -0 "$pid"
token=$(sql -c "SELECT v FROM public.perf_ctx WHERE k='token'")
sid=$(sql -c "SELECT v FROM public.perf_ctx WHERE k='sid'")
cid=$(sql -c "SELECT v FROM public.perf_ctx WHERE k='cid'")
base="http://$SYNALOGUE_ADDR/api/v1"
measure(){
  local label="$1" url="$2"
  for run in 1 2 3 4 5; do
    printf '%s run=%s ' "$label" "$run"
    curl -s -o /dev/null -w 'code=%{http_code} time=%{time_total}s bytes=%{size_download}\n' -H "Cookie: syna=$token" "$url"
  done
}
measure "/notes" "$base/notes"
measure "/notes?q=note%2015" "$base/notes?q=note%2015"
measure "/servers" "$base/servers"
measure "/messages" "$base/servers/$sid/channels/$cid/messages"
measure "/messages?q=message" "$base/servers/$sid/channels/$cid/messages?q=message"
measure "/notifications" "$base/notifications"
measure "/notifications/summary" "$base/notifications/summary"
echo "=== ASSERTIONS ==="
[[ $(sql -c "SELECT count(*) FROM app.notes") == 350 ]]
[[ $(sql -c "SELECT count(*) FROM app.team_messages") == 2000 ]]
[[ $(sql -c "SELECT count(*) FROM app.team_channels") == 20 ]]
[[ $(sql -c "SELECT count(*) FROM app.team_tasks") == 100 ]]
[[ $(sql -c "SELECT count(*) FROM app.social_friend_requests") == 40 ]]
curl -fsS -H "Cookie: syna=$token" "$base/notes" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert len(d)==350, len(d); print("PASS /notes items=350")'
curl -fsS -H "Cookie: syna=$token" "$base/notes?q=note%2015" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert len(d)==11, len(d); print("PASS /notes?q=note 15 items=11")'
curl -fsS -H "Cookie: syna=$token" "$base/servers" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert len(d)==1, len(d); print("PASS /servers items=1")'
curl -fsS -H "Cookie: syna=$token" "$base/servers/$sid/channels/$cid/messages" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert len(d)==100, len(d); print("PASS /messages items=100")'
curl -fsS -H "Cookie: syna=$token" "$base/servers/$sid/channels/$cid/messages?q=message" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert len(d)==100, len(d); print("PASS /messages?q=message items=100")'
curl -fsS -H "Cookie: syna=$token" "$base/notifications" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert len(d["items"])==50, len(d["items"]); assert len(d["muted_channels"])==2; print("PASS /notifications items=50 muted_channels=2 unread="+str(d["unread_count"]))'
curl -fsS -H "Cookie: syna=$token" "$base/notifications/summary" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["unread_count"]>0; print("PASS /notifications/summary unread="+str(d["unread_count"]))'

kill "$pid" 2>/dev/null || true
wait "$pid" 2>/dev/null || true
pid=
