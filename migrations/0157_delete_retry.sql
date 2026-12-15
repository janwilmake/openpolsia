-- Deletes of a deleted company's or app's data that failed and must still
-- happen (src/platform/delete-retry.ts): an app's database object whose wipe
-- failed SWEEP_TRIES times in the company's object (apps.ts), a Git repo
-- Artifacts didn't delete when the company was deleted (repos.ts
-- deleteAllRepos). The 15-minute cron tries each again, waiting longer
-- each time (at most a day), until it is gone; the admins hear of one that
-- failed 5 times. The /dpa promise "within 37 days" rests on this.
-- Additive only: before it is applied a failure is only logged, as before.
CREATE TABLE IF NOT EXISTS delete_retry (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id TEXT NOT NULL,
  kind TEXT NOT NULL,               -- app-object | repo
  ref TEXT NOT NULL,                -- app-object: JSON {key, env, cls, name, incarnation}; repo: the artifact's name
  tries INTEGER NOT NULL DEFAULT 0,
  next_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  alerted_at TEXT,
  UNIQUE (kind, ref)
);
CREATE INDEX IF NOT EXISTS delete_retry_next ON delete_retry (next_at);
