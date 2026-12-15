-- The company switch "This company holds customer data" (src/platform/customer-data.ts),
-- for its owner and admins, off by default. With it on:
-- 1. only sub-processors with a signed DPA get the company's data
--    (src/platform/subprocessors.ts requireDpa);
-- 2. an AI connection (an MCP grant) works on the company only after its
--    person attested, once per company and connection, that the AI account
--    they use is covered by a DPA with the company. Asked again after 180
--    days, and each time the switch is turned on (older ones don't count).
-- Additive only. Until it is applied the switch reads as off everywhere and
-- can't be turned on; nothing else changes.
ALTER TABLE "company" ADD COLUMN customer_data_at TEXT;   -- ISO time the switch was turned on; NULL: off

CREATE TABLE IF NOT EXISTS ai_attestation (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,                      -- ISO time
  company_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,                -- mcp_grant.id: the connection it is for
  user_id TEXT NOT NULL,                 -- who ticked it
  client_name TEXT,                      -- the connection's client name then (Claude, ChatGPT…)
  text TEXT NOT NULL,                    -- the exact sentence they ticked
  via TEXT NOT NULL                      -- consent (the Allow page) | link (the link a refused call gave)
);
CREATE INDEX IF NOT EXISTS ai_attestation_grant ON ai_attestation (grant_id, company_id, at);
CREATE INDEX IF NOT EXISTS ai_attestation_company ON ai_attestation (company_id, at);
CREATE INDEX IF NOT EXISTS ai_attestation_user ON ai_attestation (user_id);

-- The Allow page's ticks, until the code becomes a grant (mcp-oauth.ts):
-- JSON [{"c": company id, "t": the sentence}]
ALTER TABLE mcp_code ADD COLUMN attest TEXT;
