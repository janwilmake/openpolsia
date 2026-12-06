-- OpenPolsia's fee by monthly revenue (src/fee-tiers.ts,
-- src/stripe-fee-rebates.ts): Stripe takes 20% of every payment, and after
-- each month OpenPolsia refunds the difference with the brackets. Additive.
-- One row per company, mode and month to check (again): made for every
-- connected account when a month is over, and again when a refund or
-- capture of one of its payments comes in later. What is owed is read from
-- Stripe each time, so a check that runs twice or stops half way refunds
-- nothing twice.
CREATE TABLE IF NOT EXISTS stripe_fee_month (
  company_id TEXT NOT NULL,
  mode TEXT NOT NULL,                     -- test | live
  month TEXT NOT NULL,                    -- YYYY-MM (UTC)
  state TEXT NOT NULL DEFAULT 'due',      -- due | done | error
  due_at TEXT NOT NULL,                   -- ISO: not checked before
  runs INTEGER NOT NULL DEFAULT 0,        -- checks that went through
  marks INTEGER NOT NULL DEFAULT 0,       -- marked due again (a check running then doesn't clear it)
  lease_until TEXT,                       -- ISO: a check is running until then
  checked_at TEXT,
  error TEXT,
  PRIMARY KEY (company_id, mode, month)
);
CREATE INDEX IF NOT EXISTS stripe_fee_month_due ON stripe_fee_month (state, due_at);
-- The last check per currency: amounts in the currency's smallest unit.
CREATE TABLE IF NOT EXISTS stripe_fee_rebate (
  company_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  month TEXT NOT NULL,
  currency TEXT NOT NULL,                 -- the currency payments settle in
  payments INTEGER NOT NULL DEFAULT 0,
  revenue INTEGER NOT NULL DEFAULT 0,     -- paid less refunded
  kept INTEGER NOT NULL DEFAULT 0,        -- OpenPolsia's fees less everything refunded of them, after the check
  target INTEGER NOT NULL DEFAULT 0,      -- the fee by the brackets
  rebated INTEGER NOT NULL DEFAULT 0,     -- refunded for the brackets, all checks together (from Stripe)
  skipped TEXT,                           -- why nothing was refunded (no exchange rate, ...)
  at TEXT NOT NULL,
  PRIMARY KEY (company_id, mode, month, currency)
);
