-- Ads, PR D part 2 (src/capabilities/ads/ads-landing.ts, ads-notice.ts,
-- Firmkit company files: research/ads-legal.md): the landing page as approved, notices about ads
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
  changed_at TEXT,
  changed_reads INTEGER NOT NULL DEFAULT 0  -- readings in a row that differed (2: a change)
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
  site_keys TEXT NOT NULL DEFAULT '[]', -- JSON array: the sites those hosts served when reported ("<company id>:<app>" or "host:<host>")
  ip_hash TEXT,
  status TEXT NOT NULL,              -- open | paused | upheld | rejected
  created_at TEXT NOT NULL,
  paused_at TEXT,
  decided_at TEXT,
  decided_by TEXT,
  decision TEXT,
  brand TEXT,
  confirm_hash TEXT,                 -- the notifier's email confirmation link (only a confirmed notice pauses by itself)
  confirmed_at TEXT,
  reminded_at TEXT,                  -- unconfirmed and undecided after 24 hours: the admins reminded
  tried_at TEXT,                     -- confirmed: the last time a pause of its campaigns failed (the queue takes the others first)
  stop_pending INTEGER NOT NULL DEFAULT 0  -- upheld, and a campaign it concerns not stopped yet (the tick tries again)
);
CREATE INDEX IF NOT EXISTS dsa_notice_status ON dsa_notice (status, created_at);

-- The campaigns a notice paused, with the reason they had before (put back when it is rejected)
CREATE TABLE IF NOT EXISTS dsa_notice_pause (
  notice_id INTEGER NOT NULL,
  campaign_id TEXT NOT NULL,
  prior_reason TEXT,
  PRIMARY KEY (notice_id, campaign_id)
);

-- A campaign's numbers at each month's end (the monthly reports per network:
-- network cost apart from the fee, clicks, impressions)
ALTER TABLE ad_campaign_period ADD COLUMN spent_micros INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ad_campaign_period ADD COLUMN charged_micros INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ad_campaign_period ADD COLUMN impressions INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ad_campaign_period ADD COLUMN clicks INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ad_campaign_period ADD COLUMN conversions REAL NOT NULL DEFAULT 0;
-- 1 once a row carries the numbers (rows from before this migration don't: unknown, never zero)
ALTER TABLE ad_campaign_period ADD COLUMN has_numbers INTEGER NOT NULL DEFAULT 0;

-- The monthly report to a company's owner (once per month): sent, skipped
-- (no email or nothing to report), or failed (the admins told; not sent again
-- by itself, since a send that failed may still have gone out)
CREATE TABLE IF NOT EXISTS ad_report (
  company_id TEXT NOT NULL,
  period TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'sent',
  PRIMARY KEY (company_id, period)
);
