-- 0021_project_planning.sql
-- Adds Loadstar-grade Project Planning, Timeline Gantt, Task Planning,
-- Member Resource/Workload Capacity, and Project Activity Logs to Team Servers.
-- 100% additive and backwards-compatible with existing team APIs & RLS policies.

-- 1. Extend app.team_projects with color, client badge, lead, and schedule dates
ALTER TABLE app.team_projects
  ADD COLUMN IF NOT EXISTS color text NOT NULL DEFAULT '#E86A4A'
    CHECK (color ~ '^#[0-9A-Fa-f]{6}$'),
  ADD COLUMN IF NOT EXISTS client text NOT NULL DEFAULT ''
    CHECK (char_length(client) <= 80),
  ADD COLUMN IF NOT EXISTS lead_id uuid REFERENCES app.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS start_date date,
  ADD COLUMN IF NOT EXISTS target_ship_date date;

-- 2. Extend app.team_tasks to support standalone project/server planning tasks
--    plus start_date, priority, weekly_hours, checklist jsonb, comment_count, completed_at
ALTER TABLE app.team_tasks
  ALTER COLUMN channel_id DROP NOT NULL,
  ALTER COLUMN message_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS project_id uuid,
  ADD COLUMN IF NOT EXISTS start_date date,
  ADD COLUMN IF NOT EXISTS priority text NOT NULL DEFAULT 'medium'
    CHECK (priority IN ('high', 'medium', 'low')),
  ADD COLUMN IF NOT EXISTS weekly_hours numeric(5,1) NOT NULL DEFAULT 8.0
    CHECK (weekly_hours >= 0 AND weekly_hours <= 168),
  ADD COLUMN IF NOT EXISTS checklist jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(checklist) = 'array'),
  ADD COLUMN IF NOT EXISTS comment_count integer NOT NULL DEFAULT 0
    CHECK (comment_count >= 0),
  ADD COLUMN IF NOT EXISTS completed_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'team_tasks_project_fk'
  ) THEN
    ALTER TABLE app.team_tasks
      ADD CONSTRAINT team_tasks_project_fk
      FOREIGN KEY (project_id, server_id)
      REFERENCES app.team_projects(id, server_id)
      ON DELETE CASCADE;
  END IF;
END $$;

-- Backfill project_id for existing channel-bound tasks
UPDATE app.team_tasks t
   SET project_id = c.project_id
  FROM app.team_channels c
 WHERE t.channel_id = c.id
   AND t.server_id = c.server_id
   AND t.project_id IS NULL
   AND c.project_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_team_tasks_server_project
  ON app.team_tasks (server_id, project_id, created_at);

-- Update team_tasks RLS policies to cover both channel-linked and standalone project/server tasks
DROP POLICY IF EXISTS team_tasks_sel ON app.team_tasks;
CREATE POLICY team_tasks_sel ON app.team_tasks
  FOR SELECT USING (
    (
      channel_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM app.team_channels c
         WHERE c.id = team_tasks.channel_id
           AND c.server_id = team_tasks.server_id
      )
    )
    OR (
      channel_id IS NULL
      AND EXISTS (
        SELECT 1 FROM app.team_servers s
         WHERE s.id = team_tasks.server_id
      )
      AND (
        project_id IS NULL
        OR EXISTS (
          SELECT 1 FROM app.team_projects p
           WHERE p.id = team_tasks.project_id
             AND p.server_id = team_tasks.server_id
        )
      )
    )
  );

DROP POLICY IF EXISTS team_tasks_ins ON app.team_tasks;
CREATE POLICY team_tasks_ins ON app.team_tasks
  FOR INSERT WITH CHECK (
    created_by = app.current_user_id()
    AND (
      (
        channel_id IS NOT NULL
        AND message_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM app.team_channels c
           WHERE c.id = team_tasks.channel_id
             AND c.server_id = team_tasks.server_id
             AND (
               c.project_id IS NULL
               OR EXISTS (
                 SELECT 1 FROM app.team_projects p
                  WHERE p.id = c.project_id AND NOT p.archived
               )
             )
        )
        AND EXISTS (
          SELECT 1 FROM app.team_messages m
           WHERE m.id = team_tasks.message_id
             AND m.channel_id = team_tasks.channel_id
             AND m.server_id = team_tasks.server_id
        )
      )
      OR (
        channel_id IS NULL
        AND message_id IS NULL
        AND EXISTS (
          SELECT 1 FROM app.team_servers s
           WHERE s.id = team_tasks.server_id
        )
        AND (
          project_id IS NULL
          OR EXISTS (
            SELECT 1 FROM app.team_projects p
             WHERE p.id = team_tasks.project_id
               AND p.server_id = team_tasks.server_id
               AND NOT p.archived
          )
        )
      )
    )
    AND (
      assignee_id IS NULL
      OR (
        EXISTS (
          SELECT 1 FROM app.team_server_roster r
           WHERE r.server_id = team_tasks.server_id
             AND r.user_id = team_tasks.assignee_id
             AND r.active
        )
        AND (
          project_id IS NULL
          OR EXISTS (
            SELECT 1 FROM app.team_projects p
             WHERE p.id = team_tasks.project_id
               AND p.server_id = team_tasks.server_id
               AND (
                 p.visibility = 'server_all'
                 OR EXISTS (
                   SELECT 1 FROM app.team_project_roster pr
                    WHERE pr.project_id = p.id
                      AND pr.user_id = team_tasks.assignee_id
                 )
                 OR EXISTS (
                   SELECT 1 FROM app.team_servers s
                    WHERE s.id = team_tasks.server_id
                      AND s.owner_id = team_tasks.assignee_id
                 )
               )
          )
        )
      )
    )
  );

