-- Out of an app's browser (start-flow.ts carryToBrowser): inside X,
-- Instagram, Facebook, LinkedIn, TikTok, Threads or Snapchat Google refuses
-- to sign in, so the sign-in page sends the visitor to /start/open/<code>,
-- an address to open in the phone's own browser. What it brings along: the
-- answer typed before sign-in, the first visit (signup-source.ts) and where
-- sign-in goes after (data, JSON). The code itself is never stored, only
-- its SHA-256 (hex). 30 minutes, once: deleted when used; ended rows go
-- with the next new one. A new table only: before it is applied the sign-in
-- page in an app's browser is the one for everyone, as before.
CREATE TABLE IF NOT EXISTS start_carry (
  code_hash TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS start_carry_expires ON start_carry (expires_at);
