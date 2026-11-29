-- Permanent history of custom hostnames (never deleted). A hostname that
-- was connected before by a different company needs the TXT ownership
-- record; a new hostname (or one coming back to the same company) only
-- needs the CNAME. See src/domains.ts.
CREATE TABLE IF NOT EXISTS domain_history (
  hostname TEXT PRIMARY KEY,        -- lowercase
  last_company_id TEXT,             -- the company it was last created at Cloudflare for
  first_connected_at TEXT,
  last_released_at TEXT             -- last remove / company delete / sweep / subscription end
);
