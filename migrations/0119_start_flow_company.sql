-- Someone who already has companies and starts another one on /start: the
-- company made for that answer (src/platform/start-flow.ts), so the last
-- step can name it. NULL for a first company: their AI makes that one.
ALTER TABLE start_flow ADD COLUMN company_id TEXT;
