-- One verified Stripe account of a founder, for all companies only they are
-- in (stripe-owner.ts, research/stripe-once-per-founder.md). Live only: test
-- mode stays an account per company. Off behind the SHARED_STRIPE var.

-- The founder's account. It belongs to no company: no company's key
-- (stripe_account) reaches it.
CREATE TABLE IF NOT EXISTS stripe_owner_account (
  account_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE,
  -- Who sells, as customers read it ("Wilmake B.V.")
  seller TEXT NOT NULL,
  -- The company it was verified for (its next own account is another one)
  first_company_id TEXT NOT NULL,
  charges_enabled INTEGER NOT NULL DEFAULT 0,
  payouts_enabled INTEGER NOT NULL DEFAULT 0,
  details_submitted INTEGER NOT NULL DEFAULT 0,
  requirements_due TEXT,
  disabled_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- A company that sells through it: from the owner's "sold by X, not for a
-- client" (asked per company) until its last payment link is off.
CREATE TABLE IF NOT EXISTS stripe_shared_company (
  company_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  confirmed_at TEXT NOT NULL,
  -- The sentence they ticked, as the page showed it
  confirmed_text TEXT,
  ended_at TEXT
);

-- Its payment links. ref is ours, in the metadata of the link and of every
-- payment through it. state: making, on, closing (off as soon as Stripe
-- answers), off.
CREATE TABLE IF NOT EXISTS stripe_shared_link (
  ref TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  link_id TEXT UNIQUE,
  url TEXT,
  name TEXT NOT NULL,
  amount INTEGER NOT NULL,
  max_sales INTEGER NOT NULL,
  -- The caller's parameters, to make the link again elsewhere
  params TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  off_at TEXT
);
CREATE INDEX IF NOT EXISTS stripe_shared_link_company ON stripe_shared_link (company_id, state);

-- Whose each payment on a founder's account is (stripe_charge has its amounts)
CREATE TABLE IF NOT EXISTS stripe_shared_charge (
  charge_id TEXT PRIMARY KEY,
  payment_intent TEXT,
  company_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  ref TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS stripe_shared_charge_ref ON stripe_shared_charge (ref);
CREATE INDEX IF NOT EXISTS stripe_shared_charge_intent ON stripe_shared_charge (payment_intent);

-- Nobody joins, and the company changes no owner, while it sells through
-- its owner's account: whatever code tries, in its own transaction.
CREATE TRIGGER IF NOT EXISTS stripe_shared_no_member
BEFORE INSERT ON company_member
WHEN EXISTS (SELECT 1 FROM stripe_shared_company s WHERE s.company_id = NEW.company_id AND s.ended_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'stripe_shared: the company sells through its owner''s Stripe account');
END;
CREATE TRIGGER IF NOT EXISTS stripe_shared_no_handover
BEFORE UPDATE OF user_id ON "company"
WHEN OLD.user_id IS NOT NEW.user_id
  AND EXISTS (SELECT 1 FROM stripe_shared_company s WHERE s.company_id = NEW.id AND s.ended_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'stripe_shared: the company sells through its owner''s Stripe account');
END;
