-- Before migration 0223: what it will mark. Read-only: one SELECT, only
-- counts. EU companies that never said yes, companies with the switch "Only
-- use providers with a data processing agreement" on (both with the trash),
-- and who joined through Claude, with the first day. Put the user id of the
-- founder in place of :own_user_id (never in this repo).
WITH c AS (
  SELECT user_id, region, outside_eu_at AS yes, customer_data_at AS dpa FROM "company"
  UNION ALL
  SELECT user_id, json_extract(company, '$.region'), json_extract(company, '$.outside_eu_at'), json_extract(company, '$.customer_data_at') FROM company_trash
)
SELECT CASE WHEN user_id = :own_user_id THEN 'own' ELSE 'other' END AS owner,
  SUM(COALESCE(region, '') = 'eu' AND yes IS NULL) AS eu_no_yes,
  SUM(dpa IS NOT NULL) AS switch_on,
  (SELECT COUNT(DISTINCT user_id || ' ' || company_id) FROM claude_org_person WHERE joined = 1) AS joined_through_claude,
  (SELECT substr(MIN(first_at), 1, 10) FROM claude_org_person WHERE joined = 1) AS first_joined
FROM c GROUP BY 1 ORDER BY 1;
