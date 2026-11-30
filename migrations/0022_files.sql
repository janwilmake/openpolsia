-- Files in R2 (binding FILES, see src/files.ts).
-- One row per stored file: a company's usage is the sum of its rows. A row
-- is written before the R2 put (the quota check and the write are one
-- INSERT) and removed by the first delete; the cron corrects drift.
CREATE TABLE IF NOT EXISTS file_object (
  key TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  size INTEGER NOT NULL,
  ver TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS file_object_company ON file_object (company_id, size);
-- Prefixes being deleted (a deleted app or company): removed once empty;
-- the cron resumes the ones an interrupted request left (after an error,
-- not before next_at).
CREATE TABLE IF NOT EXISTS file_cleanup (
  prefix TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT
);
-- When the cron last checked a company's rows against R2.
CREATE TABLE IF NOT EXISTS file_reconcile (
  company_id TEXT PRIMARY KEY,
  checked_at TEXT NOT NULL
);
