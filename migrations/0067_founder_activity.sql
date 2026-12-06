-- Weekly active founders (src/platform/retention.ts): one row per founder and
-- UTC day with MCP calls, rolled up from mcp_call (kept 30 days) by the daily
-- cron, so the history outlives the call log. No PII: ids, counts, tool names.
-- Eval users and agent-trial placeholder users are never written; the owner
-- (ADMIN_EMAILS) is left out when read. 0065 is taken by #216, 0066 by #218.
--   doing_calls  calls that changed something (retention.ts DOING_TOOLS), ok only
--   read_calls   every other call (reads, failed calls)
--   tools        the doing tools used, comma-separated, short
--   companies    the company ids worked on, comma-separated, short
CREATE TABLE IF NOT EXISTS founder_activity_day (
  day TEXT NOT NULL,
  user_id TEXT NOT NULL,
  doing_calls INTEGER NOT NULL DEFAULT 0,
  read_calls INTEGER NOT NULL DEFAULT 0,
  tools TEXT NOT NULL DEFAULT '',
  companies TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (day, user_id)
);
CREATE INDEX IF NOT EXISTS founder_activity_user ON founder_activity_day (user_id, day);
