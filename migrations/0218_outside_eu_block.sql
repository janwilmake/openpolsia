-- "Block AI and phone services outside the EU" (src/platform/outside-eu.ts,
-- research/eu-region.md): Jan turned the setting of 0197 around on 28 Dec
-- 2026. In a company with region 'eu' these services now work, and its owner
-- can block them.
-- outside_eu_blocked_at: ISO time the owner turned the block on; NULL: off
-- (the default, also for every EU company from before).
-- outside_eu_blocked_by: the user id of who did (the owner then).
-- Off again: both NULL; every change is in the company's activity (audit.ts,
-- company.blockOutsideEu). Kept through the trash and a move (the row stays).
-- 0197's outside_eu_at and outside_eu_by are read by nobody after this: they
-- stay for a rollback of the worker (turning the block on clears them, so the
-- version before reads "not allowed" and keeps it blocked), and go in a later
-- migration.
-- phone_account.eu_paused_at: a phone the rule of 0197 had paused
-- (suspend_reason 'eu') whose wallet or card stopped it since: ISO time. It
-- stays paused after a top-up or a card, until someone turns phone on
-- (phone.ts pausedByOldRule). NULL: every other phone.
-- Additive only. Until it is applied an EU company reads as not blocked, and
-- the block can't be turned on ("not available yet"). Apply it before the
-- release.
ALTER TABLE "company" ADD COLUMN outside_eu_blocked_at TEXT;
ALTER TABLE "company" ADD COLUMN outside_eu_blocked_by TEXT;
ALTER TABLE phone_account ADD COLUMN eu_paused_at TEXT;
