-- How many documents each company has, for /dashboard's files icon
-- (overview.ts, with file_total's stored files): the documents stay in the
-- company DO (doc-store.ts document_count keeps their number); the DO
-- writes it here with its repos and apps when it changed (repo-index.ts).
-- Additive only.
CREATE TABLE IF NOT EXISTS company_documents (
  company_id TEXT PRIMARY KEY,
  n INTEGER NOT NULL
) WITHOUT ROWID;
