-- The free -> trial -> paid funnel (src/platform/paywall.ts, src/platform/trial-funnel.ts).
-- 0061 is taken by the agent-first trial PR (#205), 0062 by #211.

-- When the founder's 3-day trial ends (Stripe's trial_end), while the
-- subscription is trialing, NULL otherwise. subscription_status stays
-- 'active' during a trial, as before.
ALTER TABLE "user_billing" ADD COLUMN trial_ends_at TEXT;

-- One row per founder, step and feature: when it first and last happened
-- and how often. No PII: ids, a step name, a feature name, times.
--   site_live      an app was put live (feature: the app's name)
--   paywall        a tool refused or degraded for the plan (feature: paywall.ts)
--   checkout       the founder opened the trial link (feature: where from)
--   trial_started  Stripe Checkout made a trialing subscription
--   paid           the first paid subscription invoice
--   cancelled      the subscription ended (before paid: a cancelled trial)
CREATE TABLE IF NOT EXISTS funnel_event (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  feature TEXT NOT NULL DEFAULT '',
  company_id TEXT,
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (user_id, kind, feature)
);
CREATE INDEX IF NOT EXISTS funnel_event_kind ON funnel_event (kind, first_at);

-- Backfill: the first paid subscription invoice per founder (revenue_event,
-- $0 trial invoices were never recorded). Trial starts and ends come from
-- Stripe, live sites from the company DOs: POST /admin/api/trial-funnel/backfill.
INSERT OR IGNORE INTO funnel_event (user_id, kind, feature, first_at, last_at, hits)
  SELECT user_id, 'paid', '', MIN(created_at), MAX(created_at), COUNT(*)
    FROM revenue_event
   WHERE kind = 'subscription' AND amount_usd > 0 AND user_id IS NOT NULL
   GROUP BY user_id;
