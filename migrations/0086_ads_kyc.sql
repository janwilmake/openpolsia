-- Ads (src/capabilities/ads/ads-kyc.ts, Firmkit company files: research/ads-legal.md "Sanctions
-- and KYC"): who the founder is before their first campaign, and the
-- sanctions lists they are screened against. Additive only.

-- One row per founder account: verified through their live Stripe Connect
-- account (evidence) or Stripe Identity on the BV's account (document and
-- selfie). Only what the checks need: the name, the year of birth, the
-- document's country. No document images (they stay at Stripe).
CREATE TABLE IF NOT EXISTS ad_kyc (
  user_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,              -- pending | verified | failed
  method TEXT,                       -- connect | identity
  session_id TEXT,                   -- vs_... (Stripe Identity)
  name TEXT,
  birth_year INTEGER,
  country TEXT,
  reason TEXT,                       -- why it failed (under 18, a blocked country)
  verified_at TEXT,
  updated_at TEXT NOT NULL
);

-- The sanctions lists (EU, UN, UK, US OFAC), as normalized names, loaded
-- daily: a new version per source, the old one dropped once the new one is in.
CREATE TABLE IF NOT EXISTS ad_sanction_name (
  source TEXT NOT NULL,              -- eu | un | uk | ofac
  version TEXT NOT NULL,
  name_key TEXT NOT NULL,            -- lower-case words, sorted, space-joined
  name TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ad_sanction_name_source ON ad_sanction_name (source, version);

CREATE TABLE IF NOT EXISTS ad_sanction_source (
  source TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  names INTEGER NOT NULL,
  loaded_at TEXT NOT NULL
);

-- A screening that found a possible match: the founder's ads are paused and
-- the balance frozen until an admin decides (a person, never the code alone).
CREATE TABLE IF NOT EXISTS ad_sanction_hit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  company_id TEXT,
  screened TEXT NOT NULL,            -- the name that was screened
  matched TEXT NOT NULL,             -- the list name (source: name)
  status TEXT NOT NULL,              -- open | cleared | confirmed
  decided_by TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ad_sanction_hit_user ON ad_sanction_hit (user_id, status);
