-- The admins' note about a new sign-up (src/platform/waitlist.ts,
-- admin-notes.ts): no longer at their first time on the page, but by the
-- 15-minute cron ten minutes later, so it can say which AI they tapped.
-- notified_at stays that first time (the welcome and the note wait from it);
-- this is when the note went out (claimed first: once per account).
-- Additive only. Everyone noted before it had theirs at notified_at.
ALTER TABLE waitlist_contact ADD COLUMN signup_noted_at TEXT;
UPDATE waitlist_contact SET signup_noted_at = notified_at WHERE notified_at IS NOT NULL;
