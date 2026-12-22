ALTER TABLE app.notes
    DROP CONSTRAINT notes_body_check,
    ADD CONSTRAINT notes_body_check CHECK (octet_length(body) <= 16777216) NOT VALID;
ALTER TABLE app.notes VALIDATE CONSTRAINT notes_body_check;

ALTER TABLE app.note_proposals
    DROP CONSTRAINT note_proposals_body_check,
    ADD CONSTRAINT note_proposals_body_check CHECK (octet_length(body) <= 16777216) NOT VALID;
ALTER TABLE app.note_proposals VALIDATE CONSTRAINT note_proposals_body_check;

ALTER TABLE app.note_drafts
    DROP CONSTRAINT note_drafts_body_check,
    ADD CONSTRAINT note_drafts_body_check CHECK (octet_length(body) <= 16777216) NOT VALID;
ALTER TABLE app.note_drafts VALIDATE CONSTRAINT note_drafts_body_check;

ALTER TABLE app.note_versions
    ADD CONSTRAINT note_versions_body_check CHECK (octet_length(body) <= 16777216) NOT VALID;
ALTER TABLE app.note_versions VALIDATE CONSTRAINT note_versions_body_check;
