-- One-use links to make a connection token (mcp-account.ts connectionToken):
-- the founder opens one signed in and clicks Create; the token is shown once.
-- Stored as a hash, like every link and token.
CREATE TABLE IF NOT EXISTS mcp_token_link (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS mcp_token_link_expires ON mcp_token_link (expires_at);
