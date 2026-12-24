// The domains of OpenPolsia, and nothing else (only brand.ts is imported,
// which imports nothing: the pages, app-address.ts and the tests use it as
// it is).
//
// Two brands, one product (brand.ts): Firmkit's firmkit.ai (and its former
// firmkit.cc, brand.ts formerSiteDomains) is a second PLATFORM_DOMAIN (its site, /mcp and OAuth; the dashboard sign-in on its
// own host) and firmkit.cloud a second SITES_DOMAIN (every company's apps
// answer on both: <slug>.openpolsia.app and <slug>.firmkit.cloud are the
// same app, no redirect). The checks below take every brand's domains; the
// constants PLATFORM_DOMAIN and SITES_DOMAIN stay OpenPolsia's.
//
// - PLATFORM_DOMAIN, openpolsia.com: OpenPolsia itself. The home page, the
//   dashboard and its sign-in (the Better Auth session cookie, host-only on
//   openpolsia.com), the admin, the API, webhooks (Stripe, Stripe Connect,
//   Resend), the images and files APIs, the repo pages /repo/<slug>/<repo>
//   (on firmkit.ai too), stripe.openpolsia.com (stripe-proxy.ts), the raw
//   hosts <slug>-repos.openpolsia.com (repos-host.ts: repo files, never as
//   active content, the old clone address and redirects to /repo/),
//   fallback.openpolsia.com (the Cloudflare for SaaS fallback origin that
//   founders' own domains point to) and OpenPolsia's own email (noreply@,
//   monitor@).
// - SITES_DOMAIN, openpolsia.app: what companies publish. The website at
//   <slug>.openpolsia.app, the other apps at <app>--<slug>.openpolsia.app and
//   previews at <app>--preview-<token>--<slug>.openpolsia.app (apps.ts,
//   app-address.ts), and company email, <slug>@openpolsia.app (companyAddress;
//   a Firmkit company's is <slug>@firmkit.cloud, and both receive).
//   The bare openpolsia.app (and www) goes to openpolsia.com.
//
// Company websites and apps run code the AI wrote. On a registrable domain of
// their own they are cross-site to openpolsia.com: they can't read or set
// cookies for it, browsers send Sec-Fetch-Site: cross-site from them, and
// SameSite cookies of the dashboard aren't sent along.
// A company host on openpolsia.com (<slug>.openpolsia.com, ...) serves
// nothing any more (404, worker.ts): no redirect, no second address.
//
// Both are set here, in code, not as a wrangler var: the routes in
// wrangler.json (zone openpolsia.app) and these names must agree, and the
// pages, prompts and pure helpers that build addresses have no env.
// wrangler dev serves sites on *.localhost.localhost (LOCAL_SITES_DOMAIN).

import { ALL_BRANDS, DEFAULT_BRAND, brandMail, siteHostsOf, type Brand } from "./brand";

export const PLATFORM_DOMAIN = DEFAULT_BRAND.siteDomain;
export const SITES_DOMAIN = DEFAULT_BRAND.appsDomain;
/** Every brand's site domain, former ones too (openpolsia.com, firmkit.ai,
 *  firmkit.cc) */
export const PLATFORM_DOMAINS: readonly string[] = ALL_BRANDS.flatMap(siteHostsOf);
/** Every brand's apps domain (openpolsia.app, firmkit.cloud) */
export const SITES_DOMAINS: readonly string[] = ALL_BRANDS.map((b) => b.appsDomain);
/** wrangler dev: <slug>.localhost.localhost:8787 and so on */
export const LOCAL_SITES_DOMAIN = "localhost.localhost";
/** Where an agent trial nobody claimed yet shows its previews, and nowhere
 *  else (mcp-trial.ts): <app>--preview-<token>--co-<id>.firmkit.dev. A
 *  registrable domain of its own, so phishing on an anonymous trial can't
 *  get openpolsia.app or firmkit.cloud (every founder's sites) flagged;
 *  it can be dropped if it is. Not one of SITES_DOMAINS: no company's
 *  website or live app is ever served there, and the apex and any other
 *  name are 404. HSTS-preloaded (.dev): https only. No cookie is ever set
 *  on the parent firmkit.dev (the interstitial's is host-only, app-serve.ts;
 *  apps' Domain= cookies are dropped, adjustHeaders). */
export const TRIAL_SITES_DOMAIN = "firmkit.dev";

/** Companies made before this had their addresses on openpolsia.com (the AI
 *  is told the old ones no longer work, apps.ts promptSection). Set a few
 *  days after the deploy of the move: a company made in between gets one
 *  harmless line too many. */
export const SITES_MOVED_AT = "2026-12-02T12:00:00Z";

const clean = (hostname: string) => String(hostname || "").toLowerCase().replace(/\.$/, "");
const onAny = (h: string, domains: readonly string[]) => domains.some((d) => h === d || h.endsWith("." + d));

/** openpolsia.com, firmkit.ai, firmkit.cc or a host under one. */
export function onPlatformDomain(hostname: string): boolean {
  return onAny(clean(hostname), PLATFORM_DOMAINS);
}

/** A brand's site itself (openpolsia.com, firmkit.ai, firmkit.cc): where its pages,
 *  /mcp and OAuth are. Not www (worker.ts sends www on) or a subdomain. */
export function isPlatformApex(hostname: string): boolean {
  return PLATFORM_DOMAINS.includes(clean(hostname));
}

/** openpolsia.app, firmkit.cloud, the trials' firmkit.dev, or a host under
 *  one: where companies' content is (never a founder's own domain, an
 *  outbound fetch target or a bash target). */
