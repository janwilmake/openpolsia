-- EU companies per state of the old setting (migration 0197: "Allow services
-- outside the EU?") before the release that turns it around, split into the
-- founder's own and other owners', and those in the trash apart. Read-only:
-- one SELECT, only counts.
-- Put the user id of the founder in place of :own_user_id (never in this repo).
--   allowed           said yes: nothing changes for them
--   turned_off        the present owner turned it off on purpose, and it is
--                     off now: whom scripts/eu-block-carry-over.sql blocks
--   turned_off_before an earlier owner did
--   never_answered    nothing stored: AI starts to work
-- phone_paused: how many have a phone the old rule paused. It stays paused
-- until someone turns phone on: no calls, charge or countdown by the release.
-- phone_overdue: of those, with a number whose month is up and unpaid.
-- phone_unpaid: a phone paused for the wallet or the card (its countdown to
-- the numbers' release runs already, with or without this release).
WITH c AS (
  SELECT id, user_id, outside_eu_at AS allowed, 'live' AS place FROM "company" WHERE region = 'eu'
  UNION ALL
  SELECT company_id, user_id, json_extract(company, '$.outside_eu_at'), 'trash' FROM company_trash WHERE json_extract(company, '$.region') = 'eu'
), s AS (
  SELECT c.*, (SELECT a.detail FROM company_audit a WHERE a.company_id = c.id AND a.action = 'company.outsideEu' AND a.ok = 1 ORDER BY a.id DESC LIMIT 1) AS last,
    (SELECT a.actor_id FROM company_audit a WHERE a.company_id = c.id AND a.action = 'company.outsideEu' AND a.ok = 1 ORDER BY a.id DESC LIMIT 1) AS last_by,
    (SELECT p.suspend_reason FROM phone_account p WHERE p.company_id = c.id AND p.status = 'suspended') AS phone
  FROM c
)
SELECT
  CASE WHEN user_id = :own_user_id THEN 'own' ELSE 'other' END AS owner,
  place,
  CASE
    WHEN allowed IS NOT NULL THEN 'allowed'
    WHEN last = 'off' AND last_by = user_id THEN 'turned_off'
    WHEN last = 'off' THEN 'turned_off_before'
    ELSE 'never_answered'
  END AS state,
  COUNT(*) AS companies,
  SUM(COALESCE(phone = 'eu', 0)) AS phone_paused,
  SUM(COALESCE(phone = 'eu', 0) AND EXISTS (SELECT 1 FROM phone_number n WHERE n.company_id = s.id AND n.released_at IS NULL AND n.paid_until <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))) AS phone_overdue,
  SUM(COALESCE(phone IN ('wallet', 'plan'), 0)) AS phone_unpaid
FROM s
GROUP BY 1, 2, 3
ORDER BY 1, 2, 3;
