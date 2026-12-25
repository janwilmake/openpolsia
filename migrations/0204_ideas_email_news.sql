-- The daily email without ideas (src/platform/ideas/news.ts): only what the
-- routines did and what waits for the founder. 1: such a one; it has no
-- ideas to open, so it is no miss and not the dashboard's "last ideas".
ALTER TABLE ideas_email ADD COLUMN news INTEGER NOT NULL DEFAULT 0;
