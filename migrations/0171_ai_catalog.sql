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

-- Workers AI models without a catalog price that reported no neurons for a
-- call: they can't be billed, so they are refused until the catalog prices
-- them (app-ai.ts).
CREATE TABLE IF NOT EXISTS ai_unmetered (
  model TEXT PRIMARY KEY,
  at INTEGER NOT NULL    -- when (ms)
);
