-- Daily ideas (src/platform/ideas/): a scheduled run of the founder's own AI
-- calls dailyIdeas, picks one to five next steps and emails them to the
-- founder with sendIdeas; a link in the email opens their AI, where startIdea
-- gives the whole idea. Everything here is one founder's (user_id) and goes
-- with their account; what is about a company goes with the company, also
-- when it is handed over. Rows live 180 days (pruneIdeas), except
-- ideas_state. Apply this before deploying the code that uses it.

-- The days a run ended in sendIdeas, with an email or a skip: how we know
-- the routine is on. asked: 1 when the founder asked for it in a chat, 0
-- for a scheduled run
CREATE TABLE IF NOT EXISTS ideas_run (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,                -- YYYY-MM-DD (UTC)
  asked INTEGER NOT NULL DEFAULT 0,
  at TEXT NOT NULL,                 -- the day's last run, ISO
  grant_id TEXT NOT NULL,
  PRIMARY KEY (user_id, day, asked)
);
CREATE INDEX IF NOT EXISTS ideas_run_day ON ideas_run (day);

-- The emails, at most one per founder in 20 hours
CREATE TABLE IF NOT EXISTS ideas_email (
  id TEXT PRIMARY KEY,              -- also the mail provider's idempotency key
  user_id TEXT NOT NULL,
  at TEXT NOT NULL,
  subject TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  mail TEXT                         -- JSON, exactly as sent, until the mail provider confirmed it or we gave up; then NULL
);
CREATE INDEX IF NOT EXISTS ideas_email_user ON ideas_email (user_id, at);
CREATE INDEX IF NOT EXISTS ideas_email_at ON ideas_email (at);
CREATE INDEX IF NOT EXISTS ideas_email_waits ON ideas_email (at) WHERE mail IS NOT NULL;

-- The ideas in them
CREATE TABLE IF NOT EXISTS idea (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  email_id TEXT NOT NULL,
  code TEXT NOT NULL,               -- in the message the button fills in ("K7F2"), only good for user_id
  token_hash TEXT NOT NULL UNIQUE,  -- SHA-256 of the link's token (/i/<token>)
  app TEXT,                         -- the AI the run was in (mcp-clients.ts AppRef), NULL: unknown
  lang TEXT NOT NULL,
  kind TEXT NOT NULL,               -- fix | build | customers | sell | learn
  title TEXT NOT NULL,
  pitch TEXT NOT NULL,
  prompt TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  clicked_at TEXT,                  -- the first click
  clicks INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,                  -- the first startIdea
  started_grant TEXT,
  result TEXT,                      -- JSON list of facts: what was done on the company in the 24 hours after; NULL until then
  went_live INTEGER NOT NULL DEFAULT 0, -- 1: something went live in those 24 hours
  UNIQUE (user_id, code)
);
CREATE INDEX IF NOT EXISTS idea_user ON idea (user_id, sent_at);
CREATE INDEX IF NOT EXISTS idea_sent ON idea (sent_at);
CREATE INDEX IF NOT EXISTS idea_company ON idea (company_id);
CREATE INDEX IF NOT EXISTS idea_open ON idea (started_at) WHERE started_at IS NOT NULL AND result IS NULL;

-- What was done in a company up to a run, as short facts of ours ("put site
-- live", "read 4 emails"): the call log (mcp_call) has 30 days. Never an
-- argument or a text of the founder's
CREATE TABLE IF NOT EXISTS ideas_fact (
  company_id TEXT NOT NULL,
  day TEXT NOT NULL,
  user_id TEXT NOT NULL,
  facts TEXT NOT NULL,              -- JSON list
  PRIMARY KEY (company_id, day)
);
CREATE INDEX IF NOT EXISTS ideas_fact_user ON ideas_fact (user_id, day);
CREATE INDEX IF NOT EXISTS ideas_fact_day ON ideas_fact (day);

-- What the founder answered to an ideas email, quotes cut
CREATE TABLE IF NOT EXISTS ideas_reply (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  at TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ideas_reply_user ON ideas_reply (user_id, at);
CREATE INDEX IF NOT EXISTS ideas_reply_at ON ideas_reply (at);

-- One row per founder: kept until the account is deleted
CREATE TABLE IF NOT EXISTS ideas_state (
  user_id TEXT PRIMARY KEY,
  stopped_at TEXT,                  -- they stopped the emails
  skip_until TEXT,                  -- no email before this, ISO
  skip_at TEXT,                     -- when the run chose that
  skip_reason TEXT,
  learned TEXT,                     -- which ideas work, in the run's own words
  lang TEXT                         -- the last email's language
);

-- A founder's own companies: every list of them read the whole table
CREATE INDEX IF NOT EXISTS company_user ON "company" (user_id);
