CREATE TABLE app.team_server_quotas (
  server_id uuid PRIMARY KEY REFERENCES app.team_servers(id) ON DELETE CASCADE,
  quota_bytes bigint NOT NULL DEFAULT 10737418240 CHECK (quota_bytes > 0),
  used_bytes bigint NOT NULL DEFAULT 0 CHECK (used_bytes >= 0 AND used_bytes <= quota_bytes),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.team_files (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  server_id uuid NOT NULL,
  channel_id uuid NULL,
  message_id uuid NOT NULL,
  uploader_id uuid NOT NULL REFERENCES app.users(id),
  filename text NOT NULL CHECK (char_length(btrim(filename)) BETWEEN 1 AND 255),
  content_type text NOT NULL CHECK (char_length(btrim(content_type)) BETWEEN 1 AND 127),
  size_bytes bigint NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 104857600),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  data bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (octet_length(data) = size_bytes),
  FOREIGN KEY (channel_id, server_id) REFERENCES app.team_channels(id, server_id) ON DELETE CASCADE,
  FOREIGN KEY (message_id, channel_id) REFERENCES app.team_messages(id, channel_id) ON DELETE CASCADE
);

CREATE INDEX idx_team_files_message ON app.team_files (message_id, created_at, id);
CREATE INDEX idx_team_files_channel ON app.team_files (channel_id, created_at DESC, id DESC);
CREATE INDEX idx_team_files_server ON app.team_files (server_id);

INSERT INTO app.team_server_quotas (server_id)
SELECT id FROM app.team_servers
ON CONFLICT (server_id) DO NOTHING;

CREATE FUNCTION app.init_team_server_quota()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
BEGIN
  INSERT INTO app.team_server_quotas (server_id)
  VALUES (NEW.id)
  ON CONFLICT (server_id) DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_team_servers_init_quota
AFTER INSERT ON app.team_servers
FOR EACH ROW EXECUTE FUNCTION app.init_team_server_quota();

CREATE FUNCTION app.guard_team_server_quota_update()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF NEW.server_id <> OLD.server_id OR NEW.quota_bytes <> OLD.quota_bytes THEN
    RAISE EXCEPTION 'immutable_server_quota' USING ERRCODE = '42501';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_team_server_quotas_guard
BEFORE UPDATE ON app.team_server_quotas
FOR EACH ROW EXECUTE FUNCTION app.guard_team_server_quota_update();

CREATE FUNCTION app.owns_vault(p_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog, app AS $$
 SELECT EXISTS (SELECT 1 FROM app.vaults WHERE id=p_id AND owner_user_id=app.current_user_id())
$$;
REVOKE ALL ON FUNCTION app.owns_vault(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.owns_vault(uuid) TO synalogue_app;

CREATE FUNCTION app.enforce_team_file_limits()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
  v_quota bigint;
  v_used bigint;
  v_msg_count bigint;
  v_project_id uuid;
  v_project_quota bigint;
  v_project_archived boolean;
  v_project_used bigint;
BEGIN
  IF NEW.channel_id IS NULL THEN
    RETURN NEW;
  END IF;
  INSERT INTO app.team_server_quotas (server_id)
  VALUES (NEW.server_id)
  ON CONFLICT (server_id) DO NOTHING;

  SELECT quota_bytes, used_bytes
    INTO v_quota, v_used
  FROM app.team_server_quotas WHERE server_id = NEW.server_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'server_quota_missing' USING ERRCODE = 'P0002';
  END IF;

  SELECT count(*) INTO v_msg_count
  FROM app.team_files
  WHERE message_id = NEW.message_id AND channel_id = NEW.channel_id AND server_id = NEW.server_id;
  IF v_msg_count >= 10 THEN
    RAISE EXCEPTION 'message_file_limit_exceeded' USING ERRCODE = 'P0001';
  END IF;

  IF v_used + NEW.size_bytes > v_quota THEN
    RAISE EXCEPTION 'server_quota_exceeded' USING ERRCODE = 'P0001';
  END IF;

  SELECT c.project_id, p.quota_bytes, COALESCE(p.archived, false)
    INTO v_project_id, v_project_quota, v_project_archived
  FROM app.team_channels c
  LEFT JOIN app.team_projects p ON p.id = c.project_id AND p.server_id = c.server_id
  WHERE c.id = NEW.channel_id AND c.server_id = NEW.server_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'channel_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_project_archived THEN
    RAISE EXCEPTION 'project_archived' USING ERRCODE = '42501';
  END IF;
  IF v_project_id IS NOT NULL THEN
    SELECT COALESCE(SUM(f.size_bytes), 0)::bigint
      INTO v_project_used
    FROM app.team_files f
    JOIN app.team_channels c ON c.id = f.channel_id AND c.server_id = f.server_id
    WHERE f.server_id = NEW.server_id AND c.project_id = v_project_id;
    IF v_project_used + NEW.size_bytes > v_project_quota THEN
      RAISE EXCEPTION 'project_quota_exceeded' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_team_files_before_ins
BEFORE INSERT ON app.team_files
FOR EACH ROW EXECUTE FUNCTION app.enforce_team_file_limits();

CREATE FUNCTION app.sync_team_server_quota()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.channel_id IS NULL THEN RETURN NEW; END IF;
    UPDATE app.team_server_quotas
       SET used_bytes = used_bytes + NEW.size_bytes
     WHERE server_id = NEW.server_id;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.channel_id IS NULL THEN RETURN OLD; END IF;
    UPDATE app.team_server_quotas
       SET used_bytes = GREATEST(0, used_bytes - OLD.size_bytes)
     WHERE server_id = OLD.server_id;
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_team_files_quota
AFTER INSERT OR DELETE ON app.team_files
FOR EACH ROW EXECUTE FUNCTION app.sync_team_server_quota();

ALTER TABLE app.team_server_quotas ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_server_quotas FORCE ROW LEVEL SECURITY;
CREATE POLICY team_server_quotas_sel ON app.team_server_quotas
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM app.team_servers s
       WHERE s.id = team_server_quotas.server_id
    )
  );
