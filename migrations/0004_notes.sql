CREATE TABLE app.notes (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    vault_id uuid NOT NULL REFERENCES app.vaults(id) ON DELETE CASCADE,
    owner_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
    body text NOT NULL CHECK (octet_length(body) <= 524288),
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    fencing_seq bigint NOT NULL DEFAULT 0 CHECK (fencing_seq >= 0),
    trashed_at timestamptz NULL,
    approval_required boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (id, owner_id)
);

CREATE INDEX idx_notes_owner_updated ON app.notes (owner_id, updated_at DESC, id DESC);
CREATE INDEX idx_notes_vault ON app.notes (vault_id);

CREATE TABLE app.note_shares (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    note_id uuid NOT NULL,
    note_owner_id uuid NOT NULL,
    grantee_user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    can_edit boolean NOT NULL DEFAULT false,
    expires_at timestamptz NULL,
    revoked_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT fk_note_shares_note FOREIGN KEY (note_id, note_owner_id)
        REFERENCES app.notes(id, owner_id) ON DELETE CASCADE,
    CONSTRAINT chk_note_shares_not_self CHECK (grantee_user_id <> note_owner_id),
    CONSTRAINT uq_note_shares_note_grantee UNIQUE (note_id, grantee_user_id)
);

CREATE INDEX idx_note_shares_grantee_active
    ON app.note_shares (grantee_user_id, note_id)
    WHERE revoked_at IS NULL;

CREATE INDEX idx_note_shares_note_active
    ON app.note_shares (note_id)
    WHERE revoked_at IS NULL;

CREATE TABLE app.note_versions (
    note_id uuid NOT NULL,
    note_owner_id uuid NOT NULL,
    version integer NOT NULL CHECK (version >= 1),
    title text NOT NULL,
    body text NOT NULL,
    author_id uuid NOT NULL REFERENCES app.users(id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (note_id, version),
    CONSTRAINT fk_note_versions_note FOREIGN KEY (note_id, note_owner_id)
        REFERENCES app.notes(id, owner_id) ON DELETE CASCADE
);

CREATE INDEX idx_note_versions_note_desc ON app.note_versions (note_id, version DESC);

CREATE TABLE app.note_edit_leases (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    note_id uuid NOT NULL,
    note_owner_id uuid NOT NULL,
    holder_user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    holder_session_id uuid NOT NULL,
    fencing bigint NOT NULL CHECK (fencing >= 1),
    acquired_at timestamptz NOT NULL DEFAULT now(),
    renewed_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    released_at timestamptz NULL,
    CONSTRAINT fk_note_edit_leases_note FOREIGN KEY (note_id, note_owner_id)
        REFERENCES app.notes(id, owner_id) ON DELETE CASCADE,
    CONSTRAINT uq_note_edit_leases_fencing UNIQUE (note_id, fencing)
);

CREATE INDEX idx_note_edit_leases_active
    ON app.note_edit_leases (note_id, expires_at)
    WHERE released_at IS NULL;

CREATE TABLE app.note_proposals (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    note_id uuid NOT NULL,
    note_owner_id uuid NOT NULL,
    author_id uuid NOT NULL REFERENCES app.users(id) ON DELETE RESTRICT,
    base_version integer NOT NULL CHECK (base_version >= 1),
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
    body text NOT NULL CHECK (octet_length(body) <= 524288),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    reviewer_id uuid NULL REFERENCES app.users(id) ON DELETE RESTRICT,
    reviewed_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT fk_note_proposals_note FOREIGN KEY (note_id, note_owner_id)
        REFERENCES app.notes(id, owner_id) ON DELETE CASCADE,
    CONSTRAINT chk_note_proposals_review_state CHECK (
        (status = 'pending' AND reviewer_id IS NULL AND reviewed_at IS NULL)
        OR (status IN ('approved', 'rejected') AND reviewer_id IS NOT NULL AND reviewed_at IS NOT NULL AND reviewer_id <> author_id)
    )
);

CREATE INDEX idx_note_proposals_note_pending
    ON app.note_proposals (note_id, created_at DESC, id DESC)
    WHERE status = 'pending';

CREATE TABLE app.note_idempotency_keys (
    actor_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    note_id uuid NOT NULL,
    note_owner_id uuid NOT NULL,
    operation text NOT NULL CHECK (char_length(operation) BETWEEN 1 AND 80),
    idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
    request_hash text NOT NULL,
    response_body jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (actor_id, note_id, operation, idempotency_key),
    CONSTRAINT fk_note_idempotency_note FOREIGN KEY (note_id, note_owner_id)
        REFERENCES app.notes(id, owner_id) ON DELETE CASCADE
);

CREATE TABLE app.note_drafts (
    user_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    target text NOT NULL CHECK (char_length(btrim(target)) BETWEEN 1 AND 200),
    body text NOT NULL CHECK (octet_length(body) <= 524288),
    expires_at timestamptz NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, target)
);

