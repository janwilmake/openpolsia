-- A company placed under another one (the agency model: a client or a
-- sub-company), per person: each member keeps their own structure, and a
-- new owner after a handover starts with none (company-tree.ts). Set by
-- updateCompany / createCompany parent and the company page's "Under"
-- select; /dashboard shows the tree. A row counts only while the person is
-- in both companies (read time); it goes with either company and with the
-- person's account. Additive only: until it is applied every company shows
-- at the top and setting a parent answers that it isn't on yet.
CREATE TABLE IF NOT EXISTS company_parent (
  user_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  parent_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, company_id)
);
CREATE INDEX IF NOT EXISTS company_parent_company ON company_parent (company_id);
CREATE INDEX IF NOT EXISTS company_parent_parent ON company_parent (parent_id);
