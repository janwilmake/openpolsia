-- Halfway its limit on the founder's Stripe account (stripe-owner.ts
-- warnHalfway), a company's founder hears once.
ALTER TABLE stripe_shared_company ADD COLUMN warned_at TEXT;
