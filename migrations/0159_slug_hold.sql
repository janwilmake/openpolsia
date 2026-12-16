-- A slug a company stopped using is kept for it for a year (slug-hold.ts):
-- after a rename (updateCompany) and when the company is deleted (the
-- trash, or at once). Until held_until no other company gets it, so
-- <slug>@openpolsia.app / @firmkit.cloud mail and <slug>.openpolsia.app,
-- <app>--<slug> hosts can't be taken over; mail to a renamed company's old
-- address bounces with its new one. The company itself takes it back
-- (updateCompany, or a restore from the trash).
CREATE TABLE IF NOT EXISTS slug_hold (
  slug TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  -- 'rename' or 'deleted'
  reason TEXT NOT NULL,
  held_until TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS slug_hold_company ON slug_hold (company_id);

-- Companies in the trash now: their slug, a year from their deletion
-- (unless another company has it already)
INSERT OR IGNORE INTO slug_hold (slug, company_id, reason, held_until, created_at)
SELECT json_extract(t.company, '$.slug'), t.company_id, 'deleted',
       strftime('%Y-%m-%dT%H:%M:%fZ', t.deleted_at, '+365 days'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM company_trash t
WHERE json_extract(t.company, '$.slug') IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "company" c WHERE c.slug = json_extract(t.company, '$.slug'));

-- (Migration 0037's old slugs need no hold: they have "_", which no slug
-- can have now; their mail still bounces with the new address: slug_rename.)
