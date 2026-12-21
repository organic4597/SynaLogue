BEGIN;

-- Permanently remove notes trashed over 30 days ago and release their attachment quota.
WITH expired_notes AS (
    SELECT id, owner_id
    FROM app.notes
    WHERE trashed_at IS NOT NULL
      AND trashed_at <= now() - interval '30 days'
    FOR UPDATE
),
expired_files AS (
    SELECT f.id, n.owner_id, f.size_bytes
    FROM app.team_files f
    JOIN expired_notes n ON n.id = f.message_id
    WHERE f.channel_id IS NULL
),
released AS (
    SELECT owner_id, sum(size_bytes)::bigint AS bytes
    FROM expired_files
    GROUP BY owner_id
),
deleted_files AS (
    DELETE FROM app.team_files f
    USING expired_files ef
    WHERE f.id = ef.id
)
UPDATE app.user_storage_quotas q
SET used_bytes = GREATEST(0, q.used_bytes - released.bytes)
FROM released
WHERE q.user_id = released.owner_id;

DELETE FROM app.notes
WHERE trashed_at IS NOT NULL
  AND trashed_at <= now() - interval '30 days';

-- Ordinary drafts follow the 30-day expiry; conflict recovery drafts are never auto-expired.
DELETE FROM app.note_drafts
WHERE expires_at IS NOT NULL
  AND expires_at <= now()
  AND target NOT LIKE 'conflict:%';

-- Keep audit records for one year.
DELETE FROM app.audit_logs
WHERE occurred_at <= now() - interval '1 year';

DELETE FROM app.auth_sessions
WHERE expires_at <= now();


DELETE FROM app.agent_auth_codes
WHERE expires_at <= now()
   OR consumed_at IS NOT NULL AND consumed_at <= now() - interval '1 day';

DELETE FROM app.agent_tokens
WHERE refresh_expires_at <= now()
   OR (revoked_at IS NOT NULL AND revoked_at <= now() - interval '7 days');

DELETE FROM app.agent_inbox_events
WHERE expires_at <= now();

DELETE FROM app.agent_rate_events
WHERE created_at <= now() - interval '1 day';

COMMIT;
