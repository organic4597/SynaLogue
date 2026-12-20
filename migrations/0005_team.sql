CREATE TABLE app.team_server_owners (
  server_id uuid PRIMARY KEY DEFAULT uuidv7(),
  owner_id uuid NOT NULL REFERENCES app.users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.team_invites (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  server_id uuid NOT NULL REFERENCES app.team_server_owners(server_id) ON DELETE CASCADE,
  code_hash text NOT NULL UNIQUE,
  created_by uuid NOT NULL REFERENCES app.users(id),
  used_by uuid REFERENCES app.users(id),
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((used_by IS NULL) = (used_at IS NULL))
);

CREATE TABLE app.team_memberships (
  server_id uuid NOT NULL REFERENCES app.team_server_owners(server_id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES app.users(id),
  active boolean NOT NULL DEFAULT true,
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (server_id, user_id)
);

CREATE TABLE app.team_server_roster (
  server_id uuid NOT NULL REFERENCES app.team_server_owners(server_id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES app.users(id),
  active boolean NOT NULL DEFAULT true,
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (server_id, user_id)
);

CREATE TABLE app.team_servers (
  id uuid PRIMARY KEY REFERENCES app.team_server_owners(server_id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  owner_id uuid NOT NULL REFERENCES app.users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.team_projects (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  server_id uuid NOT NULL REFERENCES app.team_servers(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  visibility text NOT NULL CHECK (visibility IN ('restricted', 'server_all')),
  quota_bytes bigint NOT NULL CHECK (quota_bytes > 0),
  archived boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, server_id)
);

CREATE TABLE app.team_project_members (
  project_id uuid NOT NULL,
  server_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES app.users(id),
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id),
  FOREIGN KEY (project_id, server_id) REFERENCES app.team_projects(id, server_id) ON DELETE CASCADE
);

CREATE TABLE app.team_project_roster (
  project_id uuid NOT NULL,
  server_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES app.users(id),
  PRIMARY KEY (project_id, user_id),
  FOREIGN KEY (project_id, server_id) REFERENCES app.team_projects(id, server_id) ON DELETE CASCADE
);

CREATE TABLE app.team_channels (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  server_id uuid NOT NULL REFERENCES app.team_servers(id) ON DELETE CASCADE,
  project_id uuid,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, server_id),
  FOREIGN KEY (project_id, server_id) REFERENCES app.team_projects(id, server_id) ON DELETE CASCADE
);

CREATE TABLE app.team_channel_seqs (
  channel_id uuid PRIMARY KEY REFERENCES app.team_channels(id) ON DELETE CASCADE,
  last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0)
);

CREATE TABLE app.team_messages (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  server_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  author_id uuid NOT NULL REFERENCES app.users(id),
  body text NOT NULL CHECK (char_length(btrim(body)) >= 1 AND char_length(body) <= 10000),
  reply_to uuid,
  client_id uuid NOT NULL,
  seq bigint NOT NULL CHECK (seq > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, channel_id),
  UNIQUE (channel_id, seq),
  UNIQUE (channel_id, author_id, client_id),
  FOREIGN KEY (channel_id, server_id) REFERENCES app.team_channels(id, server_id) ON DELETE CASCADE,
  FOREIGN KEY (reply_to, channel_id) REFERENCES app.team_messages(id, channel_id)
);

CREATE TABLE app.team_channel_reads (
  channel_id uuid NOT NULL,
  server_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES app.users(id),
  last_read_seq bigint NOT NULL DEFAULT 0 CHECK (last_read_seq >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, user_id),
  FOREIGN KEY (channel_id, server_id) REFERENCES app.team_channels(id, server_id) ON DELETE CASCADE
);

CREATE TABLE app.team_tasks (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  server_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  message_id uuid NOT NULL,
  title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
  assignee_id uuid REFERENCES app.users(id),
  due date,
  status text NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'doing', 'done')),
  decision boolean NOT NULL DEFAULT false,
  created_by uuid NOT NULL REFERENCES app.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (channel_id, server_id) REFERENCES app.team_channels(id, server_id) ON DELETE CASCADE,
  FOREIGN KEY (message_id, channel_id) REFERENCES app.team_messages(id, channel_id) ON DELETE CASCADE
);

