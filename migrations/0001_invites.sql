CREATE SCHEMA app;
GRANT USAGE ON SCHEMA app TO synalogue_app;

CREATE TABLE app.users (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    email text,
    password_hash text,
    state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','suspended','deleted')),
    created_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    CHECK (state <> 'deleted' OR (email IS NULL AND password_hash IS NULL AND deleted_at IS NOT NULL))
);
CREATE UNIQUE INDEX users_email ON app.users (lower(email));

CREATE TABLE app.signup_invites (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    code_hash bytea NOT NULL UNIQUE CHECK (octet_length(code_hash) = 32),
    max_uses integer NOT NULL CHECK (max_uses > 0),
    used_count integer NOT NULL DEFAULT 0 CHECK (used_count BETWEEN 0 AND max_uses),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    created_by uuid NOT NULL REFERENCES app.users
);
CREATE TABLE app.signup_invite_redemptions (
    invite_id uuid REFERENCES app.signup_invites,
    user_id uuid NOT NULL UNIQUE REFERENCES app.users,
    redeemed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (invite_id, user_id)
);

-- Call inside the signup transaction. Roll back the new user on false.
CREATE FUNCTION app.claim_invite(digest bytea, new_user uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, app AS $$
DECLARE invitation app.signup_invites;
BEGIN
    SELECT * INTO invitation FROM app.signup_invites WHERE code_hash = digest FOR UPDATE;
    IF NOT FOUND OR invitation.revoked_at IS NOT NULL OR invitation.expires_at <= clock_timestamp()
       OR invitation.used_count >= invitation.max_uses THEN
        RETURN false;
    END IF;
    INSERT INTO app.signup_invite_redemptions(invite_id,user_id) VALUES (invitation.id,new_user);
    UPDATE app.signup_invites SET used_count = used_count + 1 WHERE id = invitation.id;
    RETURN true;
END $$;
REVOKE ALL ON FUNCTION app.claim_invite(bytea,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.claim_invite(bytea,uuid) TO synalogue_app;
