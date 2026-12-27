-- SynaLogue 0040: sign-in with a SynaLogue central account.
--
-- Additive only. Nothing changes for an installation until its operator runs
-- `synalogue central register` in the terminal: every check below answers
-- "allowed" while login_mode is 'local' and no account is linked.

CREATE TABLE app.central_settings (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    -- NULL until the server or a terminal command first runs on this database.
    login_mode text CHECK (login_mode IN ('local', 'transition', 'central')),
    registry_url text,
    origin text,
    server_id text CHECK (server_id ~ '^[a-hjkmnp-z2-9]{10}$'),
    issuer text,
    client_id text,
    owner_sub text,
    owner_username text,
    server_state text CHECK (server_state IN ('pending', 'active', 'suspended', 'rejected', 'removed')),
    state_reason text,
    ends_at timestamptz,
    end_mode text,
    ended boolean NOT NULL DEFAULT false,
    name text,
    description text,
    language text,
    listed boolean NOT NULL DEFAULT false,
    listed_confirmed boolean NOT NULL DEFAULT false,
    hidden_reason text,
    pending_review text,
    -- A registration, key recovery or address change the terminal has started.
    -- The address proof is signed only while one of these is set.
    registration_id text,
    pending_purpose text CHECK (pending_purpose IN ('register', 'recover', 'address')),
    pending_origin text,
    pending_expires_at timestamptz,
    first_admin_sub text,
    last_ok_at timestamptz,
    last_attempt_at timestamptz,
    last_error text
);
INSERT INTO app.central_settings DEFAULT VALUES;

-- A local user's central account, and what the central service last said of it.
CREATE TABLE app.central_accounts (
    user_id uuid PRIMARY KEY REFERENCES app.users(id) ON DELETE CASCADE,
    sub text NOT NULL UNIQUE CHECK (length(sub) BETWEEN 1 AND 255),
    username text NOT NULL,
    state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'disabled', 'deleting', 'deleted')),
    sgen bigint NOT NULL,
    cgen bigint NOT NULL,
    checked_at timestamptz NOT NULL DEFAULT now(),
    linked_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE app.auth_sessions
    ADD COLUMN kind text NOT NULL DEFAULT 'web',
    ADD COLUMN central_sgen bigint,
    ADD COLUMN central_reauth_at timestamptz,
    ADD CONSTRAINT auth_sessions_kind_check CHECK (kind IN ('web', 'app', 'emergency')) NOT VALID;
ALTER TABLE app.auth_sessions VALIDATE CONSTRAINT auth_sessions_kind_check;
GRANT UPDATE (expires_at, central_reauth_at) ON app.auth_sessions TO synalogue_app;

-- One sign-in attempt in flight. Single use, ten minutes (SRV-2).
CREATE TABLE app.central_login_states (
    state_hash bytea PRIMARY KEY CHECK (octet_length(state_hash) = 32),
    purpose text NOT NULL CHECK (purpose IN ('login', 'app', 'link', 'reauth')),
    nonce text NOT NULL,
    pkce_verifier text NOT NULL,
    invite_hash bytea,
    session_id uuid REFERENCES app.auth_sessions(id) ON DELETE CASCADE,
    app_port integer CHECK (app_port BETWEEN 1 AND 65535),
    app_challenge text,
    app_state text,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL
);

-- A signed-in central account that has not joined this server yet.
CREATE TABLE app.central_tickets (
    token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
    sub text NOT NULL,
    username text NOT NULL,
    display_name text NOT NULL,
    sgen bigint NOT NULL,
    cgen bigint NOT NULL,
    invite_hash bytea,
    app_port integer,
    app_challenge text,
    app_state text,
    expires_at timestamptz NOT NULL
);

