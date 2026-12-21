-- SynaLogue 0019: Agent Collaboration Base (domain-agnostic identity, scoped sessions,
-- OAuth 2.1 + rotating tokens, durable inbox queue, 1:1 handoffs, rate limits, RLS)

-- 1. Domain-agnostic server instance identity (survives future domain migrations)
ALTER TABLE app.server_config
  ADD COLUMN IF NOT EXISTS instance_id uuid NOT NULL DEFAULT uuidv7();

CREATE OR REPLACE FUNCTION app.server_instance_id() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, app AS $$
  SELECT instance_id
  FROM app.server_config
  WHERE id AND app.server_authorized()
  LIMIT 1
$$;
REVOKE ALL ON FUNCTION app.server_instance_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.server_instance_id() TO synalogue_app, synalogue_owner;

-- 2. Per-server agent administration policy (admin-configurable limits & kill switch)
CREATE TABLE app.server_agent_settings (
  server_id uuid PRIMARY KEY REFERENCES app.team_servers(id) ON DELETE CASCADE,
  max_agents_per_user integer NOT NULL DEFAULT 3 CHECK (max_agents_per_user BETWEEN 0 AND 50),
  rate_limit_per_min integer NOT NULL DEFAULT 30 CHECK (rate_limit_per_min BETWEEN 1 AND 600),
  max_consecutive_agent_turns integer NOT NULL DEFAULT 20 CHECK (max_consecutive_agent_turns BETWEEN 1 AND 200),
  max_handoff_depth integer NOT NULL DEFAULT 5 CHECK (max_handoff_depth BETWEEN 1 AND 20),
  kill_switch boolean NOT NULL DEFAULT false,
  updated_by uuid REFERENCES app.users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 3. Agent sessions (account-linked directory + server/project/capability scope)
CREATE TABLE app.agent_sessions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  server_id uuid NOT NULL REFERENCES app.team_servers(id) ON DELETE CASCADE,
  owner_user_id uuid NOT NULL REFERENCES app.users(id),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9._-]{1,31}$'),
  role text NOT NULL DEFAULT 'assistant' CHECK (char_length(btrim(role)) BETWEEN 1 AND 40),
  origin_label text NOT NULL DEFAULT 'local' CHECK (char_length(btrim(origin_label)) BETWEEN 1 AND 80),
  wake_policy text NOT NULL DEFAULT 'handoff_only' CHECK (wake_policy IN ('manual', 'handoff_only', 'trusted_agents')),
  scopes text[] NOT NULL DEFAULT ARRAY['chat:read', 'chat:write', 'handoff', 'notes:write']::text[],
  allowed_project_ids uuid[],
  allowed_note_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],
  status text NOT NULL DEFAULT 'offline' CHECK (status IN ('online', 'busy', 'offline')),
  last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by uuid REFERENCES app.users(id),
  UNIQUE (server_id, slug)
);

CREATE INDEX idx_agent_sessions_owner_active
  ON app.agent_sessions (owner_user_id, server_id)
  WHERE revoked_at IS NULL;

CREATE INDEX idx_agent_sessions_server_active
  ON app.agent_sessions (server_id, created_at DESC)
  WHERE revoked_at IS NULL;

