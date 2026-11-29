-- Custom domains: a company's own hostname (e.g. www.mybusiness.com) that
-- serves its website through Cloudflare for SaaS. One domain per company.
-- See src/domains.ts.
CREATE TABLE IF NOT EXISTS custom_domain (
  hostname TEXT PRIMARY KEY,        -- lowercase, e.g. www.mybusiness.com
  company_id TEXT NOT NULL,
  cf_id TEXT,                       -- Cloudflare custom hostname id
  status TEXT,                      -- Cloudflare hostname status (pending, active, ...)
  ssl_status TEXT,                  -- Cloudflare certificate status (pending_validation, active, ...)
  verification TEXT,                -- JSON: validation records and errors Cloudflare returns
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS custom_domain_company ON custom_domain (company_id);
