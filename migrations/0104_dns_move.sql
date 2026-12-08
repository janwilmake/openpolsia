-- Use Firmkit DNS (src/capabilities/domains/domain-dns-move.ts): a domain
-- registered elsewhere gets its DNS zone in the registrar account. The
-- records public DNS shows are copied into it, and the founder sets the 2
-- nameservers it got at their registrar. The cron watches the zone: once
-- Cloudflare marks it active, the nameservers were changed by whoever
-- controls the domain, and the zone becomes the company's (owned_zone,
-- source 'dns-move'). A move still pending after 14 days is dropped (its
-- zone deleted) once two looks 48 hours apart found the nameservers
-- elsewhere. One move per domain; another company takes a pending one
-- over only with a TXT record _firmkit.<zone> = "firmkit-dns=<its id>" at
-- the domain's current DNS.
CREATE TABLE IF NOT EXISTS dns_move (
  zone TEXT PRIMARY KEY NOT NULL,     -- example.com
  company_id TEXT NOT NULL,
  zone_id TEXT NOT NULL,              -- in the registrar account
  name_servers TEXT NOT NULL,         -- JSON: the 2 nameservers Cloudflare gave
  state TEXT NOT NULL,                -- pending | active | orphaned (its company deleted; kept for an admin)
  copied TEXT,                        -- JSON: the records copied in, as text
  created_by TEXT,
  created_at TEXT NOT NULL,
  checked_at TEXT,
  activated_at TEXT,
  ns_away_at TEXT,                    -- the first look that found the nameservers elsewhere (deleted 48 h later)
  reminded_at TEXT                    -- the founder's one reminder (about day 12)
);
CREATE INDEX IF NOT EXISTS dns_move_company ON dns_move (company_id);
CREATE INDEX IF NOT EXISTS dns_move_state ON dns_move (state, checked_at);
