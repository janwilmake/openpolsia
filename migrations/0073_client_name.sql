-- The agency model (Jan, 8 Dec 2026): someone builds a business for a client
-- in their own account and hands it over later (members transfer, 0072).
-- Live payments and a domain bought here can be in the client's name from
-- day 1, so they no longer block that handover
-- (src/capabilities/payments/stripe-client-setup.ts, src/platform/members.ts,
-- src/capabilities/domains/domain-sales.ts). Additive only. Until it is
-- applied the code works as before: setupPayments "for" and the registrant
-- choice say they aren't on yet, and a transfer is checked as before.

-- Live payments set up through a link emailed to the client (setupPayments
-- with for): who it was sent to (lowercase), their name, who sent it, when
-- the client first opened Stripe from it, and, once Stripe reports the
-- details submitted on the account made for them after they opened our
-- page, the address the link went to. We can't verify who
-- filled in Stripe's form beyond that address.
-- created_for_email: the client a live account was made for (lowercase;
-- NULL: made for the founder). A client always gets an account made for
-- them: one made for anyone else is replaced, never reused.
ALTER TABLE stripe_account ADD COLUMN created_for_email TEXT;
ALTER TABLE stripe_account ADD COLUMN onboarding_for_email TEXT;
ALTER TABLE stripe_account ADD COLUMN onboarding_for_name TEXT;
ALTER TABLE stripe_account ADD COLUMN onboarding_invited_by TEXT;  -- user id
ALTER TABLE stripe_account ADD COLUMN onboarding_opened_at TEXT;
ALTER TABLE stripe_account ADD COLUMN onboarded_by_email TEXT;

-- The client's link: /payments-setup/<token> (no sign-in; only the token's
-- SHA-256 is stored), 30 days, a fresh Stripe link on every click. Sending
-- it again revokes the one before.
CREATE TABLE IF NOT EXISTS stripe_setup_link (
  token_hash TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  email TEXT NOT NULL,                   -- lowercase: the account's onboarding_for_email
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,           -- ms
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS stripe_setup_link_company ON stripe_setup_link (company_id);

-- A domain bought with the client as its registrant (the purchase page's
-- choice): their email (lowercase). A transfer to the owner of that verified
-- email takes the domain along; renewals then wait for the new owner's card.
ALTER TABLE domain_registration ADD COLUMN registrant_email TEXT;
-- The handover of a domain (members transfer): who held it before (user id),
-- and when. user_id is the new owner from then on (renewals, emails).
ALTER TABLE domain_registration ADD COLUMN handed_over_from TEXT;
ALTER TABLE domain_registration ADD COLUMN handed_over_at TEXT;
