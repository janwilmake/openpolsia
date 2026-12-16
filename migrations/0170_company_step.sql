-- Steps per company (src/platform/founder-step.ts): a founder's second
-- company starts at its own first step, not where the first one is. The
-- row stays the founder's; its step is now the one of the company used last
-- (company_id; company.last_used_at), and companies holds each company of theirs.
-- Dates and our own keys only. Additive only.
ALTER TABLE founder_step ADD COLUMN company_id TEXT;  -- the company step is about; NULL: none of their own
ALTER TABLE founder_step ADD COLUMN companies TEXT;   -- JSON: company id -> {"step": ..., "m": its own milestone -> ISO}; NULL: from before 0170
