-- The models env.AI of apps can call (src/capabilities/hosting/app-ai-catalog.ts):
-- Cloudflare's catalog (Workers AI's models with their prices, AI Gateway's
-- with their modality and prices), read once a day by the daily report's
-- cron. One row: the whole list as JSON. Cloudflare's public data only.
-- Additive only.
CREATE TABLE IF NOT EXISTS ai_catalog (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  models TEXT NOT NULL,  -- JSON: [{ id, kind, via, maker, price? }]
  at INTEGER NOT NULL    -- when it was read (ms)
);

-- Calls to a Workers AI model without a catalog price that reported no
-- neurons: they can't be billed, so after 3 from 2 companies in 24 hours
-- the model is refused for a day (app-ai-catalog.ts). Rows older than 24
-- hours are deleted.
CREATE TABLE IF NOT EXISTS ai_unmetered (
  model TEXT NOT NULL,
  company_id TEXT NOT NULL,
  at INTEGER NOT NULL    -- when (ms)
);
CREATE INDEX IF NOT EXISTS ai_unmetered_at ON ai_unmetered (at);
