-- Terms versions and the notice mailer (src/platform/terms-versions.ts,
-- src/platform/notices.ts; research/notice-mailer.md). Additive only.

-- A published version of the terms and the privacy page: its id (a date
-- such as 2027-02-01), when it takes effect, and a SHA-256 of each page's
-- text as rendered (OpenPolsia's brand) when it was published, so a later
-- reader can tell which text a user was shown.
CREATE TABLE IF NOT EXISTS terms_version (
  id TEXT PRIMARY KEY,
  effective_at TEXT NOT NULL,
  terms_hash TEXT NOT NULL,
  privacy_hash TEXT NOT NULL,
  note TEXT,
  url TEXT,                          -- where this version's text is (a path on the site, or a link)
  published_at TEXT NOT NULL,
  published_by TEXT
);

-- Per user and version: accepted (Allow on the consent page under "you
-- agree to the Terms", or OK on the dashboard) or notified (the notice
-- email went out; they accept by using the service after effective_at,
-- terms §16). An accepted row is never turned back into notified.
CREATE TABLE IF NOT EXISTS user_terms (
  user_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  status TEXT NOT NULL,              -- accepted | notified
  how TEXT NOT NULL,                 -- consent | accept | notice
  notice_id TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (user_id, version_id)
);
CREATE INDEX IF NOT EXISTS user_terms_version ON user_terms (version_id, status);

-- A notice to every account (contractual, not marketing): a markdown
-- template with placeholders, the terms version it announces, its state
-- and its own bounce and complaint counts (the stop on a spike).
CREATE TABLE IF NOT EXISTS notice (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  reply_to TEXT,
  terms_version TEXT,
  status TEXT NOT NULL DEFAULT 'draft', -- draft | sending | paused | done
  pause_reason TEXT,
  sent INTEGER NOT NULL DEFAULT 0,
  bounced INTEGER NOT NULL DEFAULT 0,
  complained INTEGER NOT NULL DEFAULT 0,
  -- The counts when sending was last resumed: the stop compares what came after
  base_sent INTEGER NOT NULL DEFAULT 0,
  base_bounced INTEGER NOT NULL DEFAULT 0,
  base_complained INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  created_by TEXT,
  updated_at TEXT NOT NULL
);

-- The send log: one row per notice and user (the primary key is the
-- idempotency: a retry never sends twice), the address and brand used,
-- the variant, Resend's id and what became of it.
CREATE TABLE IF NOT EXISTS notice_send (
  notice_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  email TEXT NOT NULL,
  brand TEXT NOT NULL,
  variant TEXT NOT NULL,
  status TEXT NOT NULL,              -- claimed | sent | failed | skipped | delivered | bounced | complained | suppressed | dropped
  resend_id TEXT,
  error TEXT,
  retry_safe INTEGER NOT NULL DEFAULT 0, -- 1: Resend refused it (4xx), so it surely wasn't sent
  attempts INTEGER NOT NULL DEFAULT 1,   -- claims so far (a failed one is tried at most 3 times)
  at TEXT NOT NULL,                  -- the first claim (Resend's idempotency key lasts 24 hours from here)
  updated_at TEXT NOT NULL,
  event_at TEXT,
  PRIMARY KEY (notice_id, user_id)
);
CREATE INDEX IF NOT EXISTS notice_send_resend ON notice_send (resend_id);
CREATE INDEX IF NOT EXISTS notice_send_status ON notice_send (notice_id, status);
