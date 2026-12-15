-- The file index left D1 (src/capabilities/files/file-index.ts): each
-- company's rows are in its own Durable Object, which writes its count and
-- bytes to file_total (kept) itself. Nothing reads or writes these any
-- more. Run only after the deploy that stopped using them, the totals
-- backfill and a clean check (the PR's runbook):
--   scripts/opadmin.sh file-totals backfill
--   scripts/opadmin.sh file-totals check
-- Kept: file_total (/dashboard, the repo list), file_cleanup (the queue of
-- deleted apps' and companies' folders in R2) and file_reconcile (when the
-- cron last checked a company against R2).
DROP TRIGGER IF EXISTS file_total_insert;
DROP TRIGGER IF EXISTS file_total_delete;
DROP TRIGGER IF EXISTS file_total_update;
DROP INDEX IF EXISTS file_object_company;
DROP TABLE IF EXISTS file_object;
DROP TABLE IF EXISTS file_index;
