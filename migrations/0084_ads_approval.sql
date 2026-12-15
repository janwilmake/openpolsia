-- Ads (src/capabilities/ads/ads-approval.ts): the founder's approval of a
-- campaign as they gave it on the confirm page: the declarations they
-- ticked (own business, true, rights, not political under TTPA art. 7,
-- not banned, 18+ for job, housing and credit ads, not sanctioned), the
-- consumer's "start now" request, when, from where. Kept 7 years
-- (Firmkit company files: research/ads-legal.md). Additive only.
CREATE TABLE IF NOT EXISTS ad_approval (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id TEXT NOT NULL,
  spec_hash TEXT NOT NULL,
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  declarations TEXT NOT NULL,        -- JSON: the lines as shown
  consumer INTEGER NOT NULL,         -- 1: no registration number (the consumer box was required)
  consumer_text TEXT,
  ip TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL,
  emailed_at TEXT                    -- the confirmation email
);
CREATE INDEX IF NOT EXISTS ad_approval_campaign ON ad_approval (campaign_id, spec_hash, created_at);
