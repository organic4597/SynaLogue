-- 0025_sync_credentials.sql
-- Phase 3 (Task 5): Scoped, revocable per-vault LiveSync credentials.
-- Plaintext token (`sls_<prefix>_<secret>`) is displayed once on creation; only SHA-256 is stored.
-- Independent of web/admin passwords and sessions.

CREATE TABLE app.sync_credentials (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    user_id uuid NOT NULL,
    vault_id uuid NOT NULL,
    label text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 80),
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    prefix text NOT NULL CHECK (prefix ~ '^[a-z0-9]{8,16}$'),
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz NULL,
    revoked_at timestamptz NULL,
    CONSTRAINT sync_credentials_vault_fk
        FOREIGN KEY (vault_id, user_id)
        REFERENCES app.vaults (id, owner_user_id)
        ON DELETE CASCADE,
    UNIQUE (vault_id, prefix)
);

CREATE INDEX idx_sync_credentials_user_active
    ON app.sync_credentials (user_id, created_at DESC)
    WHERE revoked_at IS NULL;

ALTER TABLE app.sync_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.sync_credentials FORCE ROW LEVEL SECURITY;

CREATE POLICY owner_full_access ON app.sync_credentials
    FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);

-- Native web sessions can manage only their own credentials (never foreign users).
CREATE POLICY sync_credentials_owner_manage ON app.sync_credentials
    FOR ALL TO synalogue_app
    USING (app.server_authorized() AND user_id = app.current_user_id())
    WITH CHECK (app.server_authorized() AND user_id = app.current_user_id());

REVOKE ALL ON app.sync_credentials FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON app.sync_credentials TO synalogue_app;

-- Controlled lookup function for sync-token authentication (does not expose token_hash).
CREATE OR REPLACE FUNCTION app.resolve_sync_credential(p_token_hash bytea)
RETURNS TABLE (
    credential_id uuid,
    user_id uuid,
    vault_id uuid,
    db_name text,
    prefix text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_cred_id uuid;
    v_uid uuid;
    v_vid uuid;
    v_db text;
    v_prefix text;
BEGIN
    IF NOT app.server_authorized() THEN
        RAISE EXCEPTION 'server authorization required' USING ERRCODE = '42501';
    END IF;
    IF p_token_hash IS NULL OR octet_length(p_token_hash) <> 32 THEN
        RETURN;
    END IF;

    SELECT c.id, c.user_id, c.vault_id, d.db_name, c.prefix
      INTO v_cred_id, v_uid, v_vid, v_db, v_prefix
      FROM app.sync_credentials c
      JOIN app.users u
        ON u.id = c.user_id AND u.state = 'active'
      JOIN app.vaults v
        ON v.id = c.vault_id AND v.owner_user_id = c.user_id
      JOIN app.couch_databases d
        ON d.vault_id = c.vault_id AND d.owner_id = c.user_id
     WHERE c.token_hash = p_token_hash
       AND c.revoked_at IS NULL;

    IF v_cred_id IS NULL THEN
        RETURN;
    END IF;

    UPDATE app.sync_credentials
       SET last_used_at = now()
     WHERE id = v_cred_id;

    credential_id := v_cred_id;
    user_id := v_uid;
    vault_id := v_vid;
    db_name := v_db;
    prefix := v_prefix;
    RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION app.resolve_sync_credential(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_sync_credential(bytea) TO synalogue_app;

-- Safe metadata projection for web management UI (returns db_name without exposing couch_databases RLS)
CREATE OR REPLACE FUNCTION app.list_my_sync_credentials()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'id', c.id,
                'vault_id', c.vault_id,
                'db_name', d.db_name,
                'label', c.label,
                'prefix', c.prefix,
                'created_at', c.created_at,
                'last_used_at', c.last_used_at,
                'revoked_at', c.revoked_at
            )
            ORDER BY (c.revoked_at IS NOT NULL) ASC, c.created_at DESC
        ),
        '[]'::jsonb
    )
    FROM app.sync_credentials c
    JOIN app.couch_databases d
      ON d.vault_id = c.vault_id AND d.owner_id = c.user_id
    WHERE app.server_authorized()
      AND c.user_id = app.current_user_id();
$$;
REVOKE ALL ON FUNCTION app.list_my_sync_credentials() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.list_my_sync_credentials() TO synalogue_app;
