-- A company that sells through its founder's Stripe account (migration 0114)
-- gets its own before someone joins (stripe-owner.ts giveOwnAccounts).

-- Its link made again on the company's own account: where, or why not.
ALTER TABLE stripe_shared_link ADD COLUMN moved_to TEXT;
ALTER TABLE stripe_shared_link ADD COLUMN moved_url TEXT;
ALTER TABLE stripe_shared_link ADD COLUMN move_error TEXT;

-- Invites that go out by themselves once the company no longer sells that
-- way (mcp-members.ts sendHeldInvites). origin: the site their link is on.
CREATE TABLE IF NOT EXISTS stripe_held_invite (
  invite_id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  created_at TEXT NOT NULL
);
