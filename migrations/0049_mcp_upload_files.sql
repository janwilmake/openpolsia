-- The drop zone's upload tokens for MCP (src/mcp-upload-files.ts):
-- uploadFiles makes one for a grant, a company and a folder (replace or
-- not); the view in the chat sends files one per request with it for 60
-- minutes, up to a number of files and bytes (files, bytes: what was taken).
-- begun_at: replace's one clearing of the folder, before the first file
-- (minus its start time while it runs, the time once it is done).
-- Only the token's SHA-256 is stored. Rows go a day after they expire (the
-- daily cron).
CREATE TABLE IF NOT EXISTS mcp_upload_files (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  folder TEXT NOT NULL,
  replace INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  files INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  begun_at INTEGER
);
CREATE INDEX IF NOT EXISTS mcp_upload_files_expires ON mcp_upload_files (expires_at);
