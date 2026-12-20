\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE synalogue_owner;
WITH issuer AS (
    INSERT INTO app.users(state, deleted_at) VALUES ('deleted', now()) RETURNING id
)
INSERT INTO app.signup_invites(code_hash, max_uses, expires_at, created_by)
SELECT sha256(convert_to(:'invite_code', 'UTF8')), 1, now() + interval '1 day', id
FROM issuer;
COMMIT;
