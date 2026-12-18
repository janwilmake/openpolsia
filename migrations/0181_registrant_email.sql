-- The registrant's email address is confirmed before a domain is bought
-- (src/capabilities/domains/registrant-email.ts; Cyberbeveiligingswet art.
-- 49). One row per link we emailed: the token only as its hash, works until
-- expires_at (ms), once. A confirmed row stays: it covers that buyer's later
-- purchases with the address, and is the proof. Never confirmed: deleted
-- some days after it ended. Gone with the buyer's account.
-- client: the buyer said it is their client's. Additive only.
CREATE TABLE IF NOT EXISTS registrant_email_link (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  user_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  years INTEGER NOT NULL DEFAULT 1,
  client INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  sent_at TEXT,
  confirmed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_registrant_email_link_email ON registrant_email_link (email, user_id);
CREATE INDEX IF NOT EXISTS idx_registrant_email_link_user ON registrant_email_link (user_id);

-- The proof kept with each registration: which address, when, and how: 'link'
-- (clicked in our email, then) or 'sign-in' (the buyer's own account address,
-- proven by how they sign in; checked then). NULL: bought before this, or
-- imported by the admin.
ALTER TABLE domain_registration ADD COLUMN registrant_confirmed_email TEXT;
ALTER TABLE domain_registration ADD COLUMN registrant_confirmed_at TEXT;
ALTER TABLE domain_registration ADD COLUMN registrant_confirmed_by TEXT;
