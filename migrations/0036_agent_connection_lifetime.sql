-- SynaLogue 0036: a chosen, fixed lifetime for agent connections.
--
-- lifetime_days: 30/90/180/365 = the connection ends that long after it was made,
-- 0 = until disconnected, NULL = made before this change (30-day idle expiry,
-- unchanged). Additive: an older server ignores the columns.

ALTER TABLE app.agent_tokens ADD COLUMN lifetime_days integer
  CHECK (lifetime_days IN (0, 30, 90, 180, 365));
ALTER TABLE app.agent_auth_codes ADD COLUMN lifetime_days integer
  CHECK (lifetime_days IN (0, 30, 90, 180, 365));

CREATE INDEX idx_agent_tokens_family ON app.agent_tokens (family_id);

-- The end date is set here, once, and every rotation inherits it. In the database
-- so that a rolled-back server, which knows nothing of lifetimes, cannot extend it.
CREATE FUNCTION app.keep_agent_connection_end()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app
AS $$
DECLARE
    v_days integer;
    v_end timestamptz;
BEGIN
    SELECT lifetime_days, refresh_expires_at INTO v_days, v_end
      FROM app.agent_tokens
     WHERE family_id = NEW.family_id AND lifetime_days IS NOT NULL
     LIMIT 1;
    IF FOUND THEN
        NEW.lifetime_days := v_days;
        NEW.refresh_expires_at := v_end;
    ELSIF NEW.lifetime_days = 0 THEN
        NEW.refresh_expires_at := 'infinity';
    ELSIF NEW.lifetime_days IS NOT NULL THEN
        NEW.refresh_expires_at := now() + make_interval(days => NEW.lifetime_days);
    END IF;
    IF NEW.lifetime_days IS NOT NULL THEN
        NEW.access_expires_at := LEAST(NEW.access_expires_at, NEW.refresh_expires_at);
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.keep_agent_connection_end() FROM PUBLIC;

CREATE TRIGGER trg_keep_agent_connection_end
  BEFORE INSERT ON app.agent_tokens
  FOR EACH ROW
  EXECUTE FUNCTION app.keep_agent_connection_end();
