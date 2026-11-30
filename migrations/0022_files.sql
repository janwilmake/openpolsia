-- Files in R2 (binding FILES, see src/files.ts).
-- Bytes stored per company (its files and its apps' files), counted on
-- every put and delete, for the quota.
CREATE TABLE IF NOT EXISTS file_usage (
  company_id TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
-- Prefixes being deleted (a deleted app or company): removed once empty;
-- the cron resumes the ones an interrupted request left.
CREATE TABLE IF NOT EXISTS file_cleanup (
  prefix TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);
