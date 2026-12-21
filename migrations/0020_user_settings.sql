-- 0020_user_settings.sql
-- Server-synced per-user profile extensions, user preferences (replacing browser-only localStorage),
-- and active session metadata for both Web and Desktop clients.

-- 1. Profile bio and avatar accent color on app.user_profiles
ALTER TABLE app.user_profiles
  ADD COLUMN IF NOT EXISTS bio text NOT NULL DEFAULT '' CHECK (char_length(bio) <= 280),
  ADD COLUMN IF NOT EXISTS avatar_color text NOT NULL DEFAULT 'blue'
    CHECK (avatar_color IN ('blue', 'indigo', 'emerald', 'amber', 'rose', 'slate'));

GRANT UPDATE (display_name, bio, avatar_color) ON app.user_profiles TO synalogue_app;

-- 2. Session metadata on app.auth_sessions so users can inspect & remotely sign out devices
ALTER TABLE app.auth_sessions
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS client_label text NOT NULL DEFAULT 'Web'
    CHECK (char_length(client_label) BETWEEN 1 AND 80);

-- 3. Server-synced user preferences table (1 row per user, lazily created on first write)
CREATE TABLE app.user_preferences (
  user_id uuid PRIMARY KEY REFERENCES app.users(id) ON DELETE CASCADE,
  theme text NOT NULL DEFAULT 'light' CHECK (theme IN ('light', 'dark', 'system')),
  density text NOT NULL DEFAULT 'comfortable' CHECK (density IN ('compact', 'comfortable')),
  sidebar_collapsed boolean NOT NULL DEFAULT false,
  default_channels jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(default_channels) = 'object'),
  notify_mentions boolean NOT NULL DEFAULT true,
  notify_handoffs boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE app.user_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.user_preferences FORCE ROW LEVEL SECURITY;

CREATE POLICY owner_full_access ON app.user_preferences
  FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);

CREATE POLICY user_preferences_self ON app.user_preferences
  FOR ALL TO synalogue_app
  USING (app.server_authorized() AND user_id = app.current_user_id())
  WITH CHECK (app.server_authorized() AND user_id = app.current_user_id());

REVOKE ALL ON app.user_preferences FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON app.user_preferences TO synalogue_app;
