-- What waits for a yes of the owner of a company from before this release
-- (Jan, 30 Dec 2026), and who heard that they joined through Claude.
-- outside_eu_waits_at (src/platform/outside-eu.ts): an EU company whose owner
-- never allowed AI and phone outside the EU (0197, outside_eu_at NULL). They
-- stay off, as they were, until the owner says yes: that writes outside_eu_at
-- again. Counts only while outside_eu_at is NULL, so a yes given in the
-- version before this one counts too. An EU company made later: NULL, they
-- work. Not only "customers": the platform owner's own companies are marked
-- too, and scripts/eu-own-companies-on.sql takes the mark off (no id here).
-- dpa_waits_at (src/platform/dpa-waits.ts): a company that has the switch
-- "Only use providers with a data processing agreement" on now. Email through
-- Resend and its apps' sign-in with Google and Microsoft stay off, as they
-- were, until its owner says yes. Counts only while the switch is on.
-- Both also in the trash, for when it is restored.
-- claude_org_person.told_at (src/mcp/auto-connect-mail.ts): when we emailed
-- who joined through Claude (GDPR art. 14). NULL: not yet, the 15-minute cron
-- does. Those who joined before this: 'before', so nobody is mailed by
-- applying it (scripts/auto-connect-tell-earlier.sql is their own step).
-- Additive only; the running version reads none of it. After 0218 and 0220,
-- right before the release. Until it is applied the new version keeps all of
-- this off where the owner gave no yes.
ALTER TABLE "company" ADD COLUMN outside_eu_waits_at TEXT;
ALTER TABLE "company" ADD COLUMN dpa_waits_at TEXT;
ALTER TABLE claude_org_person ADD COLUMN told_at TEXT;
UPDATE "company" SET outside_eu_waits_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE region = 'eu' AND outside_eu_at IS NULL;
UPDATE company_trash SET company = json_set(company, '$.outside_eu_waits_at', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  WHERE json_extract(company, '$.region') = 'eu' AND json_extract(company, '$.outside_eu_at') IS NULL;
UPDATE "company" SET dpa_waits_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE customer_data_at IS NOT NULL;
UPDATE company_trash SET company = json_set(company, '$.dpa_waits_at', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  WHERE json_extract(company, '$.customer_data_at') IS NOT NULL;
UPDATE claude_org_person SET told_at = 'before' WHERE joined = 1;
