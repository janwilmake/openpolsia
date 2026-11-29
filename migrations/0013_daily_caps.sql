-- Platform-wide daily caps across all companies (sign-up confirmations, AI
-- runs for customer emails). One row per day and kind. See src/caps.ts.
CREATE TABLE IF NOT EXISTS daily_cap (
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, kind)
);