-- Waiting for the user's last "yes, link them" (MIG-4).
CREATE TABLE app.central_link_pending (
    session_id uuid PRIMARY KEY REFERENCES app.auth_sessions(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    sub text NOT NULL,
    username text NOT NULL,
    sgen bigint NOT NULL,
    cgen bigint NOT NULL,
    expires_at timestamptz NOT NULL
);

-- The one-time code the desktop app exchanges for a session (SRV-10).
CREATE TABLE app.central_app_codes (
    code_hash bytea PRIMARY KEY CHECK (octet_length(code_hash) = 32),
    user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    challenge text NOT NULL,
    sgen bigint NOT NULL,
    expires_at timestamptz NOT NULL
);

CREATE TABLE app.central_emergency_links (
    token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
    user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);

-- Entry conditions (ENT-1): all off by default.
CREATE TABLE app.entry_settings (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    rules_enabled boolean NOT NULL DEFAULT false,
    rules_text text NOT NULL DEFAULT '' CHECK (char_length(rules_text) <= 5000),
    rules_version integer NOT NULL DEFAULT 0,
    -- Existing members must have accepted at least this version.
    rules_required_version integer NOT NULL DEFAULT 0,
    password_enabled boolean NOT NULL DEFAULT false,
    password_hash text,
    questions_enabled boolean NOT NULL DEFAULT false,
    questions text[] NOT NULL DEFAULT '{}' CHECK (cardinality(questions) <= 5),
    approval_enabled boolean NOT NULL DEFAULT false,
    capacity_enabled boolean NOT NULL DEFAULT false,
    capacity_max integer NOT NULL DEFAULT 100 CHECK (capacity_max BETWEEN 1 AND 100000),
    new_user_quota_bytes bigint NOT NULL DEFAULT 2000000000 CHECK (new_user_quota_bytes > 0)
);
INSERT INTO app.entry_settings DEFAULT VALUES;

CREATE TABLE app.entry_requests (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    sub text NOT NULL,
    username text NOT NULL,
    display_name text NOT NULL,
    answers jsonb NOT NULL DEFAULT '[]'::jsonb,
    rules_version integer,
    status text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'joined')),
    created_at timestamptz NOT NULL DEFAULT now(),
    decided_at timestamptz,
    decided_by uuid REFERENCES app.users(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX entry_requests_one_pending ON app.entry_requests (sub) WHERE status = 'pending';
CREATE INDEX entry_requests_sub ON app.entry_requests (sub, created_at DESC);

CREATE TABLE app.rule_acceptances (
    user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    version integer NOT NULL,
    accepted_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, version)
);

-- Central accounts this server's operator has shut out (ENT-11).
CREATE TABLE app.central_bans (
    sub text PRIMARY KEY,
    username text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    created_by uuid REFERENCES app.users(id) ON DELETE SET NULL
);

