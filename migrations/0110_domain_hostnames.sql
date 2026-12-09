-- Several hostnames per app environment (src/capabilities/domains/domains.ts),
-- as a Cloudflare Worker has several custom domains: every hostname of an
-- app serves it directly (same response, no redirect, POSTs too), e.g.
-- screenless.sh and api.screenless.sh on one app.
--
-- is_primary: 1 on the app environment's main address (links, the
-- dashboard's "live at", the openpolsia.app redirect, emails, the canonical
-- of the others). At most one per app environment. NULL/0: another address.
-- Code that finds none marked takes the oldest (ORDER BY is_primary DESC,
-- created_at), so rows written by code from before this migration (no
-- is_primary) still have a main address.
--
-- Additive and safe for the code deployed before it: that code never reads
-- is_primary, and it still deletes an app environment's domain before it
-- connects a new one, so it keeps one row per app environment by itself.
-- Run it BEFORE deploying the code that reads is_primary.
ALTER TABLE custom_domain ADD COLUMN is_primary INTEGER;

-- Every row today is the only one of its app environment (custom_domain_app,
-- 0023): its main address.
UPDATE custom_domain SET is_primary = 1;

-- One domain per app environment gives way to one main address per app
-- environment. A hostname stays unique across all companies: it is the
-- table's PRIMARY KEY (0014).
DROP INDEX IF EXISTS custom_domain_app;
CREATE UNIQUE INDEX IF NOT EXISTS custom_domain_primary ON custom_domain (company_id, app_name, env) WHERE is_primary = 1;
-- The addresses of one app environment (the old index served this lookup)
CREATE INDEX IF NOT EXISTS custom_domain_app_env ON custom_domain (company_id, app_name, env);
