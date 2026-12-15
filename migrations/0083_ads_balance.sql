-- Ads (src/capabilities/ads/, Firmkit company files: research/ads-legal.md): the ad balance. The
-- BV sells the ads, so ad money is held by the BV, on its own Stripe
-- account, per company: never W's usage wallet. Additive only.

-- The ad balance's ledger, per company and owner (a new owner never spends
-- the old owner's money): top-ups (+), a campaign's reservation (-) and
-- what it didn't use back (+), refunds and disputes (-), admin adjustments.
-- The balance is the sum. ref is unique: each event is booked once.
CREATE TABLE IF NOT EXISTS ad_balance_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,                -- topup | reserve | release | refund | dispute | dispute_won | adjustment
  amount_micros INTEGER NOT NULL,
  ref TEXT NOT NULL UNIQUE,
  stripe_id TEXT,                    -- the PaymentIntent, refund or dispute at the BV's Stripe
  campaign_id TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ad_balance_ledger_company ON ad_balance_ledger (company_id, user_id, id);
CREATE INDEX IF NOT EXISTS ad_balance_ledger_user ON ad_balance_ledger (user_id);

-- Top-ups through Checkout on the BV's Stripe account: refundable for 14
-- days after payment, else only when the ads service ends, when we stop
-- it, or after our error, always to the payment it came from.
CREATE TABLE IF NOT EXISTS ad_topup (
  id TEXT PRIMARY KEY,               -- the Checkout Session (cs_...)
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL,              -- open | paid | expired
  payment_intent TEXT,
  refunded_cents INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  paid_at TEXT
);
CREATE INDEX IF NOT EXISTS ad_topup_company ON ad_topup (company_id, user_id, status);
CREATE INDEX IF NOT EXISTS ad_topup_pi ON ad_topup (payment_intent);

-- Per company: its customer at the BV's Stripe, the ads service ended
-- (by the founder or by us: no new campaigns; the rest is refunded once
-- its campaigns are closed), and a freeze (sanctions: nothing runs or is
-- refunded). registration_number and vat_number: the business's (a company
-- without one is treated as a consumer); vat_checked: the VIES consultation.
CREATE TABLE IF NOT EXISTS ad_profile (
  company_id TEXT PRIMARY KEY,
  user_id TEXT,
  stripe_customer TEXT,
  registration_number TEXT,
  vat_number TEXT,
  vat_checked TEXT,
  ended_at TEXT,
  ended_reason TEXT,
  frozen_at TEXT,
  frozen_reason TEXT,
  refund_tried_at TEXT,              -- the last try to refund an ended balance (back off)
  updated_at TEXT NOT NULL
);

-- The monthly invoices (the BV's Stripe, paid out of band from the
-- balance): one per company and month, claimed before it is made.
CREATE TABLE IF NOT EXISTS ad_invoice (
  company_id TEXT NOT NULL,
  period TEXT NOT NULL,              -- YYYY-MM
  stripe_id TEXT,                    -- in_...
  media_micros INTEGER NOT NULL DEFAULT 0,
  fee_micros INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER,
  tax_cents INTEGER,
  status TEXT NOT NULL,              -- pending | paid | nothing
  created_at TEXT NOT NULL,
  PRIMARY KEY (company_id, period)
);

-- Campaigns: where their reservation came from (wallet: the first test
-- campaigns, released back to W's usage wallet), the VAT rate it was
-- reserved with, and the network cost invoiced so far.
ALTER TABLE ad_campaign ADD COLUMN funding TEXT NOT NULL DEFAULT 'wallet';
ALTER TABLE ad_campaign ADD COLUMN vat_bps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ad_campaign ADD COLUMN invoiced_micros INTEGER NOT NULL DEFAULT 0;

-- What a campaign may be invoiced for up to the end of a month (the
-- network cost its charge covers, never the overage that is ours): kept at
-- its first reading of the next month and at its close. A month's invoice
-- bills each campaign's latest snapshot of that month or before.
CREATE TABLE IF NOT EXISTS ad_campaign_period (
  campaign_id TEXT NOT NULL,
  period TEXT NOT NULL,              -- YYYY-MM
  billable_micros INTEGER NOT NULL,
  PRIMARY KEY (campaign_id, period)
);

-- A month's invoice's lines, fixed when it is claimed (a retry bills
-- exactly these): per campaign the media and the fee, its owner and VAT rate.
CREATE TABLE IF NOT EXISTS ad_invoice_line (
  company_id TEXT NOT NULL,
  period TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  network TEXT NOT NULL,
  name TEXT NOT NULL,
  media_cents INTEGER NOT NULL,
  fee_cents INTEGER NOT NULL,
  fee_bps INTEGER NOT NULL,
  vat_bps INTEGER NOT NULL,
  upto_micros INTEGER NOT NULL,      -- invoiced_micros once this line is paid
  PRIMARY KEY (company_id, period, campaign_id)
);
