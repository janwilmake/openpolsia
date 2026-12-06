-- Which store a connection came from: the ref of the MCP address the store
-- lists (https://firmkit.cc/mcp?ref=mcp-so), [a-z0-9-], at most 32
-- characters (src/mcp-oauth.ts, cleanRef). The authorization request's
-- resource carries it to the code, the code exchange to the grant; a grant
-- without one takes the ref of the first /mcp request that has one. NULL:
-- no ref, or one that wasn't [a-z0-9-]{1,32}.
ALTER TABLE mcp_code ADD COLUMN ref TEXT;
ALTER TABLE mcp_grant ADD COLUMN ref TEXT;
