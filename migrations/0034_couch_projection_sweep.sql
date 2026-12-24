-- LiveSync: let the server find queued remote revisions that no request will revisit
-- (expired or abandoned edit leases, failed projections), and let LiveSync writers take
-- the same vault lock as note writes, and put inserts in the same lock order. Additive only:
-- no existing row is rewritten.

-- A note write locks its vault row (app.project_note) before LiveSync publishing locks the
-- vault sequence, so device uploads must take the two in that order too. synalogue_app has
-- no UPDATE privilege on app.vaults, which a row lock requires.
CREATE OR REPLACE FUNCTION app.lock_sync_vault(p_vault_id uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
    SELECT 1 FROM app.vaults
     WHERE id = p_vault_id
       AND owner_user_id = app.current_user_id()
       AND app.server_authorized()
       FOR UPDATE
$$;
REVOKE ALL ON FUNCTION app.lock_sync_vault(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lock_sync_vault(uuid) TO synalogue_app;

-- The queue is newer than 0018, so its SECURITY DEFINER reader needs its own policy.
DROP POLICY IF EXISTS owner_read ON app.couch_projection_queue;
CREATE POLICY owner_read ON app.couch_projection_queue
    FOR SELECT TO synalogue_owner USING (true);

CREATE OR REPLACE FUNCTION app.due_couch_projections()
RETURNS TABLE (owner_id uuid, vault_id uuid, doc_id text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
    SELECT q.owner_id, q.vault_id, q.doc_id
      FROM app.couch_projection_queue q
      JOIN app.users u ON u.id = q.owner_id AND u.state = 'active'
     WHERE app.server_authorized()
       AND (
         (q.status = 'deferred_lease' AND NOT EXISTS (
             SELECT 1 FROM app.note_edit_leases l
              WHERE l.note_id = q.note_id AND l.released_at IS NULL AND l.expires_at > now()))
         -- 'pending' means a projection failed; back off before retrying.
         OR (q.status = 'pending' AND q.updated_at < now() - interval '60 seconds')
       )
     GROUP BY q.owner_id, q.vault_id, q.doc_id
     ORDER BY min(q.updated_at)
     LIMIT 100
$$;
REVOKE ALL ON FUNCTION app.due_couch_projections() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.due_couch_projections() TO synalogue_app;

-- Vault row lock order for inserts. Note writes lock the vault row FOR UPDATE
-- (app.project_note, after the row is written) and only then the owner's quota row.

-- A note insert's foreign key check share-locks the vault row first, so two concurrent
-- inserts deadlocked upgrading it. Take the stronger lock before the insert.
CREATE OR REPLACE FUNCTION app.lock_new_note_vault()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
BEGIN
    PERFORM 1 FROM app.vaults
      WHERE id = NEW.vault_id AND owner_user_id = NEW.owner_id
        FOR UPDATE;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_notes_lock_vault ON app.notes;
CREATE TRIGGER trg_notes_lock_vault
    BEFORE INSERT ON app.notes
    FOR EACH ROW EXECUTE FUNCTION app.lock_new_note_vault();

-- A vault entry insert locked the quota row (app.guard_vault_entry) before its foreign key
-- check reached the vault row: the reverse of a note write. Take that share lock first.
-- Triggers fire in name order, so this one must sort before trg_vault_entries_guard.
CREATE OR REPLACE FUNCTION app.share_new_entry_vault()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
BEGIN
    PERFORM 1 FROM app.vaults
      WHERE id = NEW.vault_id AND owner_user_id = NEW.owner_id
        FOR KEY SHARE;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_vault_entries_0_lock_vault ON app.vault_entries;
CREATE TRIGGER trg_vault_entries_0_lock_vault
    BEFORE INSERT ON app.vault_entries
    FOR EACH ROW EXECUTE FUNCTION app.share_new_entry_vault();
