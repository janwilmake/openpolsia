-- Every custom domain names its app: the domains connected before apps had
-- domains (app_name NULL, see 0017) belong to the website, the app "site".
-- The code writes and reads app_name directly from now on (src/domains.ts),
-- so the unique index (one domain per app and environment) no longer needs
-- the IFNULL expression.
UPDATE custom_domain SET app_name = 'site' WHERE app_name IS NULL;
DROP INDEX IF EXISTS custom_domain_app;
CREATE UNIQUE INDEX IF NOT EXISTS custom_domain_app ON custom_domain (company_id, app_name, env);
