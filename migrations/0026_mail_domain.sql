-- Email on the founder's own domain (hello@example.com), sending and
-- receiving through Resend. See src/mail-domain.ts. Company plan only.

-- One email domain per company; a domain belongs to one company at a time
CREATE TABLE IF NOT EXISTS mail_domain (
  company_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL UNIQUE,          -- lowercase, the domain itself (example.com)
  resend_domain_id TEXT,                -- NULL once deleted at Resend (failed)
  local_part TEXT NOT NULL DEFAULT 'hello',
  status TEXT NOT NULL DEFAULT 'pending', -- pending | verified | failed
  receiving INTEGER NOT NULL DEFAULT 0, -- 1: our MX is at the domain and Resend reports it verified
  records TEXT,                         -- JSON: the DNS records Resend asks for, with their status
  created_at TEXT NOT NULL,
  verified_at TEXT,
  last_checked_at TEXT
);

-- Inbound webhooks already handled (Resend retries a webhook; the email id
-- makes it count once per company). Rows older than 7 days are dropped by
-- the daily cron.
CREATE TABLE IF NOT EXISTS mail_inbound_seen (
  email_id TEXT PRIMARY KEY,            -- <Resend email id>:<company id>
  created_at TEXT NOT NULL
);

-- Domains to delete at Resend whose delete failed (plan ended, company
-- deleted, a claim taken over, a save that failed): the 15-minute cron tries
-- again until Resend confirms, so none stays there (still verified) without a row
CREATE TABLE IF NOT EXISTS mail_domain_orphan (
  resend_domain_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  created_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,  -- failed deletes so far (an alert at 50)
  last_tried_at TEXT                    -- the cron tries the least recently tried first
);
