-- First-party social posting (src/social.ts, src/social-connect.ts): the
-- founder connects LinkedIn, X or Bluesky once per company, and a post card
-- the founder approves goes out from that account.
--
-- social_account: one account per company and network. Tokens are sealed
-- (AES-GCM, secrets.ts seal: the company id and a name bound to each
-- value), never returned to an agent, logged or shown. Bluesky has no
-- tokens of ours: token_enc holds its app password, pds the account's
-- server. name is the network's display name (outside text).
CREATE TABLE IF NOT EXISTS social_account (
  company_id TEXT NOT NULL,
  network TEXT NOT NULL,
  account_id TEXT NOT NULL,
  handle TEXT,
  name TEXT,
  token_enc TEXT NOT NULL,
  refresh_enc TEXT,
  expires_at INTEGER,
  refresh_expires_at INTEGER,
  scopes TEXT,
  pds TEXT,
  grant_id TEXT,
  connected_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  -- 'reconnect' once the network refused the token for good
  last_error TEXT,
  PRIMARY KEY (company_id, network)
);

-- connectSocial's one-time links (/connect/<network>/<token>): for a grant,
-- a company and a network, 15 minutes, used once (at the callback, or at
-- Bluesky's save). Only the token's SHA-256 is stored. Rows go a day after
-- they expire (the daily cron).
CREATE TABLE IF NOT EXISTS social_connect_link (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  network TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS social_connect_link_expires ON social_connect_link (expires_at);

-- OAuth state of one sign-in at LinkedIn or X (10 minutes, single use): the
-- SHA-256 of the state, the signed-in founder it belongs to, the link it
-- came from, the PKCE verifier (X) and the exact redirect URI sent.
CREATE TABLE IF NOT EXISTS social_oauth_state (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  link_hash TEXT NOT NULL,
  network TEXT NOT NULL,
  verifier TEXT,
  redirect_uri TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS social_oauth_state_expires ON social_oauth_state (expires_at);
