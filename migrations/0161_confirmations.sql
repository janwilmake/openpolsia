-- Confirmations only the founder gives, in their browser, with a passkey
-- (src/platform/confirmations.ts, decision of 15 December 2026):
-- - confirmation: every pending link-only confirmation of an account, the
--   inbox at /approvals. kind 'card': a card in the company's object (a live
--   Stripe write, an app's live rule, ads, the founder's own Stripe account)
--   whose confirm link was made (stripe-approval-link.ts makeApprovalLink);
--   kind 'team': an owner or admin invite, a transfer, a member made admin
--   (mcp-members.ts); kind 'delete': a company delete that can't be undone
--   (a phone number released, live payments, ads, a domain's renewal off:
--   delete-company.ts); kind 'act': a phone closed, a number released, a
--   domain's renewal off (confirmed-act.ts). payload: what runs at the confirm (never shown to
--   the AI). Valid CONFIRM_TTL_MS (7 days), checked again at the confirm.
-- - account_passkey, account_passkey_challenge: the founder's passkeys
--   (WebAuthn, user verification required) for the step-up that approving
--   needs (stepup.ts), per host (rp_id). Not the admin's (admin_passkey).
--   ready_at: from when it can approve (24 hours after it was added).
--   remove_hash: SHA-256 of the token in its email's link. A challenge of
--   kind check: a passed check for one thing only, not used yet.
-- - account_passkey_hold: a passkey was removed by its emailed link, and no
--   check was passed since: the user's next first one waits 7 days.
-- - "Confirm in the chat" (0133) now takes a passkey to turn on: every switch
--   that is on goes off, with its unused codes; the founder turns it on again.
CREATE TABLE IF NOT EXISTS confirmation (
  id TEXT PRIMARY KEY,               -- cf_<random>
  user_id TEXT NOT NULL,             -- who confirms: the company's owner when asked
  company_id TEXT NOT NULL,
  kind TEXT NOT NULL,                -- card | team | delete | act
  card_id TEXT,                      -- kind card
  title TEXT NOT NULL DEFAULT '',    -- one line (kind card: read from the card)
  asked_by TEXT,                     -- whose agent asked (email), or the connection's name
  grant_id TEXT,                     -- the connection that asked
  payload TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | declined | failed | done
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  result TEXT
);
CREATE INDEX IF NOT EXISTS confirmation_user ON confirmation (user_id, status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS confirmation_card ON confirmation (company_id, card_id) WHERE card_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS account_passkey (
  id TEXT PRIMARY KEY,               -- credential id (base64url)
  user_id TEXT NOT NULL,
  rp_id TEXT NOT NULL,               -- the host it was made on (openpolsia.com, firmkit.ai ...)
  public_key TEXT NOT NULL,          -- base64url
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT,
  created_at TEXT NOT NULL,
  ready_at INTEGER NOT NULL,         -- ms
  remove_hash TEXT,
  remove_until INTEGER               -- ms
);
CREATE INDEX IF NOT EXISTS account_passkey_user ON account_passkey (user_id, rp_id);

CREATE TABLE IF NOT EXISTS account_passkey_challenge (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  challenge TEXT NOT NULL,
  kind TEXT NOT NULL,                -- register | authenticate | check
  purpose TEXT,                      -- what a check is for: a handover's id, passkeys, chat
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS account_passkey_hold (
  user_id TEXT PRIMARY KEY,
  removed_at TEXT NOT NULL
);

UPDATE confirm_in_chat SET off_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE off_at IS NULL;
DELETE FROM confirm_chat_code WHERE used_at IS NULL;
