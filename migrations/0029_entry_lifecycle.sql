-- Task 8: Vault entry move/rename identity, cycle/collision checks, recursive trash/restore,
-- and 30-day retention tombstones (no tombstone resurrection, preserves direct-SQL immutability).

ALTER TABLE app.vault_entries
    ADD COLUMN IF NOT EXISTS purge_after timestamptz NULL;

CREATE INDEX IF NOT EXISTS idx_vault_entries_purge_after
    ON app.vault_entries (vault_id, purge_after)
    WHERE trashed_at IS NOT NULL AND purge_after IS NOT NULL;

CREATE TABLE IF NOT EXISTS app.entry_lifecycle_guard (
    txid bigint PRIMARY KEY
);
REVOKE ALL ON app.entry_lifecycle_guard FROM PUBLIC;

CREATE TABLE IF NOT EXISTS app.vault_entry_tombstones (
    entry_id uuid PRIMARY KEY,
    vault_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    path text NOT NULL,
    purged_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (vault_id, owner_id)
        REFERENCES app.vaults (id, owner_user_id)
        ON DELETE CASCADE
);

ALTER TABLE app.vault_entry_tombstones ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.vault_entry_tombstones FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS vault_entry_tombstones_owner ON app.vault_entry_tombstones;
CREATE POLICY vault_entry_tombstones_owner ON app.vault_entry_tombstones
    USING (app.server_authorized() AND owner_id = app.current_user_id())
    WITH CHECK (app.server_authorized() AND owner_id = app.current_user_id());

DROP POLICY IF EXISTS vault_entry_tombstones_admin ON app.vault_entry_tombstones;
CREATE POLICY vault_entry_tombstones_admin ON app.vault_entry_tombstones
    FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);

REVOKE ALL ON app.vault_entry_tombstones FROM PUBLIC;
GRANT SELECT ON app.vault_entry_tombstones TO synalogue_app;

-- Extend guard_vault_entry while preserving 100% of direct-SQL immutability & projection guards.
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
    v_proj_guard boolean := EXISTS (
        SELECT 1 FROM app.projection_write_guard WHERE txid = txid_current()
    );
    v_life_guard boolean := EXISTS (
        SELECT 1 FROM app.entry_lifecycle_guard WHERE txid = txid_current()
    );
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF v_uid IS NOT NULL AND NEW.owner_id <> v_uid AND NOT v_proj_guard THEN
            RAISE EXCEPTION 'vault_entry_owner_mismatch' USING ERRCODE = '42501';
        END IF;
        IF NEW.version < 1 THEN
            RAISE EXCEPTION 'vault_entry_version_must_start_at_one' USING ERRCODE = '22023';
        END IF;
        IF NEW.version <> 1 AND NOT v_proj_guard THEN
            RAISE EXCEPTION 'vault_entry_version_must_start_at_one' USING ERRCODE = '22023';
        END IF;
        IF NEW.trashed_at IS NOT NULL AND NOT v_proj_guard THEN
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
           AND NOT v_proj_guard THEN
            RAISE EXCEPTION 'projected_note_read_only' USING ERRCODE = '42501';
        END IF;
        IF (NEW.trashed_at IS DISTINCT FROM OLD.trashed_at
            OR NEW.purge_after IS DISTINCT FROM OLD.purge_after)
           AND NOT (v_proj_guard OR v_life_guard) THEN
            RAISE EXCEPTION 'vault_entry_trash_requires_projection' USING ERRCODE = '42501';
        END IF;
        IF NEW.id <> OLD.id
           OR NEW.vault_id <> OLD.vault_id
           OR NEW.owner_id <> OLD.owner_id
           OR NEW.kind <> OLD.kind THEN
            RAISE EXCEPTION 'vault_entry_identity_immutable' USING ERRCODE = '42501';
        END IF;
        IF (NEW.name <> OLD.name OR NEW.parent_id IS DISTINCT FROM OLD.parent_id)
           AND NOT v_life_guard THEN
            RAISE EXCEPTION 'vault_entry_identity_immutable' USING ERRCODE = '42501';
        END IF;

        NEW.created_at := OLD.created_at;

        IF NEW.content IS NOT DISTINCT FROM OLD.content THEN
            NEW.version := OLD.version;
            IF v_life_guard THEN
                NEW.updated_at := now();
            ELSE
                NEW.updated_at := OLD.updated_at;
            END IF;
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

