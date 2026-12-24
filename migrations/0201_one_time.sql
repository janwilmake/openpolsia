-- One-time tokens (platform/one-time.ts): the links and sign-in states that
-- work once, for a while, for one person, in one table instead of one table
-- each. First in it: the wallet's confirm links (was wallet_confirm_link),
-- the account's delete link (account_delete_link), the connection-token link
-- (mcp_token_link) and the admin's ads sign-in state (ad_oauth_state). Those
-- four had no rows when this was written; they stay until a later migration
-- drops them.
-- hash: SHA-256 (hex) of kind + ":" + the token; the token itself is never
-- stored. user_id: whom it was made for. grant_id: the connection that made
-- it (NULL: none, e.g. a link emailed to the account). company_id: the
-- company it acts on, if any. payload: JSON, what the click does. Times in
-- ms. used_at: set by the one take (UPDATE ... WHERE used_at IS NULL AND
-- expires_at > now). Deleted a day past expires_at (retention-list.ts), and
-- with the account (account.ts).
-- Additive: nothing reads it before the code that writes it is deployed.
CREATE TABLE IF NOT EXISTS one_time (
  hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  user_id TEXT NOT NULL,
  grant_id TEXT,
  company_id TEXT,
  payload TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS one_time_user ON one_time (user_id);
CREATE INDEX IF NOT EXISTS one_time_expires ON one_time (expires_at);
