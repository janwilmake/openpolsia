-- Owner admin access: passkeys, device login for API clients, short-lived
-- API tokens, and an audit log of every admin call.

CREATE TABLE IF NOT EXISTS admin_passkey (
  id TEXT PRIMARY KEY,              -- credential id (base64url)
  user_id TEXT NOT NULL,
  public_key TEXT NOT NULL,         -- base64url
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_challenge (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  challenge TEXT NOT NULL,
  kind TEXT NOT NULL,               -- register | authenticate
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_device (
  device_code TEXT PRIMARY KEY,
  user_code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | used
  client TEXT,                      -- user agent and country of the requester, shown on approval
  token TEXT,                       -- handed out once, then cleared
  token_expires_at TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_token (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,              -- "web:<email>" or "token:<token id>"
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  company_id TEXT
);
CREATE INDEX IF NOT EXISTS admin_audit_at ON admin_audit (at);
