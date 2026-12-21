-- "Show revenue publicly" (src/platform/revenue-public.ts,
-- research/verified-revenue.md): the company's owner turns it on on the
-- company page; then /revenue/<slug> shows its revenue from its own Stripe
-- account. Off by default (no row). Shown only while on_at is set and
-- on_by is still the company's owner: after a handover it is off until the
-- new owner turns it on; a handover also clears on_at (off_by
-- 'handover'), so handing it back doesn't turn it on again. The numbers
-- themselves are in the company's object (its region), never here.
-- Additive only.
CREATE TABLE IF NOT EXISTS revenue_public (
  company_id TEXT PRIMARY KEY,
  on_at TEXT,       -- when the owner turned it on; NULL: off
  on_by TEXT,       -- the user who did (the owner then)
  agreed TEXT,      -- the text they saw before turning it on
  off_at TEXT,      -- when it was turned off last
  off_by TEXT,      -- the user, or 'handover' (a new owner)
  snapshot_at TEXT, -- when the company's object kept its last numbers; NULL: none kept
  tried_at TEXT     -- the daily run's last try (it takes the oldest first)
);
-- The daily refresh reads the few that are on, the longest untried first
CREATE INDEX IF NOT EXISTS revenue_public_on ON revenue_public (tried_at) WHERE on_at IS NOT NULL OR snapshot_at IS NOT NULL;
