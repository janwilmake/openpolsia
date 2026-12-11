-- How many files and bytes each company holds, kept by triggers on
-- file_object (0022): read as one row (src/platform/file-total.ts) instead
-- of a sum over every file of the company, which for 650,000 files took
-- the shared database's time each time a company DO woke up.
CREATE TABLE IF NOT EXISTS file_total (
  company_id TEXT PRIMARY KEY,
  files INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0
);
-- (NOT EXISTS, not OR IGNORE or ON CONFLICT: in a trigger the writing
-- statement's own conflict rule replaces those)
CREATE TRIGGER IF NOT EXISTS file_total_insert AFTER INSERT ON file_object
BEGIN
  INSERT INTO file_total (company_id) SELECT NEW.company_id WHERE NOT EXISTS (SELECT 1 FROM file_total WHERE company_id = NEW.company_id);
  UPDATE file_total SET files = files + 1, bytes = bytes + NEW.size WHERE company_id = NEW.company_id;
END;
CREATE TRIGGER IF NOT EXISTS file_total_delete AFTER DELETE ON file_object
BEGIN
  UPDATE file_total SET files = files - 1, bytes = bytes - OLD.size WHERE company_id = OLD.company_id;
END;
CREATE TRIGGER IF NOT EXISTS file_total_update AFTER UPDATE OF size, company_id ON file_object
WHEN OLD.size != NEW.size OR OLD.company_id != NEW.company_id
BEGIN
  UPDATE file_total SET files = files - 1, bytes = bytes - OLD.size WHERE company_id = OLD.company_id;
  INSERT INTO file_total (company_id) SELECT NEW.company_id WHERE NOT EXISTS (SELECT 1 FROM file_total WHERE company_id = NEW.company_id);
  UPDATE file_total SET files = files + 1, bytes = bytes + NEW.size WHERE company_id = NEW.company_id;
END;
-- After the triggers: one statement, so a put just before or after it is counted once
INSERT INTO file_total (company_id, files, bytes)
SELECT company_id, COUNT(*), SUM(size) FROM file_object WHERE true GROUP BY company_id
ON CONFLICT(company_id) DO UPDATE SET files = excluded.files, bytes = excluded.bytes;