CREATE INDEX idx_note_drafts_user_updated ON app.note_drafts (user_id, updated_at DESC);

CREATE FUNCTION app.guard_note_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_uid uuid := app.current_user_id();
BEGIN
    IF NEW.id <> OLD.id OR NEW.owner_id <> OLD.owner_id OR NEW.vault_id <> OLD.vault_id THEN
        RAISE EXCEPTION '노트 소유자 또는 볼트는 변경할 수 없습니다.' USING ERRCODE = '42501';
    END IF;

    IF NEW.version < OLD.version OR NEW.fencing_seq < OLD.fencing_seq THEN
        RAISE EXCEPTION '노트 버전 또는 펜싱 토큰은 감소할 수 없습니다.' USING ERRCODE = '22023';
    END IF;

    IF v_uid IS DISTINCT FROM OLD.owner_id THEN
        IF NEW.trashed_at IS DISTINCT FROM OLD.trashed_at THEN
            RAISE EXCEPTION '노트 소유자만 휴지통 상태를 변경할 수 있습니다.' USING ERRCODE = '42501';
        END IF;
        IF NEW.approval_required IS DISTINCT FROM OLD.approval_required THEN
            RAISE EXCEPTION '노트 소유자만 승인 보호 설정을 변경할 수 있습니다.' USING ERRCODE = '42501';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_notes_guard_update
    BEFORE UPDATE ON app.notes
    FOR EACH ROW
    EXECUTE FUNCTION app.guard_note_update();

CREATE FUNCTION app.guard_note_proposal_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app
AS $$
BEGIN
    IF OLD.status <> 'pending' THEN
        RAISE EXCEPTION '이미 처리된 수정 제안은 변경할 수 없습니다.' USING ERRCODE = '22023';
    END IF;

    IF NEW.id <> OLD.id
        OR NEW.note_id <> OLD.note_id
        OR NEW.note_owner_id <> OLD.note_owner_id
        OR NEW.author_id <> OLD.author_id
        OR NEW.base_version <> OLD.base_version
        OR NEW.title <> OLD.title
        OR NEW.body <> OLD.body
    THEN
        RAISE EXCEPTION '수정 제안의 원본 내용은 변경할 수 없습니다.' USING ERRCODE = '42501';
    END IF;

    IF NEW.status IN ('approved', 'rejected') AND (NEW.reviewer_id IS NULL OR NEW.reviewer_id = OLD.author_id) THEN
        RAISE EXCEPTION '작성자가 아닌 다른 편집자만 수정 제안을 승인하거나 반려할 수 있습니다.' USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_note_proposals_guard_update
    BEFORE UPDATE ON app.note_proposals
    FOR EACH ROW
    EXECUTE FUNCTION app.guard_note_proposal_update();

ALTER TABLE app.notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.notes FORCE ROW LEVEL SECURITY;

ALTER TABLE app.note_shares ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.note_shares FORCE ROW LEVEL SECURITY;

ALTER TABLE app.note_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.note_versions FORCE ROW LEVEL SECURITY;

ALTER TABLE app.note_edit_leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.note_edit_leases FORCE ROW LEVEL SECURITY;

ALTER TABLE app.note_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.note_proposals FORCE ROW LEVEL SECURITY;

ALTER TABLE app.note_idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.note_idempotency_keys FORCE ROW LEVEL SECURITY;

ALTER TABLE app.note_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.note_drafts FORCE ROW LEVEL SECURITY;

