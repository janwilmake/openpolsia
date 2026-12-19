-- X DMs (src/capabilities/social/inbox-x-dm.ts): the X chats with messages
-- still to read, one row each, gone once read. No message text and no key.
CREATE TABLE IF NOT EXISTS social_x_chat (
  company_id TEXT NOT NULL,
  account_key TEXT NOT NULL,
  -- X's id of the 1:1 chat: both user ids, A-B
  chat TEXT NOT NULL,
  -- the other person, as X's chat list names them
  name TEXT,
  handle TEXT,
  -- X's id of the chat's newest event, and of the last one read before this
  newest TEXT NOT NULL,
  read_to TEXT NOT NULL,
  -- a chat read in part: X's token for the next page back, and the newest event of what was read
  page TEXT,
  top TEXT,
  -- when it was first seen waiting; whose turn it is (the lowest first); tries in a row X didn't give it
  since INTEGER NOT NULL,
  turn_at INTEGER NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (company_id, account_key, chat)
);
