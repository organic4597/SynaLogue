-- Preserve exact CouchDB JSON payloads containing U+0000.
-- PostgreSQL JSONB rejects \u0000, so those rare bodies keep their original
-- JSON text here while the body column holds a safe JSONB copy for SQL users.
ALTER TABLE app.couch_revisions
    ADD COLUMN IF NOT EXISTS body_raw text NULL;

COMMENT ON COLUMN app.couch_revisions.body_raw IS
    'Exact JSON text for bodies containing U+0000; NULL for ordinary JSONB bodies.';
