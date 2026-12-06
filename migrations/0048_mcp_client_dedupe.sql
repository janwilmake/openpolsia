-- A public client that registers again with the same name and redirect
-- URIs gets the client_id it has (src/mcp-oauth.ts, sameClient): this index
-- keeps that lookup quick. Without it the lookup still works, by a scan.
CREATE INDEX IF NOT EXISTS mcp_client_same ON mcp_client (client_name, redirect_uris) WHERE kind = 'dcr' AND secret_hash IS NULL;
