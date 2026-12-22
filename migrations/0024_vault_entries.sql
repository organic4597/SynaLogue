ALTER TABLE app.vaults
    ADD CONSTRAINT vaults_id_owner_unique UNIQUE (id, owner_user_id);

CREATE TABLE app.vault_entries (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    vault_id uuid NOT NULL,
    owner_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    parent_id uuid NULL,
    name text COLLATE "C" NOT NULL,
    kind text NOT NULL CHECK (kind IN ('folder', 'file')),
    content bytea NULL,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT vault_entries_identity UNIQUE (id, vault_id, owner_id),
    CONSTRAINT vault_entries_vault_fk
        FOREIGN KEY (vault_id, owner_id)
        REFERENCES app.vaults(id, owner_user_id) ON DELETE CASCADE,
    CONSTRAINT vault_entries_parent_fk
        FOREIGN KEY (parent_id, vault_id, owner_id)
        REFERENCES app.vault_entries(id, vault_id, owner_id) ON DELETE CASCADE,
    CONSTRAINT vault_entries_not_own_parent
        CHECK (parent_id IS NULL OR parent_id <> id),
    CONSTRAINT vault_entries_name_check CHECK (
        octet_length(name) BETWEEN 1 AND 255
        AND name NOT IN ('.', '..')
        AND name !~ '[/\\]'
        AND name !~ '[\u0001-\u001F\u007F-\u009F]'
        AND name !~ '^[A-Za-z]:'
        AND lower(name) NOT IN ('.obsidian', '.trash')
    ),
    CONSTRAINT vault_entries_content_check CHECK (
        (kind = 'folder' AND content IS NULL)
        OR (kind = 'file' AND content IS NOT NULL)
    ),
    CONSTRAINT vault_entries_content_limit CHECK (
        kind = 'folder' OR octet_length(content) <= CASE
            WHEN name ~ '\.[Mm][Dd]$' THEN 16777216
            ELSE 104857600
        END
    )
);

CREATE UNIQUE INDEX vault_entries_root_name
    ON app.vault_entries(vault_id, name) WHERE parent_id IS NULL;
CREATE UNIQUE INDEX vault_entries_sibling_name
    ON app.vault_entries(vault_id, parent_id, name) WHERE parent_id IS NOT NULL;
CREATE INDEX vault_entries_list
    ON app.vault_entries(vault_id, parent_id, id);
CREATE INDEX vault_entries_owner
    ON app.vault_entries(owner_id);

CREATE TABLE app.vault_entry_versions (
    entry_id uuid NOT NULL,
    vault_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    version integer NOT NULL CHECK (version >= 1),
    content bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (entry_id, version),
    CONSTRAINT vault_entry_versions_entry_fk
        FOREIGN KEY (entry_id, vault_id, owner_id)
        REFERENCES app.vault_entries(id, vault_id, owner_id) ON DELETE CASCADE
);

CREATE INDEX vault_entry_versions_owner
    ON app.vault_entry_versions(owner_id);

CREATE FUNCTION app.lock_vault_entry_quota()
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
    IF NOT FOUND AND TG_OP IN ('INSERT', 'UPDATE') THEN
        RAISE EXCEPTION 'vault_storage_quota_exceeded' USING ERRCODE = 'P0001';
    END IF;
    RETURN NULL;
END;
$$;

CREATE FUNCTION app.guard_vault_entry()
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
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF v_uid IS NOT NULL AND NEW.owner_id <> v_uid THEN
            RAISE EXCEPTION 'vault_entry_owner_mismatch' USING ERRCODE = '42501';
        END IF;
        IF NEW.version <> 1 THEN
            RAISE EXCEPTION 'vault_entry_version_must_start_at_one' USING ERRCODE = '22023';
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
        RETURN NEW;
    END IF;

    IF TG_OP = 'UPDATE' THEN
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
        RETURN NEW;
    END IF;

    RETURN NEW;
END;
$$;

CREATE FUNCTION app.release_vault_entry_quota()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_bytes bigint;
BEGIN
    SELECT COALESCE(octet_length(OLD.content), 0)
           + COALESCE((
               SELECT sum(octet_length(content))
                 FROM app.vault_entry_versions
                WHERE entry_id = OLD.id
           ), 0)
      INTO v_bytes;
    UPDATE app.user_storage_quotas
       SET used_bytes = GREATEST(0, used_bytes - v_bytes)
     WHERE user_id = OLD.owner_id;
    RETURN OLD;
END;
$$;

CREATE TRIGGER trg_vault_entries_lock_quota
    BEFORE INSERT OR UPDATE OR DELETE ON app.vault_entries
    FOR EACH STATEMENT EXECUTE FUNCTION app.lock_vault_entry_quota();

CREATE TRIGGER trg_vaults_lock_quota
    BEFORE DELETE ON app.vaults
    FOR EACH STATEMENT EXECUTE FUNCTION app.lock_vault_entry_quota();

CREATE TRIGGER trg_vault_entries_guard
    BEFORE INSERT OR UPDATE ON app.vault_entries
    FOR EACH ROW EXECUTE FUNCTION app.guard_vault_entry();

CREATE TRIGGER trg_vault_entries_release_quota
    BEFORE DELETE ON app.vault_entries
    FOR EACH ROW EXECUTE FUNCTION app.release_vault_entry_quota();

ALTER TABLE app.vault_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.vault_entries FORCE ROW LEVEL SECURITY;
ALTER TABLE app.vault_entry_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.vault_entry_versions FORCE ROW LEVEL SECURITY;

CREATE POLICY owner_full_access ON app.vault_entries
    FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_full_access ON app.vault_entry_versions
    FOR ALL TO synalogue_owner USING (true) WITH CHECK (true);

CREATE POLICY vault_entries_select ON app.vault_entries
    FOR SELECT TO synalogue_app
    USING (
        owner_id = app.current_user_id()
        AND EXISTS (
            SELECT 1 FROM app.vaults v
             WHERE v.id = vault_id AND v.owner_user_id = app.current_user_id()
        )
    );
CREATE POLICY vault_entries_insert ON app.vault_entries
    FOR INSERT TO synalogue_app
    WITH CHECK (
        owner_id = app.current_user_id()
        AND EXISTS (
            SELECT 1 FROM app.vaults v
             WHERE v.id = vault_id AND v.owner_user_id = app.current_user_id()
        )
    );
CREATE POLICY vault_entries_update ON app.vault_entries
    FOR UPDATE TO synalogue_app
    USING (
        owner_id = app.current_user_id()
        AND EXISTS (
            SELECT 1 FROM app.vaults v
             WHERE v.id = vault_id AND v.owner_user_id = app.current_user_id()
        )
    )
    WITH CHECK (
        owner_id = app.current_user_id()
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
    );

GRANT SELECT, INSERT ON app.vault_entries TO synalogue_app;
GRANT UPDATE (content, version) ON app.vault_entries TO synalogue_app;
GRANT SELECT ON app.vault_entry_versions TO synalogue_app;

REVOKE ALL ON FUNCTION app.lock_vault_entry_quota() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.guard_vault_entry() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.release_vault_entry_quota() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lock_vault_entry_quota() TO synalogue_app, synalogue_owner;
GRANT EXECUTE ON FUNCTION app.guard_vault_entry() TO synalogue_app, synalogue_owner;
GRANT EXECUTE ON FUNCTION app.release_vault_entry_quota() TO synalogue_app, synalogue_owner;