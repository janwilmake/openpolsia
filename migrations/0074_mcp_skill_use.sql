-- Which clients load our skills (mcp-skill-use.ts): per connection and day,
-- whether the client declared the skills extension at initialize, and how
-- often it listed or read skills over the protocol or with readSkill.
-- No user data. Pruned after 90 days.
CREATE TABLE IF NOT EXISTS mcp_skill_use (
  grant_id TEXT NOT NULL,
  day TEXT NOT NULL,
  client_name TEXT,
  sessions INTEGER NOT NULL DEFAULT 0,
  declared INTEGER NOT NULL DEFAULT 0,
  lists INTEGER NOT NULL DEFAULT 0,
  reads INTEGER NOT NULL DEFAULT 0,
  tool_reads INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (grant_id, day)
);
CREATE INDEX IF NOT EXISTS mcp_skill_use_day ON mcp_skill_use (day);
