-- Where sign-ups come from (src/signup-source.ts): one row per user, made
-- when Better Auth creates the user, from the first-visit cookie (op_src).
-- Only hosts, the landing path, utm values, a search term the referrer URL
-- carried (100 characters) and an MCP client's name; never a full referrer
-- URL. Users from before this migration have no row.
CREATE TABLE IF NOT EXISTS signup_source (
  user_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  first_seen_at TEXT,
  referrer_host TEXT,
  search_term TEXT,
  landing_path TEXT,
  landing_host TEXT,
  utm_source TEXT,
  utm_medium TEXT,
  utm_campaign TEXT,
  mcp_client TEXT,
  mcp_redirect_host TEXT
);
