-- The welcome email after a founder's first connection with no call yet
-- (connect-welcome.ts): one per founder, ever.
CREATE TABLE IF NOT EXISTS connect_welcome (
  user_id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  sent_at TEXT NOT NULL
);
