-- The public index of apps with App Provenance (GET /provenance/index.json
-- on every brand site: src/capabilities/hosting/provenance-index.ts,
-- pages/provenance-page.ts). Each company's object writes its own rows
-- (company-do.ts syncRepoIndex) whenever its list changes: one per live app
-- whose live version has "source": "public" and a signed statement, the
-- values taken from that statement. The apps themselves stay in the
-- company's object. company_id is never shown: the index only joins
-- "company" with it, so a deleted or trashed company's apps aren't listed.
-- Additive only.
CREATE TABLE IF NOT EXISTS provenance_app (
  company_id TEXT NOT NULL,
  app TEXT NOT NULL,
  host TEXT NOT NULL,        -- its first address (the statement's hosts[0]): the index's order and page key
  hosts TEXT NOT NULL,       -- JSON list of its live addresses, as signed
  operator TEXT NOT NULL,    -- the brand site that signed it (statement and keys)
  version TEXT NOT NULL,     -- the live version (app_version id)
  repository TEXT NOT NULL,  -- its public source repo's page
  live_since TEXT NOT NULL,  -- when that version went live (ISO)
  updated_at TEXT NOT NULL,
  PRIMARY KEY (company_id, app)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS provenance_app_host ON provenance_app (host);