CREATE INDEX idx_team_memberships_user ON app.team_memberships (user_id, server_id) WHERE active;
CREATE INDEX idx_team_server_roster_server ON app.team_server_roster (server_id, joined_at) WHERE active;
CREATE INDEX idx_team_projects_server ON app.team_projects (server_id, created_at);
CREATE INDEX idx_team_project_members_user ON app.team_project_members (user_id, project_id);
CREATE INDEX idx_team_channels_server ON app.team_channels (server_id, created_at);
CREATE INDEX idx_team_channels_project ON app.team_channels (project_id) WHERE project_id IS NOT NULL;
CREATE INDEX idx_team_messages_chan_seq ON app.team_messages (channel_id, seq DESC);
CREATE INDEX idx_team_tasks_server_chan ON app.team_tasks (server_id, channel_id, created_at);

CREATE FUNCTION app.guard_team_invite_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF NEW.id <> OLD.id
     OR NEW.server_id <> OLD.server_id
     OR NEW.code_hash <> OLD.code_hash
     OR NEW.created_by <> OLD.created_by
     OR NEW.created_at <> OLD.created_at
     OR OLD.used_at IS NOT NULL THEN
    RAISE EXCEPTION 'immutable_invite' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_team_invites_guard
BEFORE UPDATE ON app.team_invites
FOR EACH ROW EXECUTE FUNCTION app.guard_team_invite_update();

CREATE FUNCTION app.sync_team_server_roster()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM app.team_server_roster
     WHERE server_id = OLD.server_id AND user_id = OLD.user_id;
    RETURN OLD;
  END IF;
  INSERT INTO app.team_server_roster (server_id, user_id, active, joined_at)
  VALUES (NEW.server_id, NEW.user_id, NEW.active, NEW.joined_at)
  ON CONFLICT (server_id, user_id)
  DO UPDATE SET active = EXCLUDED.active, joined_at = EXCLUDED.joined_at;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_team_memberships_sync
AFTER INSERT OR UPDATE OR DELETE ON app.team_memberships
FOR EACH ROW EXECUTE FUNCTION app.sync_team_server_roster();

CREATE FUNCTION app.sync_team_project_roster()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM app.team_project_roster
     WHERE project_id = OLD.project_id AND user_id = OLD.user_id;
    RETURN OLD;
  END IF;
  INSERT INTO app.team_project_roster (project_id, server_id, user_id)
  VALUES (NEW.project_id, NEW.server_id, NEW.user_id)
  ON CONFLICT (project_id, user_id) DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_team_project_members_sync
AFTER INSERT OR DELETE ON app.team_project_members
FOR EACH ROW EXECUTE FUNCTION app.sync_team_project_roster();

CREATE FUNCTION app.redeem_server_invite(p_code text)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = pg_catalog, app
AS $$
DECLARE
  v_uid uuid := app.current_user_id();
  v_hash text;
  v_sid uuid;
  v_used_at timestamptz;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'unauthenticated' USING ERRCODE = '28000';
  END IF;

  v_hash := encode(sha256(convert_to(p_code, 'UTF8')), 'hex');
  PERFORM set_config('app.invite_code_hash', v_hash, true);

  SELECT server_id, used_at
    INTO v_sid, v_used_at
    FROM app.team_invites
   WHERE code_hash = v_hash;

  IF NOT FOUND THEN
    PERFORM set_config('app.invite_code_hash', '', true);
    RAISE EXCEPTION 'invite_not_found' USING ERRCODE = 'P0002';
  END IF;

  IF v_used_at IS NOT NULL THEN
    PERFORM set_config('app.invite_code_hash', '', true);
    RAISE EXCEPTION 'invite_used' USING ERRCODE = '23505';
  END IF;

  IF EXISTS (
    SELECT 1 FROM app.team_memberships
     WHERE server_id = v_sid AND user_id = v_uid AND active
  ) THEN
    PERFORM set_config('app.invite_code_hash', '', true);
    RAISE EXCEPTION 'already_member' USING ERRCODE = 'P0001';
  END IF;

  UPDATE app.team_invites
     SET used_by = v_uid,
         used_at = now()
   WHERE code_hash = v_hash
     AND used_at IS NULL
  RETURNING server_id INTO v_sid;

  PERFORM set_config('app.invite_code_hash', '', true);

  IF v_sid IS NULL THEN
    RAISE EXCEPTION 'invite_used' USING ERRCODE = '23505';
  END IF;

  INSERT INTO app.team_memberships (server_id, user_id, active)
  VALUES (v_sid, v_uid, true)
  ON CONFLICT (server_id, user_id)
  DO UPDATE SET active = true;

  RETURN v_sid;
END;
$$;

ALTER TABLE app.team_server_owners ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_server_owners FORCE ROW LEVEL SECURITY;
CREATE POLICY team_server_owners_sel ON app.team_server_owners
  FOR SELECT USING (owner_id = app.current_user_id());
