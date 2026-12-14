-- An app's own users bring their own domain
-- (src/capabilities/domains/app-user-domains.ts): an app with "domains": true
-- in its openpolsia.json adds a hostname for one of its users (e.g.
-- docs.theircompany.com) through Cloudflare's custom_hostnames API, answered
-- by AppGateway. Each is a custom_domain row of that app's live version
-- (app_name, env 'production'), so the host lookup serves it like any other
-- address; the app reads the Host header itself (no tenant id is kept here).
--
-- added_by: 'app' on such a row. NULL: a hostname the founder connected
-- (every row before this migration). The founder's own domain flows (main
-- address, emails, the domain page, moves, mail and ads) leave 'app' rows
-- alone; the app's own Cloudflare calls see only its own 'app' rows.
--
-- Additive only. Run it BEFORE deploying the code that reads added_by.
ALTER TABLE custom_domain ADD COLUMN added_by TEXT;

-- An app's users' hostnames (its list, the daily charge, the 7-day cleanup,
-- a move or a delete of the app), and one by Cloudflare's id (GET, DELETE)
CREATE INDEX IF NOT EXISTS custom_domain_added_by ON custom_domain (company_id, app_name, created_at) WHERE added_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS custom_domain_app_cf_id ON custom_domain (cf_id) WHERE added_by IS NOT NULL;
