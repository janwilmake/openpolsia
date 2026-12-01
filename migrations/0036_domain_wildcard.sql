-- "*" on the domain page: a CNAME *.<zone> -> fallback.openpolsia.com, so
-- the AI can put new apps on subdomains of the zone (shop.example.com) by
-- itself (src/domain-wildcard.ts). One row per company that ticked "*" on
-- a zone; only one company's row is live (proven and seen in DNS), and only
-- a live row keeps other companies out of the zone. Additive only.
CREATE TABLE IF NOT EXISTS domain_wildcard (
  zone TEXT NOT NULL,               -- a registrable domain, lowercase (the record is *.example.com)
  company_id TEXT NOT NULL,
  token TEXT NOT NULL,              -- for the TXT ownership record _openpolsia.<zone>
  verified_at TEXT,                 -- the zone is proven for this company
  proof TEXT,                       -- how: 'new' (nobody else had the zone), 'txt' or 'cloudflare'
  dns_ok_at TEXT,                   -- last check: *.<zone> is a CNAME to us (NULL when the last check didn't see it)
  seen_at TEXT,                     -- the first time it was seen (never seen within 14 days: dropped)
  setup_method TEXT,                -- 'cloudflare' when added with Connect with Cloudflare
  checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (zone, company_id)
);
CREATE INDEX IF NOT EXISTS domain_wildcard_company ON domain_wildcard (company_id);