CREATE POLICY team_server_owners_ins ON app.team_server_owners
  FOR INSERT WITH CHECK (owner_id = app.current_user_id());

ALTER TABLE app.team_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_invites FORCE ROW LEVEL SECURITY;
CREATE POLICY team_invites_sel ON app.team_invites
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_invites.server_id
         AND o.owner_id = app.current_user_id()
    )
    OR used_by = app.current_user_id()
    OR code_hash = nullif(current_setting('app.invite_code_hash', true), '')
  );
CREATE POLICY team_invites_ins ON app.team_invites
  FOR INSERT WITH CHECK (
    created_by = app.current_user_id()
    AND used_by IS NULL
    AND used_at IS NULL
    AND EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_invites.server_id
         AND o.owner_id = app.current_user_id()
    )
  );
CREATE POLICY team_invites_upd ON app.team_invites
  FOR UPDATE
  USING (
    used_at IS NULL
    AND code_hash = nullif(current_setting('app.invite_code_hash', true), '')
  )
  WITH CHECK (
    used_by = app.current_user_id()
    AND used_at IS NOT NULL
  );

ALTER TABLE app.team_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY team_memberships_sel ON app.team_memberships
  FOR SELECT USING (
    user_id = app.current_user_id()
    OR EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_memberships.server_id
         AND o.owner_id = app.current_user_id()
    )
  );
CREATE POLICY team_memberships_ins ON app.team_memberships
  FOR INSERT WITH CHECK (
    EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_memberships.server_id
         AND o.owner_id = app.current_user_id()
    )
    OR (
      user_id = app.current_user_id()
      AND active
      AND EXISTS (
        SELECT 1 FROM app.team_invites i
         WHERE i.server_id = team_memberships.server_id
           AND i.used_by = app.current_user_id()
      )
    )
  );
CREATE POLICY team_memberships_upd ON app.team_memberships
  FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_memberships.server_id
         AND o.owner_id = app.current_user_id()
    )
    OR (
      user_id = app.current_user_id()
      AND EXISTS (
        SELECT 1 FROM app.team_invites i
         WHERE i.server_id = team_memberships.server_id
           AND i.used_by = app.current_user_id()
      )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_memberships.server_id
         AND o.owner_id = app.current_user_id()
    )
    OR (
      user_id = app.current_user_id()
      AND active
      AND EXISTS (
        SELECT 1 FROM app.team_invites i
         WHERE i.server_id = team_memberships.server_id
           AND i.used_by = app.current_user_id()
      )
    )
  );

ALTER TABLE app.team_server_roster ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_server_roster FORCE ROW LEVEL SECURITY;
CREATE POLICY team_server_roster_sel ON app.team_server_roster
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_server_roster.server_id
         AND o.owner_id = app.current_user_id()
    )
    OR EXISTS (
      SELECT 1 FROM app.team_memberships m
       WHERE m.server_id = team_server_roster.server_id
         AND m.user_id = app.current_user_id()
         AND m.active
    )
  );
CREATE POLICY team_server_roster_ins ON app.team_server_roster
  FOR INSERT WITH CHECK (
    EXISTS (
      SELECT 1 FROM app.team_memberships m
       WHERE m.server_id = team_server_roster.server_id
         AND m.user_id = team_server_roster.user_id
    )
    AND (
      user_id = app.current_user_id()
      OR EXISTS (
        SELECT 1 FROM app.team_server_owners o
         WHERE o.server_id = team_server_roster.server_id
           AND o.owner_id = app.current_user_id()
      )
    )
  );
CREATE POLICY team_server_roster_upd ON app.team_server_roster
  FOR UPDATE
  USING (
    user_id = app.current_user_id()
    OR EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_server_roster.server_id
         AND o.owner_id = app.current_user_id()
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM app.team_memberships m
       WHERE m.server_id = team_server_roster.server_id
         AND m.user_id = team_server_roster.user_id
    )
    AND (
      user_id = app.current_user_id()
      OR EXISTS (
        SELECT 1 FROM app.team_server_owners o
         WHERE o.server_id = team_server_roster.server_id
           AND o.owner_id = app.current_user_id()
      )
    )
  );
CREATE POLICY team_server_roster_del ON app.team_server_roster
  FOR DELETE USING (
    EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_server_roster.server_id
         AND o.owner_id = app.current_user_id()
    )
  );

