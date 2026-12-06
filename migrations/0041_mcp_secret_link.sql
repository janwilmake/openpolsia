-- One-time secret links for MCP (src/mcp-secret.ts): uploadSecretLink makes
-- one for a grant, a company and a secret's name; /mcp/secret/<token> takes
-- the value once within 15 minutes (a page in the browser, or PUT with
-- curl). Only the token's SHA-256 is stored, never a value. used_at is set
-- when a save starts (a second use is refused) and cleared again when the
-- value wasn't saved. Rows go a day after they expire (the daily cron).
CREATE TABLE IF NOT EXISTS mcp_secret_link (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  name TEXT NOT NULL,
  replace INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS mcp_secret_link_expires ON mcp_secret_link (expires_at);
