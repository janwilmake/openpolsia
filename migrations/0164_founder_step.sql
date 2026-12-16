-- Where each founder stands (src/platform/founder-step.ts): the one step
-- they are on, since when, and the first time each milestone happened. Made
-- again every hour from what other tables hold; kept here because those
-- forget (mcp_call 30 days, stripe_api_log 14, social_connect_link a day).
-- Dates and our own keys only, nothing a founder wrote. Goes with the
-- account; in its export. Additive only.
CREATE TABLE IF NOT EXISTS founder_step (
  user_id TEXT PRIMARY KEY,
  step TEXT,                          -- founder-step.ts STEPS; NULL: nothing to do next (done, or only in someone else's company)
  since TEXT,                         -- ISO: when the step before it was done
  reason TEXT,                        -- why they may be stuck, our own words; NULL: not known
  stuck INTEGER NOT NULL DEFAULT 0,   -- 1: on this step longer than it should take, and nothing done in 3 days
  milestones TEXT NOT NULL DEFAULT '{}', -- JSON: milestone -> ISO, the first time
  later_step TEXT,                    -- the step they said "later" to on the dashboard ...
  later_until TEXT,                   -- ... and until when it stays hidden, ISO
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS founder_step_stuck ON founder_step (stuck, since);

-- The last time a connection's AI reached us at all (a chat opened with the
-- connector on), at most once an hour; last_used_at misses clients without
-- sessions until their first tool call.
ALTER TABLE mcp_grant ADD COLUMN seen_at TEXT;
-- What we know of it: the last time their AI renewed its access (an hour
-- long), so it was used after connecting.
UPDATE mcp_grant SET seen_at = (SELECT strftime('%Y-%m-%dT%H:%M:%fZ', MAX(t.created_at) / 1000.0, 'unixepoch') FROM mcp_token t WHERE t.grant_id = mcp_grant.id)
 WHERE revoked_at IS NULL AND EXISTS (SELECT 1 FROM mcp_token t WHERE t.grant_id = mcp_grant.id);
