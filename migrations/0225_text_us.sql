-- "Text us" (src/platform/text-us.ts): which phone number belongs to which
-- account, for our own company's line only. A number is linked when a message
-- from it holds a code that the account's page made (one_time, kind text-us).
-- Additive only. Goes with the account (account.ts).
CREATE TABLE IF NOT EXISTS text_us_number (
  number TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  linked_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS text_us_number_user ON text_us_number (user_id);
