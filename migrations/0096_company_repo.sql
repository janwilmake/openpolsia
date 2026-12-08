-- The names of each company's Git repos, for /dashboard (overview.ts): the
-- repos themselves stay in the company DO (repos.ts); the DO writes its
-- list here whenever it changes (repo-index.ts). Additive only.
CREATE TABLE IF NOT EXISTS company_repo (
  company_id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (company_id, name)
) WITHOUT ROWID;
