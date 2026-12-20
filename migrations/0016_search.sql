CREATE TABLE app.search_bookmarks (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  server_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('message', 'task')),
  message_id uuid,
  task_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (kind = 'message' AND message_id IS NOT NULL AND task_id IS NULL)
    OR (kind = 'task' AND task_id IS NOT NULL AND message_id IS NULL)
  ),
  FOREIGN KEY (channel_id, server_id) REFERENCES app.team_channels(id, server_id) ON DELETE CASCADE,
  FOREIGN KEY (message_id, channel_id) REFERENCES app.team_messages(id, channel_id) ON DELETE CASCADE,
  FOREIGN KEY (task_id) REFERENCES app.team_tasks(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX uq_search_bookmarks_user_msg
  ON app.search_bookmarks (user_id, message_id)
  WHERE message_id IS NOT NULL;

CREATE UNIQUE INDEX uq_search_bookmarks_user_task
  ON app.search_bookmarks (user_id, task_id)
  WHERE task_id IS NOT NULL;

CREATE INDEX idx_search_bookmarks_user_created
  ON app.search_bookmarks (user_id, created_at DESC, id DESC);

CREATE INDEX idx_search_bookmarks_user_server
  ON app.search_bookmarks (user_id, server_id, created_at DESC, id DESC);

CREATE INDEX idx_team_messages_server_created
  ON app.team_messages (server_id, created_at DESC, id DESC);

CREATE INDEX idx_team_tasks_server_decision_status
  ON app.team_tasks (server_id, decision, status, created_at DESC, id DESC);

ALTER TABLE app.search_bookmarks ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.search_bookmarks FORCE ROW LEVEL SECURITY;

CREATE POLICY search_bookmarks_sel ON app.search_bookmarks
  FOR SELECT USING (
    user_id = app.current_user_id()
    AND (
      (
        kind = 'message'
        AND EXISTS (
          SELECT 1
            FROM app.team_messages m
           WHERE m.id = search_bookmarks.message_id
             AND m.channel_id = search_bookmarks.channel_id
             AND m.server_id = search_bookmarks.server_id
        )
      )
      OR (
        kind = 'task'
        AND EXISTS (
          SELECT 1
            FROM app.team_tasks t
           WHERE t.id = search_bookmarks.task_id
             AND t.channel_id = search_bookmarks.channel_id
             AND t.server_id = search_bookmarks.server_id
        )
      )
    )
  );

CREATE POLICY search_bookmarks_ins ON app.search_bookmarks
  FOR INSERT WITH CHECK (
    user_id = app.current_user_id()
    AND (
      (
        kind = 'message'
        AND message_id IS NOT NULL
        AND task_id IS NULL
        AND EXISTS (
          SELECT 1
            FROM app.team_messages m
           WHERE m.id = search_bookmarks.message_id
             AND m.channel_id = search_bookmarks.channel_id
             AND m.server_id = search_bookmarks.server_id
        )
      )
      OR (
        kind = 'task'
        AND task_id IS NOT NULL
        AND message_id IS NULL
        AND EXISTS (
          SELECT 1
            FROM app.team_tasks t
           WHERE t.id = search_bookmarks.task_id
             AND t.channel_id = search_bookmarks.channel_id
             AND t.server_id = search_bookmarks.server_id
        )
      )
    )
  );

CREATE POLICY search_bookmarks_del ON app.search_bookmarks
  FOR DELETE USING (
    user_id = app.current_user_id()
    AND (
      (
        kind = 'message'
        AND EXISTS (
          SELECT 1
            FROM app.team_messages m
           WHERE m.id = search_bookmarks.message_id
             AND m.channel_id = search_bookmarks.channel_id
             AND m.server_id = search_bookmarks.server_id
        )
      )
      OR (
        kind = 'task'
        AND EXISTS (
          SELECT 1
            FROM app.team_tasks t
           WHERE t.id = search_bookmarks.task_id
             AND t.channel_id = search_bookmarks.channel_id
             AND t.server_id = search_bookmarks.server_id
        )
      )
    )
  );

GRANT USAGE ON SCHEMA app TO synalogue_app;
GRANT SELECT, INSERT, DELETE ON app.search_bookmarks TO synalogue_app;