-- Non-recursive RLS on app.note_shares (never references app.notes)
CREATE POLICY note_shares_select ON app.note_shares
    FOR SELECT
    TO synalogue_app
    USING (
        note_owner_id = app.current_user_id()
        OR (
            grantee_user_id = app.current_user_id()
            AND EXISTS (SELECT FROM app.users u WHERE u.id=note_owner_id AND u.state='active')
            AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > now())
        )
    );

CREATE POLICY note_shares_insert ON app.note_shares
    FOR INSERT
    TO synalogue_app
    WITH CHECK (note_owner_id = app.current_user_id());

CREATE POLICY note_shares_update ON app.note_shares
    FOR UPDATE
    TO synalogue_app
    USING (note_owner_id = app.current_user_id())
    WITH CHECK (note_owner_id = app.current_user_id());

CREATE POLICY note_shares_delete ON app.note_shares
    FOR DELETE
    TO synalogue_app
    USING (note_owner_id = app.current_user_id());

-- RLS on app.notes (references app.note_shares and app.vaults only; acyclic)
CREATE POLICY notes_select ON app.notes
    FOR SELECT
    TO synalogue_app
    USING (
        owner_id = app.current_user_id()
        OR (
            trashed_at IS NULL
            AND EXISTS (
                SELECT 1
                FROM app.note_shares s
                WHERE s.note_id = app.notes.id
                  AND s.grantee_user_id = app.current_user_id()
                  AND s.revoked_at IS NULL
                  AND (s.expires_at IS NULL OR s.expires_at > now())
            )
        )
    );

CREATE POLICY notes_insert ON app.notes
    FOR INSERT
    TO synalogue_app
    WITH CHECK (
        owner_id = app.current_user_id()
        AND EXISTS (
            SELECT 1
            FROM app.vaults v
            WHERE v.id = vault_id
              AND v.owner_user_id = app.current_user_id()
        )
    );

CREATE POLICY notes_update ON app.notes
    FOR UPDATE
    TO synalogue_app
    USING (
        owner_id = app.current_user_id()
        OR (
            trashed_at IS NULL
            AND EXISTS (
                SELECT 1
                FROM app.note_shares s
                WHERE s.note_id = app.notes.id
                  AND s.grantee_user_id = app.current_user_id()
                  AND s.can_edit = true
                  AND s.revoked_at IS NULL
                  AND (s.expires_at IS NULL OR s.expires_at > now())
            )
        )
    )
    WITH CHECK (
        owner_id = app.current_user_id()
        OR (
            trashed_at IS NULL
            AND EXISTS (
                SELECT 1
                FROM app.note_shares s
                WHERE s.note_id = app.notes.id
                  AND s.grantee_user_id = app.current_user_id()
                  AND s.can_edit = true
                  AND s.revoked_at IS NULL
                  AND (s.expires_at IS NULL OR s.expires_at > now())
            )
        )
    );

CREATE POLICY notes_delete ON app.notes
    FOR DELETE
    TO synalogue_app
    USING (owner_id = app.current_user_id());

-- RLS on app.note_versions (owner-only read; owner or active write-share append)
CREATE POLICY note_versions_select ON app.note_versions
    FOR SELECT
    TO synalogue_app
    USING (note_owner_id = app.current_user_id());

CREATE POLICY note_versions_insert ON app.note_versions
    FOR INSERT
    TO synalogue_app
    WITH CHECK (
        note_owner_id = app.current_user_id()
        OR EXISTS (
            SELECT 1
            FROM app.note_shares s
            WHERE s.note_id = app.note_versions.note_id
              AND s.grantee_user_id = app.current_user_id()
              AND s.can_edit = true
              AND s.revoked_at IS NULL
              AND (s.expires_at IS NULL OR s.expires_at > now())
        )
    );

-- RLS on app.note_edit_leases (acyclic: references app.note_shares only)
CREATE POLICY note_edit_leases_select ON app.note_edit_leases
    FOR SELECT
    TO synalogue_app
    USING (
        note_owner_id = app.current_user_id()
        OR holder_user_id = app.current_user_id()
        OR EXISTS (
            SELECT 1
            FROM app.note_shares s
            WHERE s.note_id = app.note_edit_leases.note_id
              AND s.grantee_user_id = app.current_user_id()
              AND s.can_edit = true
              AND s.revoked_at IS NULL
              AND (s.expires_at IS NULL OR s.expires_at > now())
        )
    );

