-- The weekly review (src/weekly-review.ts): whether a company's weekly
-- review routine works, and the reminders to set it up.
--
-- weekly_review, one row per company:
--   last_update_at: the last weekly update emailed to the founder
--     (sendWeeklyUpdate, the routine's last step; also an older routine's
--     sendMail to the founder with the subject "Weekly update: ...").
--     Within 8 days: the weekly review counts as set up.
--   updates: how many weekly updates went out in all.
--   nudges, last_nudge_at: reminders sent since the last weekly update (at
--     most 4, one a week; a weekly update sets nudges back to 0).
--   connect_nudges: reminders to connect an AI first, to a founder without
--     any MCP connection (at most 4, on their newest company).
--   total_nudges: reminders of both kinds in all, never set back (at most 8).
-- weekly_review_stop: founders who clicked the reminder's stop link (or
-- their mail client's unsubscribe): never another reminder, for any of
-- their companies. Weekly updates still go out: the founder stops those by
-- pausing their scheduled task.
--
-- Apply this before deploying the code that uses it.
CREATE TABLE IF NOT EXISTS weekly_review (
  company_id TEXT PRIMARY KEY,
  last_update_at TEXT,
  updates INTEGER NOT NULL DEFAULT 0,
  nudges INTEGER NOT NULL DEFAULT 0,
  last_nudge_at TEXT,
  total_nudges INTEGER NOT NULL DEFAULT 0,
  connect_nudges INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS weekly_review_stop (
  user_id TEXT PRIMARY KEY,
  at TEXT NOT NULL
);
