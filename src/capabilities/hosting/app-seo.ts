// Search engines and the apps (research/tools-roi.md, "SEO basics"):
//
// - robots.txt and sitemap.xml for every app that doesn't ship its own (a
//   file in the version, or a worker that answers the path with anything
//   but a 404). The sitemap lists the version's HTML documents (index.html
//   is "/", about.html "/about") and the "sitemap" paths of openpolsia.json
//   (dynamic routes), on the app's canonical address.
// - Not to be indexed (noindex): previews and apps turned off. An inactive
//   company's apps (a subscriber's company their plan doesn't cover,
//   plan.ts; none under pricing v3) stay findable; only IndexNow skips them. Noindex apps answer X-Robots-Tag: noindex and a robots.txt that
//   disallows everything, also over a robots.txt of their own.
// - Canonical: an app has one address for search engines, its active own
//   domain, else its host on the apps domain of the company's brand. Page
//   loads on another address are already sent to the own domain with a 301
//   (app-address.ts); every other answer on another address (the other
//   brand's host, a fetch, a POST) carries Link: <...>; rel="canonical".
// - IndexNow (Bing, Copilot, Yandex, ...): promoteApp sends the pages that
//   changed to api.indexnow.org, with the company's key, served at
//   /<key>.txt on every address of its apps. In the background, a few a
//   day per company, never in the way of the promote.
// - seoWarnings: what a page misses for search results and link previews
//   (testApp and promoteApp report it; warnings, never errors).
//
// Imports only types from app-serve.ts (which imports this file).

import type { RecordVersion } from "./app-serve";
import { isPrivateFile } from "./app-runtime";
import { sha256Hex } from "../../platform/encode";
import { brandOf } from "../../platform/brand";
import { LOCAL_SITES_DOMAIN } from "../../platform/hosts";
import { pricingV3On } from "../../platform/pricing";

export const ROBOTS_PATH = "/robots.txt";
export const SITEMAP_PATH = "/sitemap.xml";

/** At most this many "sitemap" paths in openpolsia.json, and URLs in one
 *  sitemap (the protocol allows 50,000). */
export const MAX_SITEMAP_PATHS = 1_000;
export const MAX_SITEMAP_URLS = 5_000;

export const INDEXNOW = {
  endpoint: "https://api.indexnow.org/indexnow",
  /** Submissions per company per UTC day */
  daily: 20,
  /** URLs in one submission (IndexNow takes up to 10,000) */
  maxUrls: 1_000,
  timeoutMs: 10_000
} as const;

/** What serving needs to know about search engines for one request. */
export interface SeoContext {
  /** Where the sitemap's URLs and robots.txt's Sitemap line point: the
   *  app's canonical origin (https://example.com) */
  origin: string;
  /** Not to be indexed: disallow-all robots.txt, no sitemap, no key file */
  noindex: boolean;
  /** The company's IndexNow key (served at /<key>.txt) */
  indexNowKey?: () => Promise<string>;
}

// ---------- The company's state, read with its host ----------

/** SQL columns for a "company" row (alias-free, so it fits the existing
 *  lookups): its brand, and whether it is inactive (a subscriber's company
 *  the plan doesn't cover). */
export const COMPANY_SEO_COLUMNS = `brand, CASE WHEN active = 1 THEN 0 ELSE (SELECT COUNT(*) FROM user_billing b WHERE b.user_id = "company".user_id AND b.subscription_status = 'active') END AS inactive`;

/** Whether a company is inactive (null when D1 can't say: not inactive).
 *  Pricing v3: never (every company is active; company.active is an old
 *  slot flag then). */
export async function companyInactive(env: { DB?: D1Database; PRICING_V3_FROM?: string } | undefined, companyId: string): Promise<boolean> {
  const db = env?.DB;
  if (!db || !companyId || pricingV3On(env)) return false;
  try {
    const row = await db.prepare(`SELECT ${COMPANY_SEO_COLUMNS} FROM "company" WHERE id = ?`).bind(companyId).first<{ inactive: number | null }>();
    return Number(row?.inactive) > 0;
  } catch {
    return false;
  }
}

