-- Why the last attempt to make a mode's Connect webhook endpoint failed, in
-- Stripe's own words (src/stripe-connect.ts: makeEndpoint), e.g. "You have
-- reached the maximum of 16 live webhook endpoints". Without an endpoint no
-- payment event reaches OpenPolsia, so /admin/metrics shows it. The row goes
-- once an endpoint is made. Additive only.
CREATE TABLE IF NOT EXISTS stripe_webhook_problem (
  mode TEXT PRIMARY KEY,                  -- test | live
  message TEXT NOT NULL,
  at TEXT NOT NULL
);
