-- Business fit (src/platform/business-fit.ts): what the founder's agent
-- learned from businessFit, for /admin/metrics "Gaps founders hit". Company
-- data only: ids, a business type, gap ids, and for a gap outside the list
-- a few words of what was asked (one line, at most 120 characters). Both
-- tables go with the company (forgetBusinessFit in deleteCompanyEverything).
-- Additive; the code tolerates the tables missing until this is applied.
-- 0069 and 0070 are taken by open PRs (#221, #223).
--   business_fit       the company's business type and its gaps (comma-
--                      separated gap ids); the latest call wins
--   business_gap_hit   one row per gap the founder ran into mid-work
--                      (gap_id, or 'other' with note); at most 50 a
--                      company a UTC day
CREATE TABLE IF NOT EXISTS business_fit (
  company_id TEXT PRIMARY KEY,
  type_id TEXT NOT NULL,
  gaps TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS business_fit_at ON business_fit (at);
CREATE TABLE IF NOT EXISTS business_gap_hit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id TEXT NOT NULL,
  gap_id TEXT NOT NULL,
  note TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS business_gap_hit_at ON business_gap_hit (at);
CREATE INDEX IF NOT EXISTS business_gap_hit_company ON business_gap_hit (company_id, at);
