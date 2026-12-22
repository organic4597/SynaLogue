-- Migration 0022:
-- 1) Safe manual permanent deletion for archived projects (RLS + self-FK ON DELETE SET NULL)
-- 2) Hardened user profile avatars table (app.user_avatars) with RLS
-- 3) Expanded server-synced user preferences (editor, typography, start page, notifications, timeline)

DO $$
DECLARE
  v_conname text;
BEGIN
  SELECT c.conname
    INTO v_conname
    FROM pg_constraint c
    JOIN pg_class rel ON rel.oid = c.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
   WHERE nsp.nspname = 'app'
     AND rel.relname = 'team_messages'
     AND c.contype = 'f'
     AND c.confrelid = rel.oid
   LIMIT 1;

  IF v_conname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE app.team_messages DROP CONSTRAINT %I', v_conname);
  END IF;

  ALTER TABLE app.team_messages
    ADD CONSTRAINT team_messages_reply_to_fkey
    FOREIGN KEY (reply_to, channel_id)
    REFERENCES app.team_messages (id, channel_id)
    ON DELETE SET NULL (reply_to);
END
$$;

DROP POLICY IF EXISTS team_projects_del ON app.team_projects;
CREATE POLICY team_projects_del ON app.team_projects
  FOR DELETE TO synalogue_app
  USING (
    archived = true
    AND EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_projects.server_id
         AND o.owner_id = app.current_user_id()
    )
  );

GRANT DELETE ON app.team_projects TO synalogue_app;

-- 2. User profile avatars (sanitized PNG/JPEG/WebP, max 2 MB, zero filesystem traversal risk)
CREATE TABLE IF NOT EXISTS app.user_avatars (
  user_id uuid PRIMARY KEY REFERENCES app.users(id) ON DELETE CASCADE,
  mime_type text NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp')),
  sha256 text NOT NULL CHECK (char_length(sha256) = 64),
  size_bytes integer NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 2097152),
  data bytea NOT NULL CHECK (octet_length(data) > 0 AND octet_length(data) <= 2097152),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE app.user_avatars ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.user_avatars FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS owner_full_access ON app.user_avatars;
CREATE POLICY owner_full_access ON app.user_avatars
  FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS user_avatars_select ON app.user_avatars;
CREATE POLICY user_avatars_select ON app.user_avatars
  FOR SELECT TO synalogue_app
  USING (app.server_authorized() AND app.current_user_id() IS NOT NULL);

DROP POLICY IF EXISTS user_avatars_write ON app.user_avatars;
CREATE POLICY user_avatars_write ON app.user_avatars
  FOR ALL TO synalogue_app
  USING (app.server_authorized() AND user_id = app.current_user_id())
  WITH CHECK (app.server_authorized() AND user_id = app.current_user_id());

REVOKE ALL ON app.user_avatars FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.user_avatars TO synalogue_app;

-- 3. Expanded per-user preferences
ALTER TABLE app.user_preferences
  ADD COLUMN IF NOT EXISTS start_page text NOT NULL DEFAULT '홈'
    CHECK (start_page IN ('홈', '문서', '정리', '서버', '대화', '알림함')),
  ADD COLUMN IF NOT EXISTS font_scale text NOT NULL DEFAULT 'normal'
    CHECK (font_scale IN ('small', 'normal', 'large')),
  ADD COLUMN IF NOT EXISTS editor_mode text NOT NULL DEFAULT 'live'
    CHECK (editor_mode IN ('live', 'source', 'split')),
  ADD COLUMN IF NOT EXISTS editor_font text NOT NULL DEFAULT 'sans'
    CHECK (editor_font IN ('sans', 'serif', 'mono')),
  ADD COLUMN IF NOT EXISTS editor_line_width text NOT NULL DEFAULT 'normal'
    CHECK (editor_line_width IN ('narrow', 'normal', 'wide')),
  ADD COLUMN IF NOT EXISTS editor_tab_size smallint NOT NULL DEFAULT 2
    CHECK (editor_tab_size IN (2, 4)),
  ADD COLUMN IF NOT EXISTS editor_auto_save_sec smallint NOT NULL DEFAULT 5
    CHECK (editor_auto_save_sec IN (3, 5, 10, 30)),
  ADD COLUMN IF NOT EXISTS notify_replies boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS notify_sound boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS dnd_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS timeline_default_weeks smallint NOT NULL DEFAULT 6
    CHECK (timeline_default_weeks IN (2, 6)),
  ADD COLUMN IF NOT EXISTS default_daily_hours numeric(4,1) NOT NULL DEFAULT 8.0
    CHECK (default_daily_hours >= 0.5 AND default_daily_hours <= 24.0);

-- 4. Allow active-only slug uniqueness & owner/server-owner deletion of revoked agent sessions
ALTER TABLE app.agent_sessions
  DROP CONSTRAINT IF EXISTS agent_sessions_server_id_slug_key;

CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_sessions_server_slug_active
  ON app.agent_sessions (server_id, slug)
  WHERE revoked_at IS NULL;

DROP POLICY IF EXISTS agent_sessions_delete ON app.agent_sessions;
CREATE POLICY agent_sessions_delete ON app.agent_sessions
  FOR DELETE TO synalogue_app
  USING (
    app.server_authorized()
    AND revoked_at IS NOT NULL
    AND (
      owner_user_id = app.current_user_id()
      OR EXISTS (
        SELECT 1 FROM app.team_server_owners o
         WHERE o.server_id = agent_sessions.server_id
           AND o.owner_id = app.current_user_id()
      )
    )
  );

GRANT DELETE ON app.agent_sessions TO synalogue_app;
