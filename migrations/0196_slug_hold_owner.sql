-- Who owned a deleted company, on its held slugs (slug-hold.ts): that owner
-- may give such a slug to another company of theirs (updateCompany), e.g.
-- after moving everything into a new company and deleting the old one.
-- Set when the company is deleted (holdCurrentSlug 'deleted'); NULL on the
-- holds of a company that still exists. Read with the trash's user_id first.
ALTER TABLE slug_hold ADD COLUMN owner_id TEXT;

-- Companies in the trash now: their owner
UPDATE slug_hold SET owner_id = (SELECT t.user_id FROM company_trash t WHERE t.company_id = slug_hold.company_id)
WHERE owner_id IS NULL AND EXISTS (SELECT 1 FROM company_trash t WHERE t.company_id = slug_hold.company_id)
  AND NOT EXISTS (SELECT 1 FROM "company" c WHERE c.id = slug_hold.company_id);

-- (Holds of companies wiped before this have no owner: nobody takes them over.)