CREATE POLICY team_server_quotas_ins ON app.team_server_quotas
  FOR INSERT WITH CHECK (
    used_bytes = 0
    AND quota_bytes = 10737418240
    AND EXISTS (
      SELECT 1 FROM app.team_servers s
       WHERE s.id = team_server_quotas.server_id
    )
  );
CREATE POLICY team_server_quotas_upd ON app.team_server_quotas
  FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM app.team_servers s
       WHERE s.id = team_server_quotas.server_id
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM app.team_servers s
       WHERE s.id = team_server_quotas.server_id
    )
  );

ALTER TABLE app.team_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.team_files FORCE ROW LEVEL SECURITY;
CREATE POLICY team_files_sel ON app.team_files
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_files.channel_id
         AND c.server_id = team_files.server_id
    ) OR (channel_id IS NULL AND (
      app.owns_vault(server_id) OR EXISTS (
        SELECT 1 FROM app.note_shares s JOIN app.notes n ON n.id=s.note_id
        WHERE n.id=team_files.message_id AND s.grantee_user_id=app.current_user_id()
          AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at>now())
      )
    ))
  );
CREATE POLICY team_files_ins ON app.team_files
  FOR INSERT WITH CHECK (
    uploader_id = app.current_user_id()
    AND EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_files.channel_id
         AND c.server_id = team_files.server_id
         AND (
           c.project_id IS NULL
           OR EXISTS (
             SELECT 1 FROM app.team_projects p
              WHERE p.id = c.project_id
                AND p.server_id = c.server_id
                AND NOT p.archived
           )
         )
    )
    AND EXISTS (
      SELECT 1 FROM app.team_messages m
       WHERE m.id = team_files.message_id
         AND m.channel_id = team_files.channel_id
         AND m.server_id = team_files.server_id
         AND m.author_id = app.current_user_id()
    )
  );
CREATE POLICY team_files_del ON app.team_files
  FOR DELETE USING (
    uploader_id = app.current_user_id()
    AND EXISTS (
      SELECT 1 FROM app.team_channels c
       WHERE c.id = team_files.channel_id
         AND c.server_id = team_files.server_id
         AND (
           c.project_id IS NULL
           OR EXISTS (
             SELECT 1 FROM app.team_projects p
              WHERE p.id = c.project_id
                AND p.server_id = c.server_id
                AND NOT p.archived
           )
         )
    )
    AND EXISTS (
      SELECT 1 FROM app.team_messages m
       WHERE m.id = team_files.message_id
         AND m.channel_id = team_files.channel_id
         AND m.server_id = team_files.server_id
         AND m.author_id = app.current_user_id()
    )
  );

GRANT USAGE ON SCHEMA app TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.team_server_quotas TO synalogue_app;
GRANT SELECT, INSERT, DELETE ON app.team_files TO synalogue_app;

REVOKE ALL ON FUNCTION app.init_team_server_quota() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.guard_team_server_quota_update() FROM PUBLIC;
ALTER FUNCTION app.enforce_team_file_limits() OWNER TO synalogue_owner;
REVOKE ALL ON FUNCTION app.enforce_team_file_limits() FROM PUBLIC;
ALTER FUNCTION app.sync_team_server_quota() OWNER TO synalogue_owner;
REVOKE ALL ON FUNCTION app.sync_team_server_quota() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.init_team_server_quota() TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.guard_team_server_quota_update() TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.enforce_team_file_limits() TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.sync_team_server_quota() TO synalogue_app;

CREATE POLICY team_files_note_reads ON app.team_files FOR SELECT TO synalogue_app
USING (channel_id IS NULL AND (
 app.owns_vault(server_id) OR EXISTS (
  SELECT 1 FROM app.note_shares s JOIN app.notes n ON n.id=s.note_id
  WHERE n.id=app.team_files.message_id AND s.grantee_user_id=app.current_user_id()
    AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at>now())
 ))
);
CREATE POLICY team_files_note_deletes ON app.team_files FOR DELETE TO synalogue_app
USING (channel_id IS NULL AND app.owns_vault(server_id));
CREATE POLICY team_files_note_uploads ON app.team_files FOR INSERT TO synalogue_app
WITH CHECK (channel_id IS NULL AND uploader_id=app.current_user_id() AND app.owns_vault(server_id));


REVOKE UPDATE ON app.team_server_quotas FROM synalogue_app;
