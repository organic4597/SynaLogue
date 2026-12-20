-- SynaLogue 0007: personal note attachment storage uses app.team_files (see 0015_teamfiles.sql)
-- Executed as synalogue_owner; runtime access is granted explicitly to synalogue_app.

GRANT SELECT, UPDATE (used_bytes) ON TABLE app.user_storage_quotas TO synalogue_app;
