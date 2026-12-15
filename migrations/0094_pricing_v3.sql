-- Pricing v3 (Firmkit company files: research/pricing-v3.md, src/platform/pricing.ts). Additive
-- only: nothing here starts anything; PRICING_V3_FROM does.

-- The account's free allowance per month, shared by its companies: each
-- company DO draws small parts of it (wallet.ts drawAllowance) as its
-- included amount, in one conditional statement, so two companies can't
-- draw the same cent. used_micros never passes FREE_ALLOWANCE_USD.
CREATE TABLE IF NOT EXISTS allowance_month (
  user_id TEXT NOT NULL,
  month TEXT NOT NULL,                    -- "2027-02"
  used_micros INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, month)
);

-- Auto-charge (agent-spend.ts): the founder's limits. purchase_limit: one
-- purchase the agent makes on its own (above it: a confirm link);
-- month_limit: the monthly spending limit (agent purchases, and in the
-- billing lifecycle all spending). NULL: the default (AGENT_SPEND). Raised
-- only by the founder's confirm link.
ALTER TABLE wallet ADD COLUMN purchase_limit_cents INTEGER;
ALTER TABLE wallet ADD COLUMN month_limit_cents INTEGER;

-- One row per purchase the agent started on its own (a domain, a phone
-- number): what counts against the monthly limit (status 'charged' or
-- 'pending'), the receipt, and what fell back to a link.
CREATE TABLE IF NOT EXISTS agent_purchase (
  id TEXT PRIMARY KEY,                    -- ap_<uuid>
  user_id TEXT NOT NULL,
  company_id TEXT,
  kind TEXT NOT NULL,                     -- domain | phone_number
  ref TEXT NOT NULL UNIQUE,               -- the purchase's own id (dr_..., the number)
  what TEXT NOT NULL,                     -- "example.com, 1 year"
  cents INTEGER NOT NULL,
  status TEXT NOT NULL,                   -- pending | charged | fallback | failed | refunded
  paid_with TEXT,                         -- card | wallet
  reason TEXT,                            -- why it fell back
  receipt_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_purchase_user ON agent_purchase (user_id, created_at);

-- The builder of a company: its owner before the first handover (every way
-- of changing company.user_id: transfer, owner invite). Not an agent
-- trial's claim (its placeholder user is on trial.invalid). The builder
-- share (builder-share.ts) credits 50% of our revenue from the company for
-- 12 months from handed_over_at.
CREATE TABLE IF NOT EXISTS company_builder (
  company_id TEXT PRIMARY KEY,
  builder_user_id TEXT NOT NULL,
  first_owner_id TEXT NOT NULL,           -- who took it over then
  handed_over_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS company_builder_on_handover
AFTER UPDATE OF user_id ON "company"
WHEN OLD.user_id IS NOT NEW.user_id
  AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id = OLD.user_id AND lower(u.email) LIKE '%@trial.invalid')
BEGIN
  INSERT OR IGNORE INTO company_builder (company_id, builder_user_id, first_owner_id, handed_over_at)
  VALUES (NEW.id, OLD.user_id, NEW.user_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;

-- One row per builder-share credit run per company and month (the ledger
-- row is keyed builder:<company>:<month> too): what was counted.
CREATE TABLE IF NOT EXISTS builder_share (
  company_id TEXT NOT NULL,
  month TEXT NOT NULL,
  builder_user_id TEXT NOT NULL,
  revenue_micros INTEGER NOT NULL,        -- our revenue from the company in the window (USD)
  share_micros INTEGER NOT NULL,
  detail TEXT,                            -- JSON: per source
  created_at TEXT NOT NULL,
  PRIMARY KEY (company_id, month)
);

-- The billing lifecycle (billing-cycle.ts): when an auto-recharge failed
-- (set once, cleared by the next credit). Under v3 a failed recharge no
-- longer turns auto-recharge off: the 7 days of grace run from here.
ALTER TABLE wallet ADD COLUMN recharge_failed_at TEXT;

-- Billing notices sent, once each per user, kind and period (the claim):
-- kind warn80 | limit | failed (period: the day) | statement (period: the month).
CREATE TABLE IF NOT EXISTS billing_notice (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  period TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  PRIMARY KEY (user_id, kind, period)
);

-- Grandfathered (Jan, 8 Dec 2026): every company whose apps could run when
-- pricing v3 went live (its owner's subscription active, trial included,
-- as the tier checked then) keeps running worker apps and crons without the
-- card gate (company-do.ts isTrialOrPaid). Taken once, when this runs.
CREATE TABLE IF NOT EXISTS v3_grandfather (
  company_id TEXT PRIMARY KEY,
  at TEXT NOT NULL
);
INSERT OR IGNORE INTO v3_grandfather (company_id, at)
  SELECT c.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM "company" c JOIN user_billing b ON b.user_id = c.user_id WHERE b.subscription_status = 'active';
