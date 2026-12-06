-- Cold outreach (src/capabilities/email/outreach.ts). No table holds an
-- address: address_hash is HMAC-SHA256 of the address's key (addressKey in
-- mail.ts: lowercase, no +tag, Gmail without dots) with the secret
-- OUTREACH_HASH_KEY. Without that secret no first contact is sent.

-- The platform's suppression list: an address that hard-bounced, that
-- Resend suppressed, or whose owner marked any email of the shared sending
-- account as spam (the Resend webhook) gets no first-contact email from any
-- company. A bounce expires after a year (expires_at; the daily cron
-- removes it); a complaint or suppression stays (expires_at NULL). The
-- owner removes one with POST /admin/api/mail-suppression.
CREATE TABLE IF NOT EXISTS mail_suppression (
  address_hash TEXT PRIMARY KEY,
  reason TEXT NOT NULL,                 -- bounced | complained | suppressed
  at TEXT NOT NULL,
  expires_at TEXT
);
CREATE INDEX IF NOT EXISTS mail_suppression_expires ON mail_suppression (expires_at);

-- Per founder (all their companies, also after one is deleted and made
-- again): an address that said no, opted out, bounced or complained gets no
-- email from any of their companies until that person writes again.
CREATE TABLE IF NOT EXISTS outreach_block (
  user_id TEXT NOT NULL,
  address_hash TEXT NOT NULL,
  reason TEXT NOT NULL,                 -- no | optout | bounced | complained | suppressed
  at TEXT NOT NULL,
  PRIMARY KEY (user_id, address_hash)
);

-- Per founder: the last first contact to an address (one per 30 days, for
-- all their companies). Rows older than 31 days are removed daily.
CREATE TABLE IF NOT EXISTS outreach_first (
  user_id TEXT NOT NULL,
  address_hash TEXT NOT NULL,
  company_id TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (user_id, address_hash)
);
CREATE INDEX IF NOT EXISTS outreach_first_at ON outreach_first (at);
