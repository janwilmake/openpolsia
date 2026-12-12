-- How many files and bytes each company holds, kept by triggers on
-- file_object (0022): read as one row (src/platform/file-total.ts) instead
-- of a sum over every file of the company, which for 650,000 files took
-- the shared database's time each time a company DO woke up.
-- Nothing is counted here: a company without a row isn't counted yet, and
-- the triggers leave it so. After this file:
--   node scripts/file-total-backfill.mjs        (then again with --check)
CREATE TABLE IF NOT EXISTS file_total (
  company_id TEXT PRIMARY KEY,
  files INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  counted_at TEXT NOT NULL  -- the last full count
);
CREATE TRIGGER IF NOT EXISTS file_total_insert AFTER INSERT ON file_object
BEGIN
  UPDATE file_total SET files = files + 1, bytes = bytes + NEW.size WHERE company_id = NEW.company_id;
END;
-- (not fired for a row that INSERT or UPDATE OR REPLACE removes: D1 has
-- recursive_triggers off, so file_object is never written with REPLACE)
CREATE TRIGGER IF NOT EXISTS file_total_delete AFTER DELETE ON file_object
BEGIN
  UPDATE file_total SET files = files - 1, bytes = bytes - OLD.size WHERE company_id = OLD.company_id;
END;
CREATE TRIGGER IF NOT EXISTS file_total_update AFTER UPDATE OF size, company_id ON file_object
WHEN OLD.size != NEW.size OR OLD.company_id != NEW.company_id
BEGIN
  UPDATE file_total SET files = files - 1, bytes = bytes - OLD.size WHERE company_id = OLD.company_id;
  UPDATE file_total SET files = files + 1, bytes = bytes + NEW.size WHERE company_id = NEW.company_id;
END;
