CREATE TABLE app.vaults (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    owner_user_id uuid NOT NULL REFERENCES app.users,
    approval_required boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX vaults_owner ON app.vaults (owner_user_id);

CREATE FUNCTION app.current_user_id() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, app AS $$
    SELECT id FROM app.users
    WHERE id = nullif(current_setting('app.user_id', true), '')::uuid AND state = 'active'
$$;
REVOKE ALL ON FUNCTION app.current_user_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.current_user_id() TO synalogue_app;

ALTER TABLE app.vaults ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.vaults FORCE ROW LEVEL SECURITY;
CREATE POLICY personal_read ON app.vaults FOR SELECT TO synalogue_app
    USING (owner_user_id = (SELECT app.current_user_id()));
GRANT SELECT ON app.vaults TO synalogue_app;
