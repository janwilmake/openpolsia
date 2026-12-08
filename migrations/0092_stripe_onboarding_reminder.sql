-- Reminders when a company's live Stripe onboarding is unfinished
-- (src/capabilities/payments/stripe-onboarding-reminder.ts): one row per
-- live account, at most 2 reminders (48 hours, then 7 days after it
-- started), and the stop link's click. Additive only. Until it is applied
-- the daily run sends nothing (its query fails and is logged).
CREATE TABLE IF NOT EXISTS stripe_onboarding_reminder (
  account_id TEXT PRIMARY KEY,           -- acct_...
  company_id TEXT,
  sent INTEGER NOT NULL DEFAULT 0,       -- reminders that went out
  started_at TEXT,                       -- the start the first reminder counted from (kept for the second)
  last_sent_at TEXT,
  stopped_at TEXT                        -- the stop link (or one-click unsubscribe)
);
