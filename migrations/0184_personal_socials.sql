-- Personal social accounts: connected once by a user, usable in every
-- company they own or are a member of (src/capabilities/social/personal.ts).
--
-- A personal account is a social_account row whose company_id is
-- 'user:<user id>' and owner_kind 'user': one row, so one copy of its
-- tokens, sealed with that scope instead of a company's id. No row is moved
-- or changed here: what is connected now stays its company's, and a LinkedIn
-- profile becomes its person's when they connect it again.
--
-- DEPLOY ORDER: apply this, then deploy. The old code keeps working in
-- between: it names none of these columns, and no personal row exists until
-- the new code runs.

-- Until when (ms) somebody is renewing this account's token: X's refresh
-- tokens work once, and one account is now used from several companies
ALTER TABLE social_account ADD COLUMN renewing_until INTEGER;

-- Whose the account on this link is: 1 the person's own, 0 the company's (said
-- when it was made), 3 and 2 the same answered on its page, NULL not said yet
ALTER TABLE social_connect_link ADD COLUMN personal INTEGER;

-- A link for no company: where its sign-in ends: 'start' the step after an
-- invite (/start/socials), NULL the dashboard
ALTER TABLE social_connect_link ADD COLUMN back TEXT;
-- ... and on which site of ours, when the sign-in is on another (TikTok's is
-- on one only); NULL: the same
ALTER TABLE social_connect_link ADD COLUMN back_site TEXT;

-- What went out from a personal account, for its owner's dashboard: the
-- company, the post and its first words, whose AI asked and who approved (user ids: a deleted
-- user's name is nowhere here). Gone with the account.
CREATE TABLE IF NOT EXISTS social_personal_post (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  network TEXT NOT NULL,
  account_key TEXT NOT NULL,
  company_id TEXT NOT NULL,
  card_id TEXT,
  url TEXT NOT NULL,
  words TEXT,
  asked_by TEXT,
  approved_by TEXT,
  posted_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS social_personal_post_user ON social_personal_post (user_id, posted_at);
CREATE INDEX IF NOT EXISTS social_personal_post_card ON social_personal_post (company_id, card_id);
