-- The founder's yes for all EU companies of their own at once (Jan, 30 Dec
-- 2026): takes the wait of migration 0223 off, as "Turn on AI and phone" on
-- each company's page does. Once, after 0223 and scripts/eu-block-carry-over.sql,
-- right before the release. Put the user id of the founder in place of
-- :own_user_id on the command line only (never in this repo).
-- A company whose AI and phone they turned off themselves stays off: the
-- carry-over blocked it, and a block isn't lifted here. Running it again
-- changes nothing.
INSERT INTO company_audit (at, company_id, actor_kind, actor_id, via, action, detail)
SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), id, 'user', user_id, 'all own companies at once', 'company.blockOutsideEu', 'allowed'
FROM "company" WHERE user_id = :own_user_id AND region = 'eu' AND outside_eu_waits_at IS NOT NULL AND outside_eu_at IS NULL AND outside_eu_blocked_at IS NULL;

UPDATE "company" SET outside_eu_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), outside_eu_by = user_id, outside_eu_waits_at = NULL
WHERE user_id = :own_user_id AND region = 'eu' AND outside_eu_waits_at IS NOT NULL AND outside_eu_at IS NULL AND outside_eu_blocked_at IS NULL;

UPDATE company_trash SET company = json_set(company, '$.outside_eu_at', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), '$.outside_eu_by', user_id, '$.outside_eu_waits_at', NULL)
WHERE user_id = :own_user_id AND json_extract(company, '$.region') = 'eu' AND json_extract(company, '$.outside_eu_waits_at') IS NOT NULL
  AND json_extract(company, '$.outside_eu_at') IS NULL AND json_extract(company, '$.outside_eu_blocked_at') IS NULL;
