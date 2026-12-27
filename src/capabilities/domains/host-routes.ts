// Where an address without an app of its own goes: a bare domain on to its
// www address (www on to the bare one of a domain bought here), a subdomain
// to its domain's catch-all. Read for a visit (company-host.ts), so apart
// from domain-setup.ts and domain-catchall.ts, which serving an app doesn't
// need (check:app-part).
import type { Env } from "../../platform/types";
import type { AliasRow, DomainRow } from "./domain-setup";

export async function getRow(db: D1Database, hostname: string): Promise<DomainRow | null> {
  return db.prepare(`SELECT * FROM custom_domain WHERE hostname = ?`).bind(hostname).first<DomainRow>();
}

export async function getAliasByHostname(db: D1Database, hostname: string): Promise<AliasRow | null> {
  return db.prepare(`SELECT * FROM domain_alias WHERE hostname = ?`).bind(hostname.toLowerCase()).first<AliasRow>();
}

const SERVE_STATUSES = new Set(["active", "pending", "active_redeploying", "provisioned", "pending_provisioned"]);

/** Visitors of a connected bare domain go to its www address, or of www to the bare one (domain_alias; 302,
 *  not cached: it can change), keeping path and query. null when the hostname is no alias we serve.
 *  For the custom hostname routing in worker.ts. */
export async function aliasRedirect(env: Env, hostname: string, url: URL): Promise<Response | null> {
  const alias = await getAliasByHostname(env.DB, hostname);
  if (!alias || !alias.verified_at || !alias.cf_id || !alias.status || !SERVE_STATUSES.has(alias.status)) return null;
  const primary = await getRow(env.DB, alias.primary_hostname);
  if (!primary) return null;
  return new Response(null, {
    status: 302,
    headers: { Location: `https://${primary.hostname}${url.pathname}${url.search}`, "Cache-Control": "no-store" },
  });
}

/** SQL: this company is the catch-all row `c`'s own, or another one of the
 *  same owner now (an app that moved took its catch-all along, before the
 *  domain itself: domain-manage.ts). One of the two handed over or deleted:
 *  no longer. */
const SAME_OWNER_SQL = (company: string) =>
  `(${company} = c.company_id OR EXISTS (SELECT 1 FROM "company" za JOIN "company" zb ON zb.user_id = za.user_id WHERE za.id = ${company} AND zb.id = c.company_id))`;

/** SQL: the catch-all row `c`'s zone still belongs to its company, or to
 *  another one of the same owner (the same proof as zoneOwner, read on
 *  every request). The IN is domain_registration_live's own: with it
 *  SQLite finds the domain in that index, not among all registered ones. */
export const OWNED_SQL = `(EXISTS (SELECT 1 FROM domain_registration r WHERE r.domain = c.zone AND ${SAME_OWNER_SQL("r.company_id")} AND r.state = 'registered' AND r.state IN ('checkout', 'paid', 'registering', 'registered') AND r.sandbox = 0)
  OR EXISTS (SELECT 1 FROM owned_zone o WHERE o.zone = c.zone AND ${SAME_OWNER_SQL("o.company_id")}))`;

/** Reads before migration 0103 is applied: as if there were no catch-all
 *  (the routing, the domain page and connectDomain keep working) */
export function beforeMigration<T>(fallback: T) {
  return (e: unknown): T => {
    if (/no such table/i.test(String(e))) return fallback;
    throw e;
  };
}

/** The app a hostname goes to by its zone's catch-all: one level below a
 *  zone with a catch-all whose owner still has the zone (never www, the
 *  zone itself or deeper names). worker.ts asks only after no address was
 *  assigned explicitly. */
export async function catchallTarget(db: D1Database, hostname: string): Promise<{ companyId: string; app: string; env: "production" } | null> {
  const h = hostname.toLowerCase();
  const dot = h.indexOf(".");
  if (dot <= 0) return null;
  const label = h.slice(0, dot);
  const zone = h.slice(dot + 1);
  if (label === "www" || !zone.includes(".")) return null;
  const row = await db
    .prepare(`SELECT c.company_id, c.app_name FROM domain_catchall c JOIN "company" k ON k.id = c.company_id WHERE c.zone = ? AND c.state != 'removing' AND ${OWNED_SQL}`)
    .bind(zone)
    .first<{ company_id: string; app_name: string }>()
    .catch(beforeMigration(null));
  return row ? { companyId: row.company_id, app: row.app_name, env: "production" } : null;
}

