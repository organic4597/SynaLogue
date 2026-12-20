CREATE TABLE app.note_catalog (
    note_id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    parent_note_id uuid NULL,
    position integer NOT NULL DEFAULT 0 CHECK (position >= 0),
    status text NOT NULL DEFAULT 'none'
        CHECK (status IN ('none', 'todo', 'in_progress', 'done', 'archived')),
    due_date date NULL,
    tags text[] NOT NULL DEFAULT '{}'::text[]
        CHECK (cardinality(tags) <= 20),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT fk_note_catalog_note FOREIGN KEY (note_id, owner_id)
        REFERENCES app.notes(id, owner_id) ON DELETE CASCADE,
    CONSTRAINT fk_note_catalog_parent FOREIGN KEY (parent_note_id, owner_id)
        REFERENCES app.notes(id, owner_id) ON DELETE SET NULL (parent_note_id),
    CONSTRAINT chk_note_catalog_not_self
        CHECK (parent_note_id IS NULL OR parent_note_id <> note_id)
);

CREATE INDEX idx_note_catalog_owner_parent
    ON app.note_catalog (owner_id, parent_note_id, position, note_id);

CREATE INDEX idx_note_catalog_owner_status_due
    ON app.note_catalog (owner_id, status, due_date);

CREATE INDEX idx_note_catalog_tags
    ON app.note_catalog USING GIN (tags);

CREATE TABLE app.catalog_saved_views (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    owner_id uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
    query_text text NOT NULL DEFAULT '' CHECK (char_length(query_text) <= 200),
    status_filter text NULL
        CHECK (status_filter IS NULL OR status_filter IN ('none', 'todo', 'in_progress', 'done', 'archived')),
    tag_filter text NULL
        CHECK (tag_filter IS NULL OR char_length(btrim(tag_filter)) BETWEEN 1 AND 40),
    due_filter text NOT NULL DEFAULT 'all'
        CHECK (due_filter IN ('all', 'overdue', 'today', 'upcoming', 'has_due', 'no_due')),
    parent_note_id uuid NULL,
    include_trashed boolean NOT NULL DEFAULT false,
    sort_by text NOT NULL DEFAULT 'updated_desc'
        CHECK (sort_by IN (
            'updated_desc',
            'updated_asc',
            'title_asc',
            'title_desc',
            'due_asc',
            'due_desc',
            'position_asc'
        )),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_catalog_saved_views_owner_name UNIQUE (owner_id, name),
    CONSTRAINT fk_catalog_saved_views_parent FOREIGN KEY (parent_note_id, owner_id)
        REFERENCES app.notes(id, owner_id) ON DELETE SET NULL (parent_note_id)
);

CREATE INDEX idx_catalog_saved_views_owner
    ON app.catalog_saved_views (owner_id, updated_at DESC, id DESC);

CREATE FUNCTION app.guard_note_catalog()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_has_cycle boolean := false;
    v_max_depth integer := 0;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW.note_id <> OLD.note_id OR NEW.owner_id <> OLD.owner_id THEN
            RAISE EXCEPTION '노트 카탈로그의 식별자 또는 소유자는 변경할 수 없습니다.' USING ERRCODE = '42501';
        END IF;
    END IF;

    IF NEW.parent_note_id IS NOT NULL
        AND (TG_OP = 'INSERT' OR NEW.parent_note_id IS DISTINCT FROM OLD.parent_note_id)
    THEN
        IF NEW.parent_note_id = NEW.note_id THEN
            RAISE EXCEPTION '노트는 자기 자신을 상위 노트로 지정할 수 없습니다.' USING ERRCODE = '22023';
        END IF;

        PERFORM pg_catalog.pg_advisory_xact_lock(
            pg_catalog.hashtextextended('app.note_catalog:' || NEW.owner_id::text, 0)
        );

        WITH RECURSIVE ancestors(id, depth) AS (
            SELECT NEW.parent_note_id, 1
            UNION ALL
            SELECT c.parent_note_id, a.depth + 1
            FROM ancestors a
            JOIN app.note_catalog c
              ON c.note_id = a.id
             AND c.owner_id = NEW.owner_id
            WHERE c.parent_note_id IS NOT NULL
              AND a.depth < 64
        )
        SELECT
            EXISTS (SELECT 1 FROM ancestors WHERE id = NEW.note_id),
            COALESCE((SELECT MAX(depth) FROM ancestors), 0)
        INTO v_has_cycle, v_max_depth;

        IF v_has_cycle THEN
            RAISE EXCEPTION '순환 계층 구조는 허용되지 않습니다.' USING ERRCODE = '22023';
        END IF;

        IF v_max_depth >= 64 THEN
            RAISE EXCEPTION '노트 계층 깊이가 최대 한도를 초과했습니다.' USING ERRCODE = '22023';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_note_catalog_guard
    BEFORE INSERT OR UPDATE ON app.note_catalog
    FOR EACH ROW
    EXECUTE FUNCTION app.guard_note_catalog();

CREATE FUNCTION app.guard_catalog_saved_view_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app
AS $$
BEGIN
    IF NEW.id <> OLD.id OR NEW.owner_id <> OLD.owner_id THEN
        RAISE EXCEPTION '저장된 보기의 소유자는 변경할 수 없습니다.' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_catalog_saved_views_guard_update
    BEFORE UPDATE ON app.catalog_saved_views
    FOR EACH ROW
    EXECUTE FUNCTION app.guard_catalog_saved_view_update();

ALTER TABLE app.note_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.note_catalog FORCE ROW LEVEL SECURITY;

ALTER TABLE app.catalog_saved_views ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.catalog_saved_views FORCE ROW LEVEL SECURITY;

CREATE POLICY note_catalog_select ON app.note_catalog
    FOR SELECT
    TO synalogue_app
    USING (owner_id = app.current_user_id());

CREATE POLICY note_catalog_insert ON app.note_catalog
    FOR INSERT
    TO synalogue_app
    WITH CHECK (owner_id = app.current_user_id());

CREATE POLICY note_catalog_update ON app.note_catalog
    FOR UPDATE
    TO synalogue_app
    USING (owner_id = app.current_user_id())
    WITH CHECK (owner_id = app.current_user_id());

CREATE POLICY note_catalog_delete ON app.note_catalog
    FOR DELETE
    TO synalogue_app
    USING (owner_id = app.current_user_id());

CREATE POLICY catalog_saved_views_select ON app.catalog_saved_views
    FOR SELECT
    TO synalogue_app
    USING (owner_id = app.current_user_id());

CREATE POLICY catalog_saved_views_insert ON app.catalog_saved_views
    FOR INSERT
    TO synalogue_app
    WITH CHECK (owner_id = app.current_user_id());

CREATE POLICY catalog_saved_views_update ON app.catalog_saved_views
    FOR UPDATE
    TO synalogue_app
    USING (owner_id = app.current_user_id())
    WITH CHECK (owner_id = app.current_user_id());

CREATE POLICY catalog_saved_views_delete ON app.catalog_saved_views
    FOR DELETE
    TO synalogue_app
    USING (owner_id = app.current_user_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON app.note_catalog TO synalogue_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.catalog_saved_views TO synalogue_app;

REVOKE ALL ON FUNCTION app.guard_note_catalog() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.guard_catalog_saved_view_update() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION app.guard_note_catalog() TO synalogue_app;
GRANT EXECUTE ON FUNCTION app.guard_catalog_saved_view_update() TO synalogue_app;
