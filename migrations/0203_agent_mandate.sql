-- "Agents buying in other apps" (Open Access): one mandate per payer, a
-- person, across every company they pay for (payer-of.ts), instead of
-- open_autopay's switch per company (unused, dropped after the store
-- freeze). src/capabilities/payments/agent-mandate.ts.
-- agent_mandate: the person's yes, as shown (consent_text, its version and
-- the page that asked: billing, monthly, payer, link, account), when, the
-- monthly most in about-EUR cents, and the Stripe customer and card it
-- covers. Turned off: revoked_at, the record kept. One row per person.
-- open_autopay_charge.payer_user_id: whose mandate a top-up spent, for the
-- monthly most across their companies (payer_company_id stays: who called).
-- Additive only.
CREATE TABLE IF NOT EXISTS agent_mandate (
  user_id TEXT PRIMARY KEY,
  month_max_cents INTEGER NOT NULL,
  consent_text TEXT NOT NULL,
  consent_version TEXT NOT NULL,
  consent_page TEXT NOT NULL,
  stripe_customer_id TEXT NOT NULL,
  payment_method_id TEXT NOT NULL,
  card_label TEXT,
  consented_at TEXT NOT NULL,
  revoked_at TEXT,
  updated_at TEXT NOT NULL
);
ALTER TABLE open_autopay_charge ADD COLUMN payer_user_id TEXT;
CREATE INDEX IF NOT EXISTS open_autopay_charge_user ON open_autopay_charge (payer_user_id, created_at);
