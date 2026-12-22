ALTER TABLE app.vault_entries ADD COLUMN trashed_at timestamptz NULL;

CREATE TABLE app.note_projection_roots (
    vault_id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    folder_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT note_projection_roots_identity UNIQUE (folder_id, vault_id, owner_id),
    CONSTRAINT note_projection_roots_vault_fk
        FOREIGN KEY (vault_id, owner_id)
        REFERENCES app.vaults(id, owner_user_id) ON DELETE CASCADE,
    CONSTRAINT note_projection_roots_folder_fk
        FOREIGN KEY (folder_id, vault_id, owner_id)
        REFERENCES app.vault_entries(id, vault_id, owner_id) ON DELETE CASCADE
);

CREATE TABLE app.note_entries (
    note_id uuid PRIMARY KEY,
    note_owner_id uuid NOT NULL,
    vault_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    entry_id uuid NULL,
    parent_id uuid NULL,
    name text NOT NULL,
    note_version integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT note_entries_note_fk
        FOREIGN KEY (note_id, note_owner_id)
        REFERENCES app.notes(id, owner_id) ON DELETE CASCADE,
    CONSTRAINT note_entries_vault_fk
        FOREIGN KEY (vault_id, owner_id)
        REFERENCES app.vaults(id, owner_user_id) ON DELETE CASCADE,
    CONSTRAINT note_entries_entry_fk
        FOREIGN KEY (entry_id, vault_id, owner_id)
        REFERENCES app.vault_entries(id, vault_id, owner_id) ON DELETE CASCADE,
    CONSTRAINT note_entries_entry_unique UNIQUE (entry_id)
);

CREATE TABLE app.note_projection_quota_audit (
    user_id uuid PRIMARY KEY REFERENCES app.users(id) ON DELETE CASCADE,
    previous_quota_bytes bigint NOT NULL,
    new_quota_bytes bigint NOT NULL,
    previous_used_bytes bigint NOT NULL,
    new_used_bytes bigint NOT NULL,
    projected_bytes bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.projection_backfill_state (
    id boolean PRIMARY KEY DEFAULT true CHECK (id)
);
REVOKE ALL ON app.projection_backfill_state FROM PUBLIC, synalogue_app;
GRANT SELECT, INSERT, DELETE ON app.projection_backfill_state TO synalogue_owner;

CREATE TABLE app.projection_write_guard (
    txid bigint PRIMARY KEY
);
REVOKE ALL ON app.projection_write_guard FROM PUBLIC, synalogue_app;
GRANT SELECT, INSERT, DELETE ON app.projection_write_guard TO synalogue_owner;

CREATE OR REPLACE FUNCTION app.lock_vault_entry_quota()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_uid uuid := app.current_user_id();
BEGIN
    IF v_uid IS NULL THEN
        RETURN NULL;
    END IF;
    PERFORM 1 FROM app.user_storage_quotas WHERE user_id = v_uid FOR UPDATE;
    RETURN NULL;
END;
$$;

-- Entry writes are serialized by the row guard on the entry owner's quota.
-- The old actor-level statement lock could block shared editors on their own
-- missing/exhausted quota, so only the vault-delete lock remains.
DROP TRIGGER IF EXISTS trg_vault_entries_lock_quota ON app.vault_entries;

ALTER TABLE app.note_projection_roots ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.note_projection_roots FORCE ROW LEVEL SECURITY;
ALTER TABLE app.note_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.note_entries FORCE ROW LEVEL SECURITY;
ALTER TABLE app.note_projection_quota_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.note_projection_quota_audit FORCE ROW LEVEL SECURITY;

CREATE POLICY owner_full_access ON app.note_projection_roots
    FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_full_access ON app.note_entries
    FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_full_access ON app.note_projection_quota_audit
    FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);

CREATE POLICY note_projection_roots_select ON app.note_projection_roots
    FOR SELECT TO synalogue_app
    USING (
        owner_id = app.current_user_id()
        AND EXISTS (
            SELECT 1 FROM app.vaults v
             WHERE v.id = vault_id AND v.owner_user_id = app.current_user_id()
        )
    );
