-- Ads (src/capabilities/ads/): a network suspended an advertiser. A new
-- account at that network for the same company or the same person would be
-- circumventing the suspension (every network bans it, Firmkit company files: research/ads.md), so
-- ensureAccount refuses one. Recorded by an admin (ads-admin.ts). Additive.
CREATE TABLE IF NOT EXISTS ad_suspension (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  network TEXT NOT NULL,
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL,             -- the company's owner when it was suspended
  external_id TEXT,                  -- the suspended account at the network
  reason TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ad_suspension_company ON ad_suspension (network, company_id);
CREATE INDEX IF NOT EXISTS ad_suspension_user ON ad_suspension (network, user_id);