/** What a resolved host adds for search engines (worker.ts, apps.ts
 *  resolveAppHost): the canonical origin of a live app and whether it is
 *  noindex. `label`: the host's label on an apps domain (acme, shop--acme). */
export function seoTarget(
  row: { brand?: string | null; inactive?: number | null } | null,
  hostname: string,
  label: string,
  env: "production" | "preview",
  ownHost?: string
): { canonical?: string; noindex?: true } {
  if (env === "preview") return { noindex: true };
  if (ownHost) return { canonical: `https://${ownHost}` };
  // wrangler dev: no canonical of its own
  if (hostname.endsWith("." + LOCAL_SITES_DOMAIN)) return {};
  return { canonical: `https://${label}.${brandOf(row?.brand).appsDomain}` };
}

// ---------- robots.txt and sitemap.xml ----------

/** Which generated file a request asks for, or null. */
export function seoFile(request: Request): "robots" | "sitemap" | "key" | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const p = new URL(request.url).pathname;
  if (p === ROBOTS_PATH) return "robots";
  if (p === SITEMAP_PATH) return "sitemap";
  if (/^\/[0-9a-f]{32}\.txt$/.test(p)) return "key";
  return null;
}

export function robotsTxt(seo: Pick<SeoContext, "origin" | "noindex">): string {
  if (seo.noindex) return "User-agent: *\nDisallow: /\n";
  return `User-agent: *\nAllow: /\n\nSitemap: ${seo.origin}${SITEMAP_PATH}\n`;
}

function textFile(body: string, type: string, method: string, noindex: boolean): Response {
  const headers: Record<string, string> = { "Content-Type": type, "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" };
  if (noindex) headers["X-Robots-Tag"] = "noindex, nofollow";
  return new Response(method === "HEAD" ? null : body, { headers });
}

export function robotsResponse(seo: Pick<SeoContext, "origin" | "noindex">, method = "GET"): Response {
  return textFile(robotsTxt(seo), "text/plain;charset=utf-8", method, seo.noindex);
}

/** The HTML documents of a version as pages: index.html is "/", about.html
 *  "/about", blog/index.html "/blog/" (as serveFiles finds them). Not:
 *  404.html, the settings file, server modules, hidden paths (a part
 *  starting with "." or "_"). */
export function htmlPages(v: Pick<RecordVersion, "files" | "serverModules" | "assets">): { path: string; file: string }[] {
  const out: { path: string; file: string }[] = [];
  // With an assets folder (app-assets.ts), its pages, by their path in it
  const dir = v.assets?.dir ? v.assets.dir + "/" : "";
  for (const file of v.files) {
    if (dir && !file.startsWith(dir)) continue;
    const f = file.slice(dir.length);
    if (!/\.html?$/i.test(f) || isPrivateFile(file) || v.serverModules.includes(file)) continue;
    const parts = f.split("/");
    if (parts.some((s) => s.startsWith(".") || s.startsWith("_"))) continue;
    const last = parts[parts.length - 1].toLowerCase();
    if (last === "404.html") continue;
    const path = last === "index.html" ? "/" + f.slice(0, -"index.html".length) : /\.html$/i.test(f) ? "/" + f.slice(0, -".html".length) : "/" + f;
    out.push({ path, file });
  }
  return out;
}

/** The sitemap's paths: the HTML pages and the "sitemap" paths, "/" first. */
export function sitemapPaths(v: Pick<RecordVersion, "files" | "serverModules" | "sitemap" | "assets">): string[] {
  const set = new Set<string>(htmlPages(v).map((p) => p.path));
  for (const p of v.sitemap || []) set.add(p);
  return [...set].sort((a, b) => (a === "/" ? -1 : b === "/" ? 1 : a < b ? -1 : a > b ? 1 : 0)).slice(0, MAX_SITEMAP_URLS);
}

