ALTER TABLE app.team_messages
  ADD COLUMN edited_at timestamptz,
  ADD COLUMN edit_count integer NOT NULL DEFAULT 0 CHECK (edit_count >= 0),
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by uuid REFERENCES app.users(id),
  ADD CONSTRAINT chk_team_messages_deleted_pair CHECK ((deleted_at IS NULL) = (deleted_by IS NULL));

CREATE INDEX idx_team_messages_reply_to
  ON app.team_messages (channel_id, reply_to, seq)
  WHERE reply_to IS NOT NULL;

CREATE TABLE app.team_message_edits (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  server_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  message_id uuid NOT NULL,
  editor_id uuid NOT NULL REFERENCES app.users(id),
  previous_body text NOT NULL CHECK (char_length(btrim(previous_body)) >= 1 AND char_length(previous_body) <= 10000),
  edited_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (channel_id, server_id) REFERENCES app.team_channels(id, server_id) ON DELETE CASCADE,
  FOREIGN KEY (message_id, channel_id) REFERENCES app.team_messages(id, channel_id) ON DELETE CASCADE
);

CREATE TABLE app.team_message_reactions (
  server_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  message_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES app.users(id),
  emoji text NOT NULL CHECK (
    char_length(btrim(emoji)) BETWEEN 1 AND 32
    AND emoji = btrim(emoji)
    AND emoji !~ '[[:cntrl:][:space:]]'
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, user_id, emoji),
  FOREIGN KEY (channel_id, server_id) REFERENCES app.team_channels(id, server_id) ON DELETE CASCADE,
  FOREIGN KEY (message_id, channel_id) REFERENCES app.team_messages(id, channel_id) ON DELETE CASCADE
);

CREATE TABLE app.team_message_pins (
  message_id uuid PRIMARY KEY,
  server_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  pinned_by uuid NOT NULL REFERENCES app.users(id),
  pinned_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (channel_id, server_id) REFERENCES app.team_channels(id, server_id) ON DELETE CASCADE,
  FOREIGN KEY (message_id, channel_id) REFERENCES app.team_messages(id, channel_id) ON DELETE CASCADE
);

CREATE TABLE app.team_message_topics (
  message_id uuid PRIMARY KEY,
  server_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('open', 'resolved')),
  resolution_note text CHECK (
    resolution_note IS NULL
    OR (char_length(btrim(resolution_note)) BETWEEN 1 AND 500 AND resolution_note = btrim(resolution_note))
  ),
  resolved_by uuid REFERENCES app.users(id),
  resolved_at timestamptz,
  reopened_by uuid REFERENCES app.users(id),
  reopened_at timestamptz,
  updated_by uuid NOT NULL REFERENCES app.users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'resolved' OR (resolved_by IS NOT NULL AND resolved_at IS NOT NULL)),
  CHECK (status <> 'open' OR resolution_note IS NULL),
  FOREIGN KEY (channel_id, server_id) REFERENCES app.team_channels(id, server_id) ON DELETE CASCADE,
  FOREIGN KEY (message_id, channel_id) REFERENCES app.team_messages(id, channel_id) ON DELETE CASCADE
);

CREATE INDEX idx_team_message_edits_msg
  ON app.team_message_edits (message_id, edited_at DESC);
CREATE INDEX idx_team_message_reactions_msg
  ON app.team_message_reactions (message_id, emoji, created_at);
CREATE INDEX idx_team_message_pins_chan
  ON app.team_message_pins (channel_id, pinned_at DESC);
CREATE INDEX idx_team_message_topics_chan_status
  ON app.team_message_topics (channel_id, status, updated_at DESC);

CREATE FUNCTION app.guard_team_message_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app
AS $$
DECLARE
  v_uid uuid := app.current_user_id();
  v_is_owner boolean;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'unauthenticated' USING ERRCODE = '28000';
  END IF;

  IF NEW.id <> OLD.id
     OR NEW.server_id <> OLD.server_id
     OR NEW.channel_id <> OLD.channel_id
     OR NEW.author_id <> OLD.author_id
     OR NEW.reply_to IS DISTINCT FROM OLD.reply_to
     OR NEW.client_id <> OLD.client_id
     OR NEW.seq <> OLD.seq
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'immutable_message_fields' USING ERRCODE = '42501';
  END IF;

  IF OLD.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'message_already_deleted' USING ERRCODE = '42501';
  END IF;

  IF NEW.deleted_at IS NOT NULL THEN
    v_is_owner := EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = OLD.server_id
         AND o.owner_id = v_uid
    );
    IF OLD.author_id <> v_uid AND NOT v_is_owner THEN
      RAISE EXCEPTION 'delete_forbidden' USING ERRCODE = '42501';
    END IF;
    IF NEW.deleted_by IS DISTINCT FROM v_uid
       OR NEW.edited_at IS DISTINCT FROM OLD.edited_at
       OR NEW.edit_count <> OLD.edit_count THEN
      RAISE EXCEPTION 'invalid_soft_delete' USING ERRCODE = '42501';
    END IF;
    NEW.body := '[삭제된 메시지]';
    RETURN NEW;
  END IF;

  IF OLD.author_id <> v_uid THEN
    RAISE EXCEPTION 'edit_forbidden' USING ERRCODE = '42501';
  END IF;
  IF NEW.deleted_by IS NOT NULL
     OR NEW.edited_at IS NULL
     OR NEW.edit_count <> OLD.edit_count + 1 THEN
    RAISE EXCEPTION 'invalid_message_edit' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_team_messages_guard
