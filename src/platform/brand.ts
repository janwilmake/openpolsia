// The brands: OpenPolsia and Firmkit, the same product under two names
// (Firmkit company files: research/rename-firmkit.md, step 1: both names work). One worker, one
// database, the same logo; what differs is the name and the domains.
//
// Which brand a text uses:
// - A page or an MCP answer: the host it was asked on (siteBrandOf):
//   firmkit.ai (and the former firmkit.cc) is Firmkit, openpolsia.com (and
//   anything else) OpenPolsia.
//   Also the app and website addresses in MCP answers (tool results,
//   views): on that brand's apps domain (CompanyApps.shownOn), whatever
//   the company's brand; both apps domains serve every company's apps.
// - What can't know the host (an email from the cron, the company AI's
//   prompt, the dashboard): the brand stored on the company (company.brand,
//   set from the founder's user.brand when the company is made, or Firmkit
//   for one made over firmkit.ai; user.brand is the host the founder
//   signed up on). NULL is OpenPolsia (migration 0047).
//
// Texts are written once, naming OpenPolsia; brandText turns them into
// another brand's on the way out. For OpenPolsia it changes nothing, so
// openpolsia.com stays exactly as it was. Only text we wrote is branded,
// never data: whole static pages (the landing page, pricing, terms), MCP
// tool, skill and view texts, platform emails; a page with request or stored
// data in it (the consent page, confirm pages, the signed-in pages, the domain
// page) brands its template only (brandTemplate), and tool results are
// left as they are (their links' texts name the link's host: linkSite).
//
// Mail follows the brand too (brandMail): OpenPolsia's own mail to a
// founder comes from noreply@<mailDomain> (noreply@firmkit.ai for a Firmkit
// company: a domain verified at Resend), and the company's from <slug>@<apps domain>. Every company
// receives on every brand's address (<slug>@openpolsia.app and
// <slug>@firmkit.cloud are one inbox); only the default From differs.
//
// A site that moved (firmkit.cc to firmkit.ai, 9 December 2026): the old
// host stays one of the brand's sites (formerSiteDomains). Browser page
// GETs there go to the new one (formerSiteRedirect). What stays on it
// (worker.ts FORMER_SITE_KEPT): /mcp and its OAuth server (its own issuer:
// tokens are bound to <issuer>/mcp), the /mcp/... links in MCP answers
// (approve, delete, wallet), /connect/ links, the sign-in
// callbacks registered at Google and Microsoft, emailed sign-in links,
// webhooks, the API, the admin, /app-auth/, /trial. Every other page a
// firmkit.cc connection links to (the dashboard, /billing, /invite,
// /payments-setup, /repo, ...) opens on the new site, whose session is
// its own: the founder signs in there once more. Texts and new links name
// siteDomain. One-time secret links (/mcp/secret/) are new links too
// (currentSiteOrigin); an old one on firmkit.cc opens on the new site in a
// browser, and still takes curl's PUT where it is.
//
// Not a brand's: the internal names (the worker, D1, R2, KV, the
// openpolsia.json settings file (or firmkit.json), x-openpolsia-* headers,
// ui://openpolsia/ views), fallback.openpolsia.com (founders' own domains point there),
// <slug>-repos.openpolsia.com and stripe.openpolsia.com.
//
// No imports: hosts.ts, the pages and the checks use it as it is.

export type BrandId = "openpolsia" | "firmkit";

/** The source code on GitHub, one repo for both brands. Its address until the
 *  move is still in the published terms and privacy versions: it redirects
 *  here as long as nobody makes a repo at that address again. */
export const REPO = "firmkit-ai/firmkit";
export const REPO_URL = `https://github.com/${REPO}`;

export interface Brand {
  id: BrandId;
  /** The product's name in text */
  name: string;
  /** The site, the MCP endpoint (/mcp) and its OAuth server: what texts,
   *  links, emails and the connector URL name */
  siteDomain: string;
  /** Sites the brand had before (firmkit.cc): still served for what clients
   *  hold (/mcp, OAuth, callbacks, webhooks, links), browser pages 301 to
   *  siteDomain (worker.ts formerSiteRedirect). Each its own OAuth issuer. */
  formerSiteDomains: readonly string[];
  /** noreply@<mailDomain>: the brand's platform mail, a domain verified at
   *  Resend (brandMail) */
  mailDomain: string;
  /** Where companies' websites and apps are: <slug>.<appsDomain> */
  appsDomain: string;
  /** The brand's GitHub organization and X account */
  github: string;
  x: string | null;
}

export const BRANDS: Record<BrandId, Brand> = {
  openpolsia: {
    id: "openpolsia",
    name: "OpenPolsia",
    siteDomain: "openpolsia.com",
    formerSiteDomains: [],
    mailDomain: "openpolsia.com",
    appsDomain: "openpolsia.app",
    github: "https://github.com/janwilmake",
    x: null
  },
  firmkit: {
    id: "firmkit",
    name: "Firmkit",
    siteDomain: "firmkit.ai",
    formerSiteDomains: ["firmkit.cc"],
    mailDomain: "firmkit.ai",
    appsDomain: "firmkit.cloud",
    github: "https://github.com/firmkit-ai",
    x: "https://x.com/firmkit_ai"
  }
};

