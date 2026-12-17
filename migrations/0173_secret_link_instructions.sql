-- Instructions on a one-time secret link's page (src/mcp/mcp-secret.ts,
-- uploadSecretLink instructions): short markdown the founder's AI wrote to
-- help them get the key (the page where it's made, the steps, what to
-- paste). Shown above the paste field, rendered as a small safe subset
-- (src/mcp/pages/secret-instructions.ts). Never a secret's value. A table of
-- its own, so this file can run again and a link without instructions needs
-- nothing new; rows go a day after they expire (the daily cron), with the
-- link's. Additive only.
CREATE TABLE IF NOT EXISTS mcp_secret_link_instructions (
  token_hash TEXT PRIMARY KEY,   -- the link's (mcp_secret_link.token_hash)
  instructions TEXT NOT NULL,    -- at most 2000 characters
  expires_at INTEGER NOT NULL    -- the link's
);
CREATE INDEX IF NOT EXISTS mcp_secret_link_instructions_expires ON mcp_secret_link_instructions (expires_at);
