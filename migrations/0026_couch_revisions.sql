-- 0024_couch_revisions.sql
-- Phase 3 (Task 5): CouchDB protocol revision store, per-vault commit-order sequences,
-- derived document winner cache, and durable _local/* checkpoints.
-- Strictly isolated from native web sessions via app.sync_vault_id() + forced RLS.

CREATE OR REPLACE FUNCTION app.sync_vault_id() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, app AS $$
    SELECT CASE
        WHEN app.server_authorized()
        THEN nullif(current_setting('app.sync_vault_id', true), '')::uuid
        ELSE NULL
    END
$$;
REVOKE ALL ON FUNCTION app.sync_vault_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.sync_vault_id() TO synalogue_app;

-- 1. Opaque per-vault CouchDB database descriptor
CREATE TABLE app.couch_databases (
    vault_id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    db_name text NOT NULL UNIQUE CHECK (db_name ~ '^[a-z][a-z0-9_]{7,63}$'),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT couch_databases_vault_fk
        FOREIGN KEY (vault_id, owner_id)
        REFERENCES app.vaults (id, owner_user_id)
        ON DELETE CASCADE
);

-- 2. Per-vault monotonic commit-order sequence counter (locked FOR UPDATE on revision writes)
CREATE TABLE app.couch_sequences (
    vault_id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    next_seq bigint NOT NULL DEFAULT 1 CHECK (next_seq >= 1),
    CONSTRAINT couch_sequences_vault_fk
        FOREIGN KEY (vault_id, owner_id)
        REFERENCES app.vaults (id, owner_user_id)
        ON DELETE CASCADE
);

-- 3. Derived winner metadata cache (protocol metadata only; never authoritative merge winner)
CREATE TABLE app.couch_documents (
    vault_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    doc_id text NOT NULL CHECK (char_length(doc_id) BETWEEN 1 AND 512 AND left(doc_id, 7) <> '_local/'),
    winner_rev text NOT NULL CHECK (winner_rev ~ '^[1-9][0-9]*-[0-9a-f]{32}$'),
    winner_depth integer NOT NULL CHECK (winner_depth >= 1),
    deleted boolean NOT NULL DEFAULT false,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (vault_id, doc_id),
    CONSTRAINT couch_documents_vault_fk
        FOREIGN KEY (vault_id, owner_id)
        REFERENCES app.vaults (id, owner_user_id)
        ON DELETE CASCADE
);

-- 4. Full revision tree (leaves, branches, tombstones, and body=NULL ancestor stubs)
CREATE TABLE app.couch_revisions (
    vault_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    doc_id text NOT NULL CHECK (char_length(doc_id) BETWEEN 1 AND 512 AND left(doc_id, 7) <> '_local/'),
    rev text NOT NULL CHECK (rev ~ '^[1-9][0-9]*-[0-9a-f]{32}$'),
    parent_rev text NULL CHECK (parent_rev IS NULL OR parent_rev ~ '^[1-9][0-9]*-[0-9a-f]{32}$'),
    depth integer NOT NULL CHECK (depth >= 1),
    body jsonb NULL CHECK (body IS NULL OR jsonb_typeof(body) = 'object'),
    deleted boolean NOT NULL DEFAULT false,
    local_seq bigint NOT NULL CHECK (local_seq >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (vault_id, doc_id, rev),
    UNIQUE (vault_id, local_seq),
    CONSTRAINT couch_revisions_vault_fk
        FOREIGN KEY (vault_id, owner_id)
        REFERENCES app.vaults (id, owner_user_id)
        ON DELETE CASCADE,
    CONSTRAINT couch_revisions_parent_fk
        FOREIGN KEY (vault_id, doc_id, parent_rev)
        REFERENCES app.couch_revisions (vault_id, doc_id, rev)
);

CREATE INDEX idx_couch_revisions_winner
    ON app.couch_revisions (vault_id, doc_id, depth DESC, rev DESC);
CREATE INDEX idx_couch_revisions_parent
    ON app.couch_revisions (vault_id, doc_id, parent_rev)
    WHERE parent_rev IS NOT NULL;
CREATE INDEX idx_couch_revisions_changes
    ON app.couch_revisions (vault_id, local_seq ASC);

-- 5. Durable _local/* replication checkpoints (excluded from _changes and replication)
CREATE TABLE app.couch_local_docs (
    vault_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    doc_id text NOT NULL CHECK (char_length(doc_id) BETWEEN 8 AND 512 AND left(doc_id, 7) = '_local/'),
    rev text NOT NULL DEFAULT '0-1' CHECK (char_length(rev) BETWEEN 1 AND 64),
    body jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object'),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (vault_id, doc_id),
    CONSTRAINT couch_local_docs_vault_fk
        FOREIGN KEY (vault_id, owner_id)
        REFERENCES app.vaults (id, owner_user_id)
        ON DELETE CASCADE
);

-- Controlled bootstrap helper callable by vault owner to provision opaque db_name + sequence row
-- without exposing couch_revisions/couch_documents to web sessions.
CREATE OR REPLACE FUNCTION app.ensure_couch_database(p_vault_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_uid uuid;
    v_db_name text;
BEGIN
    IF NOT app.server_authorized() THEN
        RAISE EXCEPTION 'server authorization required' USING ERRCODE = '42501';
    END IF;
    v_uid := app.current_user_id();
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'active user required' USING ERRCODE = '42501';
    END IF;

    PERFORM 1
      FROM app.vaults v
     WHERE v.id = p_vault_id
       AND v.owner_user_id = v_uid
     FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'vault not owned by active user' USING ERRCODE = '42501';
    END IF;

    SELECT d.db_name
      INTO v_db_name
      FROM app.couch_databases d
     WHERE d.vault_id = p_vault_id;

    IF v_db_name IS NULL THEN
        v_db_name := 'v_' || replace(gen_random_uuid()::text, '-', '');
        INSERT INTO app.couch_databases (vault_id, owner_id, db_name)
        VALUES (p_vault_id, v_uid, v_db_name)
        ON CONFLICT (vault_id) DO NOTHING;

        SELECT d.db_name
          INTO v_db_name
          FROM app.couch_databases d
         WHERE d.vault_id = p_vault_id;
    END IF;

    INSERT INTO app.couch_sequences (vault_id, owner_id, next_seq)
    VALUES (p_vault_id, v_uid, 1)
    ON CONFLICT (vault_id) DO NOTHING;

    RETURN v_db_name;
END
$$;
REVOKE ALL ON FUNCTION app.ensure_couch_database(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ensure_couch_database(uuid) TO synalogue_app;

-- Forced RLS on all 5 CouchDB protocol tables: require server_authorized + owner_id + sync_vault_id
ALTER TABLE app.couch_databases ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.couch_databases FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_full_access ON app.couch_databases
    FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);
CREATE POLICY couch_databases_sync_access ON app.couch_databases
    FOR ALL TO synalogue_app
    USING (
        app.server_authorized()
        AND owner_id = app.current_user_id()
        AND vault_id = app.sync_vault_id()
    )
    WITH CHECK (
        app.server_authorized()
        AND owner_id = app.current_user_id()
        AND vault_id = app.sync_vault_id()
    );

ALTER TABLE app.couch_sequences ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.couch_sequences FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_full_access ON app.couch_sequences
    FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);
CREATE POLICY couch_sequences_sync_access ON app.couch_sequences
    FOR ALL TO synalogue_app
    USING (
        app.server_authorized()
        AND owner_id = app.current_user_id()
        AND vault_id = app.sync_vault_id()
    )
    WITH CHECK (
        app.server_authorized()
        AND owner_id = app.current_user_id()
        AND vault_id = app.sync_vault_id()
    );

ALTER TABLE app.couch_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.couch_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_full_access ON app.couch_documents
    FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);
CREATE POLICY couch_documents_sync_access ON app.couch_documents
    FOR ALL TO synalogue_app
    USING (
        app.server_authorized()
        AND owner_id = app.current_user_id()
        AND vault_id = app.sync_vault_id()
    )
    WITH CHECK (
        app.server_authorized()
        AND owner_id = app.current_user_id()
        AND vault_id = app.sync_vault_id()
    );

ALTER TABLE app.couch_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.couch_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_full_access ON app.couch_revisions
    FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);
CREATE POLICY couch_revisions_sync_access ON app.couch_revisions
    FOR ALL TO synalogue_app
    USING (
        app.server_authorized()
        AND owner_id = app.current_user_id()
        AND vault_id = app.sync_vault_id()
    )
    WITH CHECK (
        app.server_authorized()
        AND owner_id = app.current_user_id()
        AND vault_id = app.sync_vault_id()
    );

ALTER TABLE app.couch_local_docs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.couch_local_docs FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_full_access ON app.couch_local_docs
    FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);
CREATE POLICY couch_local_docs_sync_access ON app.couch_local_docs
    FOR ALL TO synalogue_app
    USING (
        app.server_authorized()
        AND owner_id = app.current_user_id()
        AND vault_id = app.sync_vault_id()
    )
    WITH CHECK (
        app.server_authorized()
        AND owner_id = app.current_user_id()
        AND vault_id = app.sync_vault_id()
    );

REVOKE ALL ON app.couch_databases, app.couch_sequences, app.couch_documents, app.couch_revisions, app.couch_local_docs FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON app.couch_databases TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.couch_sequences TO synalogue_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.couch_documents TO synalogue_app;
GRANT SELECT, INSERT ON app.couch_revisions TO synalogue_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.couch_local_docs TO synalogue_app;
