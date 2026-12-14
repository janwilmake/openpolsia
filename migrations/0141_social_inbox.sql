-- The social inbox (social/inbox.ts): per connected account, what reading
-- its comments, mentions and DMs needs. The messages themselves live in the
-- company's Durable Object (social_message), not here.
--   enabled: 1 = read, 0 = not read, NULL = its default: the founder's
--     own accounts are read, a Telegram bot only once the founder turns it
--     on (connectSocial inbox: its webhook would replace any other), a
--     colleague's personal account never (phase 1: no consent of theirs).
--     account_key '*' is the company's own switch (0: nothing is read).
--   cursor, polled_at: the poll cron's place (a network's own id or an ISO
--     time) and when it last read (ms).
--   note: one line for the founder (a missing permission: reconnect).
--   hook_id, hook_secret_hash, hook_meta: a network that pushes (Telegram's
--     webhook): the id in its URL, the SHA-256 (hex) of the secret it
--     sends back (never the secret), and small JSON (the bot's username).
-- A new table only: before it is applied nothing is polled and the
-- webhook takes nothing (logged); the rest works as before.
CREATE TABLE IF NOT EXISTS social_inbox (
  company_id TEXT NOT NULL,
  account_key TEXT NOT NULL,
  network TEXT NOT NULL DEFAULT '',
  enabled INTEGER,
  cursor TEXT,
  polled_at INTEGER,
  note TEXT,
  hook_id TEXT,
  hook_secret_hash TEXT,
  hook_meta TEXT,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (company_id, account_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS social_inbox_hook ON social_inbox (hook_id) WHERE hook_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS social_inbox_polled ON social_inbox (polled_at);
