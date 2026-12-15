-- The DPA accepted per company (src/platform/company-dpa.ts): the owner or
-- an admin gives the business's legal name, registration number and
-- address, ticks "I accept the DPA on behalf of <legal name>", and this
-- keeps it with who, when, the DPA's version (the "Last updated" date /dpa
-- shows) and the SHA-256 of the text accepted. One row per acceptance; the
-- last one counts. Also in the company's activity (company_audit, action
-- dpa.accept). Additive only: until it is applied the card and
-- updateCompany's dpa say "not available yet".
-- Proof of the art. 28 contract: kept 7 years after the company is deleted
-- (company-dpa.ts: retireDpa sets deleted_at and clears contact_email when
-- the company is deleted for good; pruneDpa, daily, deletes it 7 years
-- later); an account deleted: accepted_by and accepted_by_email are cleared
-- (account.ts).
CREATE TABLE IF NOT EXISTS company_dpa (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id TEXT NOT NULL,
  legal_name TEXT NOT NULL,
  reg_no TEXT NOT NULL,              -- e.g. its KvK or company number
  address TEXT NOT NULL,             -- registered address
  contact_email TEXT,                -- privacy notices; NULL: the owner's email
  dpa_version TEXT NOT NULL,         -- YYYY-MM-DD, /dpa's "Last updated" as shown
  dpa_hash TEXT,                     -- SHA-256 (hex) of the text accepted
  accepted_by TEXT NOT NULL,         -- user id ('' after their account was deleted)
  accepted_by_email TEXT,            -- their email then
  accepted_at TEXT NOT NULL,         -- ISO time
  via TEXT,                          -- page | mcp
  deleted_at TEXT                    -- the company was deleted (ISO); gone 7 years later
);
CREATE INDEX IF NOT EXISTS company_dpa_company ON company_dpa (company_id, id);
CREATE INDEX IF NOT EXISTS company_dpa_deleted ON company_dpa (deleted_at);
