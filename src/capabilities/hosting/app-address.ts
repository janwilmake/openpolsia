// Where an app is for people: its own domain once that domain is active,
// else its openpolsia.app address (SITES_DOMAIN, hosts.ts).
//
// An app environment (production or preview) can have several own domains
// (custom_domain, see domains.ts and domain-setup.ts); each serves it, and
// its main one (is_primary; none marked: the oldest) is its address for
// people. When the main one isn't active, the next active one is. Once it is active
// (proven, created at Cloudflare, and Cloudflare said within the last
// ACTIVE_TRUSTED_MS that the hostname and its certificate are active; the
// cron reads live domains again hourly) it is the app's only address:
// - the openpolsia.app address of that app environment redirects there,
//   path and query kept (app-edge.ts: 301 for the live app, 302 for a
//   preview, and a preview only after its secret token was checked; only
//   GET and HEAD, see sentToOwnDomain);
// - the dashboard, the AI's prompt, tool results, cards and emails name
//   the own domain, not the openpolsia.app address.
// While the domain is pending or failed, nothing changes: the openpolsia.app
// address keeps working and is the one shown. The domain setup itself
// (Cloudflare's checks, the domain page, DNS) never goes through the
// openpolsia.app address of the app, so the redirect doesn't touch it.
//
// Only hosts.ts is imported (it has no imports itself): the pages,
// images.ts and the tests use it as it is.

import { SITES_DOMAIN } from "../../platform/hosts";

export type AddressEnv = "production" | "preview";

/** The main app: the website, live at <slug>.openpolsia.app (MAIN_APP in apps.ts). */
const WEBSITE = "site";

/** The fields of a custom_domain row that say whether it is active. */
export interface DomainLike {
  hostname: string;
  app_name: string | null;
  env: string | null;
  verified_at: string | null;
  cf_id: string | null;
  status: string | null;
  ssl_status: string | null;
  /** When Cloudflare was last read for it (a failed read leaves it) */
  updated_at?: string | null;
  /** 1: the app environment's main address (domains.ts) */
  is_primary?: number | null;
}

/** SQL ORDER BY: each app environment's main address first (PRIMARY_ORDER
 *  in domains.ts; not imported: this file imports only hosts.ts) */
const MAIN_FIRST = "COALESCE(is_primary, 0) DESC, created_at, hostname";
/** SQL: the founder's own rows, never a hostname an app added for one of its
 *  users (FOUNDER_ROW in hostname.ts; migration 0146): those are never an
 *  app's address for people */
const FOUNDERS = "added_by IS NULL";

/** An "active" row is trusted this long after Cloudflare last said so. The
 *  cron reads live domains again about hourly (recheckLiveDomains in
 *  domain-setup.ts); when it can't, the redirect stops after this rather
 *  than send visitors to a host that may be dead. */
export const ACTIVE_TRUSTED_MS = 6 * 60 * 60_000;

/** The own domains that are active, by app and environment. */
export type OwnDomains = Record<string, Partial<Record<AddressEnv, string>>>;

/** Cloudflare hostname statuses of a live domain: active, and active while
 *  Cloudflare redeploys it (still served). Pending ones serve too, but
 *  aren't live yet. */
export const LIVE_STATUSES = ["active", "active_redeploying"];

/** Active: proven, created at Cloudflare, hostname and certificate active
 *  (the same "live" as the domain page and the dashboard pill), and
 *  Cloudflare said so within ACTIVE_TRUSTED_MS. */
export function isActiveDomain(row: DomainLike, now = Date.now()): boolean {
  const checked = Date.parse(row.updated_at || "");
  return (
    !!row.verified_at &&
    !!row.cf_id &&
    LIVE_STATUSES.includes(row.status || "") &&
    row.ssl_status === "active" &&
    Number.isFinite(checked) &&
    now - checked < ACTIVE_TRUSTED_MS
  );
}

