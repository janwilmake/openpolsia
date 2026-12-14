-- Company context (src/platform/company-context.ts): a few small fields per
-- company, overwritten, never appended. The longer story stays in the
-- company's documents (the "Business Profile") and its log, which lives in
-- the company's own Durable Object (company-log.ts), never here. Columns on
-- the company row, so they go with it to the trash, back, and away for
-- good. Additive only: until it is applied the readers show no context and
-- updateCompany says it isn't on yet.
ALTER TABLE "company" ADD COLUMN context_line TEXT;        -- one line: what it is, for whom
ALTER TABLE "company" ADD COLUMN context_stage TEXT;       -- free text, e.g. "first paying customer"
ALTER TABLE "company" ADD COLUMN context_kpis TEXT;        -- JSON [{name, value, period, asOf}], capped
ALTER TABLE "company" ADD COLUMN context_updated_at TEXT;
ALTER TABLE "company" ADD COLUMN context_source TEXT;      -- founder, teammate, routine or pass
ALTER TABLE "company" ADD COLUMN momentum_week TEXT;       -- ISO week, e.g. 2026-W51
ALTER TABLE "company" ADD COLUMN momentum_team INTEGER;    -- log entries done that week by the founder and team
ALTER TABLE "company" ADD COLUMN momentum_engine INTEGER;  -- ... by unattended runs (routines, scheduled tasks, agents)
