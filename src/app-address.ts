// Where an app is for people: its own domain once that domain is active,
// else its openpolsia.com address.
//
// An app environment (production or preview) has at most one own domain
// (custom_domain, see domains.ts and domain-setup.ts). Once it is active
// (proven, created at Cloudflare, and Cloudflare says the hostname and its
// certificate are active) it is the app's only address:
// - the openpolsia.com address of that app environment redirects there,
//   path and query kept (app-edge.ts: 301 for the live app, 302 for a
//   preview, and a preview only after its secret token was checked; only
//   GET and HEAD, see sentToOwnDomain);
// - the dashboard, the AI's prompt, tool results, cards and emails name
//   the own domain, not the openpolsia.com address.
// While the domain is pending or failed, nothing changes: the openpolsia.com
// address keeps working and is the one shown. The domain setup itself
// (Cloudflare's checks, the domain page, DNS) never goes through the
// openpolsia.com address of the app, so the redirect doesn't touch it.
//
// No imports: the pages, images.ts and the tests use it as it is.

export type AddressEnv = "production" | "preview";

/** The main app: the website, live at <slug>.openpolsia.com (MAIN_APP in apps.ts). */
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
}

/** The own domains that are active, by app and environment. */
export type OwnDomains = Record<string, Partial<Record<AddressEnv, string>>>;

/** Active: proven, created at Cloudflare, hostname and certificate active
 *  (the same "live" as the domain page and the dashboard pill). */
export function isActiveDomain(row: DomainLike): boolean {
  return !!row.verified_at && !!row.cf_id && row.status === "active" && row.ssl_status === "active";
}

export function ownDomainsOf(rows: DomainLike[]): OwnDomains {
  const out: OwnDomains = {};
  for (const r of rows) {
    if (!isActiveDomain(r)) continue;
    const app = r.app_name || WEBSITE;
    const env: AddressEnv = r.env === "preview" ? "preview" : "production";
    (out[app] ||= {})[env] ||= r.hostname;
  }
  return out;
}

/** A company's active own domains (empty when D1 can't be read: the
 *  openpolsia.com addresses are used then). */
export async function activeOwnDomains(db: D1Database | undefined, companyId: string): Promise<OwnDomains> {
  if (!db || !companyId) return {};
  try {
    const { results } = await db
      .prepare(
        "SELECT hostname, app_name, env, verified_at, cf_id, status, ssl_status FROM custom_domain WHERE company_id = ? AND status = 'active' AND ssl_status = 'active' ORDER BY created_at"
      )
      .bind(companyId)
      .all<DomainLike>();
    return ownDomainsOf(results || []);
  } catch (e) {
    console.error("own domains not read", String(e).slice(0, 200));
    return {};
  }
}

/** The openpolsia.com address of an app environment: the website's live
 *  version is the company subdomain itself; a preview has its secret token
 *  in the host. */
export function platformAppUrl(name: string, slug: string, env: AddressEnv, token?: string | null): string {
  if (name === WEBSITE && env === "production") return `https://${slug}.openpolsia.com`;
  return `https://${name}${env === "preview" ? `--preview-${token || "<token>"}` : ""}--${slug}.openpolsia.com`;
}

/** Where people find this app environment: its own domain when active,
 *  else its openpolsia.com address. */
export function appAddress(name: string, slug: string, env: AddressEnv, token?: string | null, own?: OwnDomains | null): string {
  const host = own?.[name]?.[env];
  return host ? `https://${host}` : platformAppUrl(name, slug, env, token);
}

/** The website's live address (the company's own domain when active). */
export function websiteAddress(slug: string, own?: OwnDomains | null): string {
  return appAddress(WEBSITE, slug, "production", null, own);
}

/** Which requests to an openpolsia.com address are sent to the own domain:
 *  what people open (GET, HEAD). Others (a form posted from a page loaded
 *  before, a third-party webhook set up with the old address) are still
 *  answered there: most webhook senders don't follow redirects, and a 301
 *  turns a browser's POST into a GET without its body. */
export function sentToOwnDomain(request: Request): boolean {
  return request.method === "GET" || request.method === "HEAD";
}

/** The redirect from an openpolsia.com address to the own domain, path and
 *  query kept: 301 for a live app (its one address from now on; cached by
 *  browsers for 5 minutes, so removing the domain takes effect soon), 302
 *  for a preview (a preview domain is often removed again). */
export function ownDomainRedirect(request: Request, hostname: string, env: AddressEnv): Response {
  const u = new URL(request.url);
  const status = env === "production" ? 301 : 302;
  return new Response(null, { status, headers: { Location: `https://${hostname}${u.pathname}${u.search}`, "Cache-Control": env === "production" ? "public, max-age=300" : "no-store" } });
}