-- 4. One-time enrollment codes & OAuth 2.1 PKCE authorization codes (server-only)
CREATE TABLE app.agent_auth_codes (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  kind text NOT NULL CHECK (kind IN ('enrollment', 'oauth_pkce')),
  code_hash bytea NOT NULL UNIQUE,
  agent_session_id uuid NOT NULL REFERENCES app.agent_sessions(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES app.users(id),
  client_id text,
  redirect_uri text,
  code_challenge text,
  scopes text[] NOT NULL DEFAULT ARRAY[]::text[],
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_agent_auth_codes_expires ON app.agent_auth_codes (expires_at);

-- 5. Short-lived access tokens + rotating refresh tokens (server-only)
CREATE TABLE app.agent_tokens (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  agent_session_id uuid NOT NULL REFERENCES app.agent_sessions(id) ON DELETE CASCADE,
  owner_user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  family_id uuid NOT NULL DEFAULT uuidv7(),
  access_hash bytea NOT NULL UNIQUE,
  refresh_hash bytea NOT NULL UNIQUE,
  access_expires_at timestamptz NOT NULL,
  refresh_expires_at timestamptz NOT NULL,
  rotated_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_agent_tokens_session ON app.agent_tokens (agent_session_id) WHERE revoked_at IS NULL;
CREATE INDEX idx_agent_tokens_expires ON app.agent_tokens (refresh_expires_at);

-- 6. Agent attribution columns on existing collaboration tables
ALTER TABLE app.team_messages
  ADD COLUMN IF NOT EXISTS agent_session_id uuid REFERENCES app.agent_sessions(id) ON DELETE SET NULL;

ALTER TABLE app.note_proposals
  ADD COLUMN IF NOT EXISTS agent_session_id uuid REFERENCES app.agent_sessions(id) ON DELETE SET NULL;

ALTER TABLE app.note_versions
  ADD COLUMN IF NOT EXISTS agent_session_id uuid REFERENCES app.agent_sessions(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_team_messages_agent_session
  ON app.team_messages (agent_session_id)
  WHERE agent_session_id IS NOT NULL;

-- 7. 1:1 targeted task handoffs with accept timeout & lease heartbeat
CREATE TABLE app.agent_handoffs (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  server_id uuid NOT NULL REFERENCES app.team_servers(id) ON DELETE CASCADE,
  task_id uuid NOT NULL REFERENCES app.team_tasks(id) ON DELETE CASCADE,
  channel_id uuid NOT NULL,
  message_id uuid,
  from_user_id uuid NOT NULL REFERENCES app.users(id),
  from_agent_id uuid REFERENCES app.agent_sessions(id) ON DELETE SET NULL,
  target_agent_id uuid NOT NULL REFERENCES app.agent_sessions(id) ON DELETE CASCADE,
  parent_handoff_id uuid REFERENCES app.agent_handoffs(id) ON DELETE SET NULL,
  chain_depth integer NOT NULL DEFAULT 1 CHECK (chain_depth >= 1),
  instructions text NOT NULL CHECK (char_length(btrim(instructions)) BETWEEN 1 AND 8000),
  context_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'completed', 'rejected', 'cancelled', 'expired')),
  accept_expires_at timestamptz NOT NULL,
  lease_ttl_seconds integer NOT NULL DEFAULT 900 CHECK (lease_ttl_seconds BETWEEN 60 AND 7200),
  lease_until timestamptz,
  progress_note text,
  result_summary text,
  result_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  accepted_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (channel_id, server_id) REFERENCES app.team_channels(id, server_id) ON DELETE CASCADE
);

CREATE INDEX idx_agent_handoffs_server_status
  ON app.agent_handoffs (server_id, status, created_at DESC);

CREATE INDEX idx_agent_handoffs_target
  ON app.agent_handoffs (target_agent_id, status, created_at DESC);

-- 8. Durable per-agent inbox queue (at-least-once delivery with explicit ack)
CREATE TABLE app.agent_inbox_events (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  delivery_id uuid NOT NULL UNIQUE DEFAULT uuidv7(),
  server_id uuid NOT NULL REFERENCES app.team_servers(id) ON DELETE CASCADE,
  agent_session_id uuid NOT NULL REFERENCES app.agent_sessions(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('handoff', 'mention', 'thread_reply', 'proposal_decision', 'handoff_expired')),
  payload jsonb NOT NULL,
  acked_at timestamptz,
  delivery_attempts integer NOT NULL DEFAULT 0 CHECK (delivery_attempts >= 0),
  last_delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days')
);

CREATE INDEX idx_agent_inbox_unacked
  ON app.agent_inbox_events (agent_session_id, seq ASC)
  WHERE acked_at IS NULL;

CREATE INDEX idx_agent_inbox_expires
  ON app.agent_inbox_events (expires_at);

-- 9. Per-agent write rate limit window (server-only)
CREATE TABLE app.agent_rate_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agent_session_id uuid NOT NULL REFERENCES app.agent_sessions(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_agent_rate_events_window
  ON app.agent_rate_events (agent_session_id, created_at DESC);

-- 10. Revoke agent sessions & tokens automatically when a user account is deleted
CREATE OR REPLACE FUNCTION app.revoke_agents_on_user_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, app AS $$
BEGIN
  IF NEW.state <> 'active' AND OLD.state = 'active' THEN
    UPDATE app.agent_sessions
       SET revoked_at = COALESCE(revoked_at, now()),
           status = 'offline'
     WHERE owner_user_id = NEW.id AND revoked_at IS NULL;
    UPDATE app.agent_tokens t
       SET revoked_at = COALESCE(t.revoked_at, now())
      FROM app.agent_sessions s
     WHERE t.agent_session_id = s.id
       AND s.owner_user_id = NEW.id
       AND t.revoked_at IS NULL;
    DELETE FROM app.agent_auth_codes WHERE user_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_revoke_agents_on_user_delete ON app.users;
CREATE TRIGGER trg_revoke_agents_on_user_delete
  AFTER UPDATE OF state ON app.users
  FOR EACH ROW
  EXECUTE FUNCTION app.revoke_agents_on_user_delete();

-- 11. Strict RLS & FORCE RLS on all new tables (matching 0018_hardening.sql)
ALTER TABLE app.server_agent_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.server_agent_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_full_access ON app.server_agent_settings FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);
CREATE POLICY server_agent_settings_select ON app.server_agent_settings FOR SELECT TO synalogue_app
  USING (
    app.server_authorized()
    AND EXISTS (
      SELECT 1 FROM app.team_server_roster r
      WHERE r.server_id = server_agent_settings.server_id
        AND r.user_id = app.current_user_id()
        AND r.active
    )
  );
CREATE POLICY server_agent_settings_write ON app.server_agent_settings FOR ALL TO synalogue_app
  USING (
    app.server_authorized()
    AND EXISTS (
      SELECT 1 FROM app.team_server_owners o
      WHERE o.server_id = server_agent_settings.server_id
        AND o.owner_id = app.current_user_id()
    )
  )
  WITH CHECK (
    app.server_authorized()
    AND EXISTS (
      SELECT 1 FROM app.team_server_owners o
      WHERE o.server_id = server_agent_settings.server_id
        AND o.owner_id = app.current_user_id()
    )
  );

ALTER TABLE app.agent_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.agent_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_full_access ON app.agent_sessions FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);
CREATE POLICY agent_sessions_select ON app.agent_sessions FOR SELECT TO synalogue_app
  USING (
    app.server_authorized()
    AND (
      owner_user_id = app.current_user_id()
      OR EXISTS (
        SELECT 1 FROM app.team_server_roster r
        WHERE r.server_id = agent_sessions.server_id
          AND r.user_id = app.current_user_id()
          AND r.active
      )
    )
  );
CREATE POLICY agent_sessions_insert ON app.agent_sessions FOR INSERT TO synalogue_app
  WITH CHECK (
    app.server_authorized()
    AND owner_user_id = app.current_user_id()
    AND EXISTS (
      SELECT 1 FROM app.team_server_roster r
      WHERE r.server_id = agent_sessions.server_id
        AND r.user_id = app.current_user_id()
        AND r.active
    )
  );
CREATE POLICY agent_sessions_update ON app.agent_sessions FOR UPDATE TO synalogue_app
  USING (
    app.server_authorized()
    AND (
      owner_user_id = app.current_user_id()
      OR EXISTS (
        SELECT 1 FROM app.team_server_owners o
        WHERE o.server_id = agent_sessions.server_id
          AND o.owner_id = app.current_user_id()
      )
    )
  )
  WITH CHECK (
    app.server_authorized()
    AND (
      owner_user_id = app.current_user_id()
      OR EXISTS (
        SELECT 1 FROM app.team_server_owners o
        WHERE o.server_id = agent_sessions.server_id
          AND o.owner_id = app.current_user_id()
      )
    )
  );

ALTER TABLE app.agent_auth_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.agent_auth_codes FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_full_access ON app.agent_auth_codes FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);
CREATE POLICY agent_auth_codes_server_only ON app.agent_auth_codes FOR ALL TO synalogue_app
  USING (app.server_authorized()) WITH CHECK (app.server_authorized());

