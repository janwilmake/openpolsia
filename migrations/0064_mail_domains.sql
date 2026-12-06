-- Several email domains per company, any address on them, and inbound
-- routing rules (src/capabilities/email/mail-domain.ts, mail-routes.ts).
--
-- mail_domain had one row per company (company_id PRIMARY KEY). SQLite
-- can't change a primary key in place, so the table is renamed to
-- mail_domain_v1 (kept as it was on the day of the move: nothing is
-- dropped; delete it later with Jan's OK) and a new mail_domain with the
-- domain as its key takes a copy of every row. The new table has every
-- column of the old one, so the worker deployed before this change keeps
-- working against it until the new one is live (apply this first, then
-- deploy).

ALTER TABLE mail_domain RENAME TO mail_domain_v1;

CREATE TABLE mail_domain (
  domain TEXT PRIMARY KEY,              -- lowercase, the domain itself (example.com); one company per domain
  company_id TEXT NOT NULL,
  resend_domain_id TEXT,                -- NULL once deleted at Resend (failed)
  local_part TEXT NOT NULL DEFAULT 'hello', -- the address used when no other is asked for
  is_default INTEGER NOT NULL DEFAULT 0,    -- 1: the company's default sending domain (one per company; else the oldest verified)
  status TEXT NOT NULL DEFAULT 'pending', -- pending | verified | failed
  receiving INTEGER NOT NULL DEFAULT 0, -- 1: our MX is at the domain and Resend reports it verified
  records TEXT,                         -- JSON: the DNS records Resend asks for, with their status
  created_at TEXT NOT NULL,
  verified_at TEXT,
  last_checked_at TEXT,
  catch_all TEXT NOT NULL DEFAULT 'inbox', -- mail to an address without a rule: inbox | forward | drop
  catch_all_forward TEXT                -- with forward: the destination (mail_forward_dest)
);
CREATE INDEX IF NOT EXISTS mail_domain_company ON mail_domain (company_id);

INSERT INTO mail_domain (domain, company_id, resend_domain_id, local_part, is_default, status, receiving, records, created_at, verified_at, last_checked_at)
  SELECT domain, company_id, resend_domain_id, local_part, 1, status, receiving, records, created_at, verified_at, last_checked_at FROM mail_domain_v1;

-- Inbound routing rules of one address on an own domain (like Cloudflare
-- Email Routing): the company inbox, a forward to a confirmed outside
-- address, or drop. Addresses without a rule follow the domain's catch_all.
CREATE TABLE IF NOT EXISTS mail_route (
  domain TEXT NOT NULL,
  local_part TEXT NOT NULL,
  company_id TEXT NOT NULL,
  action TEXT NOT NULL,                 -- inbox | forward | drop
  forward_to TEXT,                      -- with forward: the destination
  created_at TEXT NOT NULL,
  PRIMARY KEY (domain, local_part)
);
CREATE INDEX IF NOT EXISTS mail_route_company ON mail_route (company_id);

-- Outside addresses mail may be forwarded to, per company: only once the
-- address confirmed by the link we emailed it (token_hash: SHA-256 of the
-- link's token). A bounce or complaint of a forward sets it back to
-- pending (it has to confirm again).
CREATE TABLE IF NOT EXISTS mail_forward_dest (
  company_id TEXT NOT NULL,
  address TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | verified
  token_hash TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,                         -- the last confirmation email
  verified_at TEXT,
  domain TEXT,                          -- the own domain its confirmation email named (verified)
  PRIMARY KEY (company_id, address)
);
CREATE INDEX IF NOT EXISTS mail_forward_dest_token ON mail_forward_dest (token_hash);

-- Addresses on its own domains a company really sent from (sendMail,
-- replies, app email, forwards) other than the default ones: mail from them
-- is the company's own (never answered or forwarded, so nothing loops).
-- Only addresses it used, never the whole domain.
CREATE TABLE IF NOT EXISTS mail_sent_from (
  company_id TEXT NOT NULL,
  address TEXT NOT NULL,
  last_at TEXT NOT NULL,
  PRIMARY KEY (company_id, address)
);
