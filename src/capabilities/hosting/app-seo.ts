// Search engines and the apps (Firmkit company files: research/tools-roi.md, "SEO basics"):
//
// - robots.txt and sitemap.xml for every app that doesn't ship its own (a
//   file in the version, or a worker that answers the path with anything
//   but a 404). The sitemap lists the version's HTML documents (index.html
//   is "/", about.html "/about") and the "sitemap" paths of openpolsia.json
//   (dynamic routes), on the app's canonical address.
// - Not to be indexed (noindex): previews and apps turned off. Noindex apps
//   answer X-Robots-Tag: noindex and a robots.txt that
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
// - llms.txt (llmstxt.org) for every app that doesn't ship its own, made like
//   sitemap.xml: the site's name and description (the home page's <title>
//   and meta description) and its pages (the sitemap's) with their titles.
//   Not for noindex apps (a 404).
// - "redirects" in openpolsia.json: [{"from": "/old", "to": "/new"}], a 301
//   before the app runs (app-serve.ts serveRecord, right after "redirect"),
//   query kept. "from" is a path, or a prefix ending in "*" ("/blog/*": the
//   rest of the path goes on to a "to" that ends in "*" too); "to" a path or
//   an https address. Checked at deploy: at most MAX_REDIRECTS, no loops.
//   getAnalytics' missing pages (analytics.ts "nf") say which to add;
//   testApp and promoteApp name the ones a version's redirects now cover.
//
// Imports only types from app-serve.ts (which imports this file).

import type { RecordVersion } from "./app-serve";
import { isPrivateFile } from "./runtime-api";
import { sha256Hex } from "../../platform/encode";
import { brandOf } from "../../platform/brand";
import { LOCAL_SITES_DOMAIN } from "../../platform/hosts";

export const ROBOTS_PATH = "/robots.txt";
export const SITEMAP_PATH = "/sitemap.xml";
export const LLMS_PATH = "/llms.txt";
/** Pages whose HTML llms.txt reads for their titles (the rest by path) */
export const LLMS_TITLED_PAGES = 50;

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
 *  lookups): its brand. */
export const COMPANY_SEO_COLUMNS = `brand`;

/** What a resolved host adds for search engines (worker.ts, apps.ts
 *  resolveAppHost): the canonical origin of a live app and whether it is
 *  noindex. `label`: the host's label on an apps domain (acme, shop--acme). */
export function seoTarget(
  row: { brand?: string | null } | null,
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
export function seoFile(request: Request): "robots" | "sitemap" | "llms" | "key" | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const p = new URL(request.url).pathname;
  if (p === ROBOTS_PATH) return "robots";
  if (p === SITEMAP_PATH) return "sitemap";
  if (p === LLMS_PATH) return "llms";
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

// ---------- llms.txt ----------

/** A page's title, description and site name, from its HTML. */
export function pageInfo(raw: string): { title: string; description: string; siteName: string; noindex: boolean } {
  const html = raw.replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, "");
  const title = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i);
  const metas = metaTags(html);
  const meta = (key: string, value: string) => decode(metas.find((m) => (m[key] || "").toLowerCase() === value && m.content)?.content || "");
  return {
    title: title ? decode(title[1]) : "",
    description: meta("name", "description"),
    siteName: meta("property", "og:site_name") || meta("name", "og:site_name"),
    noindex: /\bnoindex\b/i.test(meta("name", "robots"))
  };
}

const mdText = (s: string, max: number) => s.replace(/[\r\n]+/g, " ").replace(/([\[\]\\])/g, "\\$1").slice(0, max).trim();

/** llms.txt: the site's name and description, then its pages as links
 *  (titles where the page's HTML says one; a page that says noindex is
 *  left out). `read`: a file's content. `titles`: false for a worker app,
 *  whose code may serve a page only after sign-in: its paths only, no
 *  file is read. */
export async function llmsTxt(origin: string, v: Pick<RecordVersion, "files" | "serverModules" | "sitemap" | "assets">, read: (file: string) => Promise<string | null>, titles = true): Promise<string> {
  const files = new Map(htmlPages(v).map((p) => [p.path, p.file]));
  const paths = sitemapPaths(v);
  const titled = titles ? paths.filter((p) => files.has(p)).slice(0, LLMS_TITLED_PAGES) : [];
  const info = new Map<string, ReturnType<typeof pageInfo>>();
  await Promise.all(
    titled.map(async (p) => {
      const html = await read(files.get(p)!).catch(() => null);
      if (html) info.set(p, pageInfo(html));
    })
  );
  const home = info.get("/");
  const name = mdText(home?.siteName || home?.title || new URL(origin).host, 200);
  const lines = [`# ${name}`, ""];
  if (home?.description) lines.push(`> ${mdText(home.description, 500)}`, "");
  const links: string[] = [];
  for (const p of paths) {
    const url = urlsOn(origin, [p])[0];
    if (!url) continue;
    const i = info.get(p);
    if (i?.noindex) continue;
    links.push(`- [${mdText(i?.title || p, 200)}](${url.replace(/\(/g, "%28").replace(/\)/g, "%29")})${i?.description ? `: ${mdText(i.description, 300)}` : ""}`);
  }
  if (links.length) lines.push("## Pages", "", ...links, "");
  return lines.join("\n");
}

