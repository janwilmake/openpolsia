-- What each company's apps cost on Cloudflare, per calendar month (UTC), per
-- app and metric (see src/usage.ts). The company DO keeps the numbers that
-- decide its budget and writes them here every few minutes (the same value
-- again on a repeat); outgoing fetches and file operations are added here
-- directly where they happen. app '' is the company as a whole; the rows
-- cost_usd and cap_usd hold the month's cost and budget.
CREATE TABLE IF NOT EXISTS company_usage (
  company_id TEXT NOT NULL,
  month TEXT NOT NULL,
  app TEXT NOT NULL DEFAULT '',
  metric TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  updated_at TEXT,
  PRIMARY KEY (company_id, month, app, metric)
);
CREATE INDEX IF NOT EXISTS company_usage_month ON company_usage (month, metric);
