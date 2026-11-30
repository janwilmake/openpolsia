-- Running the company AI from the admin API (src/admin.ts, src/evals.ts).
-- Additive only.

-- What an admin call did, beyond its path: for a chat turn or task the mode
-- (read or write), whether it was stored, and the message or title
ALTER TABLE admin_audit ADD COLUMN detail TEXT;

-- Companies made for evals (POST /admin/api/eval/company). Owned by the
-- internal eval users (EVAL_USER_IDS in src/evals.ts), never by a customer.
-- The row stays after the company is deleted, so its usage never shows up in
-- the metrics afterwards either.
CREATE TABLE IF NOT EXISTS eval_company (
  id TEXT PRIMARY KEY,              -- company id
  tier TEXT NOT NULL,               -- free | paid
  created_at TEXT NOT NULL,
  deleted_at TEXT
);
