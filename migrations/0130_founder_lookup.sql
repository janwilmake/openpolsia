-- The last search for a founder's public page (src/platform/founder-lookup.ts),
-- at most once in 30 days. What it found is not kept.
ALTER TABLE founder_intro ADD COLUMN looked_at TEXT;
