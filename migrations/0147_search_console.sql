-- Google Search Console for founders' domains (src/capabilities/analytics/gsc.ts).
-- Additive only: three new tables, nothing else changes. Inert until the
-- GSC_SERVICE_ACCOUNTS secret is set.

-- One Search Console domain property (sc-domain:<domain>) per registrable
-- domain of a company's own addresses (custom_domain), assigned to one
-- service account of the pool (GSC_SERVICE_ACCOUNTS).
CREATE TABLE IF NOT EXISTS gsc_property (
  domain TEXT PRIMARY KEY,           -- registrable domain, lowercase, e.g. example.com
  company_id TEXT NOT NULL,          -- the company it was set up for; follows the domain on a move (domain-manage.ts)
  account TEXT,                      -- client_email of the service account it is assigned to; NULL: every account was full
  state TEXT NOT NULL,               -- 'pending' (TXT record not found yet), 'verified', 'failed' (gave up after 30 days), 'full' (no account had room)
  token TEXT,                        -- the TXT value Google gave (webResource.getToken), not a secret: it goes in public DNS
  dns TEXT,                          -- 'ours' (we added the TXT record in our Cloudflare zone) or 'founder' (in the domain's steps)
  dns_record_id TEXT,                -- our TXT record (dns 'ours'), deleted with the property
  note TEXT,                         -- the last problem, for the founder's AI and /admin
  attempts INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,                   -- when it got its account (the 30 days of verification count from here)
  tried_at TEXT,                     -- last verification attempt (once a day)
  verified_at TEXT,
  sitemap_at TEXT,                   -- when the sitemap was submitted
  pulled_at TEXT,                    -- last data pull (once a day)
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS gsc_property_company ON gsc_property (company_id);
CREATE INDEX IF NOT EXISTS gsc_property_account ON gsc_property (account);

-- Clicks, impressions, CTR and average position per domain and day (Google's day)
CREATE TABLE IF NOT EXISTS gsc_day (
  domain TEXT NOT NULL,
  day TEXT NOT NULL,                 -- YYYY-MM-DD
  clicks INTEGER NOT NULL DEFAULT 0,
  impressions INTEGER NOT NULL DEFAULT 0,
  ctr REAL NOT NULL DEFAULT 0,
  position REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (domain, day)
);

-- The top search queries and pages of the last 28 days, replaced on each pull
CREATE TABLE IF NOT EXISTS gsc_top (
  domain TEXT NOT NULL,
  kind TEXT NOT NULL,                -- 'query' or 'page'
  key TEXT NOT NULL,                 -- the query, or the page's URL (from searchers: untrusted text)
  clicks INTEGER NOT NULL DEFAULT 0,
  impressions INTEGER NOT NULL DEFAULT 0,
  ctr REAL NOT NULL DEFAULT 0,
  position REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (domain, kind, key)
);
