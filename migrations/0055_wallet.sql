-- The usage wallet (src/wallet.ts): one prepaid USD balance per user, for
-- what their companies' apps use above the plan's included amount. Additive
-- only.
--
-- Amounts: the ledger in micro-dollars (1 USD = 1,000,000; spend is booked
-- in fractions of a cent), settings in cents.

-- One row per user that has topped up or changed a setting: auto-recharge
-- and its saved card, the one recharge in flight, the month of the last
-- "wallet low" email. The balance is not stored here: it is the sum of the
-- ledger.
CREATE TABLE IF NOT EXISTS wallet (
  user_id TEXT PRIMARY KEY,
  auto_on INTEGER NOT NULL DEFAULT 0,
  auto_below_cents INTEGER NOT NULL DEFAULT 500,
  auto_amount_cents INTEGER NOT NULL DEFAULT 2000,
  auto_month_max_cents INTEGER NOT NULL DEFAULT 10000,
  payment_method_id TEXT,           -- the card a top-up saved (setup_future_usage off_session)
  card_label TEXT,                  -- "visa 4242"
  recharge_inflight TEXT,           -- the recharge being charged (claim id, then its PaymentIntent id)
  recharge_inflight_at TEXT,
  low_alert_month TEXT,             -- "2026-12": the wallet-low email of that month went
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- The ledger: append-only, never updated or deleted. amount_micros is +
-- for credit (topup, recharge, adjustment, dispute_won) and - for debit
-- (spend, refund, dispute, expiry, adjustment). ref makes every booking
-- idempotent: pi:<PaymentIntent> (top-up or recharge, whichever webhook
-- comes first), spend:<company>:<month>:<booked before>, refund:<charge>:<refunded so far>,
-- dispute:<dispute>, dispute_won:<dispute>, expiry:<user>:<day>, adj:<uuid>.
CREATE TABLE IF NOT EXISTS wallet_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  amount_micros INTEGER NOT NULL,
  company_id TEXT,                  -- spend: the company
  day TEXT,                         -- spend: the UTC day it was booked for
  ref TEXT NOT NULL UNIQUE,
  stripe_id TEXT,                   -- the PaymentIntent of a top-up, recharge or its refund; the dispute
  note TEXT,
  actor TEXT,                       -- adjustment: the admin
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS wallet_ledger_user ON wallet_ledger (user_id, id);
CREATE INDEX IF NOT EXISTS wallet_ledger_stripe ON wallet_ledger (stripe_id);

-- Per company: the most the wallet pays in a month (no row: the default,
-- $50). Lowered at once by setWalletCap; raised by the founder's confirm link.
CREATE TABLE IF NOT EXISTS wallet_company (
  company_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  cap_cents INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

-- Per company and month: what the wallet granted the company so far (held:
-- taken from the available balance in small steps, so two companies can't
-- spend the same dollar) and what of it was booked to the ledger as spend.
-- A month closes a few days after it ends (Cloudflare's numbers for its
-- last days come late); its unbooked hold goes back then.
CREATE TABLE IF NOT EXISTS wallet_month (
  company_id TEXT NOT NULL,
  month TEXT NOT NULL,
  user_id TEXT NOT NULL,
  held_micros INTEGER NOT NULL DEFAULT 0,
  booked_micros INTEGER NOT NULL DEFAULT 0,
  closed INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (company_id, month)
);
CREATE INDEX IF NOT EXISTS wallet_month_user ON wallet_month (user_id, closed);

-- Confirm links for raising a company's wallet cap or the auto-recharge
-- monthly maximum (wallet-tools.ts): one use, 15 minutes, only the token's
-- SHA-256 is stored.
CREATE TABLE IF NOT EXISTS wallet_confirm_link (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,               -- cap | recharge_max
  company_id TEXT,
  cents INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
