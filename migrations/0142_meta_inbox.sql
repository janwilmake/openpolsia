-- The social inbox on Meta's networks (inbox-meta.ts, social-meta-inbox.ts).
-- A new table only; before it is applied the webhook still files messages
-- and replies and DMs go, but private replies are refused (their
-- once-per-comment rule needs it).
--
-- meta_private_reply: the one DM Meta allows per public comment (a
-- "private reply"), claimed before it is sent: a second is refused. A send
-- Meta refused (4xx) frees its claim again. Rows go with the account
-- (disconnect), the company (deletion) and Meta's deauthorize/data
-- deletion; the daily cron drops those over 8 days old (past Meta's 7).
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
