-- Domains bought here (src/capabilities/domains/domain-sales.ts): registered
-- at Cloudflare Registrar on OpenPolsia's own Cloudflare account, with the
-- founder as the registrant, paid by the founder through Stripe first.
-- Additive only. Rows are never deleted: purchase records are kept at least
-- two years after the domain expires (ICANN reseller obligation).

CREATE TABLE IF NOT EXISTS domain_registration (
  id TEXT PRIMARY KEY,                    -- dr_<uuid>
  domain TEXT NOT NULL,                   -- lowercase, e.g. mybakery.com
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL,                  -- the founder who paid: the registrant
  app_name TEXT NOT NULL DEFAULT 'site',  -- the app it is connected to after registration
  years INTEGER NOT NULL,
  -- checkout | paid | registering | registered | failed | refunded | expired
  -- (checkout never paid) | transferred_out | lapsed
  state TEXT NOT NULL,
  sandbox INTEGER NOT NULL DEFAULT 0,     -- 1: the Registrar's sandbox, no Stripe payment
  cost_cents INTEGER NOT NULL,            -- Cloudflare's price for the term (USD cents)
  renewal_cost_cents INTEGER NOT NULL,    -- Cloudflare's renewal price per year at purchase
  price_cents INTEGER NOT NULL,           -- what the founder pays (cost + margin)
  contact TEXT NOT NULL,                  -- registrant contact (JSON), as sent to the registrar
  agreed_at TEXT NOT NULL,                -- accepted the Domain Registration Agreement
  agreed_version TEXT,                    -- which text (the DRA's address and our page's version)
  agreed_ip TEXT,                         -- from where (CF-Connecting-IP)
  stripe_customer_id TEXT,
  checkout_session_id TEXT,
  payment_intent_id TEXT,
  payment_method_id TEXT,                 -- the saved card renewals charge
  attempts INTEGER NOT NULL DEFAULT 0,    -- registration attempts
  paid_at TEXT,
  registering_at TEXT,
  registered_at TEXT,
  expires_at TEXT,                        -- Cloudflare's expiry (ISO)
  auto_renew INTEGER,                     -- at Cloudflare: 1 on, 0 off
  cf_status TEXT,                         -- Cloudflare's registration status (active, expired, ...)
  error TEXT,                             -- why registration failed (Cloudflare's words, short)
  refund_id TEXT,
  refunded_at TEXT,
  zone_id TEXT,                           -- the domain's zone in our account
  connected_at TEXT,                      -- connected to the company's app
  connect_error TEXT,
  renewal_paid_for TEXT,                  -- the expires_at the last renewal charge was for
  renewal_paid_pi TEXT,                   -- the PaymentIntent that renewal_paid_for is (a settle re-run after a crash recognizes its own)
  renewal_failed_for TEXT,                -- the expires_at whose renewal charge failed
  checked_at TEXT,                        -- last read from Cloudflare
  missing_since TEXT,                     -- first 404 from Cloudflare not yet confirmed (gone only when confirmed)
  transfer_requested_at TEXT,
  transfer_state TEXT,                    -- requested | done
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- One live registration (or checkout) per domain at a time
CREATE UNIQUE INDEX IF NOT EXISTS domain_registration_live ON domain_registration (domain)
  WHERE state IN ('checkout', 'paid', 'registering', 'registered');
CREATE INDEX IF NOT EXISTS domain_registration_company ON domain_registration (company_id);
CREATE INDEX IF NOT EXISTS domain_registration_state ON domain_registration (state, expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS domain_registration_session ON domain_registration (checkout_session_id);

-- Every charge, failed charge and refund of a domain (purchase records)
CREATE TABLE IF NOT EXISTS domain_payment (
  id TEXT PRIMARY KEY,                    -- dp_<uuid>
  registration_id TEXT NOT NULL,
  kind TEXT NOT NULL,                     -- purchase | renewal | refund
  state TEXT NOT NULL,                    -- succeeded | failed
  amount_cents INTEGER NOT NULL,          -- what the founder paid (or got back)
  cost_cents INTEGER,                     -- what Cloudflare charges us for it
  payment_intent_id TEXT,
  for_expiry TEXT,                        -- renewal: the expires_at it renews
  note TEXT,
  tax_cents INTEGER,                      -- Stripe Tax on an off-session renewal (STRIPE_TAX=1)
  tax_transaction_id TEXT,                -- its Stripe Tax transaction (reversed when refunded)
  claimed_at TEXT,                        -- a renewal payment being settled (state claimed): taken over when stuck
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS domain_payment_registration ON domain_payment (registration_id);
CREATE UNIQUE INDEX IF NOT EXISTS domain_payment_pi ON domain_payment (payment_intent_id, kind);
