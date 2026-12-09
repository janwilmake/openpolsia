-- /dashboard's one list per company (overview.ts, account-pages.ts):
-- company_repo.app is the app whose folder the repo mirrors (the repo
-- shows as a small icon next to that app); company_app.live is 0 for an
-- app with only a preview (listed, its link goes to the preview through
-- /dashboard/app/<company>/<app>/preview: the preview's token stays in
-- the company DO). Both written by the DO (repo-index.ts). Additive only.
ALTER TABLE company_repo ADD COLUMN app TEXT;
ALTER TABLE company_app ADD COLUMN live INTEGER NOT NULL DEFAULT 1;
