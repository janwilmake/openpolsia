-- Reconciliation of what companies' apps cost with Cloudflare's own numbers
-- (src/usage-reconcile.ts).
--
-- app_host_object: every app object's Durable Object id (AppHost, named
-- companyId:appKey:env:class:name) and who it belongs to, written by the
-- AppHost when it is registered (or first used after this migration).
CREATE TABLE IF NOT EXISTS app_host_object (
  object_id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  app TEXT NOT NULL,
  app_key TEXT NOT NULL,
  env TEXT NOT NULL,
  cls TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS app_host_object_company ON app_host_object (company_id);

-- usage_drift: per company and UTC day, OpenPolsia's amount and Cloudflare's
-- for each metric Cloudflare measures per object (do_requests, do_ms,
-- rows_read, rows_written, ws_messages), and cost_usd: the day's cost by our
-- count and with Cloudflare's numbers in place of ours. settled = 1 when the
-- day was complete at Cloudflare (it ended at least 6 hours before the run):
-- only those count for flags and the budget; 0 is a recent signal.
CREATE TABLE IF NOT EXISTS usage_drift (
  company_id TEXT NOT NULL,
  day TEXT NOT NULL,
  metric TEXT NOT NULL,
  ours REAL NOT NULL DEFAULT 0,
  cloud REAL NOT NULL DEFAULT 0,
  settled INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (company_id, day, metric)
);
CREATE INDEX IF NOT EXISTS usage_drift_day ON usage_drift (day, metric);

-- usage_reconcile_run: each run (daily cron, or the admin API), what it
-- covered and what it found (details: JSON with the flagged companies, what
-- couldn't be tied to a company, storage, sampling).
CREATE TABLE IF NOT EXISTS usage_reconcile_run (
  id TEXT PRIMARY KEY,
  trigger TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  ok INTEGER,
  from_day TEXT,
  settled_through TEXT,
  to_day TEXT,
  companies INTEGER,
  flagged INTEGER,
  error TEXT,
  details TEXT
);
CREATE INDEX IF NOT EXISTS usage_reconcile_run_started ON usage_reconcile_run (started_at);
