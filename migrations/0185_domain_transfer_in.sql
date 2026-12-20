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
  agreed_at TEXT NOT NULL,
  agreed_version TEXT NOT NULL,
  agreed_ip TEXT,
  error TEXT,                     -- why it failed, or what still has to be done
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- One open request per domain
CREATE UNIQUE INDEX IF NOT EXISTS domain_transfer_in_open ON domain_transfer_in (domain) WHERE state IN ('started', 'requested');
CREATE INDEX IF NOT EXISTS domain_transfer_in_company ON domain_transfer_in (company_id, created_at);

-- The last time a paid renewal was sent to a registrar that renews by call
-- (Openprovider): at most one try an hour.
ALTER TABLE domain_registration ADD COLUMN renew_sent_at TEXT;
