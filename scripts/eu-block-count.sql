-- EU companies per state of the old setting (migration 0197: "Allow services
-- outside the EU?") before the release that turns it around, split into the
-- founder's own and other owners'. Read-only: one SELECT, only counts.
-- Put the user id of the founder in place of :own_user_id (never in this repo).
--   allowed        said yes: nothing changes for them
--   turned_off     said yes, then turned it off on purpose: off_ever, and off now
--   never_answered nothing ever stored: AI and phone start to work
-- has_phone_stopped: how many of them have a phone that waits only for this,
-- and starts again by itself after the release.
SELECT
  CASE WHEN c.user_id = :own_user_id THEN 'own' ELSE 'other' END AS owner,
  CASE
    WHEN c.outside_eu_at IS NOT NULL THEN 'allowed'
    WHEN EXISTS (SELECT 1 FROM company_audit a WHERE a.company_id = c.id AND a.action = 'company.outsideEu' AND a.detail = 'off') THEN 'turned_off'
    ELSE 'never_answered'
  END AS state,
  COUNT(*) AS companies,
  SUM(EXISTS (SELECT 1 FROM phone_account p WHERE p.company_id = c.id AND p.status = 'suspended' AND p.suspend_reason = 'eu')) AS has_phone_stopped
FROM "company" c
WHERE c.region = 'eu'
GROUP BY 1, 2
ORDER BY 1, 2;
