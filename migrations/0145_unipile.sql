-- Unipile (src/capabilities/social/unipile.ts): a founder connects their own
-- LinkedIn, Instagram, WhatsApp or Telegram account through Unipile's hosted
-- sign-in (their own login, unofficial), opt-in per account after a risk
-- warning they accept in the chat (connectUnipile). One row per account, apart from social_account (the
-- official connections), so the two never mix.
--
-- account_key: 10 hex characters, never one social_account has: the post
-- card channel "<network>:<account_key>" (LinkedIn); in the inbox its own key
-- on the network "unipile_<network>"; Unipile knows it as "fk-<account_key>".
-- unipile_id: Unipile's own id, set when its sign-in ends (notify URL).
-- status: pending (sent to Unipile's sign-in), activating, connected, reconnect (Unipile
-- said its login stopped), unpaid (the month couldn't be charged: sending
-- stops), disconnected, failed (never connected: the wallet, Unipile).
-- ack_user_id, ack_at, ack_version, ack_via: who accepted the risk warning
-- (connectUnipile's panel, or their yes in the chat), when, which text,
-- where. connector_user_id: who first connected it (a member leaving takes
-- theirs along). paid_until: the month charged to the wallet runs to then.
-- reconnect_since: since when it waits to be connected again (disconnected
-- after 7 days). activating: claimed by its sign-in's result, its first
-- month being charged.
-- provider_user_id: the account's own id on the network (its own posts,
-- its own messages). polled_at: comments on its posts last read.
-- A new table only: before it is applied, Unipile is "Not available yet".
CREATE TABLE IF NOT EXISTS unipile_account (
  account_key TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  network TEXT NOT NULL,
  unipile_id TEXT UNIQUE,
  status TEXT NOT NULL,
  handle TEXT,
  provider_user_id TEXT,
  grant_id TEXT NOT NULL,
  ack_user_id TEXT NOT NULL,
  ack_at TEXT NOT NULL,
  ack_version TEXT NOT NULL,
  ack_via TEXT,
  connector_user_id TEXT,
  created_at TEXT NOT NULL,
  connected_at TEXT,
  updated_at TEXT NOT NULL,
  paid_until TEXT,
  unpaid_since TEXT,
  reconnect_since TEXT,
  polled_at TEXT,
  disconnected_at TEXT,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS unipile_account_company ON unipile_account (company_id, status);
CREATE INDEX IF NOT EXISTS unipile_account_paid ON unipile_account (status, paid_until);
