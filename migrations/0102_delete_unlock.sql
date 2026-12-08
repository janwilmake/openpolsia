-- The delete limit's unlock link (src/platform/delete-unlock.ts): when a
-- connection reaches its deletes for the day, its answer has a one-time
-- link; the company's owner or an admin confirms it signed in, and that
-- connection may delete in that company for 30 minutes. Only the token's
-- SHA-256 is stored. Rows go a day after their end (the daily cron).
--
-- account_limit (0101, the admin override of #367) is gone: paid accounts
-- have no daily count limits instead (src/platform/paid-limits.ts).
DROP TABLE IF EXISTS account_limit;

CREATE TABLE IF NOT EXISTS delete_unlock (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,      -- the link (ms)
  used_at INTEGER,
  used_by TEXT,                     -- who confirmed (user id)
  unlocked_until INTEGER            -- confirmed: deletes are free until then (ms)
);
CREATE INDEX IF NOT EXISTS delete_unlock_grant ON delete_unlock (grant_id, company_id, unlocked_until);
