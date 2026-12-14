// The public pages' last change, for the sitemap's <lastmod> and IndexNow
// (Bing, Yandex and the others). Once a day (worker.ts, the daily cron) each
// page of the sitemap is read in-process on SEO_HOME (self-fetch.ts) and
// its hash compared with the one kept in site_page (migration 0137). A
// page that changed gets today as its lastmod; the changed pages, and pages
// gone from the sitemap, go to IndexNow in one submission. Nothing changed:
// no submission. Only SEO_HOME's URLs are sent (site-seo.ts).

import { submitIndexNow } from "../capabilities/hosting/app-seo";
import { SITE_PATHS } from "./pages/guides";
import { SEO_HOME, SITE_INDEXNOW_KEY } from "./site-seo";
import type { Env } from "./types";

/** The day each page last changed (YYYY-MM-DD), for the sitemap; empty when
 *  it can't be read. */
export async function sitePageDays(db: D1Database): Promise<Record<string, string>> {
  try {
    const rows = await db.prepare(`SELECT path, lastmod FROM site_page`).all<{ path: string; lastmod: string }>();
    return Object.fromEntries((rows.results || []).map((r) => [r.path, r.lastmod]));
  } catch {
    return {};
  }
}

async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Read every page of the sitemap, keep what changed, tell IndexNow.
 *  `get` serves a request in-process. The paths it sent. */
export async function refreshSitePages(
  env: Pick<Env, "DB">,
  get: (request: Request) => Promise<Response>,
  o: { today?: string; fetch?: typeof fetch } = {}
): Promise<string[]> {
  const today = o.today || new Date().toISOString().slice(0, 10);
  const rows = await env.DB.prepare(`SELECT path, hash FROM site_page`).all<{ path: string; hash: string }>();
  const known = new Map((rows.results || []).map((r) => [r.path, r.hash]));
  const changed: string[] = [];
  const writes: D1PreparedStatement[] = [];
  for (const path of SITE_PATHS) {
    const res = await get(new Request(SEO_HOME + path, { headers: { Accept: "text/html", "User-Agent": "OpenPolsia sitemap" } }));
    if (res.status !== 200) {
      console.log("site page not 200", path, res.status);
      await res.body?.cancel();
      continue;
    }
    const hash = await sha256(await res.text());
    if (known.get(path) === hash) continue;
    changed.push(path);
    writes.push(
      env.DB.prepare(`INSERT INTO site_page (path, hash, lastmod) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET hash = excluded.hash, lastmod = excluded.lastmod`).bind(path, hash, today)
    );
  }
  // Gone from the sitemap: forgotten, and IndexNow hears it (a 404 now)
  for (const path of known.keys()) {
    if (SITE_PATHS.includes(path)) continue;
    changed.push(path);
    writes.push(env.DB.prepare(`DELETE FROM site_page WHERE path = ?`).bind(path));
  }
  if (writes.length) await env.DB.batch(writes);
  if (changed.length) await submitIndexNow({ origin: SEO_HOME, key: SITE_INDEXNOW_KEY, urls: changed, fetch: o.fetch });
  return changed;
}
