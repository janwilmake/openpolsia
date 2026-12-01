-- A live own domain that Cloudflare no longer serves (src/domain-setup.ts:
-- recheckLiveDomains): the first failed hourly check, and when the founder
-- was told. The email goes only after a second failed check at least an
-- hour later; both go back to NULL once it serves again. Additive only.
ALTER TABLE custom_domain ADD COLUMN lapsed_at TEXT;
ALTER TABLE custom_domain ADD COLUMN lapse_emailed_at TEXT;
