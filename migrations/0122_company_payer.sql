-- A team member who pays for a company (src/capabilities/payments/payer.ts).
-- Additive; nothing reads it while TEAM_PAYER is off (wrangler.json).
--
-- The right "manages billing": a random id, new each time it is given, and
-- the owner who gave it. It goes with the member's row, and another owner's
-- doesn't count (payer-of.ts). The right alone charges nobody.
ALTER TABLE company_member ADD COLUMN billing_right TEXT;
ALTER TABLE company_member ADD COLUMN billing_by TEXT;
-- An invite that gives the right once accepted (the owner's invites only)
ALTER TABLE company_invite ADD COLUMN billing INTEGER NOT NULL DEFAULT 0;
-- What others than the month's present payer spent in it (micro-dollars):
-- the present payer's limit counts from there
ALTER TABLE wallet_month ADD COLUMN base_micros INTEGER NOT NULL DEFAULT 0;
-- One row per acceptance, made only by the payer's own click
CREATE TABLE IF NOT EXISTS company_payer (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL,           -- who pays
  owner_id TEXT NOT NULL,          -- the owner then; another owner: it no longer counts
  right_id TEXT NOT NULL,          -- company_member.billing_right then
  limit_cents INTEGER NOT NULL,    -- their monthly limit for this company
  accepted_at TEXT NOT NULL,
  accepted_text TEXT NOT NULL,     -- what the page said they pay for
  ended_at TEXT,
  end_reason TEXT,                 -- stopped, right, left, failed, account, owner, handover, deleted, off
  told_at TEXT,                    -- the company's budget follows this row's present state
  mailed_at TEXT                   -- the emails about its end went out
);
-- One payer at a time: of two who accept at once, one gets it
CREATE UNIQUE INDEX IF NOT EXISTS company_payer_open ON company_payer (company_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS company_payer_user ON company_payer (user_id);
-- A payer ended: 7 days on the owner's wallet, then paused until the owner
-- pays or someone accepts (then the row goes)
CREATE TABLE IF NOT EXISTS company_payer_grace (
  company_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  paused_mailed_at TEXT
);
