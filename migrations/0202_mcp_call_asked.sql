-- The tool name the AI sent (mcp.ts tools/call), when it isn't the one the
-- row's tool column logs: a listed tool with an action resolved to the tool
-- that does the work (tool-surface.ts resolveCall), so an old name still in
-- a chat's cached list can be told from the new one. At most 64 characters.
-- NULL when they are the same (and for calls before this column). Kept 30
-- days with the row. Additive: before it is applied, calls are logged
-- without it.
ALTER TABLE mcp_call ADD COLUMN asked TEXT;
