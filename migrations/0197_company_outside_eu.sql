-- Services outside the EU in an EU company (src/platform/outside-eu.ts,
-- research/eu-region.md; decided 24 Dec 2026): AI models, phone (Twilio)
-- and Git repos (Cloudflare Artifacts) send data outside the EU, so in a
-- company with region 'eu' they work only after the founder's yes. One
-- switch for the three.
-- outside_eu_at: ISO time the owner said yes; NULL: off (the default).
-- outside_eu_by: the user id of who said it (the owner then).
-- Turned off again: both NULL; every change is in the company's activity
-- (audit.ts, company.outsideEu). Kept through the trash (the row's JSON)
-- and a restore, and through a move (the row stays).
-- Additive only. Until it is applied every EU company reads as off (its
-- services outside the EU refused, with the link) and the yes can't be
-- stored; other companies don't read it.
ALTER TABLE "company" ADD COLUMN outside_eu_at TEXT;
ALTER TABLE "company" ADD COLUMN outside_eu_by TEXT;