/** What texts are written in, and what an unknown or NULL brand is. */
export const DEFAULT_BRAND: Brand = BRANDS.openpolsia;
export const ALL_BRANDS: Brand[] = Object.values(BRANDS);

/** A number per brand, all 0 to start with */
export type PerBrand = Record<BrandId, number>;
export const perBrand = (): PerBrand => Object.fromEntries(ALL_BRANDS.map((b) => [b.id, 0])) as PerBrand;

/** A stored brand (user.brand, company.brand): NULL or unknown is OpenPolsia. */
export function brandOf(id: string | null | undefined): Brand {
  return Object.prototype.hasOwnProperty.call(BRANDS, String(id)) ? BRANDS[id as BrandId] : DEFAULT_BRAND;
}

/** Every host a brand's site answers on: its site and its former sites. */
export const siteHostsOf = (b: Brand): string[] => [b.siteDomain, ...b.formerSiteDomains];

/** The brand whose site this host is (firmkit.ai, firmkit.cc,
 *  openpolsia.com), or null: www, apps, repos, stripe. and other hosts are
 *  no brand's site. */
export function siteBrandOf(hostname: string): Brand | null {
  const h = String(hostname || "").toLowerCase().replace(/\.$/, "");
  return ALL_BRANDS.find((b) => siteHostsOf(b).includes(h)) || null;
}

/** This host as a brand's site (firmkit.cc stays firmkit.cc), else null:
 *  for what is bound to the host the client used (the OAuth issuer, the
 *  sign-in callback and its cookie), never for texts and new links. */
export function brandSiteHost(hostname: string): string | null {
  const h = String(hostname || "").toLowerCase().replace(/\.$/, "");
  return siteBrandOf(h) ? h : null;
}

/** A former site of a brand (firmkit.cc): the brand, else null. */
export function formerSiteBrandOf(hostname: string): Brand | null {
  const h = String(hostname || "").toLowerCase().replace(/\.$/, "");
  return ALL_BRANDS.find((b) => b.formerSiteDomains.includes(h)) || null;
}

/** An origin for a new link a person opens signed in: a former site's
 *  (firmkit.cc) becomes the brand's site now, where they are signed in; any
 *  other stays as it is. */
export function currentSiteOrigin(origin: string): string {
  const b = URL.canParse(origin) ? formerSiteBrandOf(new URL(origin).hostname) : null;
  return b ? `https://${b.siteDomain}` : origin;
}

/** The brand of a request's host for pages and MCP answers: a brand's site,
 *  else OpenPolsia (wrangler dev on localhost too). */
export function brandOfHost(hostname: string): Brand {
  return siteBrandOf(hostname) || DEFAULT_BRAND;
}

/** Our own company here: no other one takes chat orders under a name like
 *  our brands' (confirm-in-chat.ts orderOf); told by its id, never its name.
 *  The only place with its id: a setting that means it says OURS */
export const OUR_COMPANY_ID = "d80881c8-ef25-4d74-8513-aed68df725d4";
/** Its slug, a reserved one: it goes only from our deleted company to
 *  another company of the same owner (tools/company.ts updateCompany) */
export const OUR_COMPANY_SLUG = "firmkit";
/** Our own company in a setting that lists companies (wrangler.json ADS,
 *  ADS_SHARED_ACCOUNT_COMPANY, WHATSAPP_TEST_COMPANIES). Never a company's
 *  slug or id: those have no "@" */
export const OURS = "@ours";
/** A setting's one entry names this company: by its id, or as OURS */
export const namesCompany = (entry: string, companyId: string): boolean => {
  const e = entry.trim();
  return !!companyId && (e === OURS ? OUR_COMPANY_ID : e) === companyId;
};

/** The brand whose apps domain a host is on (acme.firmkit.cloud: Firmkit),
 *  else null. */
export function appsBrandOf(hostname: string): Brand | null {
  const h = String(hostname || "").toLowerCase().replace(/\.$/, "");
  return ALL_BRANDS.find((b) => h === b.appsDomain || h.endsWith("." + b.appsDomain)) || null;
}

/** The brand stored on a company (company.brand); NULL, unknown or not
 *  readable is OpenPolsia. */
export async function companyBrand(db: D1Database | undefined | null, companyId: string | null | undefined): Promise<Brand> {
  if (!db || !companyId) return DEFAULT_BRAND;
  try {
    const row = await db.prepare(`SELECT brand FROM "company" WHERE id = ?`).bind(companyId).first<{ brand: string | null }>();
    return brandOf(row?.brand);
  } catch {
    return DEFAULT_BRAND;
  }
}

/** Where a brand's mail comes from, the one place the sending domains are
 *  chosen: OpenPolsia's own mail to founders (platformFrom, mail.ts
 *  sendPlatformEmail) and a company's address, <slug>@<companyMailDomain>
 *  (hosts.ts companyAddress; inbound on every brand's, slugOfCompanyAddress).
 *  Each is a sending domain at Resend; companyMailDomain also receives
 *  (Cloudflare Email Routing to this worker, worker.ts email()). ideas: the
 *  daily ideas' sender and their answers (ideas/), on the brand's site. */
