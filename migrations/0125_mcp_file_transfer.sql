-- Files Claude sends to a tool over MCP (src/mcp/mcp-file-transfer.ts,
-- saveFile), between the tool's first and second call. Only hashes of the
-- requestState and of each upload URL's token are stored. Rows live about
-- two hours: the 15-minute cron deletes a file's staged bytes (r2_key) and
-- then its row, so never delete a row of mcp_file_upload without its bytes.

-- The first call: what its requestState stands for
CREATE TABLE IF NOT EXISTS mcp_file_call (
  state_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  args_hash TEXT NOT NULL,          -- SHA-256 of the arguments as canonical JSON
  folder TEXT NOT NULL,
  bytes INTEGER NOT NULL,           -- of all its files, as declared
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER                   -- the one second call that ran the tool
);
CREATE INDEX IF NOT EXISTS mcp_file_call_user ON mcp_file_call (user_id, expires_at);
CREATE INDEX IF NOT EXISTS mcp_file_call_expires ON mcp_file_call (expires_at);

-- Its files, in order; an empty one has no URL (token_hash, r2_key null)
CREATE TABLE IF NOT EXISTS mcp_file_upload (
  state_hash TEXT NOT NULL,
  n INTEGER NOT NULL,
  token_hash TEXT UNIQUE,
  path TEXT NOT NULL,               -- in the call's folder
  size INTEGER NOT NULL,
  digest TEXT,                      -- SHA-256, base64url, when the client gave one
  r2_key TEXT,
  url_until INTEGER NOT NULL,       -- the URL takes no upload from then on
  expires_at INTEGER NOT NULL,
  started_at INTEGER,               -- the URL's one use
  stored_at INTEGER,                -- all its bytes are in R2
  PRIMARY KEY (state_hash, n)
);
CREATE INDEX IF NOT EXISTS mcp_file_upload_expires ON mcp_file_upload (expires_at);
