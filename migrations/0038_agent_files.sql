-- Which agent uploaded a channel attachment (NULL for people). Scopes files:read
-- and files:write are never in the column defaults: the owner grants them.
ALTER TABLE app.team_files
    ADD COLUMN agent_session_id uuid NULL REFERENCES app.agent_sessions(id) ON DELETE SET NULL;
