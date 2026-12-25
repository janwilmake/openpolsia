-- A company's own billing at our own Stripe account (company-card.ts):
-- its Stripe customer (the name, address and VAT number its owner typed at
-- a Checkout for this company; the account's own customer, user_billing,
-- keeps the account's), and the card its owner gave it. user_id: whose it
-- is; a new owner starts without. payment_method_id NULL: no own card, so
-- the account's main card pays. chosen_at: when a card was given or
-- removed; NULL: never, so a card given at a Checkout before this table
-- (domain_registration) still counts. gone_at: Stripe can't use it any
-- more. Additive only; the code works before it runs.
CREATE TABLE IF NOT EXISTS company_card (
  company_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  stripe_customer_id TEXT NOT NULL,
  payment_method_id TEXT,
  card_label TEXT,
  chosen_at TEXT,
  gone_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