export function onSitesDomain(hostname: string): boolean {
  return onAny(clean(hostname), [...SITES_DOMAINS, TRIAL_SITES_DOMAIN]);
}

/** firmkit.dev or a host under it (TRIAL_SITES_DOMAIN). */
export function onTrialSitesDomain(hostname: string): boolean {
  return onAny(clean(hostname), [TRIAL_SITES_DOMAIN]);
}

/** The one label of a trial preview host, <label>.firmkit.dev, else null. */
export function trialSiteLabel(hostname: string): string | null {
  const h = clean(hostname);
  if (!h.endsWith("." + TRIAL_SITES_DOMAIN)) return null;
  const label = h.slice(0, -TRIAL_SITES_DOMAIN.length - 1);
  return /^[a-z0-9_-]+$/.test(label) ? label : null;
}

/** OpenPolsia's own: openpolsia.com, openpolsia.app or a host under
 *  either. Never a founder's own domain, "*" zone or email domain
 *  (domains.ts normalizeHostname, domain-wildcard.ts zoneOf). */
export function isOpenPolsiaHost(hostname: string): boolean {
  return onPlatformDomain(hostname) || onSitesDomain(hostname);
}

/** openpolsia.app or firmkit.cloud itself, or its www: no company's, sent
 *  on to the brand's site (worker.ts). */
export function isSitesApex(hostname: string): boolean {
  const h = clean(hostname);
  return SITES_DOMAINS.some((d) => h === d || h === "www." + d);
}

/** The one label of a company host, <label>.openpolsia.app or
 *  <label>.firmkit.cloud (or <label>.localhost.localhost in wrangler dev),
 *  else null. Deeper names (a.b.openpolsia.app) are no company host. */
export function siteLabel(hostname: string): string | null {
  const h = clean(hostname);
  for (const d of [...SITES_DOMAINS, LOCAL_SITES_DOMAIN]) {
    if (!h.endsWith("." + d)) continue;
    const label = h.slice(0, -d.length - 1);
    return /^[a-z0-9_-]+$/.test(label) ? label : null;
  }
  return null;
}

/** The website's host on an apps domain (the company's brand's: see
 *  brand.ts; OpenPolsia's when not given). */
export function siteHostOf(slug: string, sitesDomain: string = SITES_DOMAIN): string {
  return `${slug}.${sitesDomain}`;
}

/** Every brand's company mail domain (openpolsia.app, firmkit.cloud): each
 *  receives for every company (brand.ts brandMail). */
export const COMPANY_MAIL_DOMAINS: readonly string[] = ALL_BRANDS.map((b) => brandMail(b).companyMailDomain);

/** A company's email address on its brand's mail domain (brand.ts
 *  brandMail): <slug>@openpolsia.app, <slug>@firmkit.cloud for a Firmkit
 *  company. The AI sends from it (Resend, a sending domain per brand) and
 *  receives on it (Cloudflare Email Routing on each zone, worker.ts
 *  email()). OpenPolsia's own mail (noreply@, monitor@) is on the brand's
 *  site; <slug>@openpolsia.com receives nothing any more. */
export function companyAddress(slug: string, brand: Brand = DEFAULT_BRAND): string {
  return `${slug}@${brandMail(brand).companyMailDomain}`;
}

/** The company's address on every brand's mail domain: all are its own
 *  (mail from them is never answered, inbound-mail.ts). */
export function companyAddresses(slug: string): string[] {
  return ALL_BRANDS.map((b) => companyAddress(slug, b));
}

/** The EU twin of a company mail domain: eu.openpolsia.app, eu.firmkit.cloud.
 *  An EU company's shared address goes out from its twin
 *  (<slug>@eu.openpolsia.app), a sending domain in Resend's EU region, once
 *  RESEND_EU_DOMAINS names it (eu-mail.ts); Reply-To stays the address
 *  above. "eu" is a reserved slug (slugs.ts): no company's site is on it. */
export const EU_MAIL_LABEL = "eu";
export const euMailDomainOf = (domain: string): string => `${EU_MAIL_LABEL}.${domain}`;
export const EU_COMPANY_MAIL_DOMAINS: readonly string[] = COMPANY_MAIL_DOMAINS.map(euMailDomainOf);

/** The company's address on every brand's EU twin: its own too (mail from
 *  them is never answered, inbound-mail.ts), but never a `from` to ask for. */
export function euCompanyAddresses(slug: string): string[] {
  return EU_COMPANY_MAIL_DOMAINS.map((d) => `${slug}@${d}`);
}

/** The company slug an inbound address is for: <slug>@openpolsia.app or
 *  <slug>@firmkit.cloud (any case; one slug is one company on either), or
 *  the same on an EU twin (<slug>@eu.openpolsia.app: when Cloudflare Email
 *  Routing is on for the subdomain), else null. */
export function slugOfCompanyAddress(address: string): string | null {
  const a = String(address || "").trim().toLowerCase();
  const at = a.lastIndexOf("@");
  const domain = a.slice(at + 1).replace(/\.$/, "");
  if (at <= 0 || !(COMPANY_MAIL_DOMAINS.includes(domain) || EU_COMPANY_MAIL_DOMAINS.includes(domain))) return null;
  return a.slice(0, at);
}

/** <slug>+social@ is <slug>@: the address the social link gave for new
 *  accounts at the networks until 18 Dec 2026. Their mail keeps arriving in
 *  the company's inbox like any other (worker.ts email()). */
export function untagSignup(address: string): string {
  const a = String(address || "").trim();
  return a.replace(/\+social(?=@[^@]*$)/i, "");
}
