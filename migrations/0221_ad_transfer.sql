-- Money moved from our prepaid Business Center to a company's ad account at
-- a network (TikTok: src/capabilities/ads/ads-tiktok.ts, fund). One row per
-- campaign, written before the call: the primary key is what makes it once
-- per campaign. Kept when the campaign's row is purged. Additive only; until
-- it is applied no transfer can be made.
CREATE TABLE IF NOT EXISTS ad_transfer (
  campaign_id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  network TEXT NOT NULL,
  account_id TEXT NOT NULL,             -- the ad account at the network
  currency TEXT NOT NULL,               -- of both amounts
  amount_micros INTEGER NOT NULL,
  -- asked (the call is out, or was cut off) | sent | refused (nothing moved:
  -- may be asked again) | lost (the answer got lost: it may have moved)
  state TEXT NOT NULL,
  detail TEXT,                          -- the network's words, or who settled a lost one
  spent_micros INTEGER NOT NULL DEFAULT 0, -- what the campaign spent there, as last read
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ad_transfer_account ON ad_transfer (network, account_id);
