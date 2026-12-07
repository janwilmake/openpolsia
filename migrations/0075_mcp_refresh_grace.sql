-- A refresh token's answer, kept for a short grace window (mcp-oauth.ts
-- REFRESH_GRACE_MS): encrypted with a key derived from that refresh token,
-- which only the client holds (the row stores only a hash of it). A retry
-- of the same refresh within the window gets the same answer instead of
-- revoking the connection. Additive; NULL on older rows.
ALTER TABLE mcp_token ADD COLUMN grace_box TEXT;
