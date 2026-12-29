-- Forwarding of a company's email waits for its owner's yes (customer-data.ts
-- forwardWaits): to the owner's own mailbox, and by rule to other confirmed
-- addresses, a yes each. Resend has a DPA since 29 Dec 2026, so the switch
-- "This company holds customer data" no longer stops forwarding; for a company
-- that has the switch on already it doesn't start by itself, also one in the
-- trash that comes back later. Counts only while that switch is on; the
-- owner's switches on the company page clear them. Additive only.
ALTER TABLE "company" ADD COLUMN forward_waits_at TEXT;        -- to the owner; ISO time, NULL: doesn't wait
ALTER TABLE "company" ADD COLUMN forward_rules_wait_at TEXT;   -- by rule, to other addresses
UPDATE "company" SET forward_waits_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), forward_rules_wait_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE customer_data_at IS NOT NULL;
UPDATE company_trash SET company = json_set(company, '$.forward_waits_at', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), '$.forward_rules_wait_at', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  WHERE json_extract(company, '$.customer_data_at') IS NOT NULL;
