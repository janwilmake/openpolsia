-- The draft website of the start flow (src/platform/start-draft.ts): a
-- founder who typed one line on /start and signed in, without a company,
-- gets their company with a one-page preview of its website. One row per
-- user, ever. The visitor's line isn't here (company.source_input has it).
-- state: making (the model writes) | building (the company is being made) |
--   ready | failed | refused (an idea we make no draft for) | dropped (their
--   own agent made the company first) | deleted (never used, cleaned up)
-- tries: model calls for this user, at most three. cost_usd: theirs.
-- week: what to ask their AI after the website, JSON (start-first-week.ts).
-- seen_at: the founder last looked at it in the start flow.
-- used_at: the first change their agent (or they) made in the company; a
--   company with a ready draft and no used_at isn't an active company.
-- live_at: its website first went live. trashed_at: nobody came back for 30
--   days; deleted 7 days later unless they do.
CREATE TABLE IF NOT EXISTS start_draft (
  user_id TEXT PRIMARY KEY,
  company_id TEXT,
  state TEXT NOT NULL,
  method TEXT NOT NULL,
  week TEXT,
  lang TEXT NOT NULL DEFAULT 'en',
  tries INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ready_at TEXT,
  seen_at TEXT,
  used_at TEXT,
  live_at TEXT,
  trashed_at TEXT
);
CREATE INDEX IF NOT EXISTS start_draft_company ON start_draft (company_id);