ALTER TABLE app.team_servers ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_servers FORCE ROW LEVEL SECURITY;
CREATE POLICY team_servers_sel ON app.team_servers
  FOR SELECT USING (
    owner_id = app.current_user_id()
    OR EXISTS (
      SELECT 1 FROM app.team_memberships m
       WHERE m.server_id = team_servers.id
         AND m.user_id = app.current_user_id()
         AND m.active
    )
  );
CREATE POLICY team_servers_ins ON app.team_servers
  FOR INSERT WITH CHECK (
    owner_id = app.current_user_id()
    AND EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_servers.id
         AND o.owner_id = app.current_user_id()
    )
  );
CREATE POLICY team_servers_upd ON app.team_servers
  FOR UPDATE
  USING (owner_id = app.current_user_id())
  WITH CHECK (owner_id = app.current_user_id());

ALTER TABLE app.team_project_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_project_members FORCE ROW LEVEL SECURITY;
CREATE POLICY team_project_members_sel ON app.team_project_members
  FOR SELECT USING (
    user_id = app.current_user_id()
    OR EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_project_members.server_id
         AND o.owner_id = app.current_user_id()
    )
  );
CREATE POLICY team_project_members_ins ON app.team_project_members
  FOR INSERT WITH CHECK (
    EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_project_members.server_id
         AND o.owner_id = app.current_user_id()
    )
  );
CREATE POLICY team_project_members_del ON app.team_project_members
  FOR DELETE USING (
    EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_project_members.server_id
         AND o.owner_id = app.current_user_id()
    )
  );

ALTER TABLE app.team_projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_projects FORCE ROW LEVEL SECURITY;
CREATE POLICY team_projects_sel ON app.team_projects
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_projects.server_id
         AND o.owner_id = app.current_user_id()
    )
    OR (
      EXISTS (
        SELECT 1 FROM app.team_memberships m
         WHERE m.server_id = team_projects.server_id
           AND m.user_id = app.current_user_id()
           AND m.active
      )
      AND (
        visibility = 'server_all'
        OR EXISTS (
          SELECT 1 FROM app.team_project_members pm
           WHERE pm.project_id = team_projects.id
             AND pm.user_id = app.current_user_id()
        )
      )
    )
  );
CREATE POLICY team_projects_ins ON app.team_projects
  FOR INSERT WITH CHECK (
    EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_projects.server_id
         AND o.owner_id = app.current_user_id()
    )
  );
CREATE POLICY team_projects_upd ON app.team_projects
  FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_projects.server_id
         AND o.owner_id = app.current_user_id()
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_projects.server_id
         AND o.owner_id = app.current_user_id()
    )
  );

ALTER TABLE app.team_project_roster ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_project_roster FORCE ROW LEVEL SECURITY;
CREATE POLICY team_project_roster_sel ON app.team_project_roster
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM app.team_projects p
       WHERE p.id = team_project_roster.project_id
         AND p.server_id = team_project_roster.server_id
    )
  );
CREATE POLICY team_project_roster_ins ON app.team_project_roster
  FOR INSERT WITH CHECK (
    EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_project_roster.server_id
         AND o.owner_id = app.current_user_id()
    )
  );
CREATE POLICY team_project_roster_del ON app.team_project_roster
  FOR DELETE USING (
    EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_project_roster.server_id
         AND o.owner_id = app.current_user_id()
    )
  );

ALTER TABLE app.team_channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_channels FORCE ROW LEVEL SECURITY;
CREATE POLICY team_channels_sel ON app.team_channels
  FOR SELECT USING (
    (
      project_id IS NULL
      AND EXISTS (
        SELECT 1 FROM app.team_memberships m
         WHERE m.server_id = team_channels.server_id
           AND m.user_id = app.current_user_id()
           AND m.active
      )
    )
    OR (
      project_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM app.team_projects p
         WHERE p.id = team_channels.project_id
           AND p.server_id = team_channels.server_id
      )
    )
  );
CREATE POLICY team_channels_ins ON app.team_channels
  FOR INSERT WITH CHECK (
    EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_channels.server_id
         AND o.owner_id = app.current_user_id()
    )
    AND (
      project_id IS NULL
      OR EXISTS (
        SELECT 1 FROM app.team_projects p
         WHERE p.id = team_channels.project_id
           AND p.server_id = team_channels.server_id
           AND NOT p.archived
      )
    )
  );
CREATE POLICY team_channels_upd ON app.team_channels
  FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_channels.server_id
         AND o.owner_id = app.current_user_id()
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM app.team_server_owners o
       WHERE o.server_id = team_channels.server_id
         AND o.owner_id = app.current_user_id()
    )
  );

