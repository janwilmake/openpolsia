-- Forwarding of a company's email (to its owner's mailbox, and by rule to
-- other confirmed addresses) waits for the owner's yes (customer-data.ts
-- forwardWaits). Resend has a DPA since 29 Dec 2026, so the switch "This
-- company holds customer data" no longer stops it; for a company that has the
-- switch on already it doesn't start by itself. Counts only while that switch
-- is on; the owner's "Forward to" clears it. Additive only.
ALTER TABLE "company" ADD COLUMN forward_waits_at TEXT;   -- ISO time; NULL: doesn't wait
UPDATE "company" SET forward_waits_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE customer_data_at IS NOT NULL;
