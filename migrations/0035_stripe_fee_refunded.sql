-- OpenPolsia's fee goes back on refunds (src/stripe-connect.ts:
-- returnRefundedFees): how much of a charge's application fee was refunded
-- to the company, as Stripe last said. The dashboard shows the fee less
-- this. Only ever goes up. Additive only.
ALTER TABLE stripe_charge ADD COLUMN fee_refunded INTEGER NOT NULL DEFAULT 0;
