-- After migration 0223 and the steps with it: what waits for an owner's yes,
-- and who isn't told yet that they joined through Claude. Read-only: one
-- SELECT, only counts. Before 0223: scripts/eu-block-count.sql and
-- scripts/owner-yes-before.sql. Put the user id of the founder in place of
-- :own_user_id (never in this repo). Right before the release:
--   eu_waits own 0 (after eu-own-companies-on.sql), other: who gets the mail
--   eu_missed 0: EU companies made since 0223 by the version before, with no
--     yes and no wait: scripts/owner-yes-missed.sql, right after the release
--   dpa_waits: companies whose email and sign-in wait; dpa_missed 0, the same
--   told_before: who joined through Claude before 0223 and gets no mail by
--     itself; not_told: gets it from the cron of the new version
WITH c AS (
  SELECT user_id, region, outside_eu_at AS yes, outside_eu_waits_at AS waits, outside_eu_blocked_at AS blocked, customer_data_at AS dpa, dpa_waits_at AS dpa_waits FROM "company"
  UNION ALL
  SELECT user_id, json_extract(company, '$.region'), json_extract(company, '$.outside_eu_at'), json_extract(company, '$.outside_eu_waits_at'), json_extract(company, '$.outside_eu_blocked_at'), json_extract(company, '$.customer_data_at'), json_extract(company, '$.dpa_waits_at') FROM company_trash
)
SELECT CASE WHEN user_id = :own_user_id THEN 'own' ELSE 'other' END AS owner,
  SUM(COALESCE(region, '') = 'eu') AS eu,
  SUM(COALESCE(region, '') = 'eu' AND yes IS NOT NULL) AS eu_yes,
  SUM(COALESCE(region, '') = 'eu' AND blocked IS NOT NULL) AS eu_blocked,
  SUM(COALESCE(region, '') = 'eu' AND waits IS NOT NULL AND yes IS NULL AND blocked IS NULL) AS eu_waits,
  SUM(COALESCE(region, '') = 'eu' AND waits IS NULL AND yes IS NULL AND blocked IS NULL) AS eu_missed,
  SUM(dpa IS NOT NULL AND dpa_waits IS NOT NULL) AS dpa_waits,
  SUM(dpa IS NOT NULL AND dpa_waits IS NULL) AS dpa_missed,
  (SELECT COUNT(DISTINCT p.user_id || ' ' || p.company_id) FROM claude_org_person p WHERE p.joined = 1 AND p.told_at = 'before') AS told_before,
  (SELECT COUNT(DISTINCT p.user_id || ' ' || p.company_id) FROM claude_org_person p WHERE p.joined = 1 AND p.told_at IS NULL) AS not_told
FROM c GROUP BY 1 ORDER BY 1;
