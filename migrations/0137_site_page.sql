-- The public pages of the brand sites (src/platform/site-pages.ts): the hash
-- of each page as last read by the daily cron, and the day it last
-- changed (the sitemap's <lastmod>; changed pages go to IndexNow).
-- A new table only. Before it is applied the sitemap has no <lastmod> but
-- the posts' dates, and the cron logs its failure.
CREATE TABLE IF NOT EXISTS site_page (
  path TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  lastmod TEXT NOT NULL
);
