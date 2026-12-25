-- Folder grants for agents and the record of searches that did not help.
ALTER TABLE app.agent_sessions
  ADD COLUMN allowed_folders text[] NOT NULL DEFAULT '{}';

-- The one definition of which notes the current agent may use. SECURITY INVOKER: the
-- owner's RLS still applies to every table read here. A folder is a vault path prefix.
CREATE FUNCTION app.agent_can_see_note(p_note_id uuid)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, app
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM app.agent_sessions s
      JOIN app.notes n ON n.id = p_note_id
     WHERE s.id = nullif(current_setting('app.agent_session_id', true), '')::uuid
       AND (
         n.id = ANY(s.allowed_note_ids)
         OR n.owner_id <> s.owner_user_id -- shared with the owner
         OR EXISTS (SELECT 1 FROM app.note_versions v
                     WHERE v.note_id = n.id AND v.version = 1 AND v.agent_session_id = s.id)
         OR EXISTS (SELECT 1 FROM app.couch_note_links l, unnest(s.allowed_folders) f
                     WHERE l.note_id = n.id AND l.owner_id = s.owner_user_id
                       AND starts_with(normalize(l.path), normalize(f) || '/'))
       )
  )
$$;
REVOKE ALL ON FUNCTION app.agent_can_see_note(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.agent_can_see_note(uuid) TO synalogue_app, synalogue_owner;

-- Queries and result ids only, never note content. A row is removed once one of its
-- results is read, so what remains is what keyword search did not answer.
CREATE TABLE app.agent_search_log (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  owner_user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  agent_session_id uuid NOT NULL REFERENCES app.agent_sessions(id) ON DELETE CASCADE,
  query text NOT NULL CHECK (char_length(query) <= 200),
  result_note_ids uuid[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_agent_search_log_agent ON app.agent_search_log (agent_session_id, created_at DESC);

ALTER TABLE app.agent_search_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.agent_search_log FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_full_access ON app.agent_search_log FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);
CREATE POLICY agent_search_log_owner ON app.agent_search_log FOR ALL TO synalogue_app
  USING (owner_user_id = app.current_user_id())
  WITH CHECK (owner_user_id = app.current_user_id());
GRANT SELECT, INSERT, DELETE ON app.agent_search_log TO synalogue_app;

-- A deleted account keeps its revoked agent rows, so drop its queries explicitly.
CREATE FUNCTION app.purge_agent_search_log() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, app AS $$
BEGIN
  IF NEW.state <> 'active' AND OLD.state = 'active' THEN
    DELETE FROM app.agent_search_log WHERE owner_user_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.purge_agent_search_log() FROM PUBLIC;
CREATE TRIGGER trg_purge_agent_search_log
  AFTER UPDATE OF state ON app.users
  FOR EACH ROW EXECUTE FUNCTION app.purge_agent_search_log();