/** Paths as absolute URLs on an origin (paths that would leave it are dropped). */
export function urlsOn(origin: string, paths: string[]): string[] {
  const host = new URL(origin).host;
  const out: string[] = [];
  for (const p of paths) {
    try {
      const u = new URL(p, origin);
      if (u.host === host) out.push(u.href);
    } catch {}
  }
  return out;
}

const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

export function sitemapXml(origin: string, paths: string[]): string {
  const urls = urlsOn(origin, paths).map((u) => `  <url><loc>${xmlEscape(u)}</loc></url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}${urls.length ? "\n" : ""}</urlset>\n`;
}

export function sitemapResponse(seo: Pick<SeoContext, "origin">, v: Pick<RecordVersion, "files" | "serverModules" | "sitemap" | "assets">, method = "GET"): Response {
  return textFile(sitemapXml(seo.origin, sitemapPaths(v)), "application/xml;charset=utf-8", method, false);
}

/** The "sitemap" setting of openpolsia.json: paths of pages that aren't
 *  HTML files (a worker's routes), like ["/blog/first-post"]. */
export function parseSitemapSetting(raw: unknown, file: string): string[] | { error: string } {
  if (raw === undefined) return [];
  const example = `{"sitemap": ["/blog/first-post", "/pricing"]}`;
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string")) return { error: `"sitemap" in ${file} is a list of paths, like ${example}.` };
  if (raw.length > MAX_SITEMAP_PATHS) return { error: `"sitemap" in ${file} lists ${raw.length} paths; at most ${MAX_SITEMAP_PATHS}.` };
  const bad = raw.filter((p: string) => !validSitemapPath(p));
  if (bad.length) return { error: `"sitemap" in ${file}: ${bad.slice(0, 3).map((p: string) => JSON.stringify(p)).join(", ")} ${bad.length === 1 ? "isn't a path" : "aren't paths"} (start with "/", no spaces), like ${example}.` };
  return [...new Set(raw as string[])];
}

const validSitemapPath = (p: string) => /^\/(?!\/)[^\s#\\]{0,500}$/.test(p);

/** The same, read leniently (a deployed version: what is valid is used). */
export function lenientSitemap(raw: unknown): string[] {
  return Array.isArray(raw) ? [...new Set(raw.filter((p): p is string => typeof p === "string" && validSitemapPath(p)))].slice(0, MAX_SITEMAP_PATHS) : [];
}

// ---------- Canonical ----------

/** A live app's answer on an address that isn't its canonical one: Link
 *  rel="canonical" to the same path there (unless the app set one). */
export function withCanonical(res: Response, canonicalOrigin: string | undefined, url: URL): Response {
  if (!canonicalOrigin || canonicalOrigin === url.origin || res.status === 101) return res;
  const link = res.headers.get("link") || "";
  if (/rel\s*=\s*"?canonical/i.test(link)) return res;
  try {
    res.headers.append("Link", `<${canonicalOrigin}${url.pathname}${url.search}>; rel="canonical"`);
  } catch {
    // Immutable headers (not ours to change)
  }
  return res;
}

// ---------- IndexNow ----------

/** The company's IndexNow key: 32 hex characters, the same for all its
 *  apps (public: it is served at /<key>.txt). */
export async function indexNowKey(companyId: string, secret: string): Promise<string> {
  return (await sha256Hex(`indexnow:${secret}:${companyId}`)).slice(0, 32);
}

/** The pages of a promote to tell search engines about: the version's
 *  pages whose HTML is new or changed, the ones that went away, and new
 *  "sitemap" paths; for a worker app (its code can change any page) every
 *  page. `before`: the live version before, if any. */
export function changedPaths(
  now: { kind: string; pages: { path: string; content: string }[]; sitemap: string[] },
  before: { pages: { path: string; content: string }[]; sitemap: string[] } | null
): string[] {
  const out = new Set<string>();
  const old = new Map((before?.pages || []).map((p) => [p.path, p.content]));
  const oldPaths = new Set([...old.keys(), ...(before?.sitemap || [])]);
  for (const p of now.pages) if (!before || now.kind === "worker" || old.get(p.path) !== p.content) out.add(p.path);
  for (const p of now.sitemap) if (!before || now.kind === "worker" || !oldPaths.has(p)) out.add(p);
  const nowPaths = new Set([...now.pages.map((p) => p.path), ...now.sitemap]);
  for (const p of oldPaths) if (!nowPaths.has(p)) out.add(p);
  return [...out].sort().slice(0, INDEXNOW.maxUrls);
}

/** Send URLs on one origin to IndexNow. Resolves to the HTTP status (0
 *  when it couldn't be sent); never throws. */
export async function submitIndexNow(o: { origin: string; key: string; urls: string[]; fetch?: typeof fetch }): Promise<number> {
  const urlList = urlsOn(o.origin, o.urls).slice(0, INDEXNOW.maxUrls);
  if (!urlList.length) return 0;
  const f = o.fetch || fetch;
  try {
    const res = await f(INDEXNOW.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ host: new URL(o.origin).host, key: o.key, keyLocation: `${o.origin}/${o.key}.txt`, urlList }),
      ...(typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? { signal: AbortSignal.timeout(INDEXNOW.timeoutMs) } : {})
    });
    if (res.status >= 400) console.error("indexnow: refused", res.status, new URL(o.origin).host);
    res.body?.cancel().catch(() => {});
    return res.status;
  } catch (e) {
    console.error("indexnow: not sent", String(e).slice(0, 200));
    return 0;
  }
}

