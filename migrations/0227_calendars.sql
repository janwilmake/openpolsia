-- Founders' own calendars (src/capabilities/calendar/). An account belongs to
-- a user, never to a company: Google, Microsoft, or a CalDAV server (Apple,
-- Fastmail, others). calendars: the calendars in it as JSON, each on or off
-- (the person's one switch); write_to: the calendar new appointments go in,
-- on at most one of a person's accounts. secret_enc: the tokens or the app
-- password, sealed (platform/secrets.ts seal, for "user:<id>"). listed_at:
-- when the list of calendars was last read.
CREATE TABLE IF NOT EXISTS calendar_account (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  account TEXT NOT NULL,
  label TEXT NOT NULL,
  home TEXT,
  tz TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  calendars TEXT NOT NULL,
  write_to TEXT,
  last_error TEXT,
  connected_at TEXT NOT NULL,
  listed_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS calendar_account_one ON calendar_account (user_id, provider, account);
-- What a company may do with a person's calendars, all of them as one: 'on'
-- (the details, and adding), 'off' (free or busy only), 'hidden' (nothing).
-- No row: as it starts (src/capabilities/calendar/calendar-share.ts).
CREATE TABLE IF NOT EXISTS calendar_share (
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  level TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (company_id, user_id)
);
CREATE INDEX IF NOT EXISTS calendar_share_user ON calendar_share (user_id);
