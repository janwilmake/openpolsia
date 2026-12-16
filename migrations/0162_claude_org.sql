-- Auto-connect: a company's colleagues come in through their Claude
-- organisation, without signing in here first (src/platform/claude-org.ts,
-- src/mcp/auto-connect.ts; threat model: research/claude-auto-connect.md).
-- Additive only. Nothing reads or offers it while EMA_FROM is empty, except
-- team_block: who leaves or is removed from a team is written there from now
-- on, so they are still out once a company turns auto-connect on.

-- What an owner allowed, with their passkey: people with an address on this
-- domain, vouched for by this Claude organisation, join as members. It holds
-- only while it isn't off or suspended and set_by still owns the company
-- (asked again on every call).
CREATE TABLE IF NOT EXISTS claude_org_trust (
  id TEXT PRIMARY KEY,               -- cot_<random>
  company_id TEXT NOT NULL,
  issuer TEXT NOT NULL,              -- https://identity.anthropic.com/issuers/<id>, exactly as Claude shows it
  domain TEXT NOT NULL,              -- lowercase, e.g. example.com
  set_by TEXT NOT NULL,              -- the owner who confirmed it
  created_at TEXT NOT NULL,
  attested_at TEXT,                  -- the owner's word that the company has a DPA with this AI (customer-data.ts)
  code_name TEXT NOT NULL,           -- the TXT record that shows the domain is theirs (domain-proof.ts): its first label ...
  code_value TEXT NOT NULL,          -- ... and value, new for each confirm; it stays in the domain's DNS
  code_at INTEGER NOT NULL,          -- when the code was made (ms): the newest one seen wins a pair two companies want
  dns_ref TEXT,                      -- JSON {account, zone, id} when we made the record in our own DNS
  proof_ok_at TEXT NOT NULL,         -- last seen there: at the confirm, then about daily
  proof_checked_at TEXT NOT NULL,    -- last asked
  proof_failed_at TEXT,              -- gone, or no yes for 72 hours: suspended since, until a new confirm (NULL: not)
  off_at TEXT,
  off_by TEXT                        -- a user id, or taken | suspended | handover | ended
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
-- (scripts/team-block-backfill.sql, the same: run it once more right after the
-- deploy, for who left in between; runbook: research/claude-auto-connect.md)
-- Everyone who was in a company's team before, as far as the rows say, and
-- isn't now: an invite they accepted, a company they handed over, and what
-- their own AI did there (the activity, kept a year; its calls, 30 days: both
-- only for someone in the team). Nothing else they clicked proves that. Only
-- people who still have an account (without one there is nothing to come back
-- to but a new member); no placeholder addresses. Safe to run again.
INSERT OR IGNORE INTO team_block (company_id, person, at)
  SELECT p.company_id,
         lower(CASE WHEN instr(u.email, '+') > 1 THEN substr(u.email, 1, instr(u.email, '+') - 1) || substr(u.email, instr(u.email, '@')) ELSE u.email END),
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM (
      SELECT company_id, accepted_by AS user_id FROM company_invite WHERE accepted_at IS NOT NULL AND accepted_by IS NOT NULL
      UNION SELECT company_id, invited_by FROM company_invite WHERE role = 'owner' AND accepted_at IS NOT NULL
      UNION SELECT company_id, CASE WHEN json_valid(detail) THEN json_extract(detail, '$.from') END FROM company_audit WHERE action = 'transfer.accept' AND ok = 1
      UNION SELECT company_id, actor_id FROM company_audit WHERE actor_id IS NOT NULL AND (actor_kind = 'mcp' OR action IN ('invite.accept', 'transfer.accept')) AND ok = 1
      UNION SELECT m.company_id, g.user_id FROM mcp_call m JOIN mcp_grant g ON g.id = m.grant_id WHERE m.company_id != ''
    ) p JOIN "company" c ON c.id = p.company_id JOIN "user" u ON u.id = p.user_id
   WHERE c.user_id != p.user_id AND u.email LIKE '%_@_%' AND u.email NOT LIKE '%.invalid'
     AND NOT EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = p.company_id AND m.user_id = p.user_id);
