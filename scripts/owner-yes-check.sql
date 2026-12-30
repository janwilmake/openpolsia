-- After migration 0223 and the steps with it: what waits for an owner's yes,
-- and who isn't told yet that they joined through Claude. Read-only: one
-- SELECT, only counts. Before 0223: scripts/eu-block-count.sql and
-- scripts/owner-yes-before.sql. Put the user id of the founder in place of
-- :own_user_id (never in this repo). Right before the release:
--   eu_waits own 0 (after eu-own-companies-on.sql), other: who gets the mail.
--     Lower than eu_no_yes of owner-yes-before.sql by who turned it off
--     themselves: eu-block-carry-over.sql made those eu_blocked
--   eu_missed 0: EU companies made since 0223 by the version before, with no
--     yes and no wait: scripts/owner-yes-missed.sql, right before the deploy
--     and again right after it
--   dpa_waits: companies whose email and sign-in wait; dpa_missed 0, the same
--   forward_missed 0, the same: with that switch on, but forwarding (0220)
--     doesn't wait, to the owner or by rule. All three _missed count a yes
--     given after the release too, and the trash
--   told_before: who joined through Claude before 0223 and gets no mail by
--     itself; told_due: gets it at the next cron, by
--     scripts/auto-connect-tell-earlier.sql; not_told: joined since, gets it
--     from the cron of the new version (still there a day later: not sent);
--     told: got it. Together everyone who joined, also who left again
--   notes_by_claude: notes of the founder research about people who only
--     joined through Claude. Not shown or added to any more; deleting them is
--     Jan's decision
WITH c AS (
  SELECT user_id, region, outside_eu_at AS yes, outside_eu_waits_at AS waits, outside_eu_blocked_at AS blocked, customer_data_at AS dpa, dpa_waits_at AS dpa_waits, forward_waits_at AS fwd, forward_rules_wait_at AS fwd_rules FROM "company"
  UNION ALL
  SELECT user_id, json_extract(company, '$.region'), json_extract(company, '$.outside_eu_at'), json_extract(company, '$.outside_eu_waits_at'), json_extract(company, '$.outside_eu_blocked_at'), json_extract(company, '$.customer_data_at'), json_extract(company, '$.dpa_waits_at'), json_extract(company, '$.forward_waits_at'), json_extract(company, '$.forward_rules_wait_at') FROM company_trash
)
SELECT CASE WHEN user_id = :own_user_id THEN 'own' ELSE 'other' END AS owner,
  SUM(COALESCE(region, '') = 'eu') AS eu,
  SUM(COALESCE(region, '') = 'eu' AND yes IS NOT NULL) AS eu_yes,
  SUM(COALESCE(region, '') = 'eu' AND blocked IS NOT NULL) AS eu_blocked,
  SUM(COALESCE(region, '') = 'eu' AND waits IS NOT NULL AND yes IS NULL AND blocked IS NULL) AS eu_waits,
  SUM(COALESCE(region, '') = 'eu' AND waits IS NULL AND yes IS NULL AND blocked IS NULL) AS eu_missed,
  SUM(dpa IS NOT NULL AND dpa_waits IS NOT NULL) AS dpa_waits,
  SUM(dpa IS NOT NULL AND dpa_waits IS NULL) AS dpa_missed,
  SUM(dpa IS NOT NULL AND (fwd IS NULL OR fwd_rules IS NULL)) AS forward_missed,
  (SELECT COUNT(DISTINCT p.user_id || ' ' || p.company_id) FROM claude_org_person p WHERE p.joined = 1 AND p.told_at = 'before') AS told_before,
  (SELECT COUNT(DISTINCT p.user_id || ' ' || p.company_id) FROM claude_org_person p WHERE p.joined = 1 AND p.told_at = 'due') AS told_due,
  (SELECT COUNT(DISTINCT p.user_id || ' ' || p.company_id) FROM claude_org_person p WHERE p.joined = 1 AND p.told_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM claude_org_person t WHERE t.user_id = p.user_id AND t.company_id = p.company_id AND t.told_at IS NOT NULL)) AS not_told,
  (SELECT COUNT(DISTINCT p.user_id || ' ' || p.company_id) FROM claude_org_person p WHERE p.joined = 1 AND p.told_at NOT IN ('before', 'due')) AS told,
  (SELECT COUNT(*) FROM founder_profile f WHERE EXISTS (SELECT 1 FROM claude_org_person p WHERE p.user_id = f.user_id AND p.joined = 1)
    AND NOT EXISTS (SELECT 1 FROM user_terms ut WHERE ut.user_id = f.user_id AND ut.status = 'accepted')) AS notes_by_claude
FROM c GROUP BY 1 ORDER BY 1;
