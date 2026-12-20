CREATE TABLE app.user_profiles(
 user_id uuid PRIMARY KEY REFERENCES app.users,
 username text UNIQUE NOT NULL CHECK(username ~ '^[a-z0-9_]{3,32}$'),
 display_name text NOT NULL CHECK(length(trim(display_name)) BETWEEN 1 AND 60),
 operator boolean NOT NULL DEFAULT false
);
CREATE TABLE app.user_storage_quotas(
 user_id uuid PRIMARY KEY REFERENCES app.users,
 quota_bytes bigint NOT NULL DEFAULT 2000000000 CHECK(quota_bytes>0),
 used_bytes bigint NOT NULL DEFAULT 0 CHECK(used_bytes>=0),
 reserved_bytes bigint NOT NULL DEFAULT 0 CHECK(reserved_bytes>=0)
);
CREATE TABLE app.user_workspaces(
 id uuid PRIMARY KEY DEFAULT uuidv7(), owner_user_id uuid NOT NULL REFERENCES app.users,
 name text NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 60),sort_key int NOT NULL DEFAULT 0
);
CREATE TABLE app.auth_sessions(
 id uuid PRIMARY KEY DEFAULT uuidv7(), user_id uuid NOT NULL REFERENCES app.users,
 token_hash bytea NOT NULL UNIQUE, expires_at timestamptz NOT NULL DEFAULT now()+interval '7 days'
);
CREATE INDEX ON app.auth_sessions(user_id);
CREATE TABLE app.audit_logs(
 id uuid PRIMARY KEY DEFAULT uuidv7(), actor_id uuid REFERENCES app.users, action text NOT NULL,
 target_id uuid, occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON app.audit_logs(occurred_at);
ALTER TABLE app.user_workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.user_workspaces FORCE ROW LEVEL SECURITY;
CREATE POLICY own_workspace ON app.user_workspaces USING(owner_user_id=(SELECT app.current_user_id()));
CREATE POLICY personal_create ON app.vaults FOR INSERT TO synalogue_app WITH CHECK(owner_user_id=(SELECT app.current_user_id()));
GRANT INSERT ON app.vaults TO synalogue_app;
GRANT SELECT,INSERT,UPDATE,DELETE ON app.user_workspaces TO synalogue_app;
GRANT SELECT,INSERT,DELETE ON app.auth_sessions TO synalogue_app;
GRANT SELECT,INSERT ON app.audit_logs,app.signup_invites TO synalogue_app;
GRANT UPDATE(revoked_at) ON app.signup_invites TO synalogue_app;
GRANT SELECT,INSERT(email,password_hash),UPDATE(state) ON app.users TO synalogue_app;
GRANT SELECT,INSERT(user_id,username,display_name) ON app.user_profiles TO synalogue_app;
GRANT SELECT,INSERT,UPDATE ON app.user_storage_quotas TO synalogue_app;
