-- Which way in a new account took (signup-source.ts entry, sign-in.ts
-- entryOf): one short word set by the sign-in that made it, e.g.
-- home-field-link, nav-signin, door-smb, ai-consent:claude, invite,
-- email-link-other-browser. No address, no person: how they arrived, like
-- landing_path. Additive: before it is applied, sign-ups are stored without
-- it; accounts from before it stay NULL.
ALTER TABLE signup_source ADD COLUMN entry TEXT;
