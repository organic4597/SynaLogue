-- Which agent uploaded a channel attachment (NULL for people). Scopes files:read
-- and files:write are never in the column defaults: the owner grants them.
ALTER TABLE app.team_files
    ADD COLUMN agent_session_id uuid NULL REFERENCES app.agent_sessions(id) ON DELETE SET NULL;

-- 문서함 folders the agent's owner granted. Folders have no identity of their
-- own (they exist while a live note or file is inside), so a grant is dropped at
-- commit as soon as its folder is empty: it can never match a later namesake.
ALTER TABLE app.agent_sessions
    ADD COLUMN allowed_folders text[] NOT NULL DEFAULT ARRAY[]::text[];

-- Segment-boundary, case-sensitive, like the catalog. Content under `p_except` is ignored.
CREATE FUNCTION app.library_folder_has_content(p_owner uuid, p_folder text, p_except text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, app AS $$
    SELECT p_folder <> '' AND (
        EXISTS (
            SELECT 1 FROM app.couch_note_links l
              JOIN app.notes n ON n.id = l.note_id AND n.trashed_at IS NULL
             WHERE l.owner_id = p_owner AND starts_with(l.path, p_folder || '/')
               AND (p_except = '' OR NOT starts_with(l.path, p_except || '/')))
        OR EXISTS (
            SELECT 1 FROM app.library_files f
             WHERE f.owner_id = p_owner AND f.trashed_at IS NULL
               AND (f.folder = p_folder OR starts_with(f.folder, p_folder || '/'))
               AND (p_except = '' OR NOT (f.folder = p_except OR starts_with(f.folder, p_except || '/')))))
$$;

CREATE FUNCTION app.agent_folder_note(p_agent uuid, p_note uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, app AS $$
    SELECT EXISTS (
        SELECT 1 FROM app.agent_sessions s
          JOIN app.couch_note_links l ON l.note_id = p_note AND l.owner_id = s.owner_user_id
          JOIN app.notes n ON n.id = l.note_id AND n.owner_id = s.owner_user_id
          CROSS JOIN unnest(s.allowed_folders) g
         WHERE s.id = p_agent AND starts_with(l.path, g || '/'))
$$;

CREATE FUNCTION app.drop_empty_folder_grants()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, app AS $$
BEGIN
    UPDATE app.agent_sessions s
       SET allowed_folders = ARRAY(
             SELECT g FROM unnest(s.allowed_folders) g
              WHERE app.library_folder_has_content(s.owner_user_id, g, ''))
     WHERE s.owner_user_id = OLD.owner_id
       AND EXISTS (SELECT 1 FROM unnest(s.allowed_folders) g
                    WHERE NOT app.library_folder_has_content(s.owner_user_id, g, ''));
    RETURN NULL;
END;
$$;

-- Deferred: a folder rename rewrites grants and moves rows in one transaction.
CREATE CONSTRAINT TRIGGER trg_note_links_folder_grants
    AFTER UPDATE OF path OR DELETE ON app.couch_note_links
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION app.drop_empty_folder_grants();
CREATE CONSTRAINT TRIGGER trg_notes_folder_grants
    AFTER UPDATE OF trashed_at ON app.notes
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (OLD.trashed_at IS DISTINCT FROM NEW.trashed_at)
    EXECUTE FUNCTION app.drop_empty_folder_grants();
CREATE CONSTRAINT TRIGGER trg_library_files_folder_grants
    AFTER UPDATE OF folder, trashed_at OR DELETE ON app.library_files
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION app.drop_empty_folder_grants();
