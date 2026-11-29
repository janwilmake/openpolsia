-- Cost and revenue tracking, to compare what each user costs with what they pay.

-- One row per AI call (chat turn or task run) and per Parallel API call.
CREATE TABLE IF NOT EXISTS usage_event (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  company_id TEXT,
  kind TEXT NOT NULL,            -- 'chat' | 'task' | 'parallel_search' | 'parallel_extract'
  model TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,       -- non-cached input
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS usage_event_created_at ON usage_event (created_at);
CREATE INDEX IF NOT EXISTS usage_event_company ON usage_event (company_id);

-- One row per payment received (paid invoice or one-off task-credit purchase).
CREATE TABLE IF NOT EXISTS revenue_event (
  id TEXT PRIMARY KEY,           -- Stripe invoice or checkout session id
  created_at TEXT NOT NULL,
  user_id TEXT,
  stripe_customer_id TEXT,
  amount_usd REAL NOT NULL,
  kind TEXT NOT NULL,            -- 'subscription' | 'task_credits'
  billing_reason TEXT
);
CREATE INDEX IF NOT EXISTS revenue_event_created_at ON revenue_event (created_at);
CREATE INDEX IF NOT EXISTS revenue_event_user ON revenue_event (user_id);
