-- Open Access (src/capabilities/hosting/app-open-pages.ts,
-- research/open-access.md): a company's agents may buy prepaid credit in
-- other companies' apps with the saved card of the person who allowed it.
-- open_autopay: the switch on /billing, one row per company: who allowed it
-- (their wallet card pays), the month's most in about-EUR cents (0: off),
-- and the consent text and time they agreed to (kept when it is turned off).
-- open_autopay_charge: each top-up tried, for the month's most, one at a
-- time per caller and app ('pending'), no retry of a refused seller for a
-- day ('failed'), and the owner's overview ('succeeded'). Stripe is the
-- source of truth for the money; this is the cap's count. open_object:
-- below.
-- Additive only.
CREATE TABLE IF NOT EXISTS open_autopay (
  company_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  month_max_cents INTEGER NOT NULL DEFAULT 0,
  consent_text TEXT,
  consented_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS open_autopay_charge (
  id TEXT PRIMARY KEY,
  payer_company_id TEXT NOT NULL,
  seller_company_id TEXT NOT NULL,
  app TEXT NOT NULL,
  caller_id TEXT NOT NULL,
  cents INTEGER NOT NULL,
  currency TEXT NOT NULL,
  eur_cents INTEGER NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  payment_intent TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS open_autopay_charge_payer ON open_autopay_charge (payer_company_id, created_at);
CREATE INDEX IF NOT EXISTS open_autopay_charge_seller ON open_autopay_charge (seller_company_id, app, created_at);
-- open_object: the Open Access objects of a company's apps (one per caller
-- identity, card and app environment incarnation; object: its opaque name,
-- never a person or an IP). credited: it got credit once; a delete reads
-- only those balances (refused while a caller has credit), and wipes all of
-- them with the app.
CREATE TABLE IF NOT EXISTS open_object (
  company_id TEXT NOT NULL,
  app_key TEXT NOT NULL,
  env TEXT NOT NULL,
  inc TEXT NOT NULL,
  region TEXT NOT NULL,
  object TEXT NOT NULL,
  credited INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (company_id, app_key, env, inc, object)
);
-- open_app_credit: per app environment and incarnation, the credit added
-- minus what was refunded or disputed (spending isn't counted): 0 means
-- no caller can have credit, and a delete needs no object call.
CREATE TABLE IF NOT EXISTS open_app_credit (
  company_id TEXT NOT NULL,
  app_key TEXT NOT NULL,
  env TEXT NOT NULL,
  inc TEXT NOT NULL,
  region TEXT NOT NULL,
  cents INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (company_id, app_key, env, inc)
);
