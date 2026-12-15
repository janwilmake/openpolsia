-- First-party paid ads (src/capabilities/ads/, Firmkit company files: research/ads.md,
-- research/ads-build.md): campaigns run on our own ad accounts, paid from
-- the founder's usage wallet. Additive only.

-- The ad account a company's ads run in, per network: a client account
-- under our manager (Google), an ad account of our organization (Snap), or
-- our shared account with the company's campaigns tagged (Meta for now).
CREATE TABLE IF NOT EXISTS ad_account (
  company_id TEXT NOT NULL,
  network TEXT NOT NULL,             -- google | meta | snapchat | microsoft | tiktok
  external_id TEXT NOT NULL,         -- the network's account id
  shared INTEGER NOT NULL DEFAULT 0, -- 1: our shared account (campaigns tagged per company)
  currency TEXT NOT NULL DEFAULT 'USD',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (company_id, network)
);

-- One campaign of a company. spec: what the founder approved (objective,
-- countries, texts, keywords, image, landing URL), and spec_hash its hash:
-- the approval is for exactly that. Money in micro-dollars (USD):
-- reserved_micros was taken from the owner's wallet at launch (the total
-- cap with our fee), spent_micros is the network's own cost so far,
-- charged_micros what of the reservation that cost uses with the fee
-- (never more than reserved), overage_micros what the network spent past
-- it (ours, never the founder's). The rest goes back at close.
CREATE TABLE IF NOT EXISTS ad_campaign (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  user_id TEXT,                      -- the owner whose wallet was reserved (at launch)
  network TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL,              -- draft | proposed | approved | launching | active | paused | stopped | closed
  pause_reason TEXT,                 -- founder | waiting | cap | wallet | kill | end | admin | plan
  spec TEXT NOT NULL,
  spec_hash TEXT NOT NULL,
  daily_budget_cents INTEGER NOT NULL,
  total_cap_cents INTEGER NOT NULL,
  fee_bps INTEGER NOT NULL,
  start_date TEXT,
  end_date TEXT,
  card_id TEXT,
  ext TEXT NOT NULL DEFAULT '{}',    -- the network's ids (account, campaign, ad set or group, creative, ad)
  live INTEGER NOT NULL DEFAULT 0,   -- 1: it has run at the network (ADS_LIVE on when it was enabled)
  reserved_micros INTEGER NOT NULL DEFAULT 0,
  spent_micros INTEGER NOT NULL DEFAULT 0,
  charged_micros INTEGER NOT NULL DEFAULT 0,
  overage_micros INTEGER NOT NULL DEFAULT 0,
  impressions INTEGER NOT NULL DEFAULT 0,
  clicks INTEGER NOT NULL DEFAULT 0,
  conversions REAL NOT NULL DEFAULT 0,
  last_error TEXT,
  synced_at TEXT,
  approved_at TEXT,
  approved_by TEXT,                  -- the owner who confirmed it (a launch for another owner is refused)
  numbers_at TEXT,                   -- the network's numbers last read (too old: paused)
  launched_at TEXT,
  stopped_at TEXT,
  closed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ad_campaign_company ON ad_campaign (company_id, status);
CREATE INDEX IF NOT EXISTS ad_campaign_status ON ad_campaign (status, synced_at);

-- Tokens a network gave us once through an admin's OAuth (Snap's refresh
-- token, /api/ads/snapchat/callback), sealed (secrets.ts, name
-- "ads:<network>"). The env secret, when set, wins.
CREATE TABLE IF NOT EXISTS ad_network_token (
  network TEXT PRIMARY KEY,
  sealed TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- An admin's OAuth start (one use, 10 minutes): only its hash is kept.
CREATE TABLE IF NOT EXISTS ad_oauth_state (
  state_hash TEXT PRIMARY KEY,
  network TEXT NOT NULL,
  user_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
