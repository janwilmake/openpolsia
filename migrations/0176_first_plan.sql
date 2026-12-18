-- The first run's fallback (src/platform/first-run.ts): the 7-day plan and
-- the one-paragraph summary of their business that the founder's own AI
-- wrote in the interview (/start.md), pasted by the founder on /start/plan
-- when they didn't connect the connector. One row per account, the last
-- paste wins. Only theirs and the admins' (/admin/onboarding); read by
-- their AI once it connects (whoami); in their export, gone with their
-- account. Never in a URL. Additive only.
CREATE TABLE IF NOT EXISTS first_plan (
  user_id TEXT PRIMARY KEY,
  summary TEXT NOT NULL,  -- what, for whom, stage (at most 2,000 characters)
  plan TEXT NOT NULL,     -- one step a day for 7 days (at most 8,000 characters)
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
