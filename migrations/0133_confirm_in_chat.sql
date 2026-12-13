-- "Confirm in the chat" (src/mcp/confirm-in-chat.ts): the founder's own
-- switch, off by default, and the codes it lets their AI ask for. Additive
-- only.

-- One row per time it was on: who, when, and the text they agreed to. On
-- now: off_at is empty (at most one such row a user).
CREATE TABLE IF NOT EXISTS confirm_in_chat (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  agreed TEXT NOT NULL,             -- the line they read beside the switch
  on_at TEXT NOT NULL,
  off_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS confirm_in_chat_on ON confirm_in_chat (user_id) WHERE off_at IS NULL;

-- One code per question to the founder: one use, 15 minutes, for this
-- user, connection, company and action. Never a secret's value.
CREATE TABLE IF NOT EXISTS confirm_chat_code (
  code_hash TEXT PRIMARY KEY,       -- SHA-256, with the connection's id
  grant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  company_id TEXT,                  -- NULL: the founder's own account (wallet)
  action TEXT NOT NULL,             -- JSON: the kind, and the link's hash or the exact values
  shown TEXT NOT NULL,              -- what the founder is told, word for word
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,      -- ms
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS confirm_chat_code_expires ON confirm_chat_code (expires_at);
CREATE INDEX IF NOT EXISTS confirm_chat_code_user ON confirm_chat_code (user_id);
