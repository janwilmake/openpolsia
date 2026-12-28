-- The company's saved details (company_identity, 0070) also hold what a
-- registration asks: its legal form, its tax or registration number, the
-- representative's role and the trade name. Used to fill in forms (texting US
-- numbers: src/capabilities/phone/texting-prefill.ts). Same row, so the same
-- rules: only the owner reads, changes and deletes them; a company without
-- details of its own has its owner's; gone with the company or a new owner.
-- Never a copy or number of an identity document, or a person's own tax number.
--
-- registration_for and role_for: the business and the person they were saved
-- with. Code that saves another name without knowing these columns leaves them,
-- and then the four aren't read any more (company-identity.ts businessOf).
--
-- Additive only. The code works before this is applied: it then doesn't keep
-- these four and says so.
ALTER TABLE company_identity ADD COLUMN legal_form TEXT;          -- company | corporation | partnership | coop | nonprofit | person
ALTER TABLE company_identity ADD COLUMN registration_number TEXT; -- EIN, Business Number, VAT or company register number
ALTER TABLE company_identity ADD COLUMN role TEXT;                -- the representative's (name): CEO, Director ...
ALTER TABLE company_identity ADD COLUMN trade_name TEXT;          -- when customers know it by another name
ALTER TABLE company_identity ADD COLUMN registration_for TEXT;    -- "organization or name|country"
ALTER TABLE company_identity ADD COLUMN role_for TEXT;            -- the name