-- Entry password tries (ENT-5), kept in the database so a restart forgets nothing.
CREATE TABLE app.entry_attempts (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    key text NOT NULL,
    at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX entry_attempts_key ON app.entry_attempts (key, at);

DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY[
        'central_settings', 'central_accounts', 'central_login_states', 'central_tickets',
        'central_link_pending', 'central_app_codes', 'central_emergency_links', 'entry_settings',
        'entry_requests', 'rule_acceptances', 'central_bans', 'entry_attempts']
    LOOP
        EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', t);
        EXECUTE format(
            'CREATE POLICY owner_full_access ON app.%I FOR ALL TO synalogue_owner USING (true) WITH CHECK (true)', t);
        EXECUTE format(
            'CREATE POLICY server_only ON app.%I FOR ALL TO synalogue_app USING (app.server_authorized()) WITH CHECK (app.server_authorized())', t);
        EXECUTE format('REVOKE ALL ON app.%I FROM PUBLIC', t);
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON app.%I TO synalogue_app', t);
    END LOOP;
END;
$$;

-- THE access check. Every way in (web and app sessions, agents, MCP, LiveSync,
-- realtime connections, downloads, token issue and every sign-in) asks here.
-- NULL means allowed; otherwise the reason. p_session is set for web and app
-- sessions only.
CREATE FUNCTION app.access_denial(p_user uuid, p_session uuid DEFAULT NULL)
RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app AS $$
DECLARE
    v_state text;
    s app.central_settings;
    c app.central_accounts;
BEGIN
    IF NOT app.server_authorized() THEN
        RETURN 'account_removed';
    END IF;
    SELECT state INTO v_state FROM app.users WHERE id = p_user;
    IF v_state IS NULL OR v_state = 'deleted' THEN
        RETURN 'account_removed';
    END IF;
    -- The operator's own suspension, stored apart from the central one (SRV-7).
    IF v_state <> 'active' THEN
        RETURN 'suspended';
    END IF;

    SELECT * INTO s FROM app.central_settings;
    SELECT * INTO c FROM app.central_accounts WHERE user_id = p_user;

    IF c.user_id IS NOT NULL THEN
        IF c.state <> 'active' THEN
            RETURN 'central_' || c.state;
        END IF;
        -- ENT-11: shut out, even if someone lifts the suspension.
        IF EXISTS (SELECT 1 FROM app.central_bans b WHERE b.sub = c.sub) THEN
            RETURN 'suspended';
        END IF;
        -- SRV-4: the session was made under another login number.
        IF p_session IS NOT NULL AND EXISTS (
            SELECT 1 FROM app.auth_sessions a
             WHERE a.id = p_session AND a.central_sgen IS NOT NULL AND a.central_sgen <> c.sgen) THEN
            RETURN 'signed_out';
        END IF;
    END IF;

    IF coalesce(s.login_mode, 'local') = 'local' THEN
        RETURN NULL;
    END IF;

    IF s.ended OR (s.server_state IN ('suspended', 'rejected', 'removed') AND s.ends_at <= now()) THEN
        RETURN 'server_ended';
    END IF;
    IF c.user_id IS NULL THEN
        IF s.login_mode = 'central' THEN
            RETURN 'not_linked';
        END IF;
    ELSE
        IF s.login_mode = 'central' AND s.server_state = 'pending' AND c.sub IS DISTINCT FROM s.owner_sub THEN
            RETURN 'server_pending';
        END IF;
        -- SRV-8: seven days without a successful check.
        IF c.checked_at < now() - interval '7 days' THEN
            RETURN 'central_unverified';
        END IF;
    END IF;

    IF p_session IS NOT NULL AND EXISTS (
        SELECT 1 FROM app.entry_settings e
         WHERE e.rules_enabled AND e.rules_required_version > coalesce(
            (SELECT max(r.version) FROM app.rule_acceptances r WHERE r.user_id = p_user), 0)) THEN
        RETURN 'rules';
    END IF;
    RETURN NULL;
END;
$$;

-- SRV-5: end every agent and LiveSync connection of one user. The agent row
-- locks are the ones a token refresh takes, so none can slip past.
CREATE FUNCTION app.revoke_connections(p_user uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, app AS $$
BEGIN
    IF NOT app.server_authorized() THEN
        RAISE EXCEPTION 'server_authorization_required' USING ERRCODE = '42501';
    END IF;
    PERFORM 1 FROM app.agent_sessions WHERE owner_user_id = p_user FOR NO KEY UPDATE;
    UPDATE app.agent_tokens SET revoked_at = now() WHERE owner_user_id = p_user AND revoked_at IS NULL;
    DELETE FROM app.agent_auth_codes WHERE user_id = p_user;
    UPDATE app.agent_sessions SET status = 'offline' WHERE owner_user_id = p_user;
    UPDATE app.sync_credentials SET revoked_at = now() WHERE user_id = p_user AND revoked_at IS NULL;
END;
$$;

-- Apply what the central service said about one account. Returns whether
-- anything that could end a connection changed.
CREATE FUNCTION app.central_apply_account(p_sub text, p_state text, p_sgen bigint, p_cgen bigint)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, app AS $$
DECLARE
    c app.central_accounts;
    v_changed boolean;
    v_sgen bigint;
BEGIN
    IF NOT app.server_authorized() THEN
        RAISE EXCEPTION 'server_authorization_required' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO c FROM app.central_accounts WHERE sub = p_sub FOR UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    v_changed := c.state <> p_state;
    v_sgen := greatest(c.sgen, p_sgen);
    -- 0 means not known yet (relinked from the terminal): nothing to compare.
    IF c.cgen > 0 AND p_cgen > c.cgen THEN
        PERFORM app.revoke_connections(c.user_id);
        v_changed := true;
    END IF;
    -- STA-10: numbers only rise, so a lagging smaller sgen never ends a newer session.
    DELETE FROM app.auth_sessions
     WHERE user_id = c.user_id AND central_sgen IS NOT NULL AND central_sgen <> v_sgen;
    IF FOUND THEN
        v_changed := true;
    END IF;
    UPDATE app.central_accounts
       SET state = p_state, sgen = v_sgen, cgen = greatest(cgen, p_cgen), checked_at = now()
     WHERE user_id = c.user_id;
    RETURN v_changed;
END;
$$;

-- MIG-1: the account that registered the server becomes its first administrator
-- at its first sign-in, once, and only if there is none.
CREATE FUNCTION app.claim_first_admin(p_user uuid, p_sub text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, app AS $$
BEGIN
    IF NOT app.server_authorized() THEN
        RAISE EXCEPTION 'server_authorization_required' USING ERRCODE = '42501';
    END IF;
    UPDATE app.central_settings SET first_admin_sub = NULL WHERE first_admin_sub = p_sub;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    IF EXISTS (SELECT 1 FROM app.user_profiles p JOIN app.users u ON u.id = p.user_id
                WHERE p.operator AND u.state <> 'deleted') THEN
        RETURN false;
    END IF;
    UPDATE app.user_profiles SET operator = true WHERE user_id = p_user;
    INSERT INTO app.audit_logs (actor_id, action, target_id) VALUES (p_user, 'central.first_admin', p_user);
    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION app.access_denial(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.revoke_connections(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.central_apply_account(text, text, bigint, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.claim_first_admin(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.access_denial(uuid, uuid) TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.revoke_connections(uuid) TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.central_apply_account(text, text, bigint, bigint) TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.claim_first_admin(uuid, text) TO synalogue_app;

-- SRV-12: everything an operator can export from the terminal, one item at a
-- time. `parts` are path components; the caller makes them safe file names.
CREATE FUNCTION app.export_index() RETURNS TABLE(kind text, id uuid, parts text[])
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app AS $$
#variable_conflict use_column
BEGIN
    IF NOT app.server_authorized() THEN
        RAISE EXCEPTION 'server_authorization_required' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
    SELECT 'note'::text, n.id,
           ARRAY['users', p.username, CASE WHEN n.trashed_at IS NULL THEN 'notes' ELSE 'trash' END]
           || coalesce((SELECT string_to_array(l.path, '/') FROM app.couch_note_links l
                         WHERE l.note_id = n.id LIMIT 1), ARRAY[n.title || '.md'])
      FROM app.notes n JOIN app.user_profiles p ON p.user_id = n.owner_id
    UNION ALL
    SELECT 'vault', e.id, ARRAY['users', p.username, 'vault'] || (
             WITH RECURSIVE up AS (
                 SELECT v.parent_id, v.name, 1 AS depth FROM app.vault_entries v WHERE v.id = e.id
                 UNION ALL
                 SELECT v.parent_id, v.name, up.depth + 1
                   FROM up JOIN app.vault_entries v ON v.id = up.parent_id
                  WHERE up.depth < 64)
             SELECT array_agg(up.name::text ORDER BY up.depth DESC) FROM up)
      FROM app.vault_entries e JOIN app.user_profiles p ON p.user_id = e.owner_id
     WHERE e.kind = 'file'
    UNION ALL
    SELECT 'library', f.id,
           ARRAY['users', p.username, CASE WHEN f.trashed_at IS NULL THEN 'library' ELSE 'trash' END]
           || array_remove(string_to_array(f.folder, '/'), '') || f.name
      FROM app.library_files f JOIN app.user_profiles p ON p.user_id = f.owner_id
    UNION ALL
    SELECT 'file', f.id, CASE WHEN f.channel_id IS NULL
             THEN ARRAY['users', p.username, 'files', f.filename]
             ELSE ARRAY['teams', t.name, 'files', c.name, f.filename] END
      FROM app.team_files f
      JOIN app.user_profiles p ON p.user_id = f.uploader_id
      LEFT JOIN app.team_servers t ON t.id = f.server_id
      LEFT JOIN app.team_channels c ON c.id = f.channel_id
    UNION ALL
    SELECT 'channel', c.id, ARRAY['teams', t.name, 'channels', c.name || '.jsonl']
      FROM app.team_channels c JOIN app.team_servers t ON t.id = c.server_id
    UNION ALL
    SELECT 'tasks', t.id, ARRAY['teams', t.name, 'tasks.jsonl'] FROM app.team_servers t
    UNION ALL
    SELECT 'todos', p.user_id, ARRAY['users', p.username, 'tasks.jsonl'] FROM app.user_profiles p
    UNION ALL
    SELECT 'conversation', s.id, ARRAY['conversations', s.id::text || '.jsonl']
      FROM app.social_conversations s;
END;
$$;

CREATE FUNCTION app.export_content(p_kind text, p_id uuid) RETURNS bytea
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, app AS $$
DECLARE v bytea;
BEGIN
    IF NOT app.server_authorized() THEN
        RAISE EXCEPTION 'server_authorization_required' USING ERRCODE = '42501';
    END IF;
    IF p_kind = 'note' THEN
        SELECT convert_to(body, 'UTF8') INTO v FROM app.notes WHERE id = p_id;
    ELSIF p_kind = 'vault' THEN
        SELECT content INTO v FROM app.vault_entries WHERE id = p_id;
    ELSIF p_kind = 'library' THEN
        SELECT data INTO v FROM app.library_files WHERE id = p_id;
    ELSIF p_kind = 'file' THEN
        SELECT data INTO v FROM app.team_files WHERE id = p_id;
    ELSIF p_kind = 'channel' THEN
        SELECT convert_to(coalesce(string_agg(jsonb_build_object(
                 'at', m.created_at, 'author', p.username, 'text', m.body)::text, E'\n' ORDER BY m.seq), ''), 'UTF8')
          INTO v FROM app.team_messages m JOIN app.user_profiles p ON p.user_id = m.author_id
         WHERE m.channel_id = p_id;
    ELSIF p_kind = 'tasks' THEN
        SELECT convert_to(coalesce(string_agg(to_jsonb(k)::text, E'\n' ORDER BY k.created_at), ''), 'UTF8')
          INTO v FROM app.team_tasks k WHERE k.server_id = p_id;
    ELSIF p_kind = 'todos' THEN
        SELECT convert_to(coalesce(string_agg(to_jsonb(k)::text, E'\n' ORDER BY k.created_at), ''), 'UTF8')
          INTO v FROM app.personal_tasks k WHERE k.owner_user_id = p_id;
    ELSIF p_kind = 'conversation' THEN
        SELECT convert_to(coalesce(string_agg(jsonb_build_object(
                 'at', m.created_at, 'author', p.username, 'text', m.body)::text, E'\n' ORDER BY m.seq), ''), 'UTF8')
          INTO v FROM app.social_messages m JOIN app.user_profiles p ON p.user_id = m.sender_id
         WHERE m.conversation_id = p_id;
    END IF;
    RETURN v;
END;
$$;
REVOKE ALL ON FUNCTION app.export_index() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.export_content(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.export_index() TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.export_content(text, uuid) TO synalogue_app;

-- A deleted local account frees its central account to join again.
CREATE FUNCTION app.forget_central_on_user_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, app AS $$
BEGIN
    IF NEW.state = 'deleted' AND OLD.state <> 'deleted' THEN
        DELETE FROM app.entry_requests r USING app.central_accounts c
         WHERE c.user_id = NEW.id AND r.sub = c.sub;
        DELETE FROM app.central_accounts WHERE user_id = NEW.id;
        DELETE FROM app.rule_acceptances WHERE user_id = NEW.id;
        DELETE FROM app.central_app_codes WHERE user_id = NEW.id;
        DELETE FROM app.central_emergency_links WHERE user_id = NEW.id;
        DELETE FROM app.central_link_pending WHERE user_id = NEW.id;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER trg_forget_central_on_user_delete
    AFTER UPDATE OF state ON app.users
    FOR EACH ROW EXECUTE FUNCTION app.forget_central_on_user_delete();
