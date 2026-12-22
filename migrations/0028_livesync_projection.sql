-- Task 7: Server-side LiveSync <-> native note projection queue and lease coordination.
-- Forward-only, additive, forced RLS scoped to personal vault owner.

CREATE TABLE IF NOT EXISTS app.couch_note_links (
    vault_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    doc_id text NOT NULL,
    note_id uuid NOT NULL,
    path text NOT NULL,
    last_synced_rev text NOT NULL DEFAULT '',
    last_synced_body bytea NOT NULL DEFAULT ''::bytea,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (vault_id, doc_id),
    UNIQUE (vault_id, note_id),
    FOREIGN KEY (vault_id, owner_id)
        REFERENCES app.vaults (id, owner_user_id)
        ON DELETE CASCADE,
    FOREIGN KEY (note_id)
        REFERENCES app.notes (id)
        ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS app.couch_projection_queue (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    vault_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    doc_id text NOT NULL,
    path text NOT NULL,
    remote_rev text NOT NULL,
    note_id uuid NULL REFERENCES app.notes (id) ON DELETE CASCADE,
    status text NOT NULL CHECK (status IN (
        'pending',
        'deferred_lease',
        'deferred_chunks',
        'applied',
        'conflict',
        'rejected'
    )),
    payload_bytes bytea NULL,
    conflict_note_id uuid NULL REFERENCES app.notes (id) ON DELETE SET NULL,
    detail text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (vault_id, doc_id, remote_rev),
    FOREIGN KEY (vault_id, owner_id)
        REFERENCES app.vaults (id, owner_user_id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_couch_projection_queue_deferred_note
    ON app.couch_projection_queue (owner_id, note_id, created_at)
    WHERE status = 'deferred_lease';

CREATE INDEX IF NOT EXISTS idx_couch_projection_queue_deferred_chunks
    ON app.couch_projection_queue (vault_id, status)
    WHERE status = 'deferred_chunks';

ALTER TABLE app.couch_note_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.couch_note_links FORCE ROW LEVEL SECURITY;
ALTER TABLE app.couch_projection_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.couch_projection_queue FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS couch_note_links_owner ON app.couch_note_links;
CREATE POLICY couch_note_links_owner ON app.couch_note_links
    USING (
        app.server_authorized()
        AND owner_id = app.current_user_id()
        AND (app.sync_vault_id() IS NULL OR vault_id = app.sync_vault_id())
    )
    WITH CHECK (
        app.server_authorized()
        AND owner_id = app.current_user_id()
        AND (app.sync_vault_id() IS NULL OR vault_id = app.sync_vault_id())
    );

DROP POLICY IF EXISTS couch_projection_queue_owner ON app.couch_projection_queue;
CREATE POLICY couch_projection_queue_owner ON app.couch_projection_queue
    USING (
        app.server_authorized()
        AND owner_id = app.current_user_id()
        AND (app.sync_vault_id() IS NULL OR vault_id = app.sync_vault_id())
    )
    WITH CHECK (
        app.server_authorized()
        AND owner_id = app.current_user_id()
        AND (app.sync_vault_id() IS NULL OR vault_id = app.sync_vault_id())
    );

REVOKE ALL ON app.couch_note_links FROM PUBLIC;
REVOKE ALL ON app.couch_projection_queue FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.couch_note_links TO synalogue_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.couch_projection_queue TO synalogue_app;
