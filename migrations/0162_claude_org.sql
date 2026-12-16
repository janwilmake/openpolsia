-- Auto-connect: a company's colleagues come in through their Claude
-- organisation, without signing in here first (src/platform/claude-org.ts,
-- src/mcp/auto-connect.ts; threat model: research/claude-auto-connect.md).
-- Additive only. Nothing reads or offers it while EMA_FROM is empty, except
-- team_block: who leaves or is removed from a team is written there from now
-- on, so they are still out once a company turns auto-connect on.

-- What an owner allowed, with their passkey: people with an address on this
-- domain, vouched for by this Claude organisation, join as members. It holds
-- only while it isn't off, set_by still owns the company and the domain is
-- still proven for it (asked again on every call).
CREATE TABLE IF NOT EXISTS claude_org_trust (
  id TEXT PRIMARY KEY,               -- cot_<random>
  company_id TEXT NOT NULL,
  issuer TEXT NOT NULL,              -- https://identity.anthropic.com/issuers/<id>, exactly as Claude shows it
  domain TEXT NOT NULL,              -- lowercase, e.g. example.com
  set_by TEXT NOT NULL,              -- the owner who confirmed it
  created_at TEXT NOT NULL,
  attested_at TEXT,                  -- the owner's word that the company has a DPA with this AI (customer-data.ts)
  off_at TEXT,
  off_by TEXT
);
-- One company for each organisation and domain: an assertion names no company
CREATE UNIQUE INDEX IF NOT EXISTS claude_org_trust_pair ON claude_org_trust (issuer, domain) WHERE off_at IS NULL;
CREATE INDEX IF NOT EXISTS claude_org_trust_company ON claude_org_trust (company_id);

-- Who came in through it, and the one connection (mcp_grant) they have by it
CREATE TABLE IF NOT EXISTS claude_org_person (
  trust_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  grant_id TEXT,
  joined INTEGER NOT NULL DEFAULT 0, -- 1: it made them a member (0: they were in the team already)
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  PRIMARY KEY (trust_id, user_id)
);
CREATE INDEX IF NOT EXISTS claude_org_person_grant ON claude_org_person (grant_id);
CREATE INDEX IF NOT EXISTS claude_org_person_company ON claude_org_person (company_id, user_id);
CREATE INDEX IF NOT EXISTS claude_org_person_user ON claude_org_person (user_id);

-- Assertions used already (SHA-256 of issuer and jti), until they expired
CREATE TABLE IF NOT EXISTS claude_org_jti (
  id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL        -- ms
);
CREATE INDEX IF NOT EXISTS claude_org_jti_expires ON claude_org_jti (expires_at);

-- Who left or was removed: auto-connect doesn't bring them back (an invite
-- does). person: their address without a +tag; 'sha256:<hash>' once they
-- deleted their account.
CREATE TABLE IF NOT EXISTS team_block (
  company_id TEXT NOT NULL,
  person TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (company_id, person)
);
-- The ones from before: an invite they accepted, and they aren't in the team now
INSERT OR IGNORE INTO team_block (company_id, person, at)
  SELECT i.company_id,
         lower(CASE WHEN instr(i.email, '+') > 1 THEN substr(i.email, 1, instr(i.email, '+') - 1) || substr(i.email, instr(i.email, '@')) ELSE i.email END),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM company_invite i JOIN "company" c ON c.id = i.company_id
   WHERE i.accepted_at IS NOT NULL AND i.accepted_by IS NOT NULL AND i.email LIKE '%_@_%' AND c.user_id != i.accepted_by
     AND NOT EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = i.company_id AND m.user_id = i.accepted_by);
