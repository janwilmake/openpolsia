-- The catch-all (src/capabilities/domains/domain-catchall.ts): every
-- subdomain of a zone in one of our Cloudflare accounts (anything.example.com)
-- goes to one app of the company, through a small edge worker on a
-- *.<zone>/* route that forwards to the platform with a signed host
-- (edge-forward.ts). One row per zone, so one company per zone.
-- Additive only.
CREATE TABLE IF NOT EXISTS domain_catchall (
  zone TEXT PRIMARY KEY NOT NULL,     -- a registrable domain, lowercase (example.com)
  company_id TEXT NOT NULL,
  app_name TEXT NOT NULL,             -- the app every subdomain goes to ("site": the website)
  env TEXT NOT NULL DEFAULT 'production',
  account TEXT NOT NULL,              -- whose Cloudflare account holds the zone: registrar | platform
  zone_id TEXT NOT NULL,
  route_id TEXT,                      -- the *.<zone>/* route to the edge worker
  skip_routes TEXT,                   -- JSON {name: route id}: routes without a worker for names with a proxied record of their own
  dns_record_id TEXT,                 -- the * record we made (deleted on removal)
  dns_proxied_id TEXT,                -- the * record we turned proxied (back to DNS only on removal)
  state TEXT NOT NULL DEFAULT 'pending', -- pending | live | failed | removing (removing: never served)
  error TEXT,
  synced_at TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS domain_catchall_company ON domain_catchall (company_id);
CREATE INDEX IF NOT EXISTS domain_catchall_state ON domain_catchall (state, synced_at);

-- Zones in one of our accounts that belong to a company without a
-- registration row here: a zone in the platform account, granted by an
-- admin (POST /admin/api/domains/zone-grant, scripts/opadmin.sh zone-grant).
-- Domains bought or moved here are proven by domain_registration itself.
CREATE TABLE IF NOT EXISTS owned_zone (
  zone TEXT PRIMARY KEY NOT NULL,
  company_id TEXT NOT NULL,
  account TEXT NOT NULL,              -- platform | registrar
  zone_id TEXT NOT NULL,
  source TEXT NOT NULL,               -- admin
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS owned_zone_company ON owned_zone (company_id);