BEFORE UPDATE ON app.team_messages
FOR EACH ROW EXECUTE FUNCTION app.guard_team_message_update();

CREATE POLICY team_messages_upd ON app.team_messages
  FOR UPDATE
  USING (
    deleted_at IS NULL
    AND (
      author_id = app.current_user_id()
      OR EXISTS (
        SELECT 1 FROM app.team_server_owners o
         WHERE o.server_id = team_messages.server_id
           AND o.owner_id = app.current_user_id()
      )
    )
    AND EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_messages.channel_id
         AND c.server_id = team_messages.server_id
         AND (
           c.project_id IS NULL
           OR EXISTS (
             SELECT 1 FROM app.team_projects p
              WHERE p.id = c.project_id AND NOT p.archived
           )
         )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_messages.channel_id
         AND c.server_id = team_messages.server_id
         AND (
           c.project_id IS NULL
           OR EXISTS (
             SELECT 1 FROM app.team_projects p
              WHERE p.id = c.project_id AND NOT p.archived
           )
         )
    )
    AND (
      (
        deleted_at IS NULL
        AND deleted_by IS NULL
        AND author_id = app.current_user_id()
      )
      OR (
        deleted_at IS NOT NULL
        AND deleted_by = app.current_user_id()
        AND (
          author_id = app.current_user_id()
          OR EXISTS (
            SELECT 1 FROM app.team_server_owners o
             WHERE o.server_id = team_messages.server_id
               AND o.owner_id = app.current_user_id()
          )
        )
      )
    )
  );

ALTER TABLE app.team_message_edits ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_message_edits FORCE ROW LEVEL SECURITY;
CREATE POLICY team_message_edits_sel ON app.team_message_edits
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM app.team_messages m
       WHERE m.id = team_message_edits.message_id
         AND m.channel_id = team_message_edits.channel_id
         AND m.server_id = team_message_edits.server_id
         AND m.deleted_at IS NULL
    )
  );
CREATE POLICY team_message_edits_ins ON app.team_message_edits
  FOR INSERT WITH CHECK (
    editor_id = app.current_user_id()
    AND EXISTS (
      SELECT 1 FROM app.team_messages m
      JOIN app.team_channels c
        ON c.id = m.channel_id AND c.server_id = m.server_id
       WHERE m.id = team_message_edits.message_id
         AND m.channel_id = team_message_edits.channel_id
         AND m.server_id = team_message_edits.server_id
         AND m.author_id = app.current_user_id()
         AND m.deleted_at IS NULL
         AND (
           c.project_id IS NULL
           OR EXISTS (
             SELECT 1 FROM app.team_projects p
              WHERE p.id = c.project_id AND NOT p.archived
           )
         )
    )
  );
CREATE POLICY team_message_edits_del ON app.team_message_edits
  FOR DELETE USING (
    EXISTS (
      SELECT 1 FROM app.team_messages m
      JOIN app.team_channels c
        ON c.id = m.channel_id AND c.server_id = m.server_id
       WHERE m.id = team_message_edits.message_id
         AND m.channel_id = team_message_edits.channel_id
         AND m.server_id = team_message_edits.server_id
         AND (
           m.author_id = app.current_user_id()
           OR EXISTS (
             SELECT 1 FROM app.team_server_owners o
              WHERE o.server_id = m.server_id
                AND o.owner_id = app.current_user_id()
           )
         )
         AND (
           c.project_id IS NULL
           OR EXISTS (
             SELECT 1 FROM app.team_projects p
              WHERE p.id = c.project_id AND NOT p.archived
           )
         )
    )
  );

ALTER TABLE app.team_message_reactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_message_reactions FORCE ROW LEVEL SECURITY;
CREATE POLICY team_message_reactions_sel ON app.team_message_reactions
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_message_reactions.channel_id
         AND c.server_id = team_message_reactions.server_id
    )
  );
CREATE POLICY team_message_reactions_ins ON app.team_message_reactions
  FOR INSERT WITH CHECK (
    user_id = app.current_user_id()
    AND EXISTS (
      SELECT 1 FROM app.team_messages m
      JOIN app.team_channels c
        ON c.id = m.channel_id AND c.server_id = m.server_id
       WHERE m.id = team_message_reactions.message_id
         AND m.channel_id = team_message_reactions.channel_id
         AND m.server_id = team_message_reactions.server_id
         AND m.deleted_at IS NULL
         AND (
           c.project_id IS NULL
           OR EXISTS (
             SELECT 1 FROM app.team_projects p
              WHERE p.id = c.project_id AND NOT p.archived
           )
         )
    )
  );