-- Helper: compute full path of an entry
CREATE OR REPLACE FUNCTION app.vault_entry_full_path(p_entry_id uuid)
RETURNS text
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
    WITH RECURSIVE chain AS (
        SELECT id, parent_id, name, 1 AS lvl
          FROM app.vault_entries
         WHERE id = p_entry_id
        UNION ALL
        SELECT e.id, e.parent_id, e.name, c.lvl + 1
          FROM app.vault_entries e
          JOIN chain c ON e.id = c.parent_id
    )
    SELECT string_agg(name, '/' ORDER BY lvl DESC) FROM chain;
$$;

-- Controlled atomic move/rename with cycle, depth, path-length, and deterministic lock ordering
CREATE OR REPLACE FUNCTION app.move_vault_entry(
    p_entry_id uuid,
    p_set_parent boolean,
    p_new_parent_id uuid,
    p_new_name text
)
RETURNS app.vault_entries
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_uid uuid := app.current_user_id();
    v_entry app.vault_entries%ROWTYPE;
    v_parent app.vault_entries%ROWTYPE;
    v_target_parent uuid;
    v_target_name text;
    v_parent_depth integer := 0;
    v_parent_bytes integer := 0;
    v_sub_depth integer := 1;
    v_sub_bytes integer := 0;
    v_cycle boolean := false;
    v_result app.vault_entries%ROWTYPE;
BEGIN
    IF NOT app.server_authorized() OR v_uid IS NULL THEN
        RAISE EXCEPTION 'unauthorized' USING ERRCODE = '42501';
    END IF;

    -- Lock vault row first to serialize concurrent subtree moves cleanly without deadlocks.
    PERFORM 1 FROM app.vaults v
      JOIN app.vault_entries e ON e.vault_id = v.id
     WHERE e.id = p_entry_id AND e.owner_id = v_uid
     FOR UPDATE OF v;

    SELECT * INTO v_entry
      FROM app.vault_entries
     WHERE id = p_entry_id AND owner_id = v_uid
     FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'vault_entry_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF v_entry.trashed_at IS NOT NULL THEN
        RAISE EXCEPTION 'vault_entry_trashed' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM app.note_entries WHERE entry_id = v_entry.id) THEN
        RAISE EXCEPTION 'projected_note_read_only' USING ERRCODE = '42501';
    END IF;

    v_target_parent := CASE WHEN p_set_parent THEN p_new_parent_id ELSE v_entry.parent_id END;
    v_target_name := COALESCE(p_new_name, v_entry.name);

    IF v_target_parent IS NOT NULL THEN
        IF v_target_parent = v_entry.id THEN
            RAISE EXCEPTION 'vault_move_cycle' USING ERRCODE = '22023';
        END IF;
        SELECT * INTO v_parent
          FROM app.vault_entries
         WHERE id = v_target_parent
           AND vault_id = v_entry.vault_id
           AND owner_id = v_uid
         FOR KEY SHARE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'vault_parent_not_found' USING ERRCODE = '23503';
        END IF;
        IF v_parent.kind <> 'folder' THEN
            RAISE EXCEPTION 'vault_parent_not_folder' USING ERRCODE = '23514';
        END IF;
        IF v_parent.trashed_at IS NOT NULL THEN
            RAISE EXCEPTION 'vault_parent_trashed' USING ERRCODE = '22023';
        END IF;

        -- Cycle check: target parent must not be inside v_entry's subtree.
        WITH RECURSIVE sub AS (
            SELECT id FROM app.vault_entries WHERE id = v_entry.id
            UNION ALL
            SELECT e.id FROM app.vault_entries e JOIN sub s ON e.parent_id = s.id
        )
        SELECT EXISTS(SELECT 1 FROM sub WHERE id = v_target_parent) INTO v_cycle;
        IF v_cycle THEN
            RAISE EXCEPTION 'vault_move_cycle' USING ERRCODE = '22023';
        END IF;

        WITH RECURSIVE anc AS (
            SELECT id, parent_id, octet_length(name) AS bytes, 1 AS depth
              FROM app.vault_entries
             WHERE id = v_target_parent
            UNION ALL
            SELECT e.id, e.parent_id, a.bytes + 1 + octet_length(e.name), a.depth + 1
              FROM app.vault_entries e
              JOIN anc a ON e.id = a.parent_id
        )
        SELECT max(depth), max(bytes) INTO v_parent_depth, v_parent_bytes FROM anc;
    END IF;

    -- Measure moved subtree max relative depth and path byte length.
    WITH RECURSIVE sub AS (
        SELECT id, 1 AS rel_depth, octet_length(v_target_name) AS rel_bytes
          FROM app.vault_entries
         WHERE id = v_entry.id
        UNION ALL
        SELECT e.id, s.rel_depth + 1, s.rel_bytes + 1 + octet_length(e.name)
          FROM app.vault_entries e
          JOIN sub s ON e.parent_id = s.id
    )
    SELECT max(rel_depth), max(rel_bytes) INTO v_sub_depth, v_sub_bytes FROM sub;

    IF v_parent_depth + v_sub_depth > 64 THEN
        RAISE EXCEPTION 'vault_path_too_deep' USING ERRCODE = '22023';
    END IF;
    IF (CASE WHEN v_parent_bytes > 0 THEN v_parent_bytes + 1 + v_sub_bytes ELSE v_sub_bytes END) > 4096 THEN
        RAISE EXCEPTION 'vault_path_too_long' USING ERRCODE = '22023';
    END IF;

    INSERT INTO app.entry_lifecycle_guard(txid) VALUES (txid_current()) ON CONFLICT DO NOTHING;
    BEGIN
        UPDATE app.vault_entries
           SET parent_id = v_target_parent,
               name = v_target_name
         WHERE id = v_entry.id
        RETURNING * INTO v_result;
    EXCEPTION WHEN OTHERS THEN
        DELETE FROM app.entry_lifecycle_guard WHERE txid = txid_current();
        RAISE;
    END;
    DELETE FROM app.entry_lifecycle_guard WHERE txid = txid_current();

    RETURN v_result;
