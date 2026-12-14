-- Who the founder is (src/platform/founder-intro.ts): when the hint goes to
-- their AI (asked_at) is no longer the ask. The ask counts (asks + 1) when
-- the chat that got the hint opens the question (whoami founder: true),
-- once per hint: opened_at.
-- A connection's last call that said it is a scheduled run (dailyIdeas for
-- the routine, or source "routine"): no hint on that connection for an hour.
-- Additive only. Before it is applied nobody gets the hint or the question.
ALTER TABLE founder_intro ADD COLUMN opened_at TEXT;
ALTER TABLE mcp_grant ADD COLUMN run_at TEXT;
