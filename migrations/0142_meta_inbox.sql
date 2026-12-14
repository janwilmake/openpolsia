-- The social inbox on Meta's networks (social-meta-inbox.ts). Two new
-- tables only; before they are applied the webhook still files messages,
-- DMs fall back to the inbox item's own window_ends_at, and private replies
-- are refused (their once-per-comment rule needs the table).
--
-- meta_dm_window: when someone last wrote to a company's Instagram account
-- or Facebook Page (Meta's 24-hour window for an answer by DM). One row per
-- company, network, the company's account and that person (Meta's scoped
-- id); updated by the webhook, never by a send.
CREATE TABLE IF NOT EXISTS meta_dm_window (
  company_id TEXT NOT NULL,
  network TEXT NOT NULL,
  account_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (company_id, network, account_id, user_id)
);
-- meta_private_reply: the one DM Meta allows per public comment (a
-- "private reply"), claimed before it is sent: a second is refused. A send
-- that Meta refused (4xx) frees its claim again.
--
-- Both go with the account (disconnect), the company (deletion) and Meta's
-- deauthorize/data deletion; the daily cron drops windows over 24 hours and
-- claims over 8 days old (past Meta's 7 days).
CREATE TABLE IF NOT EXISTS meta_private_reply (
  network TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (network, comment_id)
);
CREATE INDEX IF NOT EXISTS meta_private_reply_account ON meta_private_reply (company_id, network, account_id);
CREATE INDEX IF NOT EXISTS meta_private_reply_sent ON meta_private_reply (sent_at);
CREATE INDEX IF NOT EXISTS meta_dm_window_last ON meta_dm_window (last_at);
