-- What each company's usage cost per UTC day (src/platform/usage.ts
-- mirrorDays): the billing page's daily chart reads it for the account's
-- companies in one query, never waking a company DO. Written by the
-- company DO with its usage mirror (only the days that changed); cost_usd
-- is the day as the budget counts it (CompanyUsage.dayCosts: our count, or
-- Cloudflare's numbers for its complete days when the month counts them),
-- at list prices before the 10% mark-up; items the same per metric, JSON
-- {"rows_written": 0.72, ...}. Kept 70 days (pruneUsageDays, daily cron).
CREATE TABLE IF NOT EXISTS company_usage_day (
  company_id TEXT NOT NULL,
  day TEXT NOT NULL,
  cost_usd REAL NOT NULL DEFAULT 0,
  items TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT,
  PRIMARY KEY (company_id, day)
);
-- The prune
CREATE INDEX IF NOT EXISTS company_usage_day_day ON company_usage_day (day);
