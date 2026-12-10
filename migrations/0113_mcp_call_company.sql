-- /dashboard's MCP calls per company and UTC day, last 7 days
-- (overview-numbers.ts): read from mcp_call itself (every tools/call, with
-- the company it named, else the connection's; kept 30 days, mcp.ts), one
-- read for all the user's companies. This index makes that read touch only
-- their own calls (and only the index: tool is in it), not every call of
-- the week. Without it the read still works, scanning by mcp_call_at.
-- No new writes beyond the index's. Additive only.
CREATE INDEX IF NOT EXISTS mcp_call_company ON mcp_call (company_id, at, tool);
