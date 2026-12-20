-- Direct SQL runs as synalogue_app too, so table grants alone cannot protect
-- security state. The server proves its identity with a secret that is never
-- readable by synalogue_app; RLS then requires both that proof and user context.
CREATE TABLE IF NOT EXISTS app.server_config (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    secret_hash bytea NOT NULL,
    rotated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE app.server_config ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.server_config FROM PUBLIC, synalogue_app;

CREATE OR REPLACE FUNCTION app.server_authorized() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, app AS $$
    SELECT EXISTS (
        SELECT 1 FROM app.server_config c
        WHERE c.id
          AND c.secret_hash = sha256(convert_to(coalesce(current_setting('app.server_secret', true), ''), 'UTF8'))
    )
$$;
REVOKE ALL ON FUNCTION app.server_authorized() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.server_authorized() TO synalogue_app, synalogue_owner;

CREATE OR REPLACE FUNCTION app.set_server_secret(p_secret text) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, app AS $$
BEGIN
    IF length(p_secret) < 32 THEN
        RAISE EXCEPTION 'server secret must be at least 32 characters' USING ERRCODE = '22023';
    END IF;
    INSERT INTO app.server_config(id, secret_hash)
    VALUES (true, sha256(convert_to(p_secret, 'UTF8')))
    ON CONFLICT (id) DO UPDATE
        SET secret_hash = EXCLUDED.secret_hash, rotated_at = now();
END;
$$;
REVOKE ALL ON FUNCTION app.set_server_secret(text) FROM PUBLIC, synalogue_app;
GRANT EXECUTE ON FUNCTION app.set_server_secret(text) TO synalogue_owner;

-- SECURITY DEFINER helpers run as the table owner; keep their access explicit
-- now that user tables use FORCE ROW LEVEL SECURITY.
DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'app' LOOP
        EXECUTE format('DROP POLICY IF EXISTS owner_full_access ON app.%I', r.tablename);
        EXECUTE format(
            'CREATE POLICY owner_full_access ON app.%I FOR ALL TO synalogue_owner USING (true) WITH CHECK (true)',
            r.tablename
        );
    END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION app.current_user_id() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, app AS $$
    SELECT id FROM app.users
    WHERE id = nullif(current_setting('app.user_id', true), '')::uuid
      AND state = 'active'
      AND app.server_authorized()
$$;
REVOKE ALL ON FUNCTION app.current_user_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.current_user_id() TO synalogue_app;

-- These tables previously had no RLS. Only the API server may use them.
ALTER TABLE app.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.users FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS users_server_only ON app.users;
CREATE POLICY users_server_only ON app.users FOR ALL TO synalogue_app
    USING (app.server_authorized()) WITH CHECK (app.server_authorized());

ALTER TABLE app.user_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.user_profiles FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS user_profiles_server_only ON app.user_profiles;
CREATE POLICY user_profiles_server_only ON app.user_profiles FOR ALL TO synalogue_app
    USING (app.server_authorized()) WITH CHECK (app.server_authorized());

ALTER TABLE app.user_storage_quotas ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.user_storage_quotas FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS user_storage_quotas_server_only ON app.user_storage_quotas;
CREATE POLICY user_storage_quotas_server_only ON app.user_storage_quotas FOR ALL TO synalogue_app
    USING (app.server_authorized()) WITH CHECK (app.server_authorized());

ALTER TABLE app.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.audit_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS audit_logs_server_only ON app.audit_logs;
CREATE POLICY audit_logs_server_only ON app.audit_logs FOR ALL TO synalogue_app
    USING (app.server_authorized()) WITH CHECK (app.server_authorized());

ALTER TABLE app.signup_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.signup_invites FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS signup_invites_server_only ON app.signup_invites;
CREATE POLICY signup_invites_server_only ON app.signup_invites FOR ALL TO synalogue_app
    USING (app.server_authorized()) WITH CHECK (app.server_authorized());

ALTER TABLE app.signup_invite_redemptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.signup_invite_redemptions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS signup_invite_redemptions_server_only ON app.signup_invite_redemptions;
CREATE POLICY signup_invite_redemptions_server_only ON app.signup_invite_redemptions FOR ALL TO synalogue_app
    USING (app.server_authorized()) WITH CHECK (app.server_authorized());

ALTER TABLE app.auth_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.auth_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS auth_sessions_lookup ON app.auth_sessions;
DROP POLICY IF EXISTS auth_sessions_server_only ON app.auth_sessions;
CREATE POLICY auth_sessions_server_only ON app.auth_sessions FOR ALL TO synalogue_app
    USING (app.server_authorized()) WITH CHECK (app.server_authorized());

-- Remove the abandoned direct-write helpers; they are not part of the API.
DROP TRIGGER IF EXISTS guard_social_membership ON app.social_conversation_members;
DROP FUNCTION IF EXISTS app.guard_social_membership();
DROP FUNCTION IF EXISTS app.stepup_grant(uuid, uuid, bigint);
DROP FUNCTION IF EXISTS app.stepup_revoke();
DROP FUNCTION IF EXISTS app.own_file_quota(bigint, bigint);

-- Restore API-path grants removed by the abandoned draft.
GRANT SELECT, INSERT, DELETE ON app.auth_sessions TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.user_storage_quotas TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.operator_stepup_sessions TO synalogue_app;
GRANT UPDATE (join_seq, role) ON app.social_conversation_members TO synalogue_app;

-- SECURITY DEFINER functions must not become a direct-SQL side door.
CREATE OR REPLACE FUNCTION app.claim_invite(digest bytea, new_user uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, app AS $$
DECLARE invitation app.signup_invites;
BEGIN
    IF NOT app.server_authorized() THEN
        RAISE EXCEPTION 'server_authorization_required' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO invitation FROM app.signup_invites WHERE code_hash = digest FOR UPDATE;
    IF NOT FOUND OR invitation.revoked_at IS NOT NULL OR invitation.expires_at <= clock_timestamp()
       OR invitation.used_count >= invitation.max_uses THEN
        RETURN false;
    END IF;
    INSERT INTO app.signup_invite_redemptions(invite_id, user_id) VALUES (invitation.id, new_user);
    UPDATE app.signup_invites SET used_count = used_count + 1 WHERE id = invitation.id;
    RETURN true;
END;
$$;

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

CREATE OR REPLACE FUNCTION app.oauth_create_state(
    p_state_hash bytea,
    p_provider text,
    p_pkce_verifier text,
    p_invite_hash bytea,
    p_desired_username text,
    p_desired_display_name text,
    p_ttl_seconds integer DEFAULT 600
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, app AS $$
BEGIN
    IF NOT app.server_authorized() THEN
        RAISE EXCEPTION 'server_authorization_required' USING ERRCODE = '42501';
    END IF;
    IF p_ttl_seconds < 60 OR p_ttl_seconds > 900 THEN
        RAISE EXCEPTION 'invalid oauth state ttl';
    END IF;
    DELETE FROM app.oauth_states WHERE expires_at <= now();
    INSERT INTO app.oauth_states (
        state_hash, provider, pkce_verifier, invite_hash,
        desired_username, desired_display_name, expires_at
    ) VALUES (
        p_state_hash, p_provider, p_pkce_verifier, p_invite_hash,
        p_desired_username, p_desired_display_name,
        now() + make_interval(secs => p_ttl_seconds)
    );
END;
$$;

CREATE OR REPLACE FUNCTION app.oauth_consume_state(
    p_state_hash bytea,
    p_provider text
)
RETURNS TABLE (
    pkce_verifier text,
    invite_hash bytea,
    desired_username text,
    desired_display_name text
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, app AS $$
DECLARE
    v_row app.oauth_states%ROWTYPE;
BEGIN
    IF NOT app.server_authorized() THEN
        RAISE EXCEPTION 'server_authorization_required' USING ERRCODE = '42501';
    END IF;
    DELETE FROM app.oauth_states WHERE expires_at <= now();
    DELETE FROM app.oauth_states s
    WHERE s.state_hash = p_state_hash
    RETURNING s.* INTO v_row;
    IF NOT FOUND THEN
        RETURN;
    END IF;
    IF v_row.provider <> p_provider OR v_row.expires_at <= now() THEN
        RETURN;
    END IF;
    pkce_verifier := v_row.pkce_verifier;
    invite_hash := v_row.invite_hash;
    desired_username := v_row.desired_username;
    desired_display_name := v_row.desired_display_name;
    RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION app.oauth_lookup_identity(
    p_provider text,
    p_provider_subject text
)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, app AS $$
    SELECT oi.user_id
    FROM app.oauth_identities oi
    WHERE oi.provider = p_provider
      AND oi.provider_subject = p_provider_subject
      AND app.server_authorized()
    LIMIT 1;
$$;