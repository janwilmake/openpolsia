-- The right mail records of a company's email domain (src/capabilities/email/mail-dns.ts)
-- When we wrote the domain's DMARC policy: once. A founder who deletes or
-- changes it later keeps their choice (the daily run never writes it again;
-- only their own ask, setupEmail domain, does).
ALTER TABLE mail_domain ADD COLUMN dmarc_set_at TEXT;
-- The DMARC value meant while the previous host's CNAME is gone and ours
-- isn't in yet (Cloudflare takes no TXT next to a CNAME): a retry writes
-- this, as strict as the old one, never p=none instead
ALTER TABLE mail_domain ADD COLUMN dmarc_pending TEXT;
-- When we cleaned its SPF of the previous host's leftovers, once: an old
-- record the founder puts back stays
ALTER TABLE mail_domain ADD COLUMN spf_set_at TEXT;
-- The daily run's cursor: the domains checked longest ago first, a few a run
ALTER TABLE mail_domain ADD COLUMN mail_dns_checked_at TEXT;

-- When a domain was registered (RDAP), looked up once per domain: a new
-- domain's first day is on spam lists. NULL: not known (RDAP didn't
-- answer; asked again at most hourly in the day after looked_at).
CREATE TABLE IF NOT EXISTS domain_registered (
  domain TEXT PRIMARY KEY NOT NULL,
  registered_at TEXT,
  looked_at TEXT NOT NULL,
  retried_at TEXT
);
