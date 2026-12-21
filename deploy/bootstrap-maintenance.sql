\set ON_ERROR_STOP on
GRANT USAGE ON SCHEMA app TO synalogue_maintenance;
GRANT SELECT, UPDATE, DELETE ON app.notes TO synalogue_maintenance;
GRANT SELECT, DELETE ON app.team_files TO synalogue_maintenance;
GRANT SELECT ON app.user_storage_quotas TO synalogue_maintenance;
GRANT UPDATE (used_bytes) ON app.user_storage_quotas TO synalogue_maintenance;
GRANT SELECT, DELETE ON app.note_drafts, app.audit_logs, app.auth_sessions TO synalogue_maintenance;
GRANT SELECT, DELETE ON app.agent_auth_codes, app.agent_tokens, app.agent_inbox_events, app.agent_rate_events TO synalogue_maintenance;