END;
$$;

-- Recursive trash with 30-day retention window
CREATE OR REPLACE FUNCTION app.trash_vault_entry_tree(
    p_entry_id uuid,
    p_retention_days integer DEFAULT 30
)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_uid uuid := app.current_user_id();
    v_entry app.vault_entries%ROWTYPE;
    v_count integer := 0;
BEGIN
    IF NOT app.server_authorized() OR v_uid IS NULL THEN
        RAISE EXCEPTION 'unauthorized' USING ERRCODE = '42501';
    END IF;
    IF p_retention_days < 1 OR p_retention_days > 365 THEN
        RAISE EXCEPTION 'invalid_retention_days' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_entry
      FROM app.vault_entries
     WHERE id = p_entry_id AND owner_id = v_uid
     FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'vault_entry_not_found' USING ERRCODE = 'P0002';
    END IF;

    INSERT INTO app.entry_lifecycle_guard(txid) VALUES (txid_current()) ON CONFLICT DO NOTHING;
    BEGIN
        WITH RECURSIVE sub AS (
            SELECT id FROM app.vault_entries WHERE id = v_entry.id
            UNION ALL
            SELECT e.id FROM app.vault_entries e JOIN sub s ON e.parent_id = s.id
        )
        UPDATE app.vault_entries e
           SET trashed_at = COALESCE(e.trashed_at, now()),
               purge_after = COALESCE(e.purge_after, now() + make_interval(days => p_retention_days))
          FROM sub
         WHERE e.id = sub.id
           AND NOT EXISTS (SELECT 1 FROM app.note_entries ne WHERE ne.entry_id = e.id);
        GET DIAGNOSTICS v_count = ROW_COUNT;
    EXCEPTION WHEN OTHERS THEN
        DELETE FROM app.entry_lifecycle_guard WHERE txid = txid_current();
        RAISE;
    END;
    DELETE FROM app.entry_lifecycle_guard WHERE txid = txid_current();

    RETURN v_count;
END;
$$;

