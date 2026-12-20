CREATE TABLE IF NOT EXISTS app.notification_item_states (
    user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('mention', 'reply', 'task', 'friend_request')),
    source_id uuid NOT NULL,
    is_read boolean NOT NULL DEFAULT true,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, kind, source_id)
);

CREATE INDEX IF NOT EXISTS idx_notification_item_states_user_updated
    ON app.notification_item_states (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS app.notification_channel_mutes (
    user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    channel_id uuid NOT NULL REFERENCES app.team_channels(id) ON DELETE CASCADE,
    muted_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, channel_id)
);

CREATE INDEX IF NOT EXISTS idx_notification_channel_mutes_channel
    ON app.notification_channel_mutes (channel_id);

ALTER TABLE app.notification_item_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.notification_item_states FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS notification_item_states_self_select ON app.notification_item_states;
CREATE POLICY notification_item_states_self_select
    ON app.notification_item_states
    FOR SELECT
    TO synalogue_app
    USING (user_id = app.current_user_id());

DROP POLICY IF EXISTS notification_item_states_self_insert ON app.notification_item_states;
CREATE POLICY notification_item_states_self_insert
    ON app.notification_item_states
    FOR INSERT
    TO synalogue_app
    WITH CHECK (user_id = app.current_user_id());

DROP POLICY IF EXISTS notification_item_states_self_update ON app.notification_item_states;
CREATE POLICY notification_item_states_self_update
    ON app.notification_item_states
    FOR UPDATE
    TO synalogue_app
    USING (user_id = app.current_user_id())
    WITH CHECK (user_id = app.current_user_id());

DROP POLICY IF EXISTS notification_item_states_self_delete ON app.notification_item_states;
CREATE POLICY notification_item_states_self_delete
    ON app.notification_item_states
    FOR DELETE
    TO synalogue_app
    USING (user_id = app.current_user_id());

ALTER TABLE app.notification_channel_mutes ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.notification_channel_mutes FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS notification_channel_mutes_self_select ON app.notification_channel_mutes;
CREATE POLICY notification_channel_mutes_self_select
    ON app.notification_channel_mutes
    FOR SELECT
    TO synalogue_app
    USING (user_id = app.current_user_id());

DROP POLICY IF EXISTS notification_channel_mutes_self_insert ON app.notification_channel_mutes;
CREATE POLICY notification_channel_mutes_self_insert
    ON app.notification_channel_mutes
    FOR INSERT
    TO synalogue_app
    WITH CHECK (user_id = app.current_user_id());

DROP POLICY IF EXISTS notification_channel_mutes_self_update ON app.notification_channel_mutes;
CREATE POLICY notification_channel_mutes_self_update
    ON app.notification_channel_mutes
    FOR UPDATE
    TO synalogue_app
    USING (user_id = app.current_user_id())
    WITH CHECK (user_id = app.current_user_id());

DROP POLICY IF EXISTS notification_channel_mutes_self_delete ON app.notification_channel_mutes;
CREATE POLICY notification_channel_mutes_self_delete
    ON app.notification_channel_mutes
    FOR DELETE
    TO synalogue_app
    USING (user_id = app.current_user_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON app.notification_item_states TO synalogue_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.notification_channel_mutes TO synalogue_app;
