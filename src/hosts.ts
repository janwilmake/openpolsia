// The two domains of OpenPolsia, and nothing else (no imports: the pages,
// app-address.ts and the tests use it as it is).
//
// - PLATFORM_DOMAIN, openpolsia.com: OpenPolsia itself. The home page, the
//   dashboard and its sign-in (the Better Auth session cookie, host-only on
//   openpolsia.com), the admin, the API, webhooks (Stripe, Stripe Connect,
//   Resend), the images and files APIs, stripe.openpolsia.com (stripe-proxy.ts),
//   the repos hosts <slug>-repos.openpolsia.com (repos-host.ts: pages that
//   OpenPolsia renders, never the company's own active content),
//   fallback.openpolsia.com (the Cloudflare for SaaS fallback origin that
//   founders' own domains point to) and OpenPolsia's own email (noreply@,
//   monitor@).
// - SITES_DOMAIN, openpolsia.app: what companies publish. The website at
//   <slug>.openpolsia.app, the other apps at <app>--<slug>.openpolsia.app and
//   previews at <app>--preview-<token>--<slug>.openpolsia.app (apps.ts,
//   app-address.ts), and company email, <slug>@openpolsia.app (companyAddress).
//   The bare openpolsia.app (and www) goes to openpolsia.com.
//
// Company websites and apps run code the AI wrote. On a registrable domain of
// their own they are cross-site to openpolsia.com: they can't read or set
// cookies for it, browsers send Sec-Fetch-Site: cross-site from them, and
// SameSite cookies of the dashboard and the repos hosts aren't sent along.
// A company host on openpolsia.com (<slug>.openpolsia.com, ...) serves
// nothing any more (404, worker.ts): no redirect, no second address.
//
// Both are set here, in code, not as a wrangler var: the routes in
// wrangler.json (zone openpolsia.app) and these names must agree, and the
// pages, prompts and pure helpers that build addresses have no env.
// wrangler dev serves sites on *.localhost.localhost (LOCAL_SITES_DOMAIN).

export const PLATFORM_DOMAIN = "openpolsia.com";
export const SITES_DOMAIN = "openpolsia.app";
/** wrangler dev: <slug>.localhost.localhost:8787 and so on */
export const LOCAL_SITES_DOMAIN = "localhost.localhost";

/** Companies made before this had their addresses on openpolsia.com (the AI
 *  is told the old ones no longer work, apps.ts promptSection). Set a few
 *  days after the deploy of the move: a company made in between gets one
 *  harmless line too many. */
export const SITES_MOVED_AT = "2026-12-02T12:00:00Z";

/** openpolsia.com or a host under it. */
export function onPlatformDomain(hostname: string): boolean {
  const h = String(hostname || "").toLowerCase().replace(/\.$/, "");
  return h === PLATFORM_DOMAIN || h.endsWith("." + PLATFORM_DOMAIN);
}

/** openpolsia.app or a host under it. */
export function onSitesDomain(hostname: string): boolean {
  const h = String(hostname || "").toLowerCase().replace(/\.$/, "");
  return h === SITES_DOMAIN || h.endsWith("." + SITES_DOMAIN);
}

/** OpenPolsia's own: openpolsia.com, openpolsia.app or a host under
 *  either. Never a founder's own domain, "*" zone or email domain
 *  (domains.ts normalizeHostname, domain-wildcard.ts zoneOf). */
export function isOpenPolsiaHost(hostname: string): boolean {
  return onPlatformDomain(hostname) || onSitesDomain(hostname);
}

/** openpolsia.app itself or www.openpolsia.app: no company's, sent on to
 *  openpolsia.com (worker.ts). */
export function isSitesApex(hostname: string): boolean {
  const h = String(hostname || "").toLowerCase().replace(/\.$/, "");
  return h === SITES_DOMAIN || h === "www." + SITES_DOMAIN;
}

/** The one label of a company host, <label>.openpolsia.app (or
 *  <label>.localhost.localhost in wrangler dev), else null. Deeper names
 *  (a.b.openpolsia.app) are no company host. */
export function siteLabel(hostname: string): string | null {
  const h = String(hostname || "").toLowerCase().replace(/\.$/, "");
  for (const d of [SITES_DOMAIN, LOCAL_SITES_DOMAIN]) {
    if (!h.endsWith("." + d)) continue;
    const label = h.slice(0, -d.length - 1);
    return /^[a-z0-9_-]+$/.test(label) ? label : null;
  }
  return null;
}

/** The website's host on the sites domain. */
export function siteHostOf(slug: string): string {
  return `${slug}.${SITES_DOMAIN}`;
}

/** A company's email address, <slug>@openpolsia.app: the AI sends from it
 *  (Resend, domain openpolsia.app) and receives on it (Cloudflare Email
 *  Routing on the openpolsia.app zone, worker.ts email()). OpenPolsia's own
 *  mail (noreply@, monitor@) stays on openpolsia.com; <slug>@openpolsia.com
 *  receives nothing any more. */
export function companyAddress(slug: string): string {
  return `${slug}@${SITES_DOMAIN}`;
}

/** The company slug an inbound address is for: <slug>@openpolsia.app only
 *  (any case), else null. */
export function slugOfCompanyAddress(address: string): string | null {
  const a = String(address || "").trim().toLowerCase();
  const at = a.lastIndexOf("@");
  if (at <= 0 || a.slice(at + 1).replace(/\.$/, "") !== SITES_DOMAIN) return null;
  return a.slice(0, at);
}
