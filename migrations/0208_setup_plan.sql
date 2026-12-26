-- The setup plan (src/platform/setup-plan.ts; Firmkit company files:
-- plans/setup-plan.md): the items the founder's AI chose for the company
-- (at most 8, from the fixed menu, each with a line on why), overwritten as
-- a whole, and the items the founder clicked away on the dashboard ("Not for
-- us"). What is done is never stored here: our code reads it from the data
-- each time. Columns on the company row, so they go with it to the trash,
-- back, into the account export and away for good; a move into a new
-- company (moveToCompany kind "company") carries them. Additive only: until
-- it is applied every company has its business type's default and a write
-- says it isn't on yet.
ALTER TABLE "company" ADD COLUMN setup_plan TEXT;     -- JSON [{item, why}], NULL: the default
ALTER TABLE "company" ADD COLUMN setup_source TEXT;   -- who wrote it last: founder, teammate or routine
ALTER TABLE "company" ADD COLUMN setup_at TEXT;       -- when, ISO
ALTER TABLE "company" ADD COLUMN setup_hidden TEXT;   -- JSON {item: when}: "Not for us" on the dashboard
