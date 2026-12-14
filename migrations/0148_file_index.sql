-- Where each company's file index is (src/capabilities/files/file-index.ts):
-- its rows move from file_object (0022) into the company's own Durable
-- Object, page by page, by the cron (moveFileIndexes). state: copying, done
-- (its DO decides from then on; D1 still gets each change after it),
-- gone (a deleted company: cleanup deletes its rows), failed (tried again).
-- Nothing moves before this table is here: deploy first (writes go to both
-- from then on), then run this file to start the backfill.
CREATE TABLE IF NOT EXISTS file_index (
  company_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  copied INTEGER NOT NULL DEFAULT 0,
  files INTEGER,
  bytes INTEGER,
  updated_at TEXT NOT NULL
);
