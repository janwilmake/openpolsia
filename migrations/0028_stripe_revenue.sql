-- Payments of companies through Stripe Connect, one row per charge, kept up
-- to date from Stripe's events (src/stripe-connect.ts: addRevenue). Every
-- amount only ever goes up to what Stripe last said, so an event that comes
-- twice or out of order changes nothing. The dashboard adds them up per
-- mode and currency. Amounts in the currency's smallest unit (cents).
-- Additive only.
CREATE TABLE IF NOT EXISTS stripe_charge (
  charge_id TEXT PRIMARY KEY,             -- ch_...
  company_id TEXT NOT NULL,
  mode TEXT NOT NULL,                     -- test | live
  currency TEXT NOT NULL,
  captured INTEGER NOT NULL DEFAULT 0,    -- what the customer paid (captured)
  refunded INTEGER NOT NULL DEFAULT 0,
  disputed_lost INTEGER NOT NULL DEFAULT 0, -- disputes the company lost
  fee INTEGER,                            -- OpenPolsia's application fee, when Stripe says it
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS stripe_charge_company ON stripe_charge (company_id, mode, created_at);
