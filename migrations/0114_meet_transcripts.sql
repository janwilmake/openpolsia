-- Transcripts of recordings only (src/capabilities/meet/meet-transcribe.ts).
-- RealtimeKit's own transcription covers the whole call, also what was said
-- before anyone pressed Record, so it is never on any more: the platform
-- writes out the recording itself.

-- The app's transcribe_on_end, summarize_on_end and ai_config are kept here,
-- not at RealtimeKit; rtk_off: RealtimeKit's own are known to be off
ALTER TABLE meet_meeting ADD COLUMN summarize INTEGER NOT NULL DEFAULT 0;
ALTER TABLE meet_meeting ADD COLUMN ai_config TEXT;
ALTER TABLE meet_meeting ADD COLUMN rtk_off INTEGER NOT NULL DEFAULT 0;
UPDATE meet_meeting SET summarize = transcribe;

-- transcribe, summarize: on at some moment while it recorded; times in ms;
-- off_at: transcription switched off while it recorded (what was said after
-- it isn't written out); seconds: recorded, without the pauses
ALTER TABLE meet_recording ADD COLUMN session_id TEXT;
ALTER TABLE meet_recording ADD COLUMN status TEXT NOT NULL DEFAULT '';
ALTER TABLE meet_recording ADD COLUMN transcribe INTEGER NOT NULL DEFAULT 0;
ALTER TABLE meet_recording ADD COLUMN summarize INTEGER NOT NULL DEFAULT 0;
ALTER TABLE meet_recording ADD COLUMN started_at INTEGER;
ALTER TABLE meet_recording ADD COLUMN stopped_at INTEGER;
ALTER TABLE meet_recording ADD COLUMN off_at INTEGER;
ALTER TABLE meet_recording ADD COLUMN seconds INTEGER;

-- Whole-call transcripts and summaries still on their way: not taken
UPDATE meet_file SET status = 'skipped', source_url = NULL, next_at = NULL, note = 'It covered the whole call, not only the recording.' WHERE status = 'pending' AND kind IN ('transcript', 'summary');
UPDATE meet_event SET delivered = 2, payload = NULL, next_at = NULL WHERE delivered = 0 AND type IN ('meeting.transcript', 'meeting.summary');
