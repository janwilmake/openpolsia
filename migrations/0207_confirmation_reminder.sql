-- One email when a live Stripe write still waits for the founder a day after
-- their AI asked (src/capabilities/payments/stripe-confirm-reminder.ts, Jan,
-- 25 Dec 2026):
-- - confirmation_reminder: the reminders sent, one per confirmation (kind
--   'card') and the moment it was asked (confirmation.created_at, which
--   indexCard renews only when it is asked anew: then it is a new one).
--   Claimed before sending, deleted again when nothing went out. sent_at in
--   ms; rows go after 60 days (the daily run).
--
-- Apply this before deploying the code that uses it.
CREATE TABLE IF NOT EXISTS confirmation_reminder (
  confirmation_id TEXT NOT NULL,
  asked_at INTEGER NOT NULL,         -- confirmation.created_at (ms) it was for
  user_id TEXT NOT NULL,             -- who it went to: the owner who asked
  company_id TEXT NOT NULL,
  sent_at INTEGER NOT NULL,          -- ms
  PRIMARY KEY (confirmation_id, asked_at)
);
