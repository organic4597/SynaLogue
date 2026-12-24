-- Friend-only presence with automatic heartbeat freshness and manual modes.
CREATE TABLE app.user_presence (
    user_id uuid PRIMARY KEY REFERENCES app.users(id) ON DELETE CASCADE,
    mode text NOT NULL DEFAULT 'auto'
        CHECK (mode IN ('auto', 'online', 'away', 'dnd', 'invisible')),
    last_seen_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE app.user_presence ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.user_presence FORCE ROW LEVEL SECURITY;

CREATE POLICY owner_full_access ON app.user_presence
    FOR ALL TO synalogue_owner
    USING (true) WITH CHECK (true);

CREATE POLICY user_presence_self_all ON app.user_presence
    FOR ALL TO synalogue_app
    USING (app.server_authorized() AND user_id = app.current_user_id())
    WITH CHECK (app.server_authorized() AND user_id = app.current_user_id());

CREATE POLICY user_presence_friend_select ON app.user_presence
    FOR SELECT TO synalogue_app
    USING (
        app.server_authorized()
        AND EXISTS (
            SELECT 1 FROM app.users u
            WHERE u.id = user_id AND u.state = 'active'
        )
        AND EXISTS (
            SELECT 1 FROM app.social_friendships f
            WHERE f.user_low = LEAST(app.current_user_id(), user_id)
              AND f.user_high = GREATEST(app.current_user_id(), user_id)
        )
        AND NOT EXISTS (
            SELECT 1 FROM app.social_blocks b
            WHERE (b.blocker_id = app.current_user_id() AND b.blocked_id = user_id)
               OR (b.blocker_id = user_id AND b.blocked_id = app.current_user_id())
        )
    );

GRANT SELECT, INSERT, UPDATE, DELETE ON app.user_presence TO synalogue_app;

CREATE OR REPLACE FUNCTION app.presence_status(p_mode text, p_last_seen_at timestamptz)
RETURNS text
LANGUAGE sql STABLE
SET search_path = pg_catalog, app
AS $$
    SELECT CASE
        WHEN p_mode IS NULL OR p_mode = 'invisible' THEN 'offline'
        WHEN p_last_seen_at IS NULL
             OR p_last_seen_at < now() - interval '90 seconds' THEN 'offline'
        WHEN p_mode = 'auto' THEN 'online'
        WHEN p_mode IN ('online', 'away', 'dnd') THEN p_mode
        ELSE 'offline'
    END
$$;

REVOKE ALL ON FUNCTION app.presence_status(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.presence_status(text, timestamptz)
    TO synalogue_app, synalogue_owner;

-- users rows are tombstoned instead of deleted, so ON DELETE CASCADE is not
-- enough when an account is erased.
CREATE OR REPLACE FUNCTION app.clear_user_presence_on_account_delete()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
BEGIN
    DELETE FROM app.user_presence WHERE user_id = OLD.id;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app.clear_user_presence_on_account_delete() FROM PUBLIC;

CREATE TRIGGER user_presence_clear_on_account_delete
AFTER UPDATE OF state ON app.users
FOR EACH ROW
WHEN (OLD.state IS DISTINCT FROM NEW.state AND NEW.state = 'deleted')
EXECUTE FUNCTION app.clear_user_presence_on_account_delete();