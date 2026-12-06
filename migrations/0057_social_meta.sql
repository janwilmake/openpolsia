-- Threads, Instagram and Facebook Pages for first-party social posting
-- (src/social-meta.ts; 0055 and 0056 are taken by other branches).
--
-- owner_id: who signed in at Meta, as the app-scoped id Meta's deauthorize
-- and data deletion callbacks name (signed_request user_id): the Facebook
-- user who picked the Page (account_id is the Page), Instagram's app-scoped
-- id (account_id is the professional account's id), the Threads user.
-- Those callbacks delete every account of that id on that network.
ALTER TABLE social_account ADD COLUMN owner_id TEXT;
CREATE INDEX IF NOT EXISTS social_account_owner ON social_account (network, owner_id);

-- A Facebook sign-in that manages several Pages: the founder picks one on
-- our page (/connect/facebook/pick). 10 minutes, single use, bound to the
-- signed-in founder and the connect link; only the SHA-256 of the form's
-- token is stored, and the Pages (ids, names, Page tokens) are sealed with
-- the company id. The daily cron deletes expired rows.
CREATE TABLE IF NOT EXISTS social_page_choice (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  link_hash TEXT NOT NULL,
  company_id TEXT NOT NULL,
  network TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  pages_enc TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS social_page_choice_expires ON social_page_choice (expires_at);
CREATE INDEX IF NOT EXISTS social_page_choice_owner ON social_page_choice (network, owner_id);