ALTER TABLE app.agent_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.agent_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_full_access ON app.agent_tokens FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);
CREATE POLICY agent_tokens_server_only ON app.agent_tokens FOR ALL TO synalogue_app
  USING (app.server_authorized()) WITH CHECK (app.server_authorized());

ALTER TABLE app.agent_handoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.agent_handoffs FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_full_access ON app.agent_handoffs FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);
CREATE POLICY agent_handoffs_member ON app.agent_handoffs FOR ALL TO synalogue_app
  USING (
    app.server_authorized()
    AND EXISTS (
      SELECT 1 FROM app.team_channels c
      WHERE c.id = agent_handoffs.channel_id
        AND c.server_id = agent_handoffs.server_id
    )
  )
  WITH CHECK (
    app.server_authorized()
    AND EXISTS (
      SELECT 1 FROM app.team_channels c
      WHERE c.id = agent_handoffs.channel_id
        AND c.server_id = agent_handoffs.server_id
    )
  );

ALTER TABLE app.agent_inbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.agent_inbox_events FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_full_access ON app.agent_inbox_events FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);
CREATE POLICY agent_inbox_server_only ON app.agent_inbox_events FOR ALL TO synalogue_app
  USING (app.server_authorized()) WITH CHECK (app.server_authorized());

ALTER TABLE app.agent_rate_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.agent_rate_events FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_full_access ON app.agent_rate_events FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);
CREATE POLICY agent_rate_events_server_only ON app.agent_rate_events FOR ALL TO synalogue_app
  USING (app.server_authorized()) WITH CHECK (app.server_authorized());

