-- Operator per-session TOTP step-up: session grants, replay ledger, and throttle state.
-- Secrets stay in the environment (SYNALOGUE_TOTP_<uuid without dashes>); nothing secret is stored here.

CREATE TABLE IF NOT EXISTS app.operator_stepup_sessions (
    session_id uuid PRIMARY KEY REFERENCES app.auth_sessions(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    verified_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL CHECK (expires_at > verified_at),
    revoked_at timestamptz
);

CREATE INDEX IF NOT EXISTS operator_stepup_sessions_active_idx
    ON app.operator_stepup_sessions (user_id, expires_at DESC)
    WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS app.operator_stepup_totp_uses (
    user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    time_step bigint NOT NULL CHECK (time_step >= 0),
    session_id uuid REFERENCES app.auth_sessions(id) ON DELETE SET NULL,
    used_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, time_step)
);

CREATE TABLE IF NOT EXISTS app.operator_stepup_attempts (
    user_id uuid PRIMARY KEY REFERENCES app.users(id) ON DELETE CASCADE,
    failed_count integer NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
    window_started_at timestamptz NOT NULL DEFAULT now(),
    locked_until timestamptz,
    last_attempt_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE app.operator_stepup_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.operator_stepup_sessions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS operator_stepup_sessions_self ON app.operator_stepup_sessions;
CREATE POLICY operator_stepup_sessions_self ON app.operator_stepup_sessions
    FOR ALL
    TO synalogue_app
    USING (
        user_id = app.current_user_id()
        AND EXISTS (
            SELECT 1 FROM app.user_profiles p
            WHERE p.user_id = app.current_user_id() AND p.operator
        )
    )
    WITH CHECK (
        user_id = app.current_user_id()
        AND session_id = nullif(current_setting('app.session_id', true), '')::uuid
        AND EXISTS (
            SELECT 1 FROM app.user_profiles p
            WHERE p.user_id = app.current_user_id() AND p.operator
        )
    );

ALTER TABLE app.operator_stepup_totp_uses ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.operator_stepup_totp_uses FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS operator_stepup_totp_uses_self ON app.operator_stepup_totp_uses;
CREATE POLICY operator_stepup_totp_uses_self ON app.operator_stepup_totp_uses
    FOR ALL
    TO synalogue_app
    USING (
        user_id = app.current_user_id()
        AND EXISTS (
            SELECT 1 FROM app.user_profiles p
            WHERE p.user_id = app.current_user_id() AND p.operator
        )
    )
    WITH CHECK (
        user_id = app.current_user_id()
        AND (session_id IS NULL OR session_id = nullif(current_setting('app.session_id', true), '')::uuid)
        AND EXISTS (
            SELECT 1 FROM app.user_profiles p
            WHERE p.user_id = app.current_user_id() AND p.operator
        )
    );

ALTER TABLE app.operator_stepup_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.operator_stepup_attempts FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS operator_stepup_attempts_self ON app.operator_stepup_attempts;
CREATE POLICY operator_stepup_attempts_self ON app.operator_stepup_attempts
    FOR ALL
    TO synalogue_app
    USING (
        user_id = app.current_user_id()
        AND EXISTS (
            SELECT 1 FROM app.user_profiles p
            WHERE p.user_id = app.current_user_id() AND p.operator
        )
    )
    WITH CHECK (
        user_id = app.current_user_id()
        AND EXISTS (
            SELECT 1 FROM app.user_profiles p
            WHERE p.user_id = app.current_user_id() AND p.operator
        )
    );

REVOKE ALL ON app.operator_stepup_sessions FROM PUBLIC;
REVOKE ALL ON app.operator_stepup_totp_uses FROM PUBLIC;
REVOKE ALL ON app.operator_stepup_attempts FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE ON app.operator_stepup_sessions TO synalogue_app;
GRANT SELECT, INSERT ON app.operator_stepup_totp_uses TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.operator_stepup_attempts TO synalogue_app;
