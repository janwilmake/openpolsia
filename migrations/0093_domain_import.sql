-- Domains: imports and the margin per registration
-- (src/capabilities/domains/domain-admin.ts, domain-sales.ts).
-- imported_at: a registration moved into the registrar account (Cloudflare's
--   account-to-account move) and attached to a company by the admin; no
--   purchase here, so no card yet: like a domain handed over, the owner
--   adds one before the renewal charge.
-- margin_bps: our margin on Cloudflare's price, in basis points (1000 =
--   10%, rounded up to the cent). NULL: bought before 2026-12-08, renewing
--   at Cloudflare's price + $3 a year as agreed then.
-- Additive only. Apply before deploying the code that reads them.
ALTER TABLE domain_registration ADD COLUMN imported_at TEXT;
ALTER TABLE domain_registration ADD COLUMN margin_bps INTEGER;
