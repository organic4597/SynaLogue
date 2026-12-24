-- LiveSync: let the server find queued remote revisions that no request will revisit
-- (expired or abandoned edit leases, failed projections). Additive only: no existing
-- row is rewritten.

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
