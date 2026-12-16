-- The waiting list's links, welcome and invites (src/platform/waitlist.ts).
-- Additive only.
-- Someone who gives their first link only after the admins' note went out
-- gets one more note, with all the links they have by then.
ALTER TABLE waitlist_contact ADD COLUMN links_at TEXT;       -- their first link came after the note: one more is due
ALTER TABLE waitlist_contact ADD COLUMN links_noted_at TEXT; -- the admins have had their links: no more notes about them
-- Jan's welcome, sent by the 15-minute cron: a try claims the row, then
-- sends. welcome_at stays the time it went out; a claim without it is a try
-- that failed or was cut off, tried again later, a few times at most.
ALTER TABLE waitlist_contact ADD COLUMN welcome_claim_at TEXT;
ALTER TABLE waitlist_contact ADD COLUMN welcome_tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE waitlist_contact ADD COLUMN welcome_link TEXT;   -- the link its text names ('': none): the same mail at every try
-- Someone with an open invite isn't waiting: looked up by their address.
CREATE INDEX IF NOT EXISTS company_invite_email ON company_invite (email);
