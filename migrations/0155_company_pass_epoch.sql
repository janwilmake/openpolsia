-- env.COMPANY (apps with "auth": true, app-company.ts): the company's pass
-- epoch. Every company pass (app-auth.ts COMPANY_PASS) is bound to it; it
-- goes up when someone leaves the team, is removed or gets a lower role
-- (src/platform/team-shrank.ts), so a pass someone kept reaches nothing.
-- The apps' own session epochs (customers' sessions) don't change. Before
-- this is applied every pass is bound to 0 and nothing raises it.
ALTER TABLE "company" ADD COLUMN pass_epoch INTEGER NOT NULL DEFAULT 0;
