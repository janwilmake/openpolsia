-- How well each company's email arrives (src/capabilities/email/mail-record.ts):
-- copied from the company's own database at most every 5 minutes, no
-- addresses. Kept 90 days, also after the company or its domain is removed;
-- deleted with the owner's account. Measuring only: no limit reads it.
-- domain: '' is our shared address; in mail_record_step '*' is the company.
CREATE TABLE IF NOT EXISTS mail_record_day (
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  domain TEXT NOT NULL,
  kind TEXT NOT NULL,               -- app, newsletter, reply
  sent INTEGER NOT NULL DEFAULT 0,
  people INTEGER NOT NULL DEFAULT 0,
  delivered INTEGER NOT NULL DEFAULT 0,
  gmail INTEGER NOT NULL DEFAULT 0, -- of delivered
  bounced INTEGER NOT NULL DEFAULT 0,
  bounced_3m INTEGER NOT NULL DEFAULT 0,
  bounced_30m INTEGER NOT NULL DEFAULT 0,
  complained INTEGER NOT NULL DEFAULT 0,
  unsubscribed INTEGER NOT NULL DEFAULT 0,
  refused INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (company_id, day, domain, kind)
);
CREATE INDEX IF NOT EXISTS mail_record_day_by_day ON mail_record_day (day);

-- The step the company would have: 1 to 7, 0 slowed, -1 paused
CREATE TABLE IF NOT EXISTS mail_record_step (
  company_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  user_id TEXT NOT NULL,
  paid INTEGER,
  step INTEGER NOT NULL,
  day_limit INTEGER NOT NULL,
  waits_for TEXT,
  since TEXT NOT NULL,
  why TEXT NOT NULL,
  slowed_at TEXT,
  people INTEGER NOT NULL DEFAULT 0, -- different people mailed in the last 7 days
  updated_at TEXT NOT NULL,
  PRIMARY KEY (company_id, domain)
);
