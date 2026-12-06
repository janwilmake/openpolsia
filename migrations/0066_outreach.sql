-- Cold outreach (src/capabilities/email/outreach.ts): the platform's
-- suppression list. An address that hard-bounced, that Resend suppressed,
-- or whose owner marked any email of the shared sending account as spam
-- (the Resend webhook's events, every company's mail and ours) gets no
-- first-contact email from any company again. Mail to people who wrote to
-- a company is not checked against it (outreach only).
--
-- address_hash: SHA-256 hex of the address's key (addressKey in mail.ts:
-- lowercase, no +tag, Gmail without dots), so the list holds no addresses.
CREATE TABLE IF NOT EXISTS mail_suppression (
  address_hash TEXT PRIMARY KEY,
  reason TEXT NOT NULL,                 -- bounced | complained | suppressed
  at TEXT NOT NULL
);
