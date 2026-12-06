-- The flat fee on customer sales (Jan, 6 and 7 Dec 2026): 10% of each
-- payment, at least €0.30, Stripe's fees included, instead of the monthly
-- brackets (src/capabilities/payments/fee.ts). Additive only:
-- stripe_fee_month and stripe_fee_rebate stay as they are.
-- From when the flat fee applies, unless the FEE_FLAT_FROM var says it
-- (set it in the deploy: TODO.md): when this migration ran. Apply it after
-- the pricing email went out and right after Stripe's Platform pricing
-- rule is changed (live and test), then deploy. Payments made before keep
-- the brackets; months up to 30 days after it are never charged more than
-- the brackets would (the notice the terms promise before a fee goes up).
CREATE TABLE IF NOT EXISTS stripe_fee_flat_start (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  at TEXT NOT NULL                        -- ISO time
);
INSERT INTO stripe_fee_flat_start (id, at) VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) ON CONFLICT DO NOTHING;
-- A company's own rate on its sales, in basis points (750 = 7.5%), for a
-- deal on big volume; NULL: the standard 10%. Set only through the admin-only route
-- (POST /admin/api/company/:id/stripe/fee-rate). Stripe takes the fee by
-- its Platform pricing rule, so a deal is also set there, per account;
-- /admin/metrics lists payments where Stripe took more than the rate.
ALTER TABLE "company" ADD COLUMN fee_bps INTEGER;
-- The Company plan's price per company the founder's subscription is on
-- (cents a month, from Stripe's subscription events and the plan move,
-- src/capabilities/payments/plan-move.ts). It sets the apps' included
-- usage: $10 on the $20 price, $50 while still on the old $50 price.
-- NULL: not known yet (every subscription before this was $50).
ALTER TABLE user_billing ADD COLUMN plan_unit_cents INTEGER;
