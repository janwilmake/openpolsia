-- The company's identity (src/platform/company-identity.ts): who the company
-- is to registrars, ad networks and on invoices: a person's or legal name,
-- organization, contact and postal address. One record per company, reused
-- by domain purchases (the registrant; domain-sales.ts), later the ads
-- advertiser profile and invoices. Set by the founder (the domains page, or
-- their agent's updateCompany), or saved from a domain purchase when the
-- founder leaves "save for next time" on. Deleted with the company, or by
-- the founder. Additive only.
CREATE TABLE IF NOT EXISTS company_identity (
  company_id TEXT PRIMARY KEY,
  name TEXT,                 -- the person or legal name (a registrant's full name)
  organization TEXT,
  email TEXT,
  phone TEXT,                -- E.164, e.g. +31612345678
  street TEXT,
  city TEXT,
  postal_code TEXT,
  state TEXT,                -- state or province (registrars require one)
  country TEXT,              -- ISO 3166-1 alpha-2, e.g. NL
  updated_by TEXT,           -- page | agent | purchase
  updated_at TEXT NOT NULL
);

-- One-click purchases (domain-sales.ts): when a saved-card payment of a
-- purchase was started (a second purchase of the name is refused meanwhile),
-- and the label of the card a purchase was paid with ("Visa •••• 4242",
-- read once, shown on the next purchase without asking Stripe again)
ALTER TABLE domain_registration ADD COLUMN oneclick_at TEXT;
ALTER TABLE domain_registration ADD COLUMN card_label TEXT;
-- The Checkout page of a purchase (a second click of the same form goes back
-- to it), and when the card a purchase was paid with turned out gone at
-- Stripe (no longer offered for one click)
ALTER TABLE domain_registration ADD COLUMN checkout_url TEXT;
ALTER TABLE domain_registration ADD COLUMN card_gone_at TEXT;