ALTER TABLE app.team_channel_seqs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_channel_seqs FORCE ROW LEVEL SECURITY;
CREATE POLICY team_channel_seqs_sel ON app.team_channel_seqs
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_channel_seqs.channel_id
    )
  );
CREATE POLICY team_channel_seqs_ins ON app.team_channel_seqs
  FOR INSERT WITH CHECK (
    EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_channel_seqs.channel_id
         AND (
           c.project_id IS NULL
           OR EXISTS (
             SELECT 1 FROM app.team_projects p
              WHERE p.id = c.project_id AND NOT p.archived
           )
         )
    )
  );
CREATE POLICY team_channel_seqs_upd ON app.team_channel_seqs
  FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_channel_seqs.channel_id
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
       WHERE c.id = team_channel_seqs.channel_id
         AND (
           c.project_id IS NULL
           OR EXISTS (
             SELECT 1 FROM app.team_projects p
              WHERE p.id = c.project_id AND NOT p.archived
           )
         )
    )
  );

ALTER TABLE app.team_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY team_messages_sel ON app.team_messages
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_messages.channel_id
         AND c.server_id = team_messages.server_id
    )
  );
CREATE POLICY team_messages_ins ON app.team_messages
  FOR INSERT WITH CHECK (
    author_id = app.current_user_id()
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
  );

ALTER TABLE app.team_channel_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_channel_reads FORCE ROW LEVEL SECURITY;
CREATE POLICY team_channel_reads_sel ON app.team_channel_reads
  FOR SELECT USING (
    user_id = app.current_user_id()
    AND EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_channel_reads.channel_id
         AND c.server_id = team_channel_reads.server_id
    )
  );
CREATE POLICY team_channel_reads_ins ON app.team_channel_reads
  FOR INSERT WITH CHECK (
    user_id = app.current_user_id()
    AND EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_channel_reads.channel_id
         AND c.server_id = team_channel_reads.server_id
    )
  );
CREATE POLICY team_channel_reads_upd ON app.team_channel_reads
  FOR UPDATE
  USING (
    user_id = app.current_user_id()
    AND EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_channel_reads.channel_id
         AND c.server_id = team_channel_reads.server_id
    )
  )
  WITH CHECK (
    user_id = app.current_user_id()
    AND EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_channel_reads.channel_id
         AND c.server_id = team_channel_reads.server_id
    )
  );

ALTER TABLE app.team_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY team_tasks_sel ON app.team_tasks
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_tasks.channel_id
         AND c.server_id = team_tasks.server_id
    )
  );
CREATE POLICY team_tasks_ins ON app.team_tasks
  FOR INSERT WITH CHECK (
    created_by = app.current_user_id()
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
    AND (
      assignee_id IS NULL
      OR (
        EXISTS (
          SELECT 1 FROM app.team_server_roster r
           WHERE r.server_id = team_tasks.server_id
             AND r.user_id = team_tasks.assignee_id
             AND r.active
        )
        AND EXISTS (
          SELECT 1 FROM app.team_channels c
          LEFT JOIN app.team_projects p ON p.id = c.project_id
           WHERE c.id = team_tasks.channel_id
             AND c.server_id = team_tasks.server_id
             AND (
               c.project_id IS NULL
               OR p.visibility = 'server_all'
               OR EXISTS (
                 SELECT 1 FROM app.team_project_roster pr
                  WHERE pr.project_id = c.project_id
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
  );
CREATE POLICY team_tasks_upd ON app.team_tasks
  FOR UPDATE
  USING (
    EXISTS (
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
  WITH CHECK (
    EXISTS (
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
  );

GRANT USAGE ON SCHEMA app TO synalogue_app;
GRANT SELECT, INSERT ON app.team_server_owners TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.team_invites TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.team_memberships TO synalogue_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.team_server_roster TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.team_servers TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.team_projects TO synalogue_app;
GRANT SELECT, INSERT, DELETE ON app.team_project_members TO synalogue_app;
GRANT SELECT, INSERT, DELETE ON app.team_project_roster TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.team_channels TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.team_channel_seqs TO synalogue_app;
GRANT SELECT, INSERT ON app.team_messages TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.team_channel_reads TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.team_tasks TO synalogue_app;

REVOKE ALL ON FUNCTION app.guard_team_invite_update() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.sync_team_server_roster() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.sync_team_project_roster() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.redeem_server_invite(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.guard_team_invite_update() TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.sync_team_server_roster() TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.sync_team_project_roster() TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.redeem_server_invite(text) TO synalogue_app;
