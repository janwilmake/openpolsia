-- Event triggers to the founder's Claude routines (src/routine-triggers.ts):
-- one row per company and event (email, founder_email, payment,
-- refund_or_dispute, signup, app_error). trigger_id is the routine's id
-- (trig_...) of its fire URL at api.anthropic.com; token_enc its API token,
-- sealed like a company secret (secrets.ts seal, bound to the company and
-- "routine:<event>"). pending_*: events not sent yet (at most one run per
-- event every 15 minutes); sent_*: what one fire is sending (put back when
-- it fails in a way worth trying again). last_*: the last fire or test, for
-- listRoutineTriggers. grant_id: the MCP connection whose link set it (its
-- triggers go when it is revoked). pending_from / sent_from: an email's
-- sender address (untrusted, sent apart). Rows go with the company.
--
-- Apply this before deploying the code that uses it: the secret links
-- (mcp-secret.ts) read routine_events below.
CREATE TABLE IF NOT EXISTS routine_trigger (
  company_id TEXT NOT NULL,
  event TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  token_enc TEXT NOT NULL,
  grant_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  pending INTEGER NOT NULL DEFAULT 0,
  pending_since TEXT,
  pending_line TEXT,
  pending_ids TEXT,
  pending_from TEXT,
  sent_count INTEGER NOT NULL DEFAULT 0,
  sent_since TEXT,
  sent_line TEXT,
  sent_ids TEXT,
  sent_from TEXT,
  last_fired_at TEXT,
  last_attempt_at TEXT,
  last_status INTEGER,
  last_result TEXT,
  last_session_url TEXT,
  last_count INTEGER,
  blocked_until TEXT,
  runs INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (company_id, event)
);
CREATE INDEX IF NOT EXISTS routine_trigger_pending ON routine_trigger (pending_since) WHERE pending > 0;
CREATE INDEX IF NOT EXISTS routine_trigger_grant ON routine_trigger (grant_id);
-- setRoutineTrigger gives a one-time link (mcp-secret.ts) that takes the
-- routine's token: set on those links only, the events it sets (comma-
-- separated); the link's name is then the routine's trig_ id.
ALTER TABLE mcp_secret_link ADD COLUMN routine_events TEXT;
