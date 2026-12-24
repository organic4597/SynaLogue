-- SynaLogue 0035: leaving and removing server members.

-- 1. Joining goes only through a fresh invite. Before this, anyone who had ever
--    used an invite could switch their own inactive membership back on.
ALTER FUNCTION app.redeem_server_invite(text) SECURITY DEFINER;

DROP POLICY team_memberships_upd ON app.team_memberships;
DROP POLICY team_memberships_ins ON app.team_memberships;
CREATE POLICY team_memberships_ins ON app.team_memberships
    FOR INSERT TO synalogue_app
    WITH CHECK (
        user_id = app.current_user_id()
        AND EXISTS (SELECT 1 FROM app.team_server_owners o
                     WHERE o.server_id = team_memberships.server_id
                       AND o.owner_id = app.current_user_id())
    );
REVOKE UPDATE ON app.team_memberships FROM synalogue_app;

-- 2. The rosters only mirror the membership tables; agent authentication reads
--    them, so the application role must not be able to write them.
ALTER FUNCTION app.sync_team_server_roster() SECURITY DEFINER;
ALTER FUNCTION app.sync_team_project_roster() SECURITY DEFINER;
DROP POLICY team_server_roster_ins ON app.team_server_roster;
DROP POLICY team_server_roster_upd ON app.team_server_roster;
DROP POLICY team_server_roster_del ON app.team_server_roster;
DROP POLICY team_project_roster_ins ON app.team_project_roster;
DROP POLICY team_project_roster_del ON app.team_project_roster;
REVOKE INSERT, UPDATE, DELETE ON app.team_server_roster FROM synalogue_app;
REVOKE INSERT, UPDATE, DELETE ON app.team_project_roster FROM synalogue_app;

-- 3. One transaction cuts every way back into the server. Messages, files and
--    finished tasks stay.
CREATE FUNCTION app.remove_server_member(p_server uuid, p_user uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_actor uuid := app.current_user_id();
    v_owner uuid;
    v_agents uuid[];
BEGIN
    IF v_actor IS NULL THEN
        RAISE EXCEPTION 'unauthenticated' USING ERRCODE = '28000';
    END IF;

    SELECT owner_id INTO v_owner FROM app.team_servers WHERE id = p_server FOR UPDATE;
    IF v_owner IS NULL OR (v_actor <> v_owner AND NOT EXISTS (
        SELECT 1 FROM app.team_memberships
         WHERE server_id = p_server AND user_id = v_actor AND active)) THEN
        RAISE EXCEPTION 'server_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF v_actor <> p_user AND v_actor <> v_owner THEN
        RAISE EXCEPTION 'owner_only' USING ERRCODE = '42501';
    END IF;
    IF p_user = v_owner THEN
        RAISE EXCEPTION 'owner_cannot_leave' USING ERRCODE = 'P0001';
    END IF;

    UPDATE app.team_memberships SET active = false
     WHERE server_id = p_server AND user_id = p_user AND active;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'member_not_found' USING ERRCODE = 'P0002';
    END IF;

    DELETE FROM app.team_project_members WHERE server_id = p_server AND user_id = p_user;
    UPDATE app.team_projects SET lead_id = NULL WHERE server_id = p_server AND lead_id = p_user;
    UPDATE app.team_tasks SET assignee_id = NULL, updated_at = now()
     WHERE server_id = p_server AND assignee_id = p_user AND status <> 'done';
    DELETE FROM app.workspace_folder_servers
     WHERE server_id = p_server AND owner_user_id = p_user;

    SELECT coalesce(array_agg(id), '{}') INTO v_agents
      FROM app.agent_sessions WHERE server_id = p_server AND owner_user_id = p_user;
    UPDATE app.agent_handoffs SET status = 'cancelled', updated_at = now()
     WHERE server_id = p_server AND status IN ('pending', 'accepted')
       AND (from_user_id = p_user OR target_agent_id = ANY (v_agents)
            OR from_agent_id = ANY (v_agents));
    DELETE FROM app.agent_inbox_events WHERE agent_session_id = ANY (v_agents);
    DELETE FROM app.agent_auth_codes WHERE agent_session_id = ANY (v_agents);
    UPDATE app.agent_tokens SET revoked_at = now()
     WHERE agent_session_id = ANY (v_agents) AND revoked_at IS NULL;
    UPDATE app.agent_sessions SET revoked_at = now(), revoked_by = v_actor, status = 'offline'
     WHERE id = ANY (v_agents) AND revoked_at IS NULL;
END;
$$;

REVOKE ALL ON FUNCTION app.remove_server_member(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.remove_server_member(uuid, uuid) TO synalogue_app;
