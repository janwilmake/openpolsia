-- What a company sold on its founder's own Stripe account follows it to
-- another company of that founder (capabilities/payments/stripe-move.ts):
-- the objects there keep the old company's tag, and its row here says where
-- they belong now. The row stays when the old company is deleted.
-- moved_at: when that switch was (also on the row the new company got by it).
ALTER TABLE stripe_shared_company ADD COLUMN moved_to TEXT;
ALTER TABLE stripe_shared_company ADD COLUMN moved_at TEXT;
CREATE INDEX IF NOT EXISTS stripe_shared_company_moved ON stripe_shared_company (moved_to) WHERE moved_to IS NOT NULL;

-- An event on a founder's account: the company its object is tagged with
-- (company_id: the one it belongs to). NULL: an event from before this, or
-- one of a company's own account.
ALTER TABLE stripe_event ADD COLUMN sold_by TEXT;

-- The companies a company's own account moved from (JSON list of ids, by
-- the same switch): a payment opened before that names one of them.
ALTER TABLE stripe_account ADD COLUMN moved_from TEXT;