/** Made llms.txt texts in this isolate, per version, origin and kind
 *  (versions never change): a crawler's next fetch reads no file. */
const llmsCache = new Map<string, string>();
let llmsCacheBytes = 0;
const LLMS_CACHE_BYTES = 2 * 1024 * 1024;

export async function llmsResponse(
  seo: Pick<SeoContext, "origin">,
  v: Pick<RecordVersion, "id" | "filesId" | "hash" | "files" | "serverModules" | "sitemap" | "assets">,
  read: (file: string) => Promise<string | null>,
  method = "GET",
  titles = true
): Promise<Response> {
  const type = "text/plain;charset=utf-8";
  // HEAD: the headers only, nothing read or made
  if (method === "HEAD") return textFile("", type, method, false);
  const key = `${v.id}|${v.filesId}|${v.hash}|${seo.origin}|${titles ? 1 : 0}`;
  let text = llmsCache.get(key);
  if (text === undefined) {
    text = await llmsTxt(seo.origin, v, read, titles);
    if (text.length <= LLMS_CACHE_BYTES / 4) {
      llmsCache.set(key, text);
      llmsCacheBytes += text.length;
      // The oldest go first
      for (const [k, t] of llmsCache) {
        if (llmsCacheBytes <= LLMS_CACHE_BYTES) break;
        llmsCache.delete(k);
        llmsCacheBytes -= t.length;
      }
    }
  } else {
    // Most recently used last
    llmsCache.delete(key);
    llmsCache.set(key, text);
  }
  return textFile(text, type, method, false);
}

// ---------- Redirects ----------

/** At most this many "redirects" in openpolsia.json */
export const MAX_REDIRECTS = 200;
/** All of them together, as JSON (UTF-8), at most this many bytes */
export const MAX_REDIRECTS_BYTES = 16 * 1024;
/** A chain longer than this is called a loop (browsers stop at about 20) */
const MAX_HOPS = 10;

/** One rule as stored: "from" decoded (percent-escapes); "to" as a URL
 *  writes it (non-ASCII escaped: a Location header is ASCII). */
export interface RedirectRule {
  from: string;
  to: string;
}

