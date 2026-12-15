-- Ads, the fraud rules (src/capabilities/ads/ads-risk.ts, Firmkit company files: research/ads-legal.md
-- "Fraud rules"): limits that rise with history, how ad money may be paid,
-- a ban that follows the person, and automatic stops. Additive only.

-- How a top-up was paid: card (capped by the founder's history; 3DS; no
-- prepaid cards), ideal or bank_transfer (in euros, credited in dollars at
-- the rate of its making: charge_cents in charge_currency).
ALTER TABLE ad_topup ADD COLUMN method TEXT;
ALTER TABLE ad_topup ADD COLUMN charge_currency TEXT;
ALTER TABLE ad_topup ADD COLUMN charge_cents INTEGER;
ALTER TABLE ad_topup ADD COLUMN card_fingerprint TEXT;
ALTER TABLE ad_topup ADD COLUMN card_funding TEXT;

-- What identifies a person across accounts, hashed with a secret: their ID
-- document (country and number, or name and date of birth), card
-- fingerprints and email address. A ban or a network's suspension follows
-- every account that shares one.
CREATE TABLE IF NOT EXISTS ad_person_key (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,                -- id | card | email
  key_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (kind, key_hash, user_id)
);
CREATE INDEX IF NOT EXISTS ad_person_key_user ON ad_person_key (user_id);

-- A person banned from ads (fraud, a lost dispute, a confirmed sanctions
-- match, an admin's decision): every account that shares a key with them.
CREATE TABLE IF NOT EXISTS ad_ban (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  lifted_at TEXT,
  lifted_by TEXT
);
CREATE INDEX IF NOT EXISTS ad_ban_user ON ad_ban (user_id);

-- Tier 0 pending a person's review (a dispute, a fraud warning, a network's
-- suspension or warning, 2 rejected ads in 7 days): nothing launches or
-- resumes until an admin clears it.
CREATE TABLE IF NOT EXISTS ad_hold (
  user_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  cleared_at TEXT,
  cleared_by TEXT
);

-- A network rejected an ad (once per campaign): 2 within 7 days stop the founder.
CREATE TABLE IF NOT EXISTS ad_strike (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  network TEXT NOT NULL,
  kind TEXT NOT NULL,                -- rejected
  detail TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (campaign_id, kind)
);
CREATE INDEX IF NOT EXISTS ad_strike_user ON ad_strike (user_id, created_at);

-- Today's spend: the lifetime spend at the first reading of the UTC day
-- (over 1.5x the daily budget since then: paused).
ALTER TABLE ad_campaign ADD COLUMN spend_day TEXT;
ALTER TABLE ad_campaign ADD COLUMN spend_day_start_micros INTEGER NOT NULL DEFAULT 0;
-- The network's review of its ad last read (hourly)
ALTER TABLE ad_campaign ADD COLUMN reviewed_at TEXT;
