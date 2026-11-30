-- Revenue of companies' payments through Stripe Connect, per company, mode
-- and currency, added up from Stripe's events as they come in
-- (charge.succeeded, charge.refunded; see src/stripe-connect.ts). Amounts
-- in the currency's smallest unit (cents). Additive only.
CREATE TABLE IF NOT EXISTS stripe_revenue (
  company_id TEXT NOT NULL,
  mode TEXT NOT NULL,                     -- test | live
  currency TEXT NOT NULL,                 -- eur, usd, ...
  payments INTEGER NOT NULL DEFAULT 0,    -- successful charges
  gross INTEGER NOT NULL DEFAULT 0,       -- what customers paid
  refunds INTEGER NOT NULL DEFAULT 0,     -- what was refunded
  updated_at TEXT NOT NULL,
  PRIMARY KEY (company_id, mode, currency)
);
