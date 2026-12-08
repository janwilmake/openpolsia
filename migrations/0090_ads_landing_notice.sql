-- Ads, PR D part 2 (src/capabilities/ads/ads-landing.ts, ads-notice.ts,
-- research/ads-legal.md): the landing page as approved, notices about ads
-- and hosted pages (DSA art. 16), and per-network monthly reports. Additive only.

-- The landing page's text when the founder approved the campaign, and the
-- last reading (hourly while it runs). changed: paused until it is back as
-- approved or a person accepts the new page.
CREATE TABLE IF NOT EXISTS ad_landing (
  campaign_id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  spec_hash TEXT NOT NULL,
  text TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  taken_at TEXT NOT NULL,
  checked_at TEXT,
  status TEXT NOT NULL,              -- ok | changed
  last_text TEXT,
  last_why TEXT,
  changed_at TEXT
);

-- A notice (DSA art. 16(2)): what, where, why, who (not needed for CSAM),
-- good faith; the hosts it names; a person's decision. Undecided after 24
-- hours, the campaigns landing on those hosts are paused.
CREATE TABLE IF NOT EXISTS dsa_notice (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,                -- ad | page
  urls TEXT NOT NULL,                -- JSON array
  explanation TEXT NOT NULL,
  name TEXT,
  email TEXT,
  csam INTEGER NOT NULL DEFAULT 0,
  good_faith INTEGER NOT NULL,
  hosts TEXT NOT NULL,               -- JSON array, lower case, no www.
  ip_hash TEXT,
  status TEXT NOT NULL,              -- open | paused | upheld | rejected
  created_at TEXT NOT NULL,
  paused_at TEXT,
  decided_at TEXT,
  decided_by TEXT,
  decision TEXT
);
CREATE INDEX IF NOT EXISTS dsa_notice_status ON dsa_notice (status, created_at);

-- A campaign's numbers at each month's end (the monthly reports per network:
-- network cost apart from the fee, clicks, impressions)
ALTER TABLE ad_campaign_period ADD COLUMN spent_micros INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ad_campaign_period ADD COLUMN charged_micros INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ad_campaign_period ADD COLUMN impressions INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ad_campaign_period ADD COLUMN clicks INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ad_campaign_period ADD COLUMN conversions REAL NOT NULL DEFAULT 0;

-- The monthly report sent to a company's owner (once per month)
CREATE TABLE IF NOT EXISTS ad_report (
  company_id TEXT NOT NULL,
  period TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  PRIMARY KEY (company_id, period)
);
