-- The emails after sign-up (src/platform/mail-steps.ts): "We email you your
-- next step, sometimes with a short story about Firmkit. At most one a week.
-- [ ] No thanks", next to the terms line in the sign-in window and on
-- /sign-in. Stored when an account is made there (Google, Microsoft or an
-- emailed link), never for one that signs in again; changed on /account.
-- No row: never asked, so no such emails. In their export, gone with their
-- account. Additive only.
CREATE TABLE IF NOT EXISTS mail_steps (
  user_id TEXT PRIMARY KEY,
  choice TEXT NOT NULL CHECK (choice IN ('yes', 'no')), -- 'no': they ticked No thanks
  at TEXT NOT NULL,       -- when they chose (ISO)
  text TEXT NOT NULL,     -- the line and the box exactly as they saw them
  lang TEXT NOT NULL,     -- the language they saw them in
  via TEXT NOT NULL CHECK (via IN ('sign-up', 'account')), -- where: at sign-up, or a change on /account
  asked_at TEXT NOT NULL  -- when they were first asked (stays when they change it)
);
