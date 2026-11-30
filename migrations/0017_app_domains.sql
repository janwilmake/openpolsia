-- Custom domains belong to apps (see src/domains.ts and src/apps.ts): the
-- company website is the main app "site", other apps can have their own
-- domain too, and an app can have a second domain that serves its latest
-- preview version (e.g. preview.mybusiness.com).
--
-- app_name: the app the hostname serves; NULL = the main app "site" (every
--           domain connected before this migration).
-- env:      'production' (the live version) or 'preview' (the latest preview,
--           served with X-Robots-Tag: noindex).
ALTER TABLE custom_domain ADD COLUMN app_name TEXT;
ALTER TABLE custom_domain ADD COLUMN env TEXT NOT NULL DEFAULT 'production';

-- One domain per company gives way to one production and one preview domain
-- per app. NULL and 'site' are the same app, hence the expression.
DROP INDEX IF EXISTS custom_domain_company;
CREATE UNIQUE INDEX IF NOT EXISTS custom_domain_app ON custom_domain (company_id, IFNULL(app_name, 'site'), env);