const safeDecode = (p: string) => {
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
};
/** A decoded path piece back into a URL (spaces, unicode, ? and # escaped; / kept). */
const encodePath = (p: string) => encodeURI(p).replace(/\?/g, "%3F").replace(/#/g, "%23");

/** Where a path goes by the rules (the first that matches), with the
 *  query added: "/new?x=1" or an https address; null: no rule. `pathname`
 *  as in a URL (percent-encoded), `search` with its "?" or "". */
export function redirectLocation(rules: RedirectRule[] | undefined, pathname: string, search = ""): string | null {
  return matchRedirect(rules, pathname, search)?.to ?? null;
}

function matchRedirect(rules: RedirectRule[] | undefined, pathname: string, search: string): { rule: RedirectRule; to: string } | null {
  if (!rules?.length) return null;
  const path = safeDecode(pathname);
  for (const r of rules) {
    let rest: string | null = null;
    if (r.from.endsWith("*")) {
      const prefix = r.from.slice(0, -1);
      if (path.startsWith(prefix)) rest = path.slice(prefix.length);
      else if (prefix.endsWith("/") && prefix.length > 1 && path === prefix.slice(0, -1)) rest = "";
    } else if (path === r.from || (r.from !== "/" && (path === r.from + "/" || (r.from.endsWith("/") && path === r.from.slice(0, -1))))) rest = "";
    if (rest === null) continue;
    let to = r.to.endsWith("*") ? r.to.slice(0, -1) + encodePath(rest) : r.to;
    if (search && search !== "?") to += (to.includes("?") ? "&" : "?") + search.replace(/^\?/, "");
    return { rule: r, to };
  }
  return null;
}

/** The answer to a request a rule redirects (301; 308 for a method other
 *  than GET and HEAD, so the method and body are kept), or null. */
export function redirectResponse(rules: RedirectRule[] | undefined, request: Request): Response | null {
  const url = new URL(request.url);
  const m = matchRedirect(rules, url.pathname, url.search);
  if (!m) return null;
  const location = m.to.startsWith("/") ? url.origin + m.to : m.to;
  // The visitor's part of the path never picks the host: the address must
  // stay on the rule's own host (else served as if there were no rule)
  let host: string, want: string;
  try {
    host = new URL(location).host;
    want = m.rule.to.startsWith("/") ? url.host : new URL(m.rule.to.replace(/\*$/, "")).host;
  } catch {
    return null;
  }
  if (host !== want) return null;
  const keep = request.method === "GET" || request.method === "HEAD";
  return new Response(null, { status: keep ? 301 : 308, headers: { Location: location, "Cache-Control": "public, max-age=3600" } });
}

const REDIRECT_PATH = /^\/(?!\/)[^\s#?\\]{0,500}$/;

/** A rule's "to" as stored: a path with its non-ASCII and spaces escaped
 *  (the query's too), an https address as a URL writes it. */
function normalTo(to: string): string {
  if (!to.startsWith("/")) return new URL(to).href;
  const q = to.indexOf("?");
  const path = q === -1 ? to : to.slice(0, q);
  const query = q === -1 ? "" : to.slice(q);
  return encodePath(safeDecode(path)) + query.replace(/[^\x21-\x7e]+/gu, (c) => encodeURIComponent(c));
}

/** "redirects" of openpolsia.json, checked. */
export function parseRedirects(raw: unknown, file = "openpolsia.json"): { value: RedirectRule[] } | { error: string } {
  const example = `"redirects": [{"from": "/old", "to": "/new"}, {"from": "/blog/*", "to": "/news/*"}]`;
  if (!Array.isArray(raw)) return { error: `"redirects" in ${file} is a list of rules, like ${example}.` };
  if (raw.length > MAX_REDIRECTS) return { error: `"redirects" in ${file} has ${raw.length} rules; at most ${MAX_REDIRECTS}.` };
  const out: RedirectRule[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    const which = `Rule ${i + 1} of "redirects" in ${file}`;
    if (!r || typeof r !== "object" || Array.isArray(r)) return { error: `${which} isn't {"from": "/old", "to": "/new"}: ${example}.` };
    const extra = Object.keys(r).filter((k) => k !== "from" && k !== "to");
    if (extra.length) return { error: `${which} has ${extra.map((k) => JSON.stringify(k)).join(", ")}; only "from" and "to".` };
    if (typeof r.from !== "string" || typeof r.to !== "string") return { error: `${which} needs "from" and "to", both text: ${example}.` };
    const from = safeDecode(r.from.trim());
    const to = r.to.trim();
    const fromStar = from.endsWith("*");
    if (!REDIRECT_PATH.test(from) || from.slice(0, -1).includes("*")) return { error: `${which}: "from" ${JSON.stringify(r.from)} must be a path starting with "/" (no query, no spaces; "*" only at the end).` };
    let toOk = REDIRECT_PATH.test(to.split("?")[0]) && !to.includes("#") && !/\s/.test(to);
    if (!toOk && /^https:\/\//i.test(to)) {
      try {
        const u = new URL(to);
        toOk = u.protocol === "https:" && u.hostname.includes(".") && !u.username && !u.password && !u.hash && !/\s/.test(to);
      } catch {}
    }
    if (!toOk) return { error: `${which}: "to" ${JSON.stringify(r.to)} must be a path starting with "/" or an https address, like "/new" or "https://example.com/new".` };
    if (to.slice(0, -1).includes("*") || (to.endsWith("*") && (!fromStar || to.includes("?")))) return { error: `${which}: "*" in "to" only at the end, and only when "from" ends in "*" too ("/blog/*" to "/news/*" keeps the rest of the path).` };
    // An address with the rest of the path: a "/" after its host, so the
    // visitor's part can never change the host ("https://example.com*")
    if (to.endsWith("*") && !to.startsWith("/") && !/^https:\/\/[^\/?#]+\/[^#]*\*$/i.test(to)) return { error: `${which}: "to" ${JSON.stringify(r.to)} needs a "/" after the address's domain before "*", like "https://example.com/*".` };
    if (seen.has(from)) return { error: `${which}: "from" ${JSON.stringify(from)} is listed twice.` };
    seen.add(from);
    out.push({ from, to: normalTo(to) });
  }
  if (new TextEncoder().encode(JSON.stringify(out)).length > MAX_REDIRECTS_BYTES) return { error: `"redirects" in ${file} is over ${MAX_REDIRECTS_BYTES / 1024} KB: use fewer or shorter rules (a "*" rule moves a whole folder).` };
  // Loops: from each rule's own path (a prefix with a sample rest), follow
  // the rules on this site; a path seen again or too many hops is a loop
  for (let i = 0; i < out.length; i++) {
    const r = out[i];
    let path = r.from.endsWith("*") ? r.from.slice(0, -1) + "x" : r.from;
    const chain = [path];
    const been = new Set([path]);
    for (let hop = 0; ; hop++) {
      const to = redirectLocation(out, encodePath(path));
      if (!to || !to.startsWith("/")) break;
      path = safeDecode(to.split("?")[0]);
      chain.push(path);
      if (been.has(path) || hop >= MAX_HOPS) return { error: `Rule ${i + 1} of "redirects" in ${file} makes a loop: ${chain.slice(0, 6).join(" → ")}${chain.length > 6 ? " → ..." : ""}. Point it at a page that exists.` };
      been.add(path);
    }
  }
  return { value: out };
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
  if (!has("property", "og:image") && !has("name", "og:image")) out.push('no <meta property="og:image"> (link previews show no picture: writeFile title "apps/<app>/og.png" screenshotOf "<app>" makes one)');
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
