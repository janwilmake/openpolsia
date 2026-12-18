-- The email round trip of a company's own domain (setupEmail test,
-- src/capabilities/email/mail-test.ts): one mail from the company's default
-- address to a test inbox of ours (mailtest.<id>@<company mail domain>,
-- Cloudflare Email Routing: its SPF, DKIM and DMARC as our MX saw them), and
-- one from us to the company's address (found in its inbox by the id in the
-- subject). The email step is done only after both passed. No addresses but
-- the company's own; the results only. A domain's latest test stays; older
-- ones go after 30 days (the daily cron), and all of a deleted company's.
-- Additive only.
CREATE TABLE IF NOT EXISTS mail_test (
  id TEXT PRIMARY KEY,           -- random, in the test inbox's address and both subjects
  company_id TEXT NOT NULL,
  domain TEXT NOT NULL,          -- the company's email domain
  address TEXT NOT NULL,         -- its default address: sends the one, receives the other
  created_at TEXT NOT NULL,
  out_error TEXT,                -- the send to our test inbox failed: why
  out_at TEXT,                   -- when it arrived at our test inbox
  out_result TEXT,               -- JSON: spf, dkim, dmarc, aligned, passed (mail-test.ts readAuth)
  in_error TEXT                  -- our send to the company's address failed: why
);
CREATE INDEX IF NOT EXISTS mail_test_company ON mail_test (company_id, domain, created_at);
