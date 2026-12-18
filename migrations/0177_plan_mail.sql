-- The interview's plan by email (src/platform/plan-mail.ts): the founder's
-- AI drafts an email with the plan to plan+<code>@<site> (or plan@<site>),
-- the founder sends it, and it is kept like a pasted plan (first_plan).
--
-- plan_mail_code: one short random code per account, made when the
-- interview's buttons fill in the first message (first-run.ts). Not personal
-- data: it only says which account a mailed plan is for. lang: the language
-- the account last opened the interview in, for the reply. In their export,
-- gone with their account. Additive only.
CREATE TABLE IF NOT EXISTS plan_mail_code (
  user_id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,  -- 8 characters, a-z and 2-9 without look-alikes
  lang TEXT,                  -- en, nl, de, fr, es or pt-br
  created_at TEXT NOT NULL
);

-- Where a first plan came from: 'paste' (/start/plan) or 'email'; NULL: pasted before this column
ALTER TABLE first_plan ADD COLUMN source TEXT;