DROP POLICY IF EXISTS team_tasks_upd ON app.team_tasks;
CREATE POLICY team_tasks_upd ON app.team_tasks
  FOR UPDATE
  USING (
    (
      channel_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM app.team_channels c
         WHERE c.id = team_tasks.channel_id
           AND c.server_id = team_tasks.server_id
           AND (
             c.project_id IS NULL
             OR EXISTS (
               SELECT 1 FROM app.team_projects p
                WHERE p.id = c.project_id AND NOT p.archived
             )
           )
      )
    )
    OR (
      channel_id IS NULL
      AND EXISTS (
        SELECT 1 FROM app.team_servers s
         WHERE s.id = team_tasks.server_id
      )
      AND (
        project_id IS NULL
        OR EXISTS (
          SELECT 1 FROM app.team_projects p
           WHERE p.id = team_tasks.project_id
             AND p.server_id = team_tasks.server_id
             AND NOT p.archived
        )
      )
    )
  )
  WITH CHECK (
    (
      channel_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM app.team_channels c
         WHERE c.id = team_tasks.channel_id
           AND c.server_id = team_tasks.server_id
           AND (
             c.project_id IS NULL
             OR EXISTS (
               SELECT 1 FROM app.team_projects p
                WHERE p.id = c.project_id AND NOT p.archived
             )
           )
      )
    )
    OR (
      channel_id IS NULL
      AND EXISTS (
        SELECT 1 FROM app.team_servers s
         WHERE s.id = team_tasks.server_id
      )
      AND (
        project_id IS NULL
        OR EXISTS (
          SELECT 1 FROM app.team_projects p
           WHERE p.id = team_tasks.project_id
             AND p.server_id = team_tasks.server_id
             AND NOT p.archived
        )
      )
    )
  );

-- 3. Per-server member resource profile (role_title & daily_capacity_hours)
CREATE TABLE IF NOT EXISTS app.team_member_profiles (
  server_id uuid NOT NULL REFERENCES app.team_servers(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  role_title text NOT NULL DEFAULT '멤버' CHECK (char_length(role_title) <= 60),
  daily_capacity_hours numeric(4,1) NOT NULL DEFAULT 8.0
    CHECK (daily_capacity_hours > 0 AND daily_capacity_hours <= 24),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (server_id, user_id)
);

ALTER TABLE app.team_member_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_member_profiles FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS team_member_profiles_sel ON app.team_member_profiles;
CREATE POLICY team_member_profiles_sel ON app.team_member_profiles
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM app.team_servers s
       WHERE s.id = team_member_profiles.server_id
    )
  );

DROP POLICY IF EXISTS team_member_profiles_write ON app.team_member_profiles;
CREATE POLICY team_member_profiles_write ON app.team_member_profiles
  FOR ALL USING (
    (
      user_id = app.current_user_id()
      AND EXISTS (
        SELECT 1 FROM app.team_servers s
         WHERE s.id = team_member_profiles.server_id
      )
    )
    OR EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_member_profiles.server_id
         AND o.owner_id = app.current_user_id()
    )
  )
  WITH CHECK (
    (
      user_id = app.current_user_id()
      AND EXISTS (
        SELECT 1 FROM app.team_servers s
         WHERE s.id = team_member_profiles.server_id
      )
    )
    OR EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_member_profiles.server_id
         AND o.owner_id = app.current_user_id()
    )
  );

-- 4. Project & Server Activity Log Feed
CREATE TABLE IF NOT EXISTS app.team_activity_logs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  server_id uuid NOT NULL REFERENCES app.team_servers(id) ON DELETE CASCADE,
  project_id uuid,
  task_id uuid REFERENCES app.team_tasks(id) ON DELETE SET NULL,
  actor_id uuid NOT NULL REFERENCES app.users(id),
  action text NOT NULL CHECK (char_length(action) BETWEEN 1 AND 64),
  summary text NOT NULL CHECK (char_length(summary) BETWEEN 1 AND 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, server_id) REFERENCES app.team_projects(id, server_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_team_activity_server_time
  ON app.team_activity_logs (server_id, created_at DESC);

ALTER TABLE app.team_activity_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_activity_logs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS team_activity_logs_sel ON app.team_activity_logs;
CREATE POLICY team_activity_logs_sel ON app.team_activity_logs
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM app.team_servers s
       WHERE s.id = team_activity_logs.server_id
    )
    AND (
      project_id IS NULL
      OR EXISTS (
        SELECT 1 FROM app.team_projects p
         WHERE p.id = team_activity_logs.project_id
           AND p.server_id = team_activity_logs.server_id
      )
    )
  );

DROP POLICY IF EXISTS team_activity_logs_ins ON app.team_activity_logs;
CREATE POLICY team_activity_logs_ins ON app.team_activity_logs
  FOR INSERT WITH CHECK (
    actor_id = app.current_user_id()
    AND EXISTS (
      SELECT 1 FROM app.team_servers s
       WHERE s.id = team_activity_logs.server_id
    )
    AND (
      project_id IS NULL
      OR EXISTS (
        SELECT 1 FROM app.team_projects p
         WHERE p.id = team_activity_logs.project_id
           AND p.server_id = team_activity_logs.server_id
      )
    )
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON app.team_member_profiles TO synalogue_app;
GRANT SELECT, INSERT ON app.team_activity_logs TO synalogue_app;
