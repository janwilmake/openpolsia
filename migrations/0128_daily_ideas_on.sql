-- Daily ideas: getting them turned on (src/platform/ideas/state.ts). Apply
-- this, after 0126, before deploying the code that uses it.

-- When an answer told the founder's AI to offer them: the first time (the
-- funnel) and the last (at most once a week)
ALTER TABLE ideas_state ADD COLUMN first_offered_at TEXT;
ALTER TABLE ideas_state ADD COLUMN offered_at TEXT;

-- One email to see what it is like, written by the founder's AI at the end
-- of a chat and sent the next morning: one per founder, ever
CREATE TABLE IF NOT EXISTS ideas_taste (
  user_id TEXT PRIMARY KEY,
  send_at TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  email TEXT,                       -- JSON {subject, lang, ideas} as the AI wrote it; NULL once it went out or was dropped
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ideas_taste_waits ON ideas_taste (send_at) WHERE email IS NOT NULL;
