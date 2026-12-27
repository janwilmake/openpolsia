-- Measuring the setup plan (setup-measure.ts; Firmkit company files:
-- plans/setup-plan.md "Measure"): one row per company and item it ever had
-- in its plan. When it first came in (its place then, and who chose it: the
-- founder's AI as founder, teammate or routine, or the type's default),
-- when our data first said it was done, and when it left the plan before
-- that. Written by savePlan (setup-plan.ts) and once a day for the companies
-- used lately (measureSetup); read only by /admin/setup. Nothing in MCP
-- answers. In the account export, deleted with the company for good
-- (companies.ts), not moved with it (moveToCompany: the before and after
-- are the old company's visitors and payments, and its analytics history
-- stays too). Additive only: until it is applied nothing is recorded and
-- savePlan works as before.
CREATE TABLE IF NOT EXISTS setup_item (
  company_id TEXT NOT NULL,
  item TEXT NOT NULL,                  -- the menu's id (setup-plan.ts SETUP_MENU)
  planned_at TEXT NOT NULL,            -- ISO: first in the company's plan
  position INTEGER NOT NULL,           -- its place in the plan then, 1-based
  source TEXT NOT NULL,                -- founder | teammate | routine | default
  done_at TEXT,                        -- ISO: first time our data said done (the daily job); NULL: not yet
  removed_at TEXT,                     -- ISO: left the plan before it was done; NULL: in it (or done)
  was_open INTEGER NOT NULL DEFAULT 0, -- 1: our data saw it not done while planned (0 and done: done already when it came in)
  around TEXT,                         -- JSON: visitors, sign-ups and live payments (how many, and the amounts per currency) in the 14 days before done_at and the 14 after, kept once they are over (company_traffic_day keeps about a month)
  PRIMARY KEY (company_id, item)
);
-- The admin table: per item
CREATE INDEX IF NOT EXISTS setup_item_item ON setup_item (item, done_at);
-- The daily job: the ones done whose 14 days after are not counted yet
CREATE INDEX IF NOT EXISTS setup_item_due ON setup_item (done_at) WHERE around IS NULL AND was_open = 1;