/** rows: the main addresses first (MAIN_FIRST); sorted here again, so a
 *  caller's order doesn't matter. */
export function ownDomainsOf(rows: DomainLike[], now = Date.now()): OwnDomains {
  const out: OwnDomains = {};
  const sorted = [...rows].sort((a, b) => (b.is_primary ? 1 : 0) - (a.is_primary ? 1 : 0));
  for (const r of sorted) {
    if (!isActiveDomain(r, now)) continue;
    const app = r.app_name || WEBSITE;
    const env: AddressEnv = r.env === "preview" ? "preview" : "production";
    (out[app] ||= {})[env] ||= r.hostname;
  }
  return out;
}

/** The own domain of each live app, live or not yet (app -> hostname):
 *  a live app whose domain isn't live yet isn't offered to search engines
 *  on its openpolsia.app address (apps.ts promote). */
export async function ownDomainHosts(db: D1Database | undefined, companyId: string): Promise<Record<string, string>> {
  if (!db || !companyId) return {};
  try {
    const sql = (founders: string) => `SELECT hostname, app_name, env FROM custom_domain WHERE company_id = ? AND env = 'production' ${founders} ORDER BY ${MAIN_FIRST}`;
    const { results } = await db
      .prepare(sql(`AND ${FOUNDERS}`))
      .bind(companyId)
      .all<DomainLike>()
      .catch((e) => (before0146(e) ? db.prepare(sql("")).bind(companyId).all<DomainLike>() : Promise.reject(e)));
    const out: Record<string, string> = {};
    for (const r of results || []) if ((r.env || "production") === "production") out[r.app_name || WEBSITE] ||= r.hostname;
    return out;
  } catch (e) {
    console.error("own domain hosts not read", String(e).slice(0, 200));
    return {};
  }
}

/** The rows ownDomainsOf needs; companyId: SQL, "?" or a subquery */
export const ACTIVE_DOMAINS_SQL = (companyId: string, founders = `AND ${FOUNDERS}`) =>
  `SELECT hostname, app_name, env, verified_at, cf_id, status, ssl_status, updated_at, is_primary FROM custom_domain WHERE company_id = ${companyId} AND status IN ('active', 'active_redeploying') AND ssl_status = 'active' ${founders} ORDER BY ${MAIN_FIRST}`;
/** A read made before migration 0146 is applied (no added_by yet): asked
 *  again without it, every row then being the founder's. A deploy before
 *  the migration never takes the own domains down. */
const before0146 = (e: unknown) => /no such column/i.test(String(e));

/** A company's active own domains (empty when D1 can't be read: the
 *  openpolsia.app addresses are used then). */
export async function activeOwnDomains(db: D1Database | undefined, companyId: string): Promise<OwnDomains> {
  if (!db || !companyId) return {};
  try {
    const { results } = await db
      .prepare(ACTIVE_DOMAINS_SQL("?"))
      .bind(companyId)
      .all<DomainLike>()
      .catch((e) => (before0146(e) ? db.prepare(ACTIVE_DOMAINS_SQL("?", "")).bind(companyId).all<DomainLike>() : Promise.reject(e)));
    return ownDomainsOf(results || []);
  } catch (e) {
    console.error("own domains not read", String(e).slice(0, 200));
    return {};
  }
}

/** assignDomain (domain-wildcard.ts): at most this many new addresses a day per company */
export const ASSIGN_DAILY_LIMIT = 10;

/** The company's own domains for subdomains (the AI's prompt): those with
 *  a working "*" (assignDomain puts an app on a subdomain there), and
 *  the other domains of its addresses (the founder ticks "*" once). */
export interface OwnZones {
  wildcard: string[];
  without: string[];
}