CREATE POLICY note_entries_select ON app.note_entries
    FOR SELECT TO synalogue_app
    USING (
        owner_id = app.current_user_id()
        AND EXISTS (
            SELECT 1 FROM app.vaults v
             WHERE v.id = vault_id AND v.owner_user_id = app.current_user_id()
        )
    );

GRANT SELECT ON app.note_projection_roots TO synalogue_app;
GRANT SELECT ON app.note_entries TO synalogue_app;

CREATE OR REPLACE FUNCTION app.guard_vault_entry()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_uid uuid := app.current_user_id();
    v_parent_kind text;
    v_depth integer;
    v_bytes integer;
    v_new_bytes bigint;
    v_quota app.user_storage_quotas%ROWTYPE;
    v_backfill boolean := EXISTS (SELECT 1 FROM app.projection_backfill_state);
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF v_uid IS NOT NULL AND NEW.owner_id <> v_uid
           AND NOT EXISTS (SELECT 1 FROM app.projection_write_guard
                           WHERE txid = txid_current()) THEN
            RAISE EXCEPTION 'vault_entry_owner_mismatch' USING ERRCODE = '42501';
        END IF;
        IF NEW.version < 1 THEN
            RAISE EXCEPTION 'vault_entry_version_must_start_at_one' USING ERRCODE = '22023';
        END IF;
        IF NEW.version <> 1
           AND NOT EXISTS (SELECT 1 FROM app.projection_write_guard
                           WHERE txid = txid_current()) THEN
            RAISE EXCEPTION 'vault_entry_version_must_start_at_one' USING ERRCODE = '22023';
        END IF;
        IF NEW.trashed_at IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM app.projection_write_guard
                           WHERE txid = txid_current()) THEN
            RAISE EXCEPTION 'vault_entry_trash_requires_projection' USING ERRCODE = '42501';
        END IF;
        NEW.created_at := now();
        NEW.updated_at := now();

        IF NEW.parent_id IS NOT NULL THEN
            SELECT kind INTO v_parent_kind
              FROM app.vault_entries
             WHERE id = NEW.parent_id
               AND vault_id = NEW.vault_id
               AND owner_id = NEW.owner_id
             FOR KEY SHARE;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'vault_parent_not_found' USING ERRCODE = '23503';
            END IF;
            IF v_parent_kind <> 'folder' THEN
                RAISE EXCEPTION 'vault_parent_not_folder' USING ERRCODE = '23514';
            END IF;

            WITH RECURSIVE ancestors AS (
                SELECT id, parent_id, octet_length(name) AS bytes, 1 AS depth
                  FROM app.vault_entries
                 WHERE id = NEW.parent_id
                UNION ALL
                SELECT e.id, e.parent_id, a.bytes + 1 + octet_length(e.name), a.depth + 1
                  FROM app.vault_entries e
                  JOIN ancestors a ON e.id = a.parent_id
            )
            SELECT max(depth), max(bytes) INTO v_depth, v_bytes FROM ancestors;

            IF v_depth >= 64 THEN
                RAISE EXCEPTION 'vault_path_too_deep' USING ERRCODE = '22023';
            END IF;
            IF v_bytes + 1 + octet_length(NEW.name) > 4096 THEN
                RAISE EXCEPTION 'vault_path_too_long' USING ERRCODE = '22023';
            END IF;
        END IF;

        IF NOT v_backfill THEN
            v_new_bytes := COALESCE(octet_length(NEW.content), 0);
            SELECT * INTO v_quota
              FROM app.user_storage_quotas
             WHERE user_id = NEW.owner_id
             FOR UPDATE;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'vault_storage_quota_exceeded' USING ERRCODE = 'P0001';
            END IF;
            IF v_quota.used_bytes::numeric + v_quota.reserved_bytes::numeric
               + v_new_bytes::numeric > v_quota.quota_bytes::numeric THEN
                RAISE EXCEPTION 'vault_storage_quota_exceeded' USING ERRCODE = 'P0001';
            END IF;
            UPDATE app.user_storage_quotas
               SET used_bytes = used_bytes + v_new_bytes
             WHERE user_id = NEW.owner_id;
        END IF;
        RETURN NEW;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        IF EXISTS (SELECT 1 FROM app.note_entries WHERE entry_id = OLD.id)
           AND NOT EXISTS (SELECT 1 FROM app.projection_write_guard
                           WHERE txid = txid_current()) THEN
            RAISE EXCEPTION 'projected_note_read_only' USING ERRCODE = '42501';
        END IF;
        IF NEW.trashed_at IS DISTINCT FROM OLD.trashed_at
           AND NOT EXISTS (SELECT 1 FROM app.projection_write_guard
                           WHERE txid = txid_current()) THEN
            RAISE EXCEPTION 'vault_entry_trash_requires_projection' USING ERRCODE = '42501';
        END IF;
        IF NEW.id <> OLD.id
           OR NEW.vault_id <> OLD.vault_id
           OR NEW.owner_id <> OLD.owner_id
           OR NEW.kind <> OLD.kind
           OR NEW.name <> OLD.name
           OR NEW.parent_id IS DISTINCT FROM OLD.parent_id THEN
            RAISE EXCEPTION 'vault_entry_identity_immutable' USING ERRCODE = '42501';
        END IF;
        NEW.created_at := OLD.created_at;

        IF NEW.content IS NOT DISTINCT FROM OLD.content THEN
            NEW.version := OLD.version;
            NEW.updated_at := OLD.updated_at;
            RETURN NEW;
        END IF;

        IF NEW.version <> OLD.version + 1 THEN
            RAISE EXCEPTION 'vault_entry_version_conflict' USING ERRCODE = '22023';
        END IF;
        NEW.version := OLD.version + 1;
        NEW.updated_at := now();

        INSERT INTO app.vault_entry_versions
            (entry_id, vault_id, owner_id, version, content, created_at)
        VALUES
            (OLD.id, OLD.vault_id, OLD.owner_id, OLD.version, OLD.content, now());

        IF NOT v_backfill THEN
            v_new_bytes := COALESCE(octet_length(NEW.content), 0);
            SELECT * INTO v_quota
              FROM app.user_storage_quotas
             WHERE user_id = NEW.owner_id
             FOR UPDATE;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'vault_storage_quota_exceeded' USING ERRCODE = 'P0001';
            END IF;
            IF v_quota.used_bytes::numeric + v_quota.reserved_bytes::numeric
               + v_new_bytes::numeric > v_quota.quota_bytes::numeric THEN
                RAISE EXCEPTION 'vault_storage_quota_exceeded' USING ERRCODE = 'P0001';
            END IF;
            UPDATE app.user_storage_quotas
               SET used_bytes = used_bytes + v_new_bytes
             WHERE user_id = NEW.owner_id;
        END IF;
        RETURN NEW;
    END IF;

    RETURN NEW;
