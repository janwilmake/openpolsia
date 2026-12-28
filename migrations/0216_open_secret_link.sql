-- Open secret links (src/mcp/mcp-secret.ts, uploadSecretLink open: true):
-- anyone with the link sets one new secret in a browser, without an account,
-- for at most 24 hours. 1 on such a link's row; every other link stays 0 and
-- works as before. The index is for the company's open links that wait
-- (their count, listSecrets, the dashboard's Secrets card). Additive only;
-- until it is applied uploadSecretLink answers that open links aren't
-- available yet. Rows go a day after they expire, like every link's.
ALTER TABLE mcp_secret_link ADD COLUMN open INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS mcp_secret_link_open ON mcp_secret_link (company_id, expires_at) WHERE open = 1;
