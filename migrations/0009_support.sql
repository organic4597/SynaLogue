ALTER TABLE app.notes
  ADD CONSTRAINT notes_support_id_owner_uq UNIQUE (id, owner_id);

CREATE TABLE app.support_grants (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  note_id uuid NOT NULL,
  requester_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  operator_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  reason text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '2 hours'),
  revoked_at timestamptz,
  CONSTRAINT support_grants_no_self CHECK (requester_id <> operator_id),
  CONSTRAINT support_grants_reason_len CHECK (char_length(reason) <= 500),
  CONSTRAINT support_grants_ttl CHECK (
    expires_at > created_at AND expires_at <= created_at + interval '24 hours'
  ),
  CONSTRAINT support_grants_note_owner_fk
    FOREIGN KEY (note_id, requester_id)
    REFERENCES app.notes (id, owner_id)
    ON DELETE CASCADE
);

CREATE INDEX support_grants_requester_idx
  ON app.support_grants (requester_id, created_at DESC);
CREATE INDEX support_grants_operator_idx
  ON app.support_grants (operator_id, created_at DESC);
CREATE INDEX support_grants_active_lookup_idx
  ON app.support_grants (note_id, operator_id)
  WHERE revoked_at IS NULL;

ALTER TABLE app.support_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.support_grants FORCE ROW LEVEL SECURITY;

CREATE POLICY support_grants_select ON app.support_grants
  FOR SELECT TO synalogue_app
  USING (
    requester_id = app.current_user_id()
    OR (
      operator_id = app.current_user_id()
      AND EXISTS (
        SELECT 1 FROM app.user_profiles p
        WHERE p.user_id = app.current_user_id() AND p.operator = true
      )
    )
  );

CREATE POLICY support_grants_insert ON app.support_grants
  FOR INSERT TO synalogue_app
  WITH CHECK (
    requester_id = app.current_user_id()
    AND operator_id <> app.current_user_id()
    AND revoked_at IS NULL
    AND expires_at > now()
    AND expires_at <= now() + interval '24 hours'
    AND EXISTS (
      SELECT 1 FROM app.user_profiles op
      WHERE op.user_id = operator_id AND op.operator = true
    )
  );

CREATE POLICY support_grants_update ON app.support_grants
  FOR UPDATE TO synalogue_app
  USING (requester_id = app.current_user_id() AND revoked_at IS NULL)
  WITH CHECK (requester_id = app.current_user_id() AND revoked_at IS NOT NULL);

CREATE POLICY notes_support_select ON app.notes
  FOR SELECT TO synalogue_app
  USING (
    trashed_at IS NULL
    AND EXISTS (SELECT FROM app.users u WHERE u.id=app.notes.owner_id AND u.state='active')
    AND app.notes.id::text = nullif(current_setting('app.support_target', true), '')
    AND EXISTS (
      SELECT 1
      FROM app.support_grants g
      JOIN app.user_profiles op
        ON op.user_id = g.operator_id AND op.operator = true
      WHERE g.note_id = app.notes.id
        AND g.requester_id = app.notes.owner_id
        AND g.operator_id = app.current_user_id()
        AND g.revoked_at IS NULL
        AND g.expires_at > now()
    )
  );

REVOKE ALL ON app.support_grants FROM PUBLIC;
GRANT SELECT ON app.support_grants TO synalogue_app;
GRANT INSERT (note_id, requester_id, operator_id, reason, expires_at)
  ON app.support_grants TO synalogue_app;
GRANT UPDATE (revoked_at) ON app.support_grants TO synalogue_app;
