-- AI on the phone: one row per AI voice session of a call
-- (src/capabilities/phone/phone-ai.ts). No phone number, sound or text is
-- here: those go to the company's phone app only.
-- - id: also the secret in the stream's address; it opens once (open -> live).
-- - hold_micros: the most the session may still cost, counted against the
--   wallet and the daily cap until it ends; cost_micros: what it cost.
-- - beat_at, seconds: what was used so far, every 20 seconds, so a call that
--   breaks off with our server is charged too.
-- - ready_ms, reply_ms, reply_max_ms: how fast it felt (median and slowest reply).
--
-- Apply this before deploying the code that uses it.
CREATE TABLE IF NOT EXISTS phone_ai_session (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL,             -- the owner whose wallet pays
  account_sid TEXT NOT NULL,         -- the call it is for, and no other
  call_sid TEXT NOT NULL,
  app TEXT NOT NULL,
  env TEXT NOT NULL,                 -- live | preview
  state TEXT NOT NULL,               -- open | live | ended | charged
  settings TEXT,                     -- what the app asked for (JSON); emptied once it runs
  hook TEXT NOT NULL,                -- the app's path for the AI's questions and the end
  after TEXT NOT NULL,               -- the app's path for what the call does next
  max_seconds INTEGER NOT NULL,
  hold_micros INTEGER NOT NULL,
  cost_micros INTEGER NOT NULL DEFAULT 0,
  seconds REAL NOT NULL DEFAULT 0,
  tokens TEXT,                       -- the tools' model: [input, cached, output]
  outcome TEXT,
  reason TEXT,
  ready_ms INTEGER,
  replies INTEGER,
  reply_ms INTEGER,
  reply_max_ms INTEGER,
  created_at INTEGER NOT NULL,       -- ms
  beat_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS phone_ai_session_company ON phone_ai_session (company_id, created_at);
CREATE INDEX IF NOT EXISTS phone_ai_session_state ON phone_ai_session (state, beat_at);
