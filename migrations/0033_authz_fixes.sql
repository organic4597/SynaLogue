-- SynaLogue 0033: authorization / exposure fixes.

-- 1. A token carries the scopes its owner consented to. NULL means "follow the
--    agent session" (enrollment tokens). The effective scopes are always the
--    intersection with the current scopes of the session.
ALTER TABLE app.agent_tokens ADD COLUMN scopes text[];

--    Existing OAuth grants: the code exchange stamped consumed_at and the first
--    token created_at with the same transaction time, which identifies the family.
--    Codes are purged by retention one day after use, so older grants cannot be
--    recovered and keep following their agent session.
UPDATE app.agent_tokens t
   SET scopes = c.scopes
  FROM app.agent_tokens first, app.agent_auth_codes c
 WHERE c.kind = 'oauth_pkce'
   AND first.agent_session_id = c.agent_session_id
   AND first.created_at = c.consumed_at
   AND t.agent_session_id = first.agent_session_id
   AND t.family_id = first.family_id;

-- 2. users rows are tombstoned instead of deleted, so ON DELETE CASCADE never
--    removes the profile data of an erased account.
CREATE FUNCTION app.clear_profile_on_account_delete()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
BEGIN
    DELETE FROM app.user_avatars WHERE user_id = NEW.id;
    DELETE FROM app.user_preferences WHERE user_id = NEW.id;
    UPDATE app.user_profiles SET bio = '', avatar_color = 'blue' WHERE user_id = NEW.id;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app.clear_profile_on_account_delete() FROM PUBLIC;

CREATE TRIGGER user_profile_clear_on_account_delete
AFTER UPDATE OF state ON app.users
FOR EACH ROW
WHEN (OLD.state IS DISTINCT FROM NEW.state AND NEW.state = 'deleted')
EXECUTE FUNCTION app.clear_profile_on_account_delete();

-- 3. One-time cleanup for accounts deleted before this migration (irreversible).
DELETE FROM app.user_avatars
 WHERE user_id IN (SELECT id FROM app.users WHERE state = 'deleted');
DELETE FROM app.user_preferences
 WHERE user_id IN (SELECT id FROM app.users WHERE state = 'deleted');
UPDATE app.user_profiles SET bio = '', avatar_color = 'blue'
 WHERE user_id IN (SELECT id FROM app.users WHERE state = 'deleted')
   AND (bio <> '' OR avatar_color <> 'blue');
