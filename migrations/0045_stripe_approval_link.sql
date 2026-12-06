-- A connected agent's live Stripe write waits for the founder (src/stripe-approval-link.ts):
-- stripeRequest (and decideCard approve on such a card) makes a one-use confirm
-- link (15 minutes) for the grant's founder and one card. /mcp/approve/<token>
-- shows the signed-in founder exactly what is sent; their Confirm sends it once.
-- Only the token's SHA-256 is stored. used_at is set at the click (a second
-- click is refused). Rows go a day after they expire (the daily cron).
CREATE TABLE IF NOT EXISTS stripe_approval_link (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  card_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS stripe_approval_link_expires ON stripe_approval_link (expires_at);
