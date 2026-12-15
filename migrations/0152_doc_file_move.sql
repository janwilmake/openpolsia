-- The move of the documents' binary files (images, fonts, PDFs, audio kept
-- as base64 documents in the company's Durable Object) into R2, as company
-- files at the same path (src/capabilities/files/doc-files.ts). The cron
-- (moveDocFilesCron) takes a few companies a run, a few documents each;
-- a document goes only once its copy reads back the same.
--
-- Off as shipped: nothing moves until the row '*' says 'run':
--   INSERT INTO doc_file_move (company_id, state, updated_at) VALUES ('*', 'run', datetime('now'))
--     ON CONFLICT(company_id) DO UPDATE SET state = 'run';
-- The stop: UPDATE doc_file_move SET state = 'held' WHERE company_id = '*';
-- One company never again: its row's state 'held'.
-- state per company: moving (more to do), done (nothing left; documents
-- whose path can't be a file stay documents: skipped), failed (tried again).
CREATE TABLE IF NOT EXISTS doc_file_move (
  company_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  moved INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  left_docs INTEGER,
  bytes INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  updated_at TEXT NOT NULL
);