-- Recursive restore (blocks resurrecting tombstoned/purged entries or restoring under trashed parent)
CREATE OR REPLACE FUNCTION app.restore_vault_entry_tree(p_entry_id uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_uid uuid := app.current_user_id();
    v_entry app.vault_entries%ROWTYPE;
    v_parent_trashed timestamptz;
    v_count integer := 0;
BEGIN
    IF NOT app.server_authorized() OR v_uid IS NULL THEN
        RAISE EXCEPTION 'unauthorized' USING ERRCODE = '42501';
    END IF;

    IF EXISTS (
        SELECT 1 FROM app.vault_entry_tombstones
         WHERE entry_id = p_entry_id AND owner_id = v_uid
    ) THEN
        RAISE EXCEPTION 'vault_entry_tombstoned' USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_entry
      FROM app.vault_entries
     WHERE id = p_entry_id AND owner_id = v_uid
     FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'vault_entry_not_found' USING ERRCODE = 'P0002';
    END IF;

    IF v_entry.parent_id IS NOT NULL THEN
        SELECT trashed_at INTO v_parent_trashed
          FROM app.vault_entries
         WHERE id = v_entry.parent_id;
        IF v_parent_trashed IS NOT NULL THEN
            RAISE EXCEPTION 'vault_parent_trashed' USING ERRCODE = '22023';
        END IF;
    END IF;

    INSERT INTO app.entry_lifecycle_guard(txid) VALUES (txid_current()) ON CONFLICT DO NOTHING;
    BEGIN
        WITH RECURSIVE sub AS (
            SELECT id FROM app.vault_entries WHERE id = v_entry.id
            UNION ALL
            SELECT e.id FROM app.vault_entries e JOIN sub s ON e.parent_id = s.id
        )
        UPDATE app.vault_entries e
           SET trashed_at = NULL,
               purge_after = NULL
          FROM sub
         WHERE e.id = sub.id
           AND NOT EXISTS (SELECT 1 FROM app.note_entries ne WHERE ne.entry_id = e.id);
        GET DIAGNOSTICS v_count = ROW_COUNT;
    EXCEPTION WHEN OTHERS THEN
        DELETE FROM app.entry_lifecycle_guard WHERE txid = txid_current();
        RAISE;
    END;
    DELETE FROM app.entry_lifecycle_guard WHERE txid = txid_current();

    RETURN v_count;
END;
$$;

-- Manual permanent purge of a trashed subtree with durable tombstone recording
CREATE OR REPLACE FUNCTION app.purge_vault_entry_tree(p_entry_id uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_uid uuid := app.current_user_id();
    v_entry app.vault_entries%ROWTYPE;
    v_count integer := 0;
BEGIN
    IF NOT app.server_authorized() OR v_uid IS NULL THEN
        RAISE EXCEPTION 'unauthorized' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_entry
      FROM app.vault_entries
     WHERE id = p_entry_id AND owner_id = v_uid
     FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'vault_entry_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF v_entry.trashed_at IS NULL THEN
        RAISE EXCEPTION 'vault_entry_not_trashed' USING ERRCODE = '22023';
    END IF;

    WITH RECURSIVE sub AS (
        SELECT id, vault_id, owner_id FROM app.vault_entries WHERE id = v_entry.id
        UNION ALL
        SELECT e.id, e.vault_id, e.owner_id
          FROM app.vault_entries e
          JOIN sub s ON e.parent_id = s.id
    )
    INSERT INTO app.vault_entry_tombstones (entry_id, vault_id, owner_id, path, purged_at)
    SELECT s.id, s.vault_id, s.owner_id, COALESCE(app.vault_entry_full_path(s.id), s.id::text), now()
      FROM sub s
     WHERE NOT EXISTS (SELECT 1 FROM app.note_entries ne WHERE ne.entry_id = s.id)
    ON CONFLICT (entry_id) DO NOTHING;

    DELETE FROM app.vault_entries WHERE id = v_entry.id;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$;

-- 30-day retention purge helper (operator-invoked only; NOT auto-scheduled)
CREATE OR REPLACE FUNCTION app.purge_expired_vault_entries()
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_count integer := 0;
BEGIN
    INSERT INTO app.vault_entry_tombstones (entry_id, vault_id, owner_id, path, purged_at)
    SELECT e.id, e.vault_id, e.owner_id, COALESCE(app.vault_entry_full_path(e.id), e.id::text), now()
      FROM app.vault_entries e
     WHERE e.trashed_at IS NOT NULL
       AND e.purge_after IS NOT NULL
       AND e.purge_after <= now()
       AND NOT EXISTS (SELECT 1 FROM app.note_entries ne WHERE ne.entry_id = e.id)
    ON CONFLICT (entry_id) DO NOTHING;

    DELETE FROM app.vault_entries e
     WHERE e.trashed_at IS NOT NULL
       AND e.purge_after IS NOT NULL
       AND e.purge_after <= now()
       AND NOT EXISTS (SELECT 1 FROM app.note_entries ne WHERE ne.entry_id = e.id);
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION app.vault_entry_full_path(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.move_vault_entry(uuid, boolean, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.trash_vault_entry_tree(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.restore_vault_entry_tree(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.purge_vault_entry_tree(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.purge_expired_vault_entries() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION app.vault_entry_full_path(uuid) TO synalogue_app, synalogue_owner;
GRANT EXECUTE ON FUNCTION app.move_vault_entry(uuid, boolean, uuid, text) TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.trash_vault_entry_tree(uuid, integer) TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.restore_vault_entry_tree(uuid) TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.purge_vault_entry_tree(uuid) TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.purge_expired_vault_entries() TO synalogue_owner;
