-- Agent-first trial (src/mcp/mcp-trial.ts, Firmkit company files: research/agent-first-trial.md):
-- an agent starts a trial company without a human sign-in (POST /trial);
-- the founder keeps it with the claim link, or it is deleted after 7 days.
-- One row per trial, kept after the trial ends for the numbers (started,
-- claimed, expired per ref and client). user_id is the trial's placeholder
-- user (trial-<id>@trial.invalid), grant_id its MCP grant. No IP address is
-- stored. Only adds a table: nothing is dropped.
CREATE TABLE IF NOT EXISTS agent_trial (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  ref TEXT,
  client TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  claimed_at TEXT,
  claimed_by TEXT,
  ended_at TEXT,
  end_reason TEXT
);
CREATE INDEX IF NOT EXISTS agent_trial_company ON agent_trial (company_id);
CREATE INDEX IF NOT EXISTS agent_trial_grant ON agent_trial (grant_id);
CREATE INDEX IF NOT EXISTS agent_trial_open ON agent_trial (expires_at, claimed_at, ended_at);
CREATE INDEX IF NOT EXISTS agent_trial_created ON agent_trial (created_at);
