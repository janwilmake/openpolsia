-- How each sign-in session started (auth.ts): 'google', 'microsoft' or
-- 'email-link'; NULL for sessions from before this column. The admin pages
-- take only Google sessions (and these older ones): admin.ts googleAdmin.
ALTER TABLE "session" ADD COLUMN sign_in TEXT;
