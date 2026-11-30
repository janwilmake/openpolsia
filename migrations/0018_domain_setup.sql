-- Easier custom domains (see src/domain-setup.ts, src/domain-guide.ts,
-- src/domain-cloudflare.ts). Additive only: existing rows keep working as
-- they are (all new columns start NULL). Needs 0017 (custom_domain.app_name
-- and custom_domain.env).

-- The zone the hostname lives in (example.com for www.example.com) and the
-- DNS provider detected from its nameservers (cloudflare, godaddy, ...)
ALTER TABLE custom_domain ADD COLUMN zone TEXT;
ALTER TABLE custom_domain ADD COLUMN provider TEXT;
-- 'cloudflare' when the records were added with "Connect with Cloudflare"
ALTER TABLE custom_domain ADD COLUMN setup_method TEXT;
-- Read-only link with the steps for whoever manages the domain
-- (/domain-steps/<token>); random, made on first use
ALTER TABLE custom_domain ADD COLUMN share_token TEXT;
-- Last live DNS diagnosis (JSON) and when DNS was checked
ALTER TABLE custom_domain ADD COLUMN diagnosis TEXT;
ALTER TABLE custom_domain ADD COLUMN dns_checked_at TEXT;
-- Emails to the founder: went live, stuck for 48 hours, will be released
ALTER TABLE custom_domain ADD COLUMN live_emailed_at TEXT;
ALTER TABLE custom_domain ADD COLUMN stuck_emailed_at TEXT;
ALTER TABLE custom_domain ADD COLUMN expiry_warned_at TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS custom_domain_share_token ON custom_domain (share_token);

-- The bare domain (example.com) of a production address www.example.com: its own
-- Cloudflare custom hostname; the worker sends its visitors on to www (301).
-- Not counted as an extra domain. Goes when its www domain goes.
CREATE TABLE IF NOT EXISTS domain_alias (
  hostname TEXT PRIMARY KEY,        -- lowercase, e.g. example.com
  primary_hostname TEXT NOT NULL,   -- the custom_domain hostname it redirects to
  company_id TEXT NOT NULL,
  verified_at TEXT,                 -- NULL until the TXT ownership record is found (only when needed)
  cf_id TEXT,
  status TEXT,
  ssl_status TEXT,
  verification TEXT,
  active_at TEXT,
  created_at TEXT,
  updated_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS domain_alias_primary ON domain_alias (primary_hostname);

-- "Connect with Cloudflare": one row per attempt, single use, 10 minutes.
-- id is the SHA-256 of the state value sent to Cloudflare. token_enc holds
-- the Cloudflare access token (AES-GCM, key derived from BETTER_AUTH_SECRET)
-- only while the founder decides whether to replace an existing record; the
-- row is deleted when it's used, and expired rows are deleted by the cron.
CREATE TABLE IF NOT EXISTS domain_oauth_state (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  app_name TEXT NOT NULL,
  env TEXT NOT NULL DEFAULT 'production',  -- 'production' or 'preview'
  hostname TEXT NOT NULL,
  purpose TEXT NOT NULL,            -- 'authorize' (before Cloudflare) or 'replace' (asking the founder)
  verifier TEXT,                    -- PKCE code verifier
  token_enc TEXT,
  data TEXT,                        -- JSON: zone id, records found
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
