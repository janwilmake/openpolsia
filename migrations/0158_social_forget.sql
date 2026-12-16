-- The one rule for data read from social networks
-- (src/capabilities/social/social-retention.ts): an account disconnected
-- (disconnectSocial, a member leaving, Unipile, WhatsApp off, Meta's
-- deauthorize and data deletion callbacks, another account replacing it):
-- what the company's object keeps of it (inbox messages, posts' numbers,
-- the quotes in answer cards) is deleted within 24 hours.
--
-- A row is written before the company's object is asked, and goes once it
-- answered; the 15-minute cron (sweepSocialForgets) asks again for the rows
-- left (next_at: 15 minutes after a failure, doubling, at most 2 hours) and
-- the admins hear once (alerted_at) of one still here after 6 hours.
-- account_key '': the whole network (WhatsApp: one sender per company).
-- Times in ms. (0158: 0156 and 0157 are taken by open PRs.)
--
-- Additive only. Before it is applied the object is asked once, as before,
-- and a failure is only logged.
CREATE TABLE IF NOT EXISTS social_forget (
  company_id TEXT NOT NULL,
  network TEXT NOT NULL DEFAULT '',
  account_key TEXT NOT NULL DEFAULT '',
  queued_at INTEGER NOT NULL,
  next_at INTEGER NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  alerted_at INTEGER,
  PRIMARY KEY (company_id, network, account_key)
);
CREATE INDEX IF NOT EXISTS social_forget_next ON social_forget (next_at);
CREATE INDEX IF NOT EXISTS social_forget_queued ON social_forget (queued_at);
