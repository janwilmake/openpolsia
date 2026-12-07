-- The flat fee on customer sales (Jan, 6 and 7 Dec 2026): 10% of each
-- payment, at least €0.30, Stripe's fees included, instead of the monthly
-- brackets (src/capabilities/payments/fee.ts), and the $20 Company plan.
-- Additive only: stripe_fee_month and stripe_fee_rebate stay as they are.
-- The flat fee starts only at the FEE_FLAT_FROM var (set in the deploy:
-- TODO.md); this migration doesn't start anything.
-- A company's own rate on its sales, in basis points (750 = 7.5%), for a
-- deal on big volume; NULL: the standard 10%. Set only through the
-- admin-only route (POST /admin/api/company/:id/stripe/fee-rate). Stripe
-- takes the fee by its Platform pricing rule, so a deal is also set there,
-- per account; the monthly check gives back what Stripe took above it.
ALTER TABLE "company" ADD COLUMN fee_bps INTEGER;
-- The Company plan's price per company the founder's subscription is on
-- (cents a month, from Stripe's subscription events and the plan move,
-- src/capabilities/payments/plan-move.ts). It sets the apps' included
-- usage: $10 on the $20 price, $50 while still on the old $50 price.
-- NULL: not known yet (every subscription before this was $50).
ALTER TABLE user_billing ADD COLUMN plan_unit_cents INTEGER;
-- After a move from the old price: the old included amount ($50) until
-- then (ISO, the start of the next calendar month, UTC), so nobody's
-- included usage drops in the middle of a month.
ALTER TABLE user_billing ADD COLUMN plan_legacy_until TEXT;
