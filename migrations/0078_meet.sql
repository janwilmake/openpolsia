-- Calls and meetings in apps (src/capabilities/meet/meet.ts, meet-events.ts;
-- research/meetings.md). One RealtimeKit app holds every company's meetings:
-- these rows say whose each one is, and what the platform did with its
-- webhooks. Times are ISO text unless the column says ms.

-- Every meeting made through env.MEET: its company, app and environment
CREATE TABLE IF NOT EXISTS meet_meeting (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  app TEXT NOT NULL,
  env TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'paid',
  title TEXT NOT NULL DEFAULT '',
  max_participants INTEGER NOT NULL,
  notes INTEGER NOT NULL DEFAULT 0,
  follow_up TEXT,
  transcribe INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS meet_meeting_company ON meet_meeting (company_id, env, created_at);

-- Participants added through env.MEET (captions: their preset has live
-- transcription, metered as meet_caption_minutes)
CREATE TABLE IF NOT EXISTS meet_participant (
  meeting_id TEXT NOT NULL,
  custom_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  captions INTEGER NOT NULL DEFAULT 0,
  preset TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (meeting_id, custom_id)
);
CREATE INDEX IF NOT EXISTS meet_participant_id ON meet_participant (meeting_id, participant_id);
CREATE INDEX IF NOT EXISTS meet_participant_company ON meet_participant (company_id);

-- Who is in a call (from the joined and left webhooks; ms)
CREATE TABLE IF NOT EXISTS meet_presence (
  peer_id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  session_id TEXT,
  custom_id TEXT,
  joined_at INTEGER NOT NULL,
  left_at INTEGER
);
CREATE INDEX IF NOT EXISTS meet_presence_company ON meet_presence (company_id, left_at);
CREATE INDEX IF NOT EXISTS meet_presence_meeting ON meet_presence (meeting_id, left_at);

-- Each time people met in a meeting, and its notes document
CREATE TABLE IF NOT EXISTS meet_session (
  session_id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  notes_doc TEXT,
  follow_up_done INTEGER NOT NULL DEFAULT 0,
  transcript_metered INTEGER NOT NULL DEFAULT 0,
  summary_asked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS meet_session_company ON meet_session (company_id);

-- Recordings (metered once, when uploaded)
CREATE TABLE IF NOT EXISTS meet_recording (
  recording_id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  metered INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS meet_recording_company ON meet_recording (company_id);

-- A company's own presets, per environment (stored at RealtimeKit under
-- its prefix)
CREATE TABLE IF NOT EXISTS meet_preset (
  preset_id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  env TEXT NOT NULL,
  name TEXT NOT NULL,
  captions INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (company_id, env, name)
);

-- Recordings, transcripts and summaries copied into the company's files
-- (status pending, stored, skipped, deleted; audio and video expire)
CREATE TABLE IF NOT EXISTS meet_file (
  key TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  session_id TEXT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  source_url TEXT,
  status TEXT NOT NULL,
  size INTEGER,
  note TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS meet_file_pending ON meet_file (status, next_at);
CREATE INDEX IF NOT EXISTS meet_file_meeting ON meet_file (meeting_id, session_id);
CREATE INDEX IF NOT EXISTS meet_file_expiry ON meet_file (status, expires_at);
CREATE INDEX IF NOT EXISTS meet_file_company ON meet_file (company_id);

-- RealtimeKit's webhook deliveries, once each (id: rtk-uuid); the payload
-- is kept until the app took it (delivered 1) or we gave up (2)
CREATE TABLE IF NOT EXISTS meet_event (
  id TEXT PRIMARY KEY,
  company_id TEXT,
  meeting_id TEXT,
  type TEXT NOT NULL,
  payload TEXT,
  processed INTEGER NOT NULL DEFAULT 0,
  delivered INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT,
  last_error TEXT,
  received_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS meet_event_due ON meet_event (delivered, next_at);
CREATE INDEX IF NOT EXISTS meet_event_company ON meet_event (company_id);
