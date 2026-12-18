-- The one reminder to connect (src/platform/connect-reminder.ts): a founder
-- who did the interview (funnel_event interview_ai or interview_connect, or
-- a first_plan) and never connected an AI, a day to a week later. One per
-- account, ever: the row is the claim, kept after sending. ai: the AI its
-- link was for ('claude', 'grok-bot'; NULL: the choice at /add). In their
-- export, gone with their account. Additive only.
CREATE TABLE IF NOT EXISTS connect_reminder (
  user_id TEXT PRIMARY KEY,
  ai TEXT,
  sent_at TEXT NOT NULL
);