export function brandMail(brand: Brand): { platformFrom: string; companyMailDomain: string; ideas: string } {
  return { platformFrom: `noreply@${brand.mailDomain}`, companyMailDomain: brand.appsDomain, ideas: `ideas@${brand.siteDomain}` };
}

const enc = encodeURIComponent;

/**
 * A text written for OpenPolsia, in another brand: the name ("OpenPolsia",
 * "Open Polsia", also URL-encoded), the site (openpolsia.com, also in an
 * encoded URL), the apps domain (acme.openpolsia.app) and with it the
 * company addresses (<slug>@openpolsia.app: the brand's own, brandMail).
 * Left alone: hosts under openpolsia.com (fallback., stripe.,
 * <slug>-repos.), other addresses on openpolsia.com (noreply@) and internal
 * names (openpolsia.json, x-openpolsia-*, ui://openpolsia/, _openpolsia_*).
 * OpenPolsia's own text comes back unchanged. Safe inside JSON: nothing it
 * writes has a quote or a backslash.
 */
export function brandText(text: string, brand: Brand): string {
  if (brand.id === DEFAULT_BRAND.id || !text) return text;
  return inConfig(text, (json) => brandText(json, brand))
    .replace(/https%3A%2F%2Fopenpolsia\.com/gi, enc(`https://${brand.siteDomain}`))
    .replace(/Open(?:%20| )?Polsia(?![\w-])/g, (m) => (m.includes("%20") ? enc(brand.name) : brand.name))
    .replace(/(?<![\w.@-])openpolsia\.com(?![\w-])/g, brand.siteDomain)
    .replace(/(?<=@)openpolsia\.app(?![\w-])/g, brandMail(brand).companyMailDomain)
    .replace(/(?<![\w@-])openpolsia\.app(?![\w-])/g, brand.appsDomain);
}

/** One-click links of some clients (Cursor, LM Studio) carry the server's
 *  entry as ?config=<base64 of its JSON>: `change` on the JSON inside each. */
export const inConfig = (text: string, change: (json: string) => string): string =>
  text.replace(/(?<=[?&;]config=)eyJ[\w+/]+(?:=|%3D)*/g, (all) => {
    try {
      return encodeURIComponent(btoa(change(atob(decodeURIComponent(all)))));
    } catch {
      return all;
    }
  });

/** The site a link is on, for the text around it ("Opens a confirm page on
 *  firmkit.ai", "signed in to Firmkit"): its host and the brand whose site
 *  that is. No origin or not a URL: OpenPolsia's site. */
export function linkSite(origin: string | null | undefined): { host: string; brand: Brand } {
  try {
    const u = new URL(String(origin));
    return { host: u.host, brand: brandOfHost(u.hostname) };
  } catch {
    return { host: DEFAULT_BRAND.siteDomain, brand: DEFAULT_BRAND };
  }
}

/** A template tag for pages that show request or stored data: the
 *  template's own text in the brand, every ${value} exactly as given. A
 *  page's data (a redirect_uri, a held Stripe request, a client's name) is
 *  never rewritten. `t` from brandTemplate(BRANDS.openpolsia) gives what the
 *  untagged template gives. */
export function brandTemplate(brand: Brand): (strings: TemplateStringsArray, ...values: unknown[]) => string {
  return (strings, ...values) => strings.reduce((out, s, i) => out + brandText(s, brand) + (i < values.length ? String(values[i]) : ""), "");
}

/** A JSON value in another brand (brandText on its serialized form). */
export function brandJson<T>(value: T, brand: Brand): T {
  if (brand.id === DEFAULT_BRAND.id) return value;
  return JSON.parse(brandText(JSON.stringify(value), brand)) as T;
}

// OpenPolsia "open box" mark: a friendly face in a rounded box whose
// top-right corner is left open (open source). Firmkit uses it too, for now.

const MARK_PATHS =
  '<path d="M62 10 H22 Q10 10 10 22 V78 Q10 90 22 90 H78 Q90 90 90 78 V38"/>' +
  '<path d="M76 10 H90 V24"/>' +
  '<circle cx="37" cy="45" r="7" fill="currentColor" stroke="none"/>' +
  '<circle cx="63" cy="45" r="7" fill="currentColor" stroke="none"/>' +
  '<path d="M36 64 Q50 74 64 64"/>';

// Favicon: dark ink on light tabs, light ink on dark tabs.
export const FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
  "<style>g{color:#111}@media (prefers-color-scheme: dark){g{color:#e0e0e0}}</style>" +
  '<g fill="none" stroke="currentColor" stroke-width="9" stroke-linecap="round" stroke-linejoin="round">' +
  MARK_PATHS +
  "</g></svg>";

export function faviconResponse(): Response {
  return new Response(FAVICON_SVG, {
    headers: {
      "Content-Type": "image/svg+xml",
      "Cache-Control": "public, max-age=86400"
    }
  });
}
