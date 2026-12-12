-- iDEAL, Bancontact and the like on a connected account: what was asked of
-- Stripe (src/capabilities/payments/stripe-local-methods.ts). Without this
-- table nothing is requested. Additive only.
CREATE TABLE IF NOT EXISTS stripe_local_method (
  account_id TEXT NOT NULL,               -- acct_...
  method TEXT NOT NULL,                   -- ideal_payments, ...
  state TEXT NOT NULL,                    -- requested | taken_back (both final) | needs | refused | take_back (asked, or taken back, again another day)
  due TEXT,                               -- JSON list: what Stripe needs for it that cards don't
  at TEXT NOT NULL,
  PRIMARY KEY (account_id, method)
);
