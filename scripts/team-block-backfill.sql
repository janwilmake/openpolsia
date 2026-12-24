-- Right after the deploy of Claude's auto-connect, before EMA_FROM is set, once
-- (research/claude-auto-connect.md, Runbook): whoever left a team between
-- migration 0162 and the deploy is kept out too. Not later: it would keep out
-- again who an admin let back in and who hasn't come back yet.
--   npx wrangler d1 execute openpolsia-db-eu --remote --file=scripts/team-block-backfill.sql
-- Everyone who was in a company's team before, as far as the rows say, and
-- isn't now: an invite they accepted, a company they handed over, and what
-- their own AI did there (the activity, kept a year; its calls, 30 days: both
-- only for someone in the team). Nothing else they clicked proves that. Only
-- people who still have an account (without one there is nothing to come back
-- to but a new member); no placeholder addresses. Safe to run again.
INSERT OR IGNORE INTO team_block (company_id, person, at)
  SELECT p.company_id,
         lower(CASE WHEN instr(u.email, '+') > 1 THEN substr(u.email, 1, instr(u.email, '+') - 1) || substr(u.email, instr(u.email, '@')) ELSE u.email END),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM (
      SELECT company_id, accepted_by AS user_id FROM company_invite WHERE accepted_at IS NOT NULL AND accepted_by IS NOT NULL
      UNION SELECT company_id, invited_by FROM company_invite WHERE role = 'owner' AND accepted_at IS NOT NULL
      UNION SELECT company_id, CASE WHEN json_valid(detail) THEN json_extract(detail, '$.from') END FROM company_audit WHERE action = 'transfer.accept' AND ok = 1
      UNION SELECT company_id, actor_id FROM company_audit WHERE actor_id IS NOT NULL AND (actor_kind = 'mcp' OR action IN ('invite.accept', 'transfer.accept')) AND ok = 1
      UNION SELECT m.company_id, g.user_id FROM mcp_call m JOIN mcp_grant g ON g.id = m.grant_id WHERE m.company_id != ''
    ) p JOIN "company" c ON c.id = p.company_id JOIN "user" u ON u.id = p.user_id
   WHERE c.user_id != p.user_id AND u.email LIKE '%_@_%' AND u.email NOT LIKE '%.invalid'
     AND NOT EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = p.company_id AND m.user_id = p.user_id);
