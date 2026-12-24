-- The billing charts (payments/daily-costs.ts) and the monthly limit
-- (agent-spend.ts SPENT) read a user's ledger rows of a month: by user and
-- created_at, not by id (wallet_ledger_user). Additive only.
CREATE INDEX IF NOT EXISTS wallet_ledger_user_created ON wallet_ledger (user_id, created_at);
