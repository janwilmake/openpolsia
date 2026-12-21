-- A company's own skills (skill-index.ts): each folder skills/<name>/ in its
-- documents with a SKILL.md. The documents stay in the company DO; the DO
-- writes this index when it changed, so /mcp lists a person's company
-- skills in one read (company-skills.ts). files: JSON [{path, size,
-- digest}]; description NULL: its SKILL.md has none. Additive only.
CREATE TABLE IF NOT EXISTS company_skill (
  company_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  files TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (company_id, name)
) WITHOUT ROWID;
