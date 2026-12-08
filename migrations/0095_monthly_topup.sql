-- The monthly top-up and the card-save bonus (monthly-topup.ts; Jan, 8 Dec
-- 2026). Additive only.

-- One Stripe subscription per account on our own Stripe account (the
-- wallet's customer): each paid invoice adds amount_cents to the wallet
-- (ledger kind 'monthly', ref pi:<PaymentIntent>). status mirrors Stripe
-- (trialing, active, past_due, unpaid, canceled, incomplete, ...), 'paused'
-- while its collection is paused. One that charges (trialing, active,
-- past_due; not paused) with a saved card passes the card gate like
-- auto-recharge.
CREATE TABLE IF NOT EXISTS monthly_topup (
  user_id TEXT PRIMARY KEY,
  subscription_id TEXT UNIQUE,
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL,
  next_charge_at TEXT,                    -- the next invoice (the trial's end, or the period's)
  trial_ended_at TEXT,                    -- the bonus was used up: the trial was ended early (once)
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- The $5 card-save bonus: once per account, and once per card (the card's
-- Stripe fingerprint): a card that brought another account its bonus
-- brings none. The ledger row is card_bonus:<user>.
CREATE TABLE IF NOT EXISTS card_bonus (
  user_id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL UNIQUE,
  cents INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
