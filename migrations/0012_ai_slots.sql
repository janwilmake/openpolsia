-- Global limit on concurrent AI task runs: one row per running task (a lease
-- that expires as a safety net). See src/slots.ts.
CREATE TABLE IF NOT EXISTS ai_slot (
  id TEXT PRIMARY KEY,
  company_id TEXT,
  acquired_at TEXT,
  expires_at TEXT
);
CREATE INDEX IF NOT EXISTS ai_slot_expires ON ai_slot (expires_at);

-- The final outcome of every task run (completed or failed), to measure how
-- reliable the setup steps are.
CREATE TABLE IF NOT EXISTS task_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id TEXT,
  title TEXT,
  setup INTEGER,
  status TEXT,                      -- completed | failed
  model TEXT,
  created_at TEXT
);
CREATE INDEX IF NOT EXISTS task_event_created ON task_event (created_at);
