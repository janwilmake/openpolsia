-- Secret levels (src/platform/secrets.ts): a secret can be the owner's own,
-- for every company they own (account), besides the company's and one
-- app's (both in the company DO). Values AES-GCM encrypted like the
-- company's, bound to "user:<id>" and the name; never stored or shown in the
-- clear. They reach a company's apps only while nobody else is in it, or
-- when the owner turned them on there. Additive only: before it is applied
-- there are no account secrets (the code reads none).
CREATE TABLE IF NOT EXISTS account_secret (
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  value_enc TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, name)
);

-- A replaced or deleted value, kept encrypted RETIRED_MASK_DAYS (30) so it
-- stays masked in what apps log or store; at most 5 per name.
CREATE TABLE IF NOT EXISTS account_secret_retired (
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  value_enc TEXT NOT NULL,
  retired_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS account_secret_retired_user ON account_secret_retired (user_id, retired_at);

-- A one-time secret link's level (mcp-secret.ts): NULL the company's (as
-- before), "account", or "app:<name>".
ALTER TABLE mcp_secret_link ADD COLUMN level TEXT;
