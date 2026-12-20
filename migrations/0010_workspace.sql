CREATE TABLE app.workspace_folders (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    workspace_id uuid NOT NULL REFERENCES app.user_workspaces(id) ON DELETE CASCADE,
    owner_user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
    sort_key integer NOT NULL DEFAULT 0,
    collapsed boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.workspace_folder_servers (
    folder_id uuid NOT NULL REFERENCES app.workspace_folders(id) ON DELETE CASCADE,
    server_id uuid NOT NULL REFERENCES app.team_servers(id) ON DELETE CASCADE,
    owner_user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    sort_key integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (folder_id, server_id)
);

CREATE TABLE app.personal_tasks (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    owner_user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
    done boolean NOT NULL DEFAULT false,
    due_date date,
    completed_at timestamptz,
    sort_key integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_workspace_folders_owner_sort ON app.workspace_folders (owner_user_id, workspace_id, sort_key, id);
CREATE INDEX idx_workspace_folder_servers_folder_sort ON app.workspace_folder_servers (owner_user_id, folder_id, sort_key, created_at, server_id);
CREATE INDEX idx_workspace_folder_servers_server ON app.workspace_folder_servers (owner_user_id, server_id);
CREATE INDEX idx_personal_tasks_owner_order ON app.personal_tasks (owner_user_id, done, due_date NULLS LAST, sort_key, created_at DESC, id DESC);

ALTER TABLE app.workspace_folders ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.workspace_folders FORCE ROW LEVEL SECURITY;
ALTER TABLE app.workspace_folder_servers ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.workspace_folder_servers FORCE ROW LEVEL SECURITY;
ALTER TABLE app.personal_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.personal_tasks FORCE ROW LEVEL SECURITY;

CREATE POLICY workspace_folders_owner ON app.workspace_folders FOR ALL TO synalogue_app
    USING (owner_user_id = app.current_user_id())
    WITH CHECK (owner_user_id = app.current_user_id() AND EXISTS (
        SELECT 1 FROM app.user_workspaces w WHERE w.id = workspace_id AND w.owner_user_id = app.current_user_id()
    ));

CREATE POLICY workspace_folder_servers_owner ON app.workspace_folder_servers FOR ALL TO synalogue_app
    USING (owner_user_id = app.current_user_id())
    WITH CHECK (owner_user_id = app.current_user_id() AND EXISTS (
        SELECT 1 FROM app.workspace_folders f JOIN app.team_servers s ON s.id=workspace_folder_servers.server_id WHERE f.id = folder_id AND f.owner_user_id = app.current_user_id()
    ));

CREATE POLICY personal_tasks_owner ON app.personal_tasks FOR ALL TO synalogue_app
    USING (owner_user_id = app.current_user_id())
    WITH CHECK (owner_user_id = app.current_user_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON app.workspace_folders, app.workspace_folder_servers, app.personal_tasks TO synalogue_app;
