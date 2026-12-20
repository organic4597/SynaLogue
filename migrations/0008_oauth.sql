CREATE TABLE app.oauth_states (
    state_hash bytea PRIMARY KEY
        CHECK (octet_length(state_hash) = 32),
    provider text NOT NULL
        CHECK (provider IN ('google', 'github')),
    pkce_verifier text NOT NULL
        CHECK (length(pkce_verifier) BETWEEN 43 AND 128),
    invite_hash bytea
        CHECK (invite_hash IS NULL OR octet_length(invite_hash) BETWEEN 16 AND 64),
    desired_username text
        CHECK (
            desired_username IS NULL
            OR (
                length(desired_username) BETWEEN 3 AND 32
                AND desired_username = lower(desired_username)
            )
        ),
    desired_display_name text
        CHECK (
            desired_display_name IS NULL
            OR length(desired_display_name) BETWEEN 1 AND 80
        ),
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL
        CHECK (expires_at > created_at)
);

CREATE INDEX oauth_states_expires_at_idx
    ON app.oauth_states (expires_at);

ALTER TABLE app.oauth_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.oauth_states FORCE ROW LEVEL SECURITY;

CREATE POLICY oauth_states_owner_all
    ON app.oauth_states
    FOR ALL
    TO synalogue_owner
    USING (true)
    WITH CHECK (true);

REVOKE ALL ON TABLE app.oauth_states FROM PUBLIC, synalogue_app;

CREATE TABLE app.oauth_identities (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    user_id uuid NOT NULL
        REFERENCES app.users(id) ON DELETE CASCADE,
    provider text NOT NULL
        CHECK (provider IN ('google', 'github')),
    provider_subject text NOT NULL
        CHECK (length(provider_subject) BETWEEN 1 AND 255),
    email text NOT NULL
        CHECK (length(email) BETWEEN 3 AND 320 AND email = lower(email)),
    email_verified boolean NOT NULL
        CHECK (email_verified = true),
    created_at timestamptz NOT NULL DEFAULT now(),
    last_login_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT oauth_identities_provider_subject_uniq
        UNIQUE (provider, provider_subject),
    CONSTRAINT oauth_identities_user_provider_uniq
        UNIQUE (user_id, provider)
);

ALTER TABLE app.oauth_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.oauth_identities FORCE ROW LEVEL SECURITY;

CREATE POLICY oauth_identities_owner_all
    ON app.oauth_identities
    FOR ALL
    TO synalogue_owner
    USING (true)
    WITH CHECK (true);

CREATE POLICY oauth_identities_select_own
    ON app.oauth_identities
    FOR SELECT
    TO synalogue_app
    USING (user_id = app.current_user_id());

CREATE POLICY oauth_identities_insert_own
    ON app.oauth_identities
    FOR INSERT
    TO synalogue_app
    WITH CHECK (user_id = app.current_user_id());

CREATE POLICY oauth_identities_update_own
    ON app.oauth_identities
    FOR UPDATE
    TO synalogue_app
    USING (user_id = app.current_user_id())
    WITH CHECK (user_id = app.current_user_id());

REVOKE ALL ON TABLE app.oauth_identities FROM PUBLIC, synalogue_app;
GRANT SELECT, INSERT, UPDATE ON TABLE app.oauth_identities TO synalogue_app;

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
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
BEGIN
    IF p_ttl_seconds < 60 OR p_ttl_seconds > 900 THEN
        RAISE EXCEPTION 'invalid oauth state ttl';
    END IF;

    DELETE FROM app.oauth_states
    WHERE expires_at <= now();

    INSERT INTO app.oauth_states (
        state_hash,
        provider,
        pkce_verifier,
        invite_hash,
        desired_username,
        desired_display_name,
        expires_at
    )
    VALUES (
        p_state_hash,
        p_provider,
        p_pkce_verifier,
        p_invite_hash,
        p_desired_username,
        p_desired_display_name,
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
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_row app.oauth_states%ROWTYPE;
BEGIN
    DELETE FROM app.oauth_states
    WHERE expires_at <= now();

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
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
    SELECT oi.user_id
    FROM app.oauth_identities oi
    WHERE oi.provider = p_provider
      AND oi.provider_subject = p_provider_subject
    LIMIT 1;
$$;

REVOKE ALL ON FUNCTION app.oauth_create_state(bytea, text, text, bytea, text, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.oauth_consume_state(bytea, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.oauth_lookup_identity(text, text) FROM PUBLIC;

GRANT USAGE ON SCHEMA app TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.oauth_create_state(bytea, text, text, bytea, text, text, integer) TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.oauth_consume_state(bytea, text) TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.oauth_lookup_identity(text, text) TO synalogue_app;
