-- Company slugs become valid host name labels (src/slugs.ts): words of
-- lowercase letters and digits joined by single hyphens, at most 19
-- characters (MAX_SLUG_LENGTH: a preview host's label fits in 63). Slugs
-- with "_" (from the old generator and updateCompany), a hyphen at either
-- end, "--" (reserved for app hosts: <app>--<slug>.openpolsia.app) or more
-- than 19 characters are rewritten:
--   "_" -> "-", runs of "-" -> one "-", no "-" at the ends, cut to 19;
--   nothing left -> "co-" + the first 8 characters of the company id;
--   taken (by a company that keeps its slug, a reserved slug of
--   RESERVED_SLUGS in slugs.ts, or an earlier company with the same new
--   slug, oldest first) -> "-2", "-3", ... (the base cut to fit);
--   still taken after that -> the base cut to 12 + "-" + 6 characters of
--   the id.
-- Only company.slug changes. Nothing is stored under the slug (the company
-- DO, app hosts, R2 files, repos, analytics and usage are keyed by
-- company.id); the DO's cached copy is refreshed from D1 (storedSlug in
-- company-do.ts). The old addresses stop working, except the repos host,
-- which sends <old>-repos.openpolsia.com on (repos-host.ts), and mail to
-- <old>@openpolsia.com, whose bounce names the new address (worker.ts).
-- slug_rename keeps old -> new for those and for support.
--
-- Safe to run again: rows not finished (renamed_at NULL, a run that
-- stopped half way) are worked out again from the companies as they are
-- now, so a stale new slug is never written; finished rows stay as the log.
--
-- Run on its own: wrangler d1 execute openpolsia-db --remote --env prod
--   --file=migrations/0037_hyphen_slugs.sql

CREATE TABLE IF NOT EXISTS slug_rename (
  company_id TEXT PRIMARY KEY,
  old_slug TEXT NOT NULL,
  base TEXT NOT NULL,
  n INTEGER,
  new_slug TEXT,
  renamed_at TEXT
);

-- Rows of a run that didn't finish: worked out again below
DELETE FROM slug_rename WHERE renamed_at IS NULL;

-- The companies to rename (GLOB: "_" is no wildcard there) and their new
-- slug before collisions. Four passes of "--" -> "-" handle runs of up to
-- 16 hyphens. A company renamed before that has an invalid slug again
-- (it can't: updateCompany checks) keeps its first log row.
INSERT OR IGNORE INTO slug_rename (company_id, old_slug, base)
SELECT
  id,
  slug,
  RTRIM(SUBSTR(TRIM(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(LOWER(slug), '_', '-'), '--', '-'), '--', '-'), '--', '-'), '--', '-'), '-'), 1, 19), '-')
FROM "company"
WHERE slug GLOB '*[^a-z0-9-]*' OR slug GLOB '-*' OR slug GLOB '*-' OR slug GLOB '*--*' OR slug = '' OR LENGTH(slug) > 19;

UPDATE slug_rename SET base = 'co-' || LOWER(SUBSTR(REPLACE(company_id, '-', ''), 1, 8))
WHERE renamed_at IS NULL AND (base = '' OR base GLOB '*[^a-z0-9-]*');

-- n: how many have a claim on the same slug first: a company that keeps
-- it, OpenPolsia (a reserved slug), then older renamed ones
UPDATE slug_rename SET n =
  (SELECT COUNT(*) FROM "company" c WHERE c.slug = slug_rename.base AND c.id NOT IN (SELECT company_id FROM slug_rename WHERE renamed_at IS NULL))
  + (CASE WHEN slug_rename.base IN (
      'noreply', 'no-reply', 'monitor', 'admin', 'support', 'postmaster', 'abuse', 'hostmaster', 'webmaster', 'security',
      'billing', 'help', 'info', 'hello', 'team', 'root', 'www', 'mail', 'api', 'app', 'dashboard', 'status', 'fallback',
      'site', 'openpolsia', 'polsia', 'stripe'
    ) THEN 1 ELSE 0 END)
  + (SELECT COUNT(*) FROM slug_rename r2 JOIN "company" c2 ON c2.id = r2.company_id JOIN "company" c1 ON c1.id = slug_rename.company_id
     WHERE r2.renamed_at IS NULL AND r2.base = slug_rename.base
       AND (c2.created_at < c1.created_at OR (c2.created_at = c1.created_at AND r2.company_id < slug_rename.company_id)))
WHERE renamed_at IS NULL;

UPDATE slug_rename SET new_slug = CASE
    WHEN n = 0 THEN base
    ELSE RTRIM(SUBSTR(base, 1, 19 - LENGTH('-' || (n + 1))), '-') || '-' || (n + 1)
  END
WHERE renamed_at IS NULL;

-- A numbered slug that is still taken (by a company that keeps its slug,
-- or by the new slug of another, un-numbered one: "x_2" -> "x-2" while a
-- second "x" would be "x-2" too): the id makes it unique. Un-numbered new
-- slugs never collide (one per base, and n counted the companies keeping
-- theirs and the reserved ones), and two numbered ones can't (same base
-- and n), so this only changes numbered rows and the subqueries only read
-- rows it doesn't change.
UPDATE slug_rename SET new_slug = RTRIM(SUBSTR(base, 1, 12), '-') || '-' || LOWER(SUBSTR(REPLACE(company_id, '-', ''), 1, 6))
WHERE renamed_at IS NULL AND n > 0 AND (
  EXISTS (SELECT 1 FROM "company" c WHERE c.slug = slug_rename.new_slug AND c.id NOT IN (SELECT company_id FROM slug_rename WHERE renamed_at IS NULL))
  OR (SELECT COUNT(*) FROM slug_rename r2 WHERE r2.renamed_at IS NULL AND r2.new_slug = slug_rename.new_slug) > 1
);

-- One statement: the new slugs are valid and the old ones weren't, so no
-- new slug equals an old one that is still there (the unique index holds)
UPDATE "company" SET slug = (SELECT new_slug FROM slug_rename r WHERE r.company_id = "company".id AND r.renamed_at IS NULL)
WHERE id IN (SELECT company_id FROM slug_rename WHERE renamed_at IS NULL);

UPDATE slug_rename SET renamed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE renamed_at IS NULL;
