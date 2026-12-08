-- Who paid each domain payment (the founder's history on /billing,
-- finances.ts): the registration's founder when it was paid, the clicker
-- of a renewal paid by hand, and for a refund the payer of the charge it
-- refunds. A handover (members.ts) moves domain_registration.user_id, so
-- the payer is kept on the payment itself. Additive only.
ALTER TABLE domain_payment ADD COLUMN user_id TEXT;

-- Rows from before: the owner before the last handover for payments made
-- before it, else the registration's founder now
UPDATE domain_payment SET user_id = (
  SELECT CASE WHEN r.handed_over_at IS NOT NULL AND r.handed_over_from IS NOT NULL AND domain_payment.created_at < r.handed_over_at THEN r.handed_over_from ELSE r.user_id END
    FROM domain_registration r WHERE r.id = domain_payment.registration_id
) WHERE user_id IS NULL;
-- A refund: its charge's payer
UPDATE domain_payment SET user_id = COALESCE((
  SELECT c.user_id FROM domain_payment c WHERE c.payment_intent_id = domain_payment.payment_intent_id AND c.kind != 'refund' AND c.user_id IS NOT NULL LIMIT 1
), user_id) WHERE kind = 'refund' AND payment_intent_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS domain_payment_user ON domain_payment (user_id, created_at);