-- 12. Explicit grants to synalogue_app (zero PUBLIC privileges)
REVOKE ALL ON
  app.server_agent_settings,
  app.agent_sessions,
  app.agent_auth_codes,
  app.agent_tokens,
  app.agent_handoffs,
  app.agent_inbox_events,
  app.agent_rate_events
FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE ON app.server_agent_settings TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.agent_sessions TO synalogue_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.agent_auth_codes TO synalogue_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.agent_tokens TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.agent_handoffs TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.agent_inbox_events TO synalogue_app;
GRANT SELECT, INSERT, DELETE ON app.agent_rate_events TO synalogue_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA app TO synalogue_app;

-- 13. Allow human note owners to review proposals authored by their own agent sessions
-- while strictly preserving human-to-human distinct-reviewer invariant and blocking agent self-review.
ALTER TABLE app.note_proposals
  DROP CONSTRAINT IF EXISTS chk_note_proposals_review_state;

ALTER TABLE app.note_proposals
  ADD CONSTRAINT chk_note_proposals_review_state CHECK (
    (status = 'pending' AND reviewer_id IS NULL AND reviewed_at IS NULL)
    OR (
      status IN ('approved', 'rejected')
      AND reviewer_id IS NOT NULL
      AND reviewed_at IS NOT NULL
      AND (reviewer_id <> author_id OR agent_session_id IS NOT NULL)
    )
  );

CREATE OR REPLACE FUNCTION app.guard_note_proposal_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app
AS $fn$
BEGIN
    IF OLD.status <> 'pending' THEN
        RAISE EXCEPTION '이미 처리된 수정 제안은 변경할 수 없습니다.' USING ERRCODE = '22023';
    END IF;

    IF NEW.id <> OLD.id
        OR NEW.note_id <> OLD.note_id
        OR NEW.note_owner_id <> OLD.note_owner_id
        OR NEW.author_id <> OLD.author_id
        OR NEW.agent_session_id IS DISTINCT FROM OLD.agent_session_id
        OR NEW.base_version <> OLD.base_version
        OR NEW.title <> OLD.title
        OR NEW.body <> OLD.body
    THEN
        RAISE EXCEPTION '수정 제안의 원본 내용은 변경할 수 없습니다.' USING ERRCODE = '42501';
    END IF;

    IF nullif(current_setting('app.agent_session_id', true), '') IS NOT NULL THEN
        RAISE EXCEPTION '에이전트는 수정 제안을 승인하거나 반려할 수 없습니다.' USING ERRCODE = '42501';
    END IF;

    IF NEW.status IN ('approved', 'rejected')
        AND (NEW.reviewer_id IS NULL OR (NEW.reviewer_id = OLD.author_id AND OLD.agent_session_id IS NULL))
    THEN
        RAISE EXCEPTION '작성자가 아닌 다른 편집자만 수정 제안을 승인하거나 반려할 수 있습니다.' USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
END;
$fn$;

DROP POLICY IF EXISTS note_proposals_update ON app.note_proposals;
CREATE POLICY note_proposals_update ON app.note_proposals
    FOR UPDATE
    TO synalogue_app
    USING (
        nullif(current_setting('app.agent_session_id', true), '') IS NULL
        AND (author_id <> app.current_user_id() OR agent_session_id IS NOT NULL)
        AND status = 'pending'
        AND (
            note_owner_id = app.current_user_id()
            OR EXISTS (
                SELECT 1
                FROM app.note_shares s
                WHERE s.note_id = app.note_proposals.note_id
                  AND s.grantee_user_id = app.current_user_id()
                  AND s.can_edit = true
                  AND s.revoked_at IS NULL
                  AND (s.expires_at IS NULL OR s.expires_at > now())
            )
        )
    )
    WITH CHECK (
        nullif(current_setting('app.agent_session_id', true), '') IS NULL
        AND (author_id <> app.current_user_id() OR agent_session_id IS NOT NULL)
        AND reviewer_id = app.current_user_id()
        AND status IN ('approved', 'rejected')
    );

