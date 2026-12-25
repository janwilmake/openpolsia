-- The card the monthly top-up is charged to (monthly-topup.ts), mirrored
-- from its Stripe subscription: shown on /billing when it isn't the
-- account's main card, and so a card deleted at Stripe is noticed (the
-- top-up pauses, no other card is charged). NULL: not read yet. Additive
-- only; the code works before it runs.
ALTER TABLE monthly_topup ADD COLUMN payment_method_id TEXT;
ALTER TABLE monthly_topup ADD COLUMN card_label TEXT;
