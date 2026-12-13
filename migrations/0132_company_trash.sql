-- deleteCompany is confirmed in the chat (two calls, src/mcp/delete-company.ts)
-- and a deleted company can come back for 7 days (src/platform/company-trash.ts).

-- The code of deleteCompany's first call. shown: the hash of what that
-- answer listed; when it is another one by the second call, nothing goes.
CREATE TABLE IF NOT EXISTS company_delete_code (
  code_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  shown TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS company_delete_code_expires ON company_delete_code (expires_at);

-- A company in the trash. Its row is here instead of in "company", so every
-- query that looks for companies finds none.
CREATE TABLE IF NOT EXISTS company_trash (
  company_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  -- its "company" row (JSON)
  company TEXT NOT NULL,
  -- what a restore doesn't bring back, for the founder (JSON list)
  again TEXT NOT NULL DEFAULT '[]',
  -- the wallet month that was open, opened again by a restore in that month
  wallet_month TEXT,
  deleted_at TEXT NOT NULL,
  purge_at TEXT NOT NULL,
  -- when everything outside had stopped; NULL: the cron goes on with it
  ended_at TEXT
);
CREATE INDEX IF NOT EXISTS company_trash_user ON company_trash (user_id);
CREATE INDEX IF NOT EXISTS company_trash_purge ON company_trash (purge_at);

-- The confirm links it had (15 minutes each) are gone. The empty table can
-- go in a later migration, once no older Worker can run.
DELETE FROM mcp_delete_link;