// ---------- The page check (testApp, promoteApp) ----------

const TITLE_MAX = 60;

function metaTags(html: string): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  for (const m of html.matchAll(/<meta\b([^>]*)>/gi)) {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(/([a-zA-Z:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) attrs[a[1].toLowerCase()] = (a[2] ?? a[3] ?? a[4] ?? "").trim();
    out.push(attrs);
  }
  return out;
}

const decode = (s: string) =>
  s.replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " })[e as string] || "").replace(/\s+/g, " ").trim();

/** What one HTML page misses for search results and link previews, as
 *  short lines (empty: nothing). */
export function seoWarnings(raw: string): string[] {
  const html = raw.replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, "");
  const out: string[] = [];
  const title = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i);
  const t = title ? decode(title[1]) : "";
  if (!t) out.push("no <title>");
  else if (t.length > TITLE_MAX) out.push(`<title> is ${t.length} characters (search results cut it after about ${TITLE_MAX})`);
  const metas = metaTags(html);
  const has = (key: string, value: string) => metas.some((m) => (m[key] || "").toLowerCase() === value && !!m.content);
  if (!has("name", "description")) out.push('no <meta name="description">');
  if (!has("property", "og:title") && !has("name", "og:title")) out.push('no <meta property="og:title">');
  if (!has("property", "og:image") && !has("name", "og:image")) out.push('no <meta property="og:image"> (link previews show no picture)');
  const h1 = (html.match(/<h1\b/gi) || []).length;
  if (h1 === 0) out.push("no <h1>");
  else if (h1 > 1) out.push(`${h1} <h1> elements (one is best)`);
  if (!/<html\b[^>]*\blang\s*=\s*["']?[a-z]/i.test(html)) out.push('no lang on <html> (like <html lang="en">)');
  if (!has("name", "viewport")) out.push('no <meta name="viewport"> (phones show it zoomed out)');
  return out;
}

/** seoWarnings over several pages, one line per warning with its pages
 *  ("no <h1>: index.html, about.html"); at most `max` lines. */
export function seoSummary(pages: { file: string; html: string }[], max = 8): string[] {
  const by = new Map<string, string[]>();
  for (const p of pages) {
    for (const w of seoWarnings(p.html)) {
      // A title's length differs per page: one line for all of them
      const key = w.startsWith("<title> is ") ? `<title> over ${TITLE_MAX} characters` : w;
      (by.get(key) || by.set(key, []).get(key)!).push(p.file);
    }
  }
  return [...by.entries()].slice(0, max).map(([w, files]) => `${w}: ${files.slice(0, 4).join(", ")}${files.length > 4 ? ` and ${files.length - 4} more` : ""}`);
}
