-- Multiplayer v1, step 2: the company's activity (who did what), for its
-- owner and admins (members see their own): src/platform/audit.ts, the
-- members tool's action "activity". Additive only. Until it is applied
-- nothing is recorded and "activity" says so; everything else works as
-- before.
--
-- One row per change: a write through the MCP tools (each tool call that
-- isn't a read, also a refused one), an upload, a secret pasted on its
-- link, a card decided on a confirm link or a colleague's link, an invite
-- accepted, a handover accepted. Kept a year (the daily cron), deleted
-- with the company. Reads stay in mcp_call (30 days).
CREATE TABLE IF NOT EXISTS company_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,                      -- ISO time
  company_id TEXT NOT NULL,
  actor_kind TEXT NOT NULL,              -- mcp (a person's connected agent) | user (signed in, on a page) | colleague (a social colleague's link) | system
  actor_id TEXT,                         -- user id (mcp, user); NULL for a colleague or the system
  actor_label TEXT,                      -- their email then (a colleague: their name), so a row still reads after they leave
  via TEXT,                              -- the connection's client name (Claude, Cursor…), "link" or "page"
  action TEXT NOT NULL,                  -- the tool's name, or an event (card.approve, invite.accept…)
  detail TEXT,                           -- the arguments, short and with secrets masked (mcp.ts argsSummary)
  ok INTEGER NOT NULL DEFAULT 1          -- 0: refused or failed
);
CREATE INDEX IF NOT EXISTS company_audit_company ON company_audit (company_id, id);
CREATE INDEX IF NOT EXISTS company_audit_actor ON company_audit (company_id, actor_id, id);
CREATE INDEX IF NOT EXISTS company_audit_at ON company_audit (at);
