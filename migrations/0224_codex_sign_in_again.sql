-- Codex (OpenAI's coding agent) was taken for ChatGPT, so its Allow page said
-- it can't charge, add keys or buy. It now gets every tool: who allowed it on
-- that page signs in again and sees the real access (like 0040 and 0042).
-- Only Codex's own client document, and only its old preset: ChatGPT, Claude
-- and every other client stay signed in, and a Codex allowed on the new page
-- has the preset "full-codex" (src/mcp/grants.ts).
--
-- Before or after the deploy, and twice, are all safe: the new code refuses
-- the old preset by itself, also of a grant made between this and the deploy.
UPDATE mcp_grant SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE revoked_at IS NULL AND client_id = 'https://chatgpt.com/oauth/codex/client.json' AND preset = 'full';
DELETE FROM mcp_token WHERE grant_id IN (SELECT id FROM mcp_grant WHERE client_id = 'https://chatgpt.com/oauth/codex/client.json' AND preset = 'full');
DELETE FROM mcp_session WHERE grant_id IN (SELECT id FROM mcp_grant WHERE client_id = 'https://chatgpt.com/oauth/codex/client.json' AND preset = 'full');
DELETE FROM mcp_code WHERE used_at IS NULL AND client_id = 'https://chatgpt.com/oauth/codex/client.json' AND preset = 'full';
