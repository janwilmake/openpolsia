-- Payments for companies through Stripe Connect (src/stripe-connect.ts,
-- src/stripe-proxy.ts, src/stripe-apps.ts). Additive only.
--
-- In D1 because each of these is looked up without knowing the company: an
-- API key at stripe.openpolsia.com, a connected account in a webhook event,
-- deliveries the cron retries. The keys' encrypted values (to put them in an
-- app's env or the AI's bash) stay in the company DO (stripe_local_key).

-- One connected account per company and mode (test: made by OpenPolsia,
-- for previews and the AI; live: Express, the founder onboards)
CREATE TABLE IF NOT EXISTS stripe_account (
  company_id TEXT NOT NULL,
  mode TEXT NOT NULL,                     -- test | live
  account_id TEXT NOT NULL UNIQUE,        -- acct_...
  charges_enabled INTEGER NOT NULL DEFAULT 0,
  payouts_enabled INTEGER NOT NULL DEFAULT 0,
  details_submitted INTEGER NOT NULL DEFAULT 0,
  requirements_due TEXT,                  -- JSON list: requirements.currently_due
  disabled_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (company_id, mode)
);

-- An account creation started and not saved yet: when one is found here,
-- Stripe may have made the account already, and it is looked up first
CREATE TABLE IF NOT EXISTS stripe_account_attempt (
  company_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (company_id, mode)
);

-- OpenPolsia-issued API keys (opsk_test_... / opsk_live_...), stored as a
-- SHA-256 hash. One per app environment and one for the AI per mode;
-- revoked keys keep their row (revoked_at)
CREATE TABLE IF NOT EXISTS stripe_key (
  id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE,
  company_id TEXT NOT NULL,
  mode TEXT NOT NULL,                     -- test | live
  holder TEXT NOT NULL,                   -- ai | app:<name>:<env>
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS stripe_key_company ON stripe_key (company_id, holder);

-- This deployment's Connect webhook endpoint per mode (at its own origin);
-- its signing secret is encrypted like company secrets (endpoint_id
-- 'pending' while one is made). The cron checks it at Stripe hourly and
-- makes it again when it is gone, disabled or at another URL.
CREATE TABLE IF NOT EXISTS stripe_connect_webhook (
  mode TEXT PRIMARY KEY,
  endpoint_id TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  url TEXT,
  checked_at TEXT,                        -- last check at Stripe (cron)
  created_at TEXT NOT NULL
);

-- Events of companies' accounts, once each (a replay is ignored), kept 7
-- days for retries and test re-sends
CREATE TABLE IF NOT EXISTS stripe_event (
  id TEXT PRIMARY KEY,                    -- evt_...
  company_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  fanned_out INTEGER NOT NULL DEFAULT 0,  -- 1: a delivery row per matching app exists
  received_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS stripe_event_company ON stripe_event (company_id, mode, type, received_at);
CREATE INDEX IF NOT EXISTS stripe_event_fanout ON stripe_event (fanned_out, received_at);

-- Each event forwarded to each app that wants it (kept 30 days)
CREATE TABLE IF NOT EXISTS stripe_delivery (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  app TEXT NOT NULL,
  env TEXT NOT NULL,                      -- preview | production
  type TEXT NOT NULL,
  manual INTEGER NOT NULL DEFAULT 0,      -- 1: a test re-send
  status TEXT NOT NULL,                   -- pending | delivered | failed
  attempts INTEGER NOT NULL DEFAULT 0,
  last_status INTEGER,                    -- the app's HTTP status (0: no answer)
  last_error TEXT,
  next_at TEXT,                           -- pending: when the cron tries again
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS stripe_delivery_once ON stripe_delivery (event_id, app, env) WHERE manual = 0;
CREATE INDEX IF NOT EXISTS stripe_delivery_due ON stripe_delivery (status, next_at);
CREATE INDEX IF NOT EXISTS stripe_delivery_company ON stripe_delivery (company_id, created_at);

-- Calls to stripe.openpolsia.com per company (never bodies, queries or keys;
-- kept 14 days)
CREATE TABLE IF NOT EXISTS stripe_api_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  holder TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  status INTEGER NOT NULL,
  ms INTEGER NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS stripe_api_log_company ON stripe_api_log (company_id, id);
