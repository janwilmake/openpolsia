-- OpenPolsia's fee goes back on refunds (src/stripe-connect.ts: "OpenPolsia's
-- fee on refunds"). Additive only.
-- How much of a charge's application fee was refunded to the company, as
-- Stripe last said; the dashboard shows the fee less this. Only goes up.
ALTER TABLE stripe_charge ADD COLUMN fee_refunded INTEGER NOT NULL DEFAULT 0;
-- From when refunds get the fee back by themselves, unless the
-- FEE_RETURNS_FROM var says it: when this migration ran (the first deploy
-- with it). Older refunds only through the admin route.
CREATE TABLE IF NOT EXISTS stripe_fee_return_start (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  at TEXT NOT NULL                        -- ISO time
);
INSERT INTO stripe_fee_return_start (id, at) VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) ON CONFLICT DO NOTHING;
-- A refund that failed or was canceled after its fee went back (by
-- OpenPolsia, or by Stripe for one made through the API): shown on
-- /admin/metrics, never taken back by itself.
CREATE TABLE IF NOT EXISTS stripe_fee_return_problem (
  refund_id TEXT PRIMARY KEY,             -- re_...
  company_id TEXT NOT NULL,
  mode TEXT NOT NULL,                     -- test | live
  charge_id TEXT NOT NULL,
  currency TEXT,
  returned INTEGER,                       -- returned by OpenPolsia (NULL: by Stripe, amount not known here)
  by_stripe INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,                   -- failed | canceled
  at TEXT NOT NULL
);
