-- Where a company's data is stored (src/platform/company-region.ts,
-- research/eu-region.md). region NULL: Cloudflare's default (worldwide);
-- 'eu': the company object, its apps' objects and its files are in
-- Cloudflare's EU jurisdiction. New companies of founders in Europe are
-- made 'eu' (company-place.ts); existing ones stay until a move.
-- region_moving_at: set while a move copies the company to another region;
-- every call to the company waits (an error: try again in a minute) until
-- the move flips region and clears it.
-- A deleted company's row in company_trash is its row as JSON: both columns
-- go to the trash and come back with a restore.
-- Additive only.
ALTER TABLE "company" ADD COLUMN region TEXT;
ALTER TABLE "company" ADD COLUMN region_moving_at TEXT;
-- The routing reads the few companies outside the default every 30 s: a
-- covering scan of this small index, not of every company row
CREATE INDEX IF NOT EXISTS company_region ON "company" (id, region, region_moving_at) WHERE region IS NOT NULL OR region_moving_at IS NOT NULL;
