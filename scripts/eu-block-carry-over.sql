-- Optional, and only with the founder's yes: keep blocked the EU companies
-- whose present owner turned the old setting ("Allow services outside the
-- EU?", migration 0197) off on purpose. Run it once, by hand, after migration
-- 0218 and right before the release that turns the setting around.
-- Counted: the last entry of the old setting in the company's activity is
-- "off", by the person who owns the company now. Not: a company that never
-- answered, said yes again, or whose earlier owner turned it off. An entry
-- older than the activity is kept (retention-list.ts) isn't seen.
-- Companies in the trash too: their row is JSON there, and a restore brings
-- the block back.
-- A second run changes nothing, also after an owner lifted the block: a
-- company with any entry of the new switch is left alone, and the last
-- statement writes one ("on") for each company blocked here.
UPDATE "company" SET outside_eu_blocked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), outside_eu_blocked_by = user_id
WHERE region = 'eu' AND outside_eu_at IS NULL AND outside_eu_blocked_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM company_audit n WHERE n.company_id = "company".id AND n.action = 'company.blockOutsideEu')
  AND EXISTS (SELECT 1 FROM company_audit a WHERE a.detail = 'off' AND a.actor_id = "company".user_id
    AND a.id = (SELECT MAX(l.id) FROM company_audit l WHERE l.company_id = "company".id AND l.action = 'company.outsideEu' AND l.ok = 1));

UPDATE company_trash SET company = json_set(company, '$.outside_eu_blocked_at', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), '$.outside_eu_blocked_by', user_id)
WHERE json_extract(company, '$.region') = 'eu' AND json_extract(company, '$.outside_eu_at') IS NULL AND json_extract(company, '$.outside_eu_blocked_at') IS NULL
  AND NOT EXISTS (SELECT 1 FROM company_audit n WHERE n.company_id = company_trash.company_id AND n.action = 'company.blockOutsideEu')
  AND EXISTS (SELECT 1 FROM company_audit a WHERE a.detail = 'off' AND a.actor_id = company_trash.user_id
    AND a.id = (SELECT MAX(l.id) FROM company_audit l WHERE l.company_id = company_trash.company_id AND l.action = 'company.outsideEu' AND l.ok = 1));

INSERT INTO company_audit (at, company_id, actor_kind, via, action, detail)
SELECT b.at, b.id, 'system', 'carried over from the old setting', 'company.blockOutsideEu', 'on'
FROM (
  SELECT id, outside_eu_blocked_at AS at FROM "company" WHERE outside_eu_blocked_at IS NOT NULL
  UNION ALL SELECT company_id, json_extract(company, '$.outside_eu_blocked_at') FROM company_trash WHERE json_extract(company, '$.outside_eu_blocked_at') IS NOT NULL
) b
WHERE NOT EXISTS (SELECT 1 FROM company_audit n WHERE n.company_id = b.id AND n.action = 'company.blockOutsideEu');
