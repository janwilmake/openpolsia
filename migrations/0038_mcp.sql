-- MCP for outside agents (src/mcp-oauth.ts, src/mcp.ts): OAuth clients,
-- grants (one user, one company, one preset), authorization codes, tokens
-- and the call log. Codes and tokens are stored as SHA-256 hashes only.

-- OAuth clients: registered by dynamic client registration (kind 'dcr'), or
-- a client ID metadata document we fetched (kind 'cimd', client_id is its
-- https URL; fetched_at says when, it is fetched again after a day).
-- secret_hash: only for clients that registered with a client secret.
CREATE TABLE IF NOT EXISTS mcp_client (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  secret_hash TEXT,
  kind TEXT NOT NULL DEFAULT 'dcr',
  created_at TEXT NOT NULL,
  fetched_at TEXT
);

-- What a founder allowed one client for one company. Tokens point to a
-- grant; a revoked grant (revoked_at set) stops its tokens at once.
CREATE TABLE IF NOT EXISTS mcp_grant (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  preset TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS mcp_grant_company ON mcp_grant (company_id, revoked_at);

-- Authorization codes (5 minutes, once). The grant is made when the code is
-- exchanged; grant_id is set then (a code used twice revokes it).
CREATE TABLE IF NOT EXISTS mcp_code (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  preset TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  grant_id TEXT
);

-- Access tokens (1 hour) and refresh tokens (30 days, rotated: used_at is
-- set when one is used; using it again revokes the grant).
CREATE TABLE IF NOT EXISTS mcp_token (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  resource TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mcp_token_grant ON mcp_token (grant_id);
CREATE INDEX IF NOT EXISTS mcp_token_expires ON mcp_token (expires_at);

-- Every tools/call over MCP, kept 30 days: the arguments in short, secrets
-- masked.
CREATE TABLE IF NOT EXISTS mcp_call (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  company_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  tool TEXT NOT NULL,
  args TEXT,
  ok INTEGER NOT NULL,
  ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mcp_call_at ON mcp_call (at);
CREATE INDEX IF NOT EXISTS mcp_call_grant ON mcp_call (grant_id, at);
