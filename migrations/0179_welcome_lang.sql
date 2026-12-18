-- Jan's welcome is in the account's language (src/platform/waitlist.ts
-- janWelcome; plan_mail_code.lang): the one its first try used, so every
-- later try is the same mail (as welcome_link in 0163). Additive only.
ALTER TABLE waitlist_contact ADD COLUMN welcome_lang TEXT;