export async function ownZones(db: D1Database | undefined, companyId: string): Promise<OwnZones> {
  if (!db || !companyId) return { wildcard: [], without: [] };
  try {
    const [w, d] = await Promise.all([
      db.prepare("SELECT zone, verified_at, dns_ok_at FROM domain_wildcard WHERE company_id = ? ORDER BY created_at").bind(companyId).all<{ zone: string; verified_at: string | null; dns_ok_at: string | null }>(),
      db.prepare("SELECT DISTINCT zone FROM custom_domain WHERE company_id = ? AND zone IS NOT NULL").bind(companyId).all<{ zone: string }>()
    ]);
    const all = w.results || [];
    return {
      wildcard: all.filter((x) => x.verified_at && x.dns_ok_at).map((x) => x.zone),
      without: (d.results || []).map((x) => x.zone).filter((z) => !all.some((x) => x.zone === z))
    };
  } catch (e) {
    console.error("own zones not read", String(e).slice(0, 200));
    return { wildcard: [], without: [] };
  }
}

/** The OpenPolsia address of an app environment, on openpolsia.app (or the
 *  apps domain of the company's brand, firmkit.cloud: brand.ts; every app
 *  answers on both): the website's live version is the company subdomain
 *  itself; a preview has its secret token in the host. (openpolsia.com
 *  serves no company content: see hosts.ts.) */
export function platformAppUrl(name: string, slug: string, env: AddressEnv, token?: string | null, sitesDomain: string = SITES_DOMAIN): string {
  if (name === WEBSITE && env === "production") return `https://${slug}.${sitesDomain}`;
  return `https://${name}${env === "preview" ? `--preview-${token || "<token>"}` : ""}--${slug}.${sitesDomain}`;
}

/** Where people find this app environment: its own domain when active,
 *  else its address on the company's apps domain. */
export function appAddress(name: string, slug: string, env: AddressEnv, token?: string | null, own?: OwnDomains | null, sitesDomain?: string): string {
  const host = own?.[name]?.[env];
  return host ? `https://${host}` : platformAppUrl(name, slug, env, token, sitesDomain);
}

/** The website's live address (the company's own domain when active). */
export function websiteAddress(slug: string, own?: OwnDomains | null, sitesDomain?: string): string {
  return appAddress(WEBSITE, slug, "production", null, own, sitesDomain);
}

/** Which requests to an openpolsia.app address are sent to the own domain:
 *  page loads (GET or HEAD; a browser's navigation, or a client that says
 *  nothing, like curl or a crawler). Everything else is still answered
 *  there: a form posted from a page loaded before, a third-party webhook
 *  set up with the old address (most webhook senders don't follow
 *  redirects, and a 301 turns a POST into a GET without its body), a
 *  WebSocket, an API call with credentials (Authorization) or from another
 *  page (Origin; a redirect would drop the header or need CORS), and a
 *  browser's fetch, image or script load (Sec-Fetch-Mode other than
 *  navigate). */
export function sentToOwnDomain(request: Request): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const h = request.headers;
  if ((h.get("upgrade") || "").toLowerCase() === "websocket") return false;
  if (h.has("authorization") || h.has("origin")) return false;
  const mode = h.get("sec-fetch-mode");
  return !mode || mode === "navigate";
}

/** The redirect from an openpolsia.app address to the own domain, path and
 *  query kept: 301 for a live app (its one address from now on; cached by
 *  browsers for 5 minutes, so removing the domain takes effect soon), 302
 *  for a preview (a preview domain is often removed again). twin: from x
 *  to www.x or back (the main one of the two can flip, and a kept 301
 *  would then loop): 301, never cached. */
export function ownDomainRedirect(request: Request, hostname: string, env: AddressEnv, twin = false): Response {
  const u = new URL(request.url);
  const status = env === "production" ? 301 : 302;
  return new Response(null, {
    status,
    headers: {
      Location: `https://${hostname}${u.pathname}${u.search}`,
      "Cache-Control": env === "production" && !twin ? "public, max-age=300" : "no-store",
      // A client that doesn't say it navigates may be a script: it can follow
      "Access-Control-Allow-Origin": "*"
    }
  });
}
