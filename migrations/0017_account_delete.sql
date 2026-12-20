-- Account deletion: self-service tombstone. Personal data is removed while
-- the users row and team/social authored records remain behind an anonymous profile.

CREATE OR REPLACE FUNCTION app.delete_own_account()
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_uid uuid := app.current_user_id();
    v_username text;
BEGIN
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

REVOKE ALL ON FUNCTION app.delete_own_account() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.delete_own_account() TO synalogue_app;

GRANT UPDATE(email, password_hash, state, deleted_at) ON app.users TO synalogue_app;
GRANT UPDATE(username, display_name) ON app.user_profiles TO synalogue_app;

GRANT DELETE ON app.oauth_identities TO synalogue_app;
CREATE POLICY oauth_identities_delete_own ON app.oauth_identities
    FOR DELETE TO synalogue_app
    USING (user_id = app.current_user_id());

CREATE POLICY note_edit_leases_delete_holder ON app.note_edit_leases
    FOR DELETE TO synalogue_app
    USING (holder_user_id = app.current_user_id());

CREATE POLICY note_shares_delete_grantee ON app.note_shares
    FOR DELETE TO synalogue_app
    USING (grantee_user_id = app.current_user_id());

GRANT DELETE ON app.vaults TO synalogue_app;
CREATE POLICY vaults_delete_own ON app.vaults
    FOR DELETE TO synalogue_app
    USING (owner_user_id = app.current_user_id());

GRANT DELETE ON app.operator_stepup_sessions TO synalogue_app;
GRANT DELETE ON app.operator_stepup_totp_uses TO synalogue_app;
GRANT DELETE ON app.operator_stepup_attempts TO synalogue_app;
