-- State that existed before 0033, used by tests/authz.sh to check its effect on old rows.
-- Users: ...a1 deleted account with leftovers, ...a2 active account that must stay intact.
INSERT INTO app.users (id, email, password_hash, state, deleted_at) VALUES
  ('00000000-0000-7000-8000-0000000000a1', NULL, NULL, 'deleted', now()),
  ('00000000-0000-7000-8000-0000000000a2', 'legacy-active@example.test', 'x', 'active', NULL);
INSERT INTO app.user_profiles (user_id, username, display_name, bio, avatar_color) VALUES
  ('00000000-0000-7000-8000-0000000000a1', 'deleted_legacy', 'anon', 'old secret bio', 'rose'),
  ('00000000-0000-7000-8000-0000000000a2', 'legacy_active', 'Active', 'keep me', 'rose');
INSERT INTO app.user_avatars (user_id, mime_type, sha256, size_bytes, data)
SELECT id, 'image/png', repeat('a', 64), 4, '\x00010203'::bytea FROM app.users
 WHERE id IN ('00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000a2');
INSERT INTO app.user_preferences (user_id, theme)
SELECT id, 'dark' FROM app.users
 WHERE id IN ('00000000-0000-7000-8000-0000000000a1', '00000000-0000-7000-8000-0000000000a2');

-- Agent ...c1: an OAuth family consented to chat:read only (rotated once), and an enrollment family.
INSERT INTO app.team_server_owners (server_id, owner_id) VALUES
  ('00000000-0000-7000-8000-0000000000b1', '00000000-0000-7000-8000-0000000000a2');
INSERT INTO app.team_servers (id, name, owner_id) VALUES
  ('00000000-0000-7000-8000-0000000000b1', 'Legacy', '00000000-0000-7000-8000-0000000000a2');
INSERT INTO app.team_memberships (server_id, user_id, active) VALUES
  ('00000000-0000-7000-8000-0000000000b1', '00000000-0000-7000-8000-0000000000a2', true);
INSERT INTO app.agent_sessions (id, server_id, owner_user_id, name, slug) VALUES
  ('00000000-0000-7000-8000-0000000000c1', '00000000-0000-7000-8000-0000000000b1',
   '00000000-0000-7000-8000-0000000000a2', 'legacy', 'legacy');
INSERT INTO app.agent_auth_codes
  (kind, code_hash, agent_session_id, user_id, scopes, expires_at, consumed_at) VALUES
  ('oauth_pkce', sha256('legacy-code'), '00000000-0000-7000-8000-0000000000c1',
   '00000000-0000-7000-8000-0000000000a2', ARRAY['chat:read'], now(), '2026-01-01 00:00:00.000001+00');
INSERT INTO app.agent_tokens
  (agent_session_id, owner_user_id, family_id, access_hash, refresh_hash,
   access_expires_at, refresh_expires_at, created_at)
SELECT '00000000-0000-7000-8000-0000000000c1', '00000000-0000-7000-8000-0000000000a2',
       f::uuid, sha256(convert_to(k, 'UTF8')), sha256(convert_to(k || '-r', 'UTF8')),
       now() + interval '1 hour', now() + interval '30 days', at::timestamptz
  FROM (VALUES
    ('legacy-oauth-1', '00000000-0000-7000-8000-0000000000d1', '2026-01-01 00:00:00.000001+00'),
    ('legacy-oauth-2', '00000000-0000-7000-8000-0000000000d1', '2026-01-01 01:00:00+00'),
    ('legacy-enroll', '00000000-0000-7000-8000-0000000000d2', '2026-01-01 02:00:00+00')
  ) v(k, f, at);
