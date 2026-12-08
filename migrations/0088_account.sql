-- Account export and deletion, self-serve (src/platform/account.ts; GDPR
-- art. 15, 17 and 20). Additive only.

-- A data export: a JSON file in R2 (FILES, account-exports/<user>/<id>.json),
-- reached by a link emailed to the account's address. Only the SHA-256 of
-- the link's token is stored. The file and the row go when the link expires
-- (daily cron) or the account is deleted.
CREATE TABLE IF NOT EXISTS account_export (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,        -- ms
  downloads INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS account_export_user ON account_export (user_id);
CREATE INDEX IF NOT EXISTS account_export_expires ON account_export (expires_at);

-- The confirm link of an account deletion: emailed to the account's address
-- only (never to an agent), one use, 30 minutes. SHA-256 of the token.
CREATE TABLE IF NOT EXISTS account_delete_link (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,        -- ms
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS account_delete_link_user ON account_delete_link (user_id);

-- The record of an account deletion (kept: it is the log). No email or name:
-- the user id is the only link to the bookkeeping rows that stay (invoices,
-- ledgers, 7 years). done_at NULL: still running, or cut off (the hourly
-- cron goes on). The wallet's unused credit is refunded to its payments a
-- day later, once usage is booked (wallet_refund_*).
CREATE TABLE IF NOT EXISTS account_deletion (
  user_id TEXT PRIMARY KEY,
  brand TEXT,
  started_at TEXT NOT NULL,
  done_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 1,
  last_error TEXT,
  companies INTEGER,                  -- own companies deleted
  teams INTEGER,                      -- others' companies left
  plan TEXT,                          -- what happened to the subscription
  wallet_refund_after TEXT,           -- ISO; NULL: nothing to refund
  wallet_refund_at TEXT,              -- claimed (one try; a failure alerts the owner)
  wallet_refund_cents INTEGER,
  wallet_refund_note TEXT
);
CREATE INDEX IF NOT EXISTS account_deletion_open ON account_deletion (done_at, started_at);
