-- A failed MCP tool call's error text, in short (mcp.ts, errorSummary): the
-- error line with emails, phone numbers, links' queries and token-like
-- strings masked, at most 300 characters. NULL for a call that worked (and
-- for calls before this column). Kept 30 days with the row.
ALTER TABLE mcp_call ADD COLUMN error TEXT;
