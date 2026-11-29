-- Custom domains: a company's own hostname (e.g. www.mybusiness.com) that
-- serves its website through Cloudflare for SaaS. One domain per company.
-- See src/domains.ts.
CREATE TABLE IF NOT EXISTS custom_domain (
  hostname TEXT PRIMARY KEY,        -- lowercase, e.g. www.mybusiness.com
  company_id TEXT NOT NULL,
  token TEXT NOT NULL,              -- ownership proof: TXT _openpolsia.<hostname> = openpolsia-verify=<token>
  verified_at TEXT,                 -- when the TXT record was found (NULL: not proven yet)
  cf_id TEXT,                       -- Cloudflare custom hostname id (created only after verification)
  status TEXT,                      -- Cloudflare hostname status (pending, active, ...); NULL before creation
  ssl_status TEXT,                  -- Cloudflare certificate status (pending_validation, active, ...)
  verification TEXT,                -- JSON: validation records and errors Cloudflare returns
  active_at TEXT,                   -- first time hostname and certificate were both active
  created_at TEXT,
  updated_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS custom_domain_company ON custom_domain (company_id);