END;
$$;

CREATE FUNCTION app.project_note_history(
    p_note_id uuid,
    p_entry_id uuid,
    p_charge boolean
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_owner uuid;
    v_bytes bigint := 0;
    v_quota app.user_storage_quotas%ROWTYPE;
BEGIN
    SELECT n.owner_id INTO v_owner FROM app.notes n WHERE n.id = p_note_id;
    IF NOT FOUND THEN
        RETURN;
    END IF;

    SELECT COALESCE(sum(octet_length(nv.body)), 0)
      INTO v_bytes
      FROM app.note_versions nv
      JOIN app.notes n ON n.id = nv.note_id
     WHERE nv.note_id = p_note_id
       AND nv.version < n.version
       AND NOT EXISTS (
           SELECT 1 FROM app.vault_entry_versions ev
            WHERE ev.entry_id = p_entry_id AND ev.version = nv.version
       );

    INSERT INTO app.vault_entry_versions
        (entry_id, vault_id, owner_id, version, content, created_at)
    SELECT ne.entry_id, ne.vault_id, ne.owner_id, nv.version,
           convert_to(nv.body, 'UTF8'), nv.created_at
      FROM app.note_entries ne
      JOIN app.notes n ON n.id = ne.note_id
      JOIN app.note_versions nv ON nv.note_id = n.id AND nv.version < n.version
     WHERE ne.note_id = p_note_id
    ON CONFLICT (entry_id, version) DO NOTHING;

    IF p_charge AND v_bytes > 0
       AND NOT EXISTS (SELECT 1 FROM app.projection_backfill_state) THEN
        SELECT * INTO v_quota
          FROM app.user_storage_quotas
         WHERE user_id = v_owner
         FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'vault_storage_quota_exceeded' USING ERRCODE = 'P0001';
        END IF;
        IF v_quota.used_bytes::numeric + v_quota.reserved_bytes::numeric
           + v_bytes::numeric > v_quota.quota_bytes::numeric THEN
            RAISE EXCEPTION 'vault_storage_quota_exceeded' USING ERRCODE = 'P0001';
        END IF;
        UPDATE app.user_storage_quotas
           SET used_bytes = used_bytes + v_bytes
         WHERE user_id = v_owner;
    END IF;
END;
$$;

CREATE FUNCTION app.project_note(p_note_id uuid, p_charge boolean DEFAULT true)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_note app.notes%ROWTYPE;
    v_map app.note_entries%ROWTYPE;
    v_root app.note_projection_roots%ROWTYPE;
    v_folder_id uuid;
    v_entry_id uuid;
    v_name text;
    v_candidate text;
    v_suffix integer;
BEGIN
    SELECT * INTO v_note FROM app.notes WHERE id = p_note_id;
    IF NOT FOUND THEN
        RETURN;
    END IF;

    -- Serialize root creation per vault; concurrent note writes must share one root.
    PERFORM 1 FROM app.vaults WHERE id = v_note.vault_id FOR UPDATE;
    SELECT * INTO v_map FROM app.note_entries WHERE note_id = p_note_id;

    INSERT INTO app.projection_write_guard(txid)
    VALUES (txid_current())
    ON CONFLICT (txid) DO NOTHING;

    SELECT * INTO v_root
      FROM app.note_projection_roots
     WHERE vault_id = v_note.vault_id;
    IF FOUND THEN
        SELECT id INTO v_folder_id
          FROM app.vault_entries
         WHERE id = v_root.folder_id AND trashed_at IS NULL;
    END IF;

    IF v_folder_id IS NULL THEN
        v_name := 'SynaLogue Notes ' || v_note.vault_id;
        v_suffix := 0;
        LOOP
            BEGIN
                INSERT INTO app.vault_entries
                    (vault_id, owner_id, parent_id, name, kind, content, version)
                VALUES
                    (v_note.vault_id, v_note.owner_id, NULL, v_name, 'folder', NULL, 1)
                RETURNING id INTO v_folder_id;
                EXIT;
            EXCEPTION WHEN unique_violation THEN
                v_suffix := v_suffix + 1;
                v_name := 'SynaLogue Notes ' || v_note.vault_id || '-' || v_suffix;
            END;
        END LOOP;

        INSERT INTO app.note_projection_roots (vault_id, owner_id, folder_id)
        VALUES (v_note.vault_id, v_note.owner_id, v_folder_id)
        ON CONFLICT (vault_id) DO UPDATE
            SET folder_id = EXCLUDED.folder_id,
                owner_id = EXCLUDED.owner_id;
    END IF;

    IF v_map.note_id IS NULL THEN
        v_candidate := v_note.title || '-' || v_note.id || '.md';
        IF octet_length(v_candidate) <= 255
           AND v_candidate !~ '[/\\]'
           AND v_candidate !~ '[\u0001-\u001F\u007F-\u009F]'
           AND v_candidate !~ '^[A-Za-z]:' THEN
            v_name := v_candidate;
        ELSE
            v_name := 'note-' || v_note.id || '.md';
        END IF;

        INSERT INTO app.note_entries
            (note_id, note_owner_id, vault_id, owner_id, entry_id,
             parent_id, name, note_version)
        VALUES
            (v_note.id, v_note.owner_id, v_note.vault_id, v_note.owner_id,
             NULL, v_folder_id, v_name, v_note.version)
        RETURNING * INTO v_map;
    ELSIF v_map.parent_id IS NULL
           OR NOT EXISTS (SELECT 1 FROM app.vault_entries WHERE id = v_map.parent_id) THEN
        UPDATE app.note_entries
           SET parent_id = v_folder_id
         WHERE note_id = p_note_id;
        v_map.parent_id := v_folder_id;
    END IF;

    IF v_map.entry_id IS NULL THEN
        INSERT INTO app.vault_entries
            (vault_id, owner_id, parent_id, name, kind, content, version, trashed_at)
        VALUES
            (v_note.vault_id, v_note.owner_id, v_map.parent_id, v_map.name,
             'file', convert_to(v_note.body, 'UTF8'),
             GREATEST(v_note.version, 1), v_note.trashed_at)
        RETURNING id INTO v_entry_id;

        UPDATE app.note_entries
           SET entry_id = v_entry_id,
               note_version = v_note.version,
               updated_at = now()
         WHERE note_id = p_note_id;

        IF p_charge AND v_note.version > 1 THEN
            PERFORM app.project_note_history(p_note_id, v_entry_id, true);
        END IF;
    ELSE
        UPDATE app.vault_entries
           SET content = convert_to(v_note.body, 'UTF8'),
               version = version + 1,
               trashed_at = v_note.trashed_at
         WHERE id = v_map.entry_id;

        UPDATE app.note_entries
           SET note_version = v_note.version,
               updated_at = now()
         WHERE note_id = p_note_id;
    END IF;

    DELETE FROM app.projection_write_guard WHERE txid = txid_current();
END;
$$;

CREATE FUNCTION app.project_note_trigger()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
BEGIN
    PERFORM app.project_note(NEW.id, true);
    RETURN NEW;
END;
$$;

CREATE FUNCTION app.delete_projected_note()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_entry_id uuid;
BEGIN
    SELECT entry_id INTO v_entry_id
      FROM app.note_entries
     WHERE note_id = OLD.id;
    IF v_entry_id IS NOT NULL THEN
        DELETE FROM app.vault_entries WHERE id = v_entry_id;
    END IF;
    RETURN OLD;
END;
$$;

CREATE TRIGGER trg_notes_project
    AFTER INSERT OR UPDATE OF title, body, version, trashed_at ON app.notes
    FOR EACH ROW EXECUTE FUNCTION app.project_note_trigger();

CREATE TRIGGER trg_notes_delete_projection
    BEFORE DELETE ON app.notes
    FOR EACH ROW EXECUTE FUNCTION app.delete_projected_note();

DROP POLICY vault_entries_select ON app.vault_entries;
DROP POLICY vault_entries_insert ON app.vault_entries;
DROP POLICY vault_entries_update ON app.vault_entries;
DROP POLICY vault_entry_versions_select ON app.vault_entry_versions;

CREATE POLICY vault_entries_select ON app.vault_entries
    FOR SELECT TO synalogue_app
    USING (
        trashed_at IS NULL
        AND owner_id = app.current_user_id()
        AND EXISTS (
            SELECT 1 FROM app.vaults v
             WHERE v.id = vault_id AND v.owner_user_id = app.current_user_id()
        )
    );
CREATE POLICY vault_entries_insert ON app.vault_entries
    FOR INSERT TO synalogue_app
    WITH CHECK (
        trashed_at IS NULL
        AND owner_id = app.current_user_id()
        AND EXISTS (
            SELECT 1 FROM app.vaults v
             WHERE v.id = vault_id AND v.owner_user_id = app.current_user_id()
        )
    );
CREATE POLICY vault_entries_update ON app.vault_entries
    FOR UPDATE TO synalogue_app
    USING (
        trashed_at IS NULL
        AND owner_id = app.current_user_id()
        AND EXISTS (
            SELECT 1 FROM app.vaults v
             WHERE v.id = vault_id AND v.owner_user_id = app.current_user_id()
        )
    )
    WITH CHECK (
        trashed_at IS NULL
        AND owner_id = app.current_user_id()
        AND EXISTS (
            SELECT 1 FROM app.vaults v
             WHERE v.id = vault_id AND v.owner_user_id = app.current_user_id()
        )
    );
CREATE POLICY vault_entry_versions_select ON app.vault_entry_versions
    FOR SELECT TO synalogue_app
    USING (
        owner_id = app.current_user_id()
        AND EXISTS (
            SELECT 1 FROM app.vaults v
             WHERE v.id = vault_id AND v.owner_user_id = app.current_user_id()
        )
        AND EXISTS (
            SELECT 1 FROM app.vault_entries e
             WHERE e.id = entry_id AND e.trashed_at IS NULL
        )
    );

REVOKE ALL ON FUNCTION app.project_note_history(uuid, uuid, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.project_note(uuid, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.project_note_trigger() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.delete_projected_note() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.project_note_history(uuid, uuid, boolean) TO synalogue_owner;
GRANT EXECUTE ON FUNCTION app.project_note(uuid, boolean) TO synalogue_owner;
GRANT EXECUTE ON FUNCTION app.project_note_trigger() TO synalogue_app, synalogue_owner;
GRANT EXECUTE ON FUNCTION app.delete_projected_note() TO synalogue_app, synalogue_owner;

INSERT INTO app.projection_backfill_state(id) VALUES (true);
SELECT app.project_note(id, false) FROM app.notes ORDER BY id;

INSERT INTO app.vault_entry_versions
    (entry_id, vault_id, owner_id, version, content, created_at)
SELECT ne.entry_id, ne.vault_id, ne.owner_id, nv.version,
       convert_to(nv.body, 'UTF8'), nv.created_at
  FROM app.note_entries ne
  JOIN app.notes n ON n.id = ne.note_id
  JOIN app.note_versions nv ON nv.note_id = n.id AND nv.version < n.version
 WHERE ne.entry_id IS NOT NULL;

WITH current_bytes AS (
    SELECT owner_id, sum(octet_length(body))::bigint AS bytes
      FROM app.notes
     GROUP BY owner_id
), history_bytes AS (
    SELECT n.owner_id, sum(octet_length(nv.body))::bigint AS bytes
      FROM app.notes n
      JOIN app.note_versions nv ON nv.note_id = n.id AND nv.version < n.version
     GROUP BY n.owner_id
), projected AS (
    SELECT u.id AS user_id,
           COALESCE(c.bytes, 0) + COALESCE(h.bytes, 0) AS bytes
      FROM app.users u
      LEFT JOIN current_bytes c ON c.owner_id = u.id
      LEFT JOIN history_bytes h ON h.owner_id = u.id
     WHERE COALESCE(c.bytes, 0) + COALESCE(h.bytes, 0) > 0
), before AS (
    SELECT q.user_id, q.quota_bytes, q.used_bytes, q.reserved_bytes, p.bytes
      FROM app.user_storage_quotas q
      JOIN projected p ON p.user_id = q.user_id
), updated AS (
    UPDATE app.user_storage_quotas q
       SET used_bytes = q.used_bytes + p.bytes,
           quota_bytes = LEAST(
               9223372036854775807::numeric,
               GREATEST(
                   q.quota_bytes::numeric,
                   q.used_bytes::numeric + q.reserved_bytes::numeric + p.bytes::numeric
               )
           )::bigint
      FROM projected p
     WHERE q.user_id = p.user_id
    RETURNING q.user_id
)
INSERT INTO app.note_projection_quota_audit
    (user_id, previous_quota_bytes, new_quota_bytes,
     previous_used_bytes, new_used_bytes, projected_bytes)
SELECT b.user_id,
       b.quota_bytes,
       LEAST(
           9223372036854775807::numeric,
           GREATEST(
               b.quota_bytes::numeric,
               b.used_bytes::numeric + b.reserved_bytes::numeric + b.bytes::numeric
           )
       )::bigint,
       b.used_bytes,
       b.used_bytes + b.bytes,
       b.bytes
  FROM before b
  JOIN updated u ON u.user_id = b.user_id;

DELETE FROM app.projection_backfill_state;