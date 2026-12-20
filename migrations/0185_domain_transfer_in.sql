-- Domains moved in from another registrar (domain-openprovider.ts; .nl at
-- Openprovider). One row per request of a founder; once the domain is in our
-- account it becomes a domain_registration row like an imported one. The
-- transfer code is never stored. Kept as the record of what was agreed.
-- Additive only.
CREATE TABLE IF NOT EXISTS domain_transfer_in (
  id TEXT PRIMARY KEY,            -- dt_<uuid>
  domain TEXT NOT NULL,
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL,          -- the owner who asked
  state TEXT NOT NULL,            -- started (asked, no answer yet) | requested (the registry is busy with it) | done | failed
  renewal_cents INTEGER NOT NULL, -- the yearly renewal price they agreed to (USD cents)
  cost_cents INTEGER NOT NULL,    -- the registrar's fee under that price (domain_registration.renewal_confirmed_cents)
  agreed_at TEXT NOT NULL,
  agreed_version TEXT NOT NULL,
  agreed_ip TEXT,
  error TEXT,                     -- why it failed, or what still has to be done
  no_answer INTEGER NOT NULL DEFAULT 0, -- 1: failed because nothing was heard: looked for a week longer
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- One open request per domain
CREATE UNIQUE INDEX IF NOT EXISTS domain_transfer_in_open ON domain_transfer_in (domain) WHERE state IN ('started', 'requested');
CREATE INDEX IF NOT EXISTS domain_transfer_in_company ON domain_transfer_in (company_id, created_at);

-- A paid renewal at a registrar that renews by call (Openprovider): not
-- tried before renew_next_at; renew_accepted_for is the end date whose
-- renewal it accepted (never sent again for that date), and when.
ALTER TABLE domain_registration ADD COLUMN renew_next_at TEXT;
ALTER TABLE domain_registration ADD COLUMN renew_accepted_for TEXT;
ALTER TABLE domain_registration ADD COLUMN renew_accepted_at TEXT;
