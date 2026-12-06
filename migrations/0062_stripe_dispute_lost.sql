-- Lost disputes count like refunds: no OpenPolsia fee on the money a
-- customer's bank took back (src/capabilities/payments/stripe-connect.ts,
-- "OpenPolsia's fee on refunds"). Additive only.
-- When each dispute was lost: the time of its signed charge.dispute.closed
-- event (Stripe's dispute has no closing time). Only disputes lost from the
-- start below count; the status is read from Stripe every time.
CREATE TABLE IF NOT EXISTS stripe_dispute_lost (
  dispute_id TEXT PRIMARY KEY,            -- dp_... / du_...
  company_id TEXT NOT NULL,
  mode TEXT NOT NULL,                     -- test | live
  charge_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  currency TEXT,
  lost_at TEXT NOT NULL                   -- ISO time
);
-- From when lost disputes get the fee back, unless the
-- DISPUTE_FEE_RETURNS_FROM var says it: when this migration ran (the first
-- deploy with it). Disputes lost before keep the fee (the terms said then
-- that a lost dispute stays revenue).
CREATE TABLE IF NOT EXISTS stripe_dispute_fee_start (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  at TEXT NOT NULL                        -- ISO time
);
INSERT INTO stripe_dispute_fee_start (id, at) VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) ON CONFLICT DO NOTHING;
