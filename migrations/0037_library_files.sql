-- Personal 문서함 static files: stored as uploaded, viewed and downloaded,
-- never edited. Bytes count against app.user_storage_quotas (the API keeps
-- used_bytes in step, as for note attachments). Not published to LiveSync.
CREATE TABLE app.library_files (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    owner_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    folder text NOT NULL DEFAULT '' CHECK (octet_length(folder) <= 1024),
    name text NOT NULL CHECK (octet_length(name) BETWEEN 1 AND 255 AND name !~ '[/\\]'),
    content_type text NOT NULL CHECK (char_length(content_type) BETWEEN 1 AND 127),
    size_bytes bigint NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 104857600),
    data bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    trashed_at timestamptz NULL,
    CHECK (octet_length(data) = size_bytes)
);

CREATE UNIQUE INDEX library_files_live_name
    ON app.library_files (owner_id, lower(folder), lower(name))
    WHERE trashed_at IS NULL;
CREATE INDEX library_files_owner ON app.library_files (owner_id, created_at DESC);

ALTER TABLE app.library_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.library_files FORCE ROW LEVEL SECURITY;
-- SECURITY DEFINER functions (account deletion) run as the table owner.
CREATE POLICY owner_full_access ON app.library_files
    FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);
CREATE POLICY library_files_own ON app.library_files
    FOR ALL TO synalogue_app
    USING (owner_id = app.current_user_id())
    WITH CHECK (owner_id = app.current_user_id());

GRANT SELECT, INSERT, DELETE ON app.library_files TO synalogue_app;
GRANT UPDATE (folder, name, updated_at, trashed_at) ON app.library_files TO synalogue_app;

-- Same as 0018, plus app.library_files (the users row is only tombstoned, so
-- the ON DELETE CASCADE above never fires).
CREATE OR REPLACE FUNCTION app.delete_own_account() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, app AS $$
DECLARE
    v_uid uuid := app.current_user_id();
    v_username text;
BEGIN
    IF NOT app.server_authorized() THEN
        RAISE EXCEPTION 'server_authorization_required' USING ERRCODE = '42501';
    END IF;
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'unauthenticated' USING ERRCODE = '28000';
    END IF;

    DELETE FROM app.notification_item_states WHERE user_id = v_uid;
    DELETE FROM app.notification_channel_mutes WHERE user_id = v_uid;
    DELETE FROM app.search_bookmarks WHERE user_id = v_uid;
    DELETE FROM app.workspace_folder_servers WHERE owner_user_id = v_uid;
    DELETE FROM app.workspace_folders WHERE owner_user_id = v_uid;
    DELETE FROM app.personal_tasks WHERE owner_user_id = v_uid;
    DELETE FROM app.user_workspaces WHERE owner_user_id = v_uid;
    DELETE FROM app.note_drafts WHERE user_id = v_uid;
    DELETE FROM app.note_idempotency_keys WHERE actor_id = v_uid;
    DELETE FROM app.catalog_saved_views WHERE owner_id = v_uid;
    DELETE FROM app.note_edit_leases WHERE holder_user_id = v_uid;
    DELETE FROM app.note_shares WHERE grantee_user_id = v_uid;
    DELETE FROM app.team_files WHERE channel_id IS NULL AND uploader_id = v_uid;
    DELETE FROM app.library_files WHERE owner_id = v_uid;
    DELETE FROM app.notes WHERE owner_id = v_uid;
    DELETE FROM app.vaults WHERE owner_user_id = v_uid;
    UPDATE app.user_storage_quotas
       SET used_bytes = 0, reserved_bytes = 0
     WHERE user_id = v_uid;
    DELETE FROM app.oauth_identities WHERE user_id = v_uid;
    DELETE FROM app.auth_sessions WHERE user_id = v_uid;
    DELETE FROM app.operator_stepup_sessions WHERE user_id = v_uid;
    DELETE FROM app.operator_stepup_totp_uses WHERE user_id = v_uid;
    DELETE FROM app.operator_stepup_attempts WHERE user_id = v_uid;
    INSERT INTO app.audit_logs(actor_id, action, target_id)
    VALUES (v_uid, 'account.delete', v_uid);

    v_username := 'deleted_' || substr(md5(gen_random_uuid()::text), 1, 24);
    UPDATE app.user_profiles
       SET username = v_username,
           display_name = '익명 사용자'
     WHERE user_id = v_uid;
    UPDATE app.users
       SET email = NULL,
           password_hash = NULL,
           state = 'deleted',
           deleted_at = now()
     WHERE id = v_uid;
END;
$$;
