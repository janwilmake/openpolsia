-- MCP only, step 1 (research/mcp-only.md): a grant belongs to the user, not
-- to one company, and each MCP session works on one of the user's
-- companies (src/mcp.ts, src/mcp-account.ts).
--
-- Grants made before this were consented to for one company. They would
-- now reach every company of the user, so they are revoked: their tokens
-- stop at once, and the founder connects again and consents to the new
-- scope. Unused codes go too (like 0040_mcp_full.sql).
UPDATE mcp_grant SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE revoked_at IS NULL;
DELETE FROM mcp_token WHERE grant_id IN (SELECT id FROM mcp_grant WHERE revoked_at IS NOT NULL);
DELETE FROM mcp_code WHERE used_at IS NULL;

-- mcp_grant.company_id and mcp_code.company_id become optional. On a grant
-- it is now the company the grant last worked on: requests without a
-- session use it. SQLite can't drop NOT NULL, so both tables are made
-- again with the same rows.
CREATE TABLE mcp_grant_new (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  company_id TEXT,
  preset TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
INSERT INTO mcp_grant_new (id, user_id, company_id, preset, client_id, client_name, created_at, last_used_at, revoked_at)
  SELECT id, user_id, company_id, preset, client_id, client_name, created_at, last_used_at, revoked_at FROM mcp_grant;
DROP TABLE mcp_grant;
ALTER TABLE mcp_grant_new RENAME TO mcp_grant;
CREATE INDEX IF NOT EXISTS mcp_grant_company ON mcp_grant (company_id, revoked_at);
CREATE INDEX IF NOT EXISTS mcp_grant_user ON mcp_grant (user_id, revoked_at);

CREATE TABLE mcp_code_new (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  company_id TEXT,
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
INSERT INTO mcp_code_new SELECT code_hash, user_id, company_id, preset, client_id, client_name, redirect_uri, code_challenge, resource, expires_at, used_at, grant_id FROM mcp_code;
DROP TABLE mcp_code;
ALTER TABLE mcp_code_new RENAME TO mcp_code;

-- MCP sessions (Mcp-Session-Id, given with the answer to initialize): which
-- company the session works on. Only the id's SHA-256 is stored. A session
-- is no credential: every request still needs its grant's bearer token.
-- Sessions idle for 30 days go (the daily cron).
CREATE TABLE IF NOT EXISTS mcp_session (
  id_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  company_id TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS mcp_session_grant ON mcp_session (grant_id);
CREATE INDEX IF NOT EXISTS mcp_session_used ON mcp_session (last_used_at);

-- When the founder last worked on a company (the dashboard, or MCP): a new
-- session starts on the latest paid and active one. Filled from the MCP
-- call log for the start.
ALTER TABLE "company" ADD COLUMN last_used_at TEXT;
UPDATE "company" SET last_used_at = m.at FROM (SELECT company_id, MAX(at) AS at FROM mcp_call GROUP BY company_id) AS m WHERE m.company_id = "company".id;

-- deleteCompany over MCP: a one-use confirm link (15 minutes) the founder
-- opens while signed in. Only the token's SHA-256 is stored.
CREATE TABLE IF NOT EXISTS mcp_delete_link (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS mcp_delete_link_expires ON mcp_delete_link (expires_at);