CREATE POLICY team_message_reactions_del ON app.team_message_reactions
  FOR DELETE USING (
    user_id = app.current_user_id()
    AND EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_message_reactions.channel_id
         AND c.server_id = team_message_reactions.server_id
         AND (
           c.project_id IS NULL
           OR EXISTS (
             SELECT 1 FROM app.team_projects p
              WHERE p.id = c.project_id AND NOT p.archived
           )
         )
    )
  );

ALTER TABLE app.team_message_pins ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_message_pins FORCE ROW LEVEL SECURITY;
CREATE POLICY team_message_pins_sel ON app.team_message_pins
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_message_pins.channel_id
         AND c.server_id = team_message_pins.server_id
    )
  );
CREATE POLICY team_message_pins_ins ON app.team_message_pins
  FOR INSERT WITH CHECK (
    pinned_by = app.current_user_id()
    AND EXISTS (
      SELECT 1 FROM app.team_messages m
      JOIN app.team_channels c
        ON c.id = m.channel_id AND c.server_id = m.server_id
       WHERE m.id = team_message_pins.message_id
         AND m.channel_id = team_message_pins.channel_id
         AND m.server_id = team_message_pins.server_id
         AND m.deleted_at IS NULL
         AND (
           c.project_id IS NULL
           OR EXISTS (
             SELECT 1 FROM app.team_projects p
              WHERE p.id = c.project_id AND NOT p.archived
           )
         )
    )
  );
CREATE POLICY team_message_pins_del ON app.team_message_pins
  FOR DELETE USING (
    EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_message_pins.channel_id
         AND c.server_id = team_message_pins.server_id
         AND (
           c.project_id IS NULL
           OR EXISTS (
             SELECT 1 FROM app.team_projects p
              WHERE p.id = c.project_id AND NOT p.archived
           )
         )
    )
  );

ALTER TABLE app.team_message_topics ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_message_topics FORCE ROW LEVEL SECURITY;
CREATE POLICY team_message_topics_sel ON app.team_message_topics
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_message_topics.channel_id
         AND c.server_id = team_message_topics.server_id
    )
  );
CREATE POLICY team_message_topics_ins ON app.team_message_topics
  FOR INSERT WITH CHECK (
    updated_by = app.current_user_id()
    AND EXISTS (
      SELECT 1 FROM app.team_messages m
      JOIN app.team_channels c
        ON c.id = m.channel_id AND c.server_id = m.server_id
       WHERE m.id = team_message_topics.message_id
         AND m.channel_id = team_message_topics.channel_id
         AND m.server_id = team_message_topics.server_id
         AND m.deleted_at IS NULL
         AND (
           c.project_id IS NULL
           OR EXISTS (
             SELECT 1 FROM app.team_projects p
              WHERE p.id = c.project_id AND NOT p.archived
           )
         )
    )
  );
CREATE POLICY team_message_topics_upd ON app.team_message_topics
  FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM app.team_messages m
      JOIN app.team_channels c
        ON c.id = m.channel_id AND c.server_id = m.server_id
       WHERE m.id = team_message_topics.message_id
         AND m.channel_id = team_message_topics.channel_id
         AND m.server_id = team_message_topics.server_id
         AND m.deleted_at IS NULL
         AND (
           c.project_id IS NULL
           OR EXISTS (
             SELECT 1 FROM app.team_projects p
              WHERE p.id = c.project_id AND NOT p.archived
           )
         )
    )
  )
  WITH CHECK (
    updated_by = app.current_user_id()
    AND EXISTS (
      SELECT 1 FROM app.team_messages m
      JOIN app.team_channels c
        ON c.id = m.channel_id AND c.server_id = m.server_id
       WHERE m.id = team_message_topics.message_id
         AND m.channel_id = team_message_topics.channel_id
         AND m.server_id = team_message_topics.server_id
         AND m.deleted_at IS NULL
         AND (
           c.project_id IS NULL
           OR EXISTS (
             SELECT 1 FROM app.team_projects p
              WHERE p.id = c.project_id AND NOT p.archived
           )
         )
    )
  );

GRANT UPDATE (body, edited_at, edit_count, deleted_at, deleted_by)
  ON app.team_messages TO synalogue_app;
GRANT SELECT, INSERT, DELETE ON app.team_message_edits TO synalogue_app;
GRANT SELECT, INSERT, DELETE ON app.team_message_reactions TO synalogue_app;
GRANT SELECT, INSERT, DELETE ON app.team_message_pins TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.team_message_topics TO synalogue_app;

REVOKE ALL ON FUNCTION app.guard_team_message_update() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.guard_team_message_update() TO synalogue_app;
