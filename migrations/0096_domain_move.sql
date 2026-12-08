-- Move without downtime (src/capabilities/domains/domain-move.ts): an
-- address that still serves a site elsewhere gets its Cloudflare for SaaS
-- hostname and certificate before its record is changed. NULL: the usual
-- flow (point the record first). 'waiting': made with TXT certificate
-- validation (a delegated _acme-challenge CNAME) and, off Cloudflare, the
-- hostname's pre-validation TXT; its status is kept at 'pending' until the
-- record reaches us (no redirect, no "is live" email before the switch).
-- 'done': switched. Additive only.
ALTER TABLE custom_domain ADD COLUMN move TEXT;
ALTER TABLE domain_alias ADD COLUMN move TEXT;
