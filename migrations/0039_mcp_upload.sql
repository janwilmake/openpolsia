-- One-time upload links for MCP (src/mcp-upload.ts): uploadLink makes one
-- for a grant, a company and a folder; PUT /mcp/upload/<token> uses it once
-- within 15 minutes. Only the token's SHA-256 is stored. used_at is set
-- when an upload starts (a second use is refused). Rows go a day after they
-- expire (the daily cron).
CREATE TABLE IF NOT EXISTS mcp_upload (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  folder TEXT NOT NULL,
  replace INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS mcp_upload_expires ON mcp_upload (expires_at);
