BEGIN;

DO $$
DECLARE
    u1 uuid;
    u2 uuid;
    u3 uuid;
    inv_id uuid;
    digest bytea := sha256(convert_to('multi-invite', 'UTF8'));
BEGIN
    INSERT INTO app.users DEFAULT VALUES RETURNING id INTO u1;
    INSERT INTO app.users DEFAULT VALUES RETURNING id INTO u2;
    INSERT INTO app.users DEFAULT VALUES RETURNING id INTO u3;

    INSERT INTO app.signup_invites (code_hash, max_uses, expires_at, created_by)
    VALUES (digest, 2, now() + interval '1 day', u1)
    RETURNING id INTO inv_id;

    SET LOCAL ROLE synalogue_app;
    IF app.claim_invite(digest, u1) IS NOT TRUE THEN
        RAISE EXCEPTION 'first user claim failed';
    END IF;

    BEGIN
        PERFORM app.claim_invite(digest, u1);
        RAISE EXCEPTION 'duplicate user claim did not raise unique_violation';
    EXCEPTION WHEN unique_violation THEN
        NULL;
    END;

    IF app.claim_invite(digest, u2) IS NOT TRUE THEN
        RAISE EXCEPTION 'second user claim failed';
    END IF;
    IF app.claim_invite(digest, u3) IS NOT FALSE THEN
        RAISE EXCEPTION 'third user claim should be rejected';
    END IF;
    RESET ROLE;

    IF (SELECT used_count FROM app.signup_invites WHERE id = inv_id) IS DISTINCT FROM 2 THEN
        RAISE EXCEPTION 'expected invite used_count to be 2';
    END IF;
    IF (SELECT count(*) FROM app.signup_invite_redemptions WHERE invite_id = inv_id) <> 2
       OR (SELECT count(*) FROM app.signup_invite_redemptions WHERE invite_id = inv_id AND user_id IN (u1, u2)) <> 2 THEN
        RAISE EXCEPTION 'expected exactly 2 redemptions for first two users';
    END IF;
END $$;

ROLLBACK;
