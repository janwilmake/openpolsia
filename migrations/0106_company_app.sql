-- The names of each company's live apps (a live version, not turned off,
-- not the website), for /dashboard and the company page (overview.ts): the
-- apps themselves stay in the company DO (apps.ts); the DO writes its list
-- here with its repos whenever it changes (repo-index.ts). Additive only.
CREATE TABLE IF NOT EXISTS company_app (
  company_id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (company_id, name)
) WITHOUT ROWID;