CREATE POLICY note_edit_leases_insert ON app.note_edit_leases
    FOR INSERT
    TO synalogue_app
    WITH CHECK (
        holder_user_id = app.current_user_id()
        AND (
            note_owner_id = app.current_user_id()
            OR EXISTS (
                SELECT 1
                FROM app.note_shares s
                WHERE s.note_id = app.note_edit_leases.note_id
                  AND s.grantee_user_id = app.current_user_id()
                  AND s.can_edit = true
                  AND s.revoked_at IS NULL
                  AND (s.expires_at IS NULL OR s.expires_at > now())
            )
        )
    );

CREATE POLICY note_edit_leases_update ON app.note_edit_leases
    FOR UPDATE
    TO synalogue_app
    USING (
        note_owner_id = app.current_user_id()
        OR holder_user_id = app.current_user_id()
        OR expires_at <= clock_timestamp()
    )
    WITH CHECK (
        note_owner_id = app.current_user_id()
        OR holder_user_id = app.current_user_id()
        OR expires_at <= clock_timestamp()
    );

CREATE POLICY note_edit_leases_delete ON app.note_edit_leases
    FOR DELETE
    TO synalogue_app
    USING (note_owner_id = app.current_user_id());

-- RLS on app.note_proposals (editors only; review requires different editor)
CREATE POLICY note_proposals_select ON app.note_proposals
    FOR SELECT
    TO synalogue_app
    USING (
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
    );

CREATE POLICY note_proposals_insert ON app.note_proposals
    FOR INSERT
    TO synalogue_app
    WITH CHECK (
        author_id = app.current_user_id()
        AND status = 'pending'
        AND reviewer_id IS NULL
        AND reviewed_at IS NULL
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
    );

CREATE POLICY note_proposals_update ON app.note_proposals
    FOR UPDATE
    TO synalogue_app
    USING (
        author_id <> app.current_user_id()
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
        author_id <> app.current_user_id()
        AND reviewer_id = app.current_user_id()
        AND status IN ('approved', 'rejected')
    );

-- RLS on app.note_idempotency_keys
CREATE POLICY note_idempotency_select ON app.note_idempotency_keys
    FOR SELECT
    TO synalogue_app
    USING (actor_id = app.current_user_id());

CREATE POLICY note_idempotency_insert ON app.note_idempotency_keys
    FOR INSERT
    TO synalogue_app
    WITH CHECK (actor_id = app.current_user_id());

CREATE POLICY note_idempotency_delete ON app.note_idempotency_keys
    FOR DELETE
    TO synalogue_app
    USING (actor_id = app.current_user_id() OR note_owner_id = app.current_user_id());

-- RLS on app.note_drafts
CREATE POLICY note_drafts_select ON app.note_drafts
    FOR SELECT
    TO synalogue_app
    USING (
        user_id = app.current_user_id()
        AND (expires_at IS NULL OR expires_at > now())
    );

CREATE POLICY note_drafts_insert ON app.note_drafts
    FOR INSERT
    TO synalogue_app
    WITH CHECK (user_id = app.current_user_id());

CREATE POLICY note_drafts_update ON app.note_drafts
    FOR UPDATE
    TO synalogue_app
    USING (user_id = app.current_user_id())
    WITH CHECK (user_id = app.current_user_id());

CREATE POLICY note_drafts_delete ON app.note_drafts
    FOR DELETE
    TO synalogue_app
    USING (user_id = app.current_user_id());

-- Explicit grants for runtime role synalogue_app
GRANT SELECT, INSERT, UPDATE, DELETE ON app.notes TO synalogue_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.note_shares TO synalogue_app;
GRANT SELECT, INSERT ON app.note_versions TO synalogue_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.note_edit_leases TO synalogue_app;
GRANT SELECT, INSERT, UPDATE ON app.note_proposals TO synalogue_app;
GRANT SELECT, INSERT, DELETE ON app.note_idempotency_keys TO synalogue_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.note_drafts TO synalogue_app;

REVOKE ALL ON FUNCTION app.guard_note_update() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.guard_note_proposal_update() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION app.guard_note_update() TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.guard_note_proposal_update() TO synalogue_app;
