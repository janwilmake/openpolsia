// A company's dashboard pages are at /dashboard/<slug>[/<sub>] (24 Dec
// 2026: its slug, not its id). Every link to them is made here
// (companyPath); the router (dashboardRef, worker.ts) still takes the id or
// an old slug (a rename, slug-hold.ts renamedTo) and answers a GET with a
// 301 to the same path under the slug of now, its query kept. A POST is
// never redirected (its body would be lost): it is served under either.
//
// Slugs and ids are both unique (company_slug_unique, migration 0004; the id
// is the primary key); a slug is at most MAX_SLUG_LENGTH (19) characters and
// an id a UUID (36), so one company's slug is never another's id. The slug
// is looked up first all the same.
import { renamedTo } from "./slug-hold";

/** /dashboard/<slug>, and a sub-page ("domains", "domain?app=site"), a
 *  query ("?payments=done") or a fragment ("#claude-team") after it. */
export function companyPath(company: { slug: string }, sub = ""): string {
  const tail = !sub ? "" : /^[?#]/.test(sub) ? sub : `/${sub.replace(/^\/+/, "")}`;
  return `/dashboard/${encodeURIComponent(company.slug)}${tail}`;
}

/** The company's slug now, for a link made where only its id is at hand
 *  (one read: never in a loop, read the slug with the rows there). The id
 *  itself when it can't be read: that link still works (a 301). */
export async function companySlug(db: D1Database, companyId: string): Promise<string> {
  const row = await db
    .prepare(`SELECT slug FROM "company" WHERE id = ?`)
    .bind(companyId)
    .first<{ slug: string | null }>()
    .catch(() => null);
  return row?.slug || companyId;
}

/** The company sub-pages the router serves under /dashboard/<company>
 *  (worker.ts; domains: domain-sales-routes.ts). The old /documents,
 *  /emails and /tasks show the company page. */
export const DASHBOARD_COMPANY_RE = /^\/dashboard\/([^/]+)(?:\/(documents|emails|tasks|domain|dpa|domains))?\/?$/;

export interface DashboardRef {
  /** The company's id: what the handlers read it by */
  id: string;
  slug: string;
}

/** /dashboard/<company>[/<sub>]: null when the path isn't one; a Response
 *  for a GET (or HEAD) by its id or an old slug (301 to its slug) and for
 *  no company by that name (404); else the company it names. Who may see it
 *  is the handler's question: a slug is public (its hosts, its email). */
export async function dashboardRef(db: D1Database, request: Request, url: URL): Promise<Response | DashboardRef | null> {
  const m = url.pathname.match(DASHBOARD_COMPANY_RE);
  if (!m) return null;
  let ref = "";
  try {
    ref = decodeURIComponent(m[1]);
  } catch {}
  const get = request.method === "GET" || request.method === "HEAD";
  const notFound = () =>
    new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain;charset=utf-8", "Cache-Control": "no-store" } });
  if (!ref || ref.length > 100) return notFound();
  const row = await db
    .prepare(`SELECT id, slug FROM "company" WHERE slug = ?1 UNION ALL SELECT id, slug FROM "company" WHERE id = ?1 LIMIT 1`)
    .bind(ref)
    .first<{ id: string; slug: string }>();
  let found = row;
  if (!found) {
    // An old slug: the company of now
    const now = await renamedTo(db, ref).catch(() => null);
    found = now ? await db.prepare(`SELECT id, slug FROM "company" WHERE slug = ?`).bind(now).first<{ id: string; slug: string }>() : null;
  }
  if (!found) return notFound();
  if (get && found.slug !== ref) {
    const to = companyPath(found, url.pathname.slice(`/dashboard/${m[1]}`.length)) + url.search;
    return new Response(null, { status: 301, headers: { Location: to, "Cache-Control": "no-store" } });
  }
  return found;
}
