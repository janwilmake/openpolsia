-- Reconciliation per company (src/usage-reconcile.ts): the last complete day
-- whose Cloudflare numbers each company DO has (told_through), and how many
-- runs in a row it couldn't be told. A run redoes days from the earliest
-- told_through of a company that failed, so a company that was down catches
-- up; /admin/metrics lists companies that failed 2 or more runs in a row.
CREATE TABLE IF NOT EXISTS usage_reconcile_company (
  company_id TEXT PRIMARY KEY,
  told_through TEXT,
  told_at TEXT,
  failed_runs INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL
);
