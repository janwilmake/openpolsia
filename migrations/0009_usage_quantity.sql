-- Backfilled history: one row can stand for several task runs or chat replies,
-- and estimated rows are marked so the metrics page can label them.
ALTER TABLE usage_event ADD COLUMN quantity INTEGER NOT NULL DEFAULT 1;
ALTER TABLE usage_event ADD COLUMN estimated INTEGER NOT NULL DEFAULT 0;
