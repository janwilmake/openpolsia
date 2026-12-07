-- Multiplayer v1, step 1: members, roles, invitations and ownership
-- transfer (src/platform/members.ts, src/mcp/mcp-members.ts). Additive
-- only. Until it is applied the code works as before: the owner only
-- (company.user_id), and the members tool answers that teams aren't on yet.
--
-- The owner stays company.user_id (billing, the plan's slot, the wallet,
-- live payments). This table holds everyone else: admin or member. The
-- owner is never in it; a transfer moves the old owner in (as admin) and the
-- new owner out, in one batch.
CREATE TABLE IF NOT EXISTS company_member (
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,                    -- admin | member
  invited_by TEXT,                       -- user id
  created_at TEXT NOT NULL,
  PRIMARY KEY (company_id, user_id)
);
CREATE INDEX IF NOT EXISTS company_member_user ON company_member (user_id);

-- Invitations by email (the members tool, action invite): one-time link
-- /invite/<token>, 7 days, only the token's SHA-256 is stored. Only the
-- Google account with this email can accept it, signed in.
CREATE TABLE IF NOT EXISTS company_invite (
  id TEXT PRIMARY KEY,                   -- inv_<random>: what the agent sees
  token_hash TEXT NOT NULL UNIQUE,
  company_id TEXT NOT NULL,
  email TEXT NOT NULL,                   -- lowercase
  role TEXT NOT NULL,                    -- admin | member
  invited_by TEXT NOT NULL,              -- user id (must still be owner or admin when it is accepted)
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,           -- ms
  accepted_at INTEGER,
  accepted_by TEXT,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS company_invite_company ON company_invite (company_id, accepted_at, revoked_at);

-- An ownership transfer the owner proposed to a member (the members tool,
-- action transfer): one open per company, /transfer/<token>, 7 days. The
-- new owner accepts signed in; it completes in one batch (members.ts).
CREATE TABLE IF NOT EXISTS company_transfer (
  company_id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  from_user TEXT NOT NULL,
  to_user TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL            -- ms
);
