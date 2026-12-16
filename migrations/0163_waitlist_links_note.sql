-- The waiting list's links (src/platform/waitlist.ts): someone who gives
-- their first link only after the admins' note went out gets one more note,
-- with all the links they have by then. Additive only.
ALTER TABLE waitlist_contact ADD COLUMN links_at TEXT;       -- their first link came after the note: one more is due
ALTER TABLE waitlist_contact ADD COLUMN links_noted_at TEXT; -- the admins have had their links: no more notes about them
