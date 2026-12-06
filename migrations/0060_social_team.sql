-- Team accounts for social posting (src/capabilities/social/social-team.ts):
-- a company may connect several accounts per network (the company's page,
-- each colleague's own profile, several X accounts), and a colleague
-- connects their own through an invite link from the founder.
--
-- DEPLOY ORDER: apply this migration, then deploy at once. Between the two,
-- the old code keeps posting, renewing tokens, listing and disconnecting
-- (its queries name company_id and network, which still find the one
-- account it knows), but connecting an account fails with "try again in a
-- minute" (its upsert names the old primary key). Nothing is lost: every
-- row is copied, and the old table stays as social_account_v1 (renamed,
-- not dropped; the new code only deletes from it what a disconnect or a
-- company's deletion removes). Dropping it later needs Jan's OK (TODO.md).
--
-- social_account: one row per account. The old primary key (company_id,
-- network) becomes (company_id, network, account_id): the same account
-- once per company. account_key is the account's short id here (10 hex
-- characters, random): a post card names an account as
-- "<network>:<account_key>" (cards.ts), listSocialAccounts shows it.
-- owner_kind: 'founder' (connected by the company's owner: the default
-- account of a network is their first, by rowid) or 'colleague'
-- (connected through an invite: label is their name, owner_email where
-- their approval emails go, invite_id the invite). Rows of the old table
-- are the founder's.
CREATE TABLE social_account_v2 (
  company_id TEXT NOT NULL,
  network TEXT NOT NULL,
  account_id TEXT NOT NULL,
  account_key TEXT NOT NULL DEFAULT (lower(hex(randomblob(5)))),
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
  last_error TEXT,
  owner_id TEXT,
  client_id TEXT,
  owner_kind TEXT NOT NULL DEFAULT 'founder',
  label TEXT,
  owner_email TEXT,
  -- ms: the colleague proved owner_email is theirs (a form posted from the
  -- invite email we sent there); only then do approval emails, with the
  -- post's text, go to it
  email_verified_at INTEGER,
  invite_id TEXT,
  PRIMARY KEY (company_id, network, account_id)
);
INSERT INTO social_account_v2 (company_id, network, account_id, handle, name, token_enc, refresh_enc, expires_at, refresh_expires_at, scopes, pds, grant_id, connected_at, updated_at, last_error, owner_id, client_id)
  SELECT company_id, network, account_id, handle, name, token_enc, refresh_enc, expires_at, refresh_expires_at, scopes, pds, grant_id, connected_at, updated_at, last_error, owner_id, client_id FROM social_account;
-- The old table keeps its rows (and its index social_account_owner) as
-- social_account_v1; the new one takes the name
ALTER TABLE social_account RENAME TO social_account_v1;
ALTER TABLE social_account_v2 RENAME TO social_account;
CREATE UNIQUE INDEX social_account_key ON social_account (company_id, account_key);
CREATE INDEX social_account_by_owner ON social_account (network, owner_id);
CREATE INDEX social_account_invite ON social_account (invite_id);

-- inviteSocial's links (/connect/invite/<token>): the founder's agent makes
-- one per colleague; the colleague opens it (no sign-in of ours) and
-- connects their own accounts, each network of the invite once
-- (used_networks), within INVITE_TTL_MS (7 days). Only the token's SHA-256
-- is stored. grant_id: the connection that made it (it must still be live
-- and its user still the owner). networks: the JSON list offered (all
-- that are available when the founder named none).
CREATE TABLE IF NOT EXISTS social_invite (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  name TEXT,
  email TEXT,
  networks TEXT NOT NULL,
  used_networks TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  -- The SHA-256 of the code in the invite email we sent to email (only
  -- that email's link carries it), and when the colleague confirmed with it
  verify_hash TEXT,
  email_verified_at INTEGER
);
CREATE INDEX IF NOT EXISTS social_invite_company ON social_invite (company_id);
CREATE INDEX IF NOT EXISTS social_invite_expires ON social_invite (expires_at);

-- A connect link made from an invite (invite_id; the colleague's browser
-- bound by browser_hash, the SHA-256 of a cookie set with it), or one where
-- the founder adds another account on a network (add_account 1) instead of
-- replacing theirs. The sign-in states and Page choices of an invite's
-- link name its browser as their user_id ("inv:<hash>").
ALTER TABLE social_connect_link ADD COLUMN invite_id TEXT;
ALTER TABLE social_connect_link ADD COLUMN browser_hash TEXT;
ALTER TABLE social_connect_link ADD COLUMN add_account INTEGER;
