-- MCP for outside agents: one access level, "full" (decision of 6 December
-- 2026; src/mcp-oauth.ts). Grants made for the old Read and Build presets
-- are revoked, so their tokens stop at once; the founder connects again
-- and consents to full access. Unused codes for those presets go too.
UPDATE mcp_grant SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE revoked_at IS NULL AND preset != 'full';
DELETE FROM mcp_token WHERE grant_id IN (SELECT id FROM mcp_grant WHERE preset != 'full');
DELETE FROM mcp_code WHERE used_at IS NULL AND preset != 'full';
