// App Provenance (app-provenance.ts, https://github.com/janwilmake/app-provenance)
// on the brand's site: /provenance/<host> (a page on the live app),
// /provenance/<host>@<version> (one version: its files, hashes and
// statement), /provenance/<host>.json (the live version's DSSE envelope:
// what the app's Link rel="provenance" points at) and
// /provenance/<host>@<version>.json (that version's envelope); and the
// operator's keys at /.well-known/provenance-keys.json (a JWK Set). Anyone
// may read them, a person or an agent: only apps whose live version has
// "source": "public", only live addresses (never a preview).
// Server-rendered, no script; everything from the app (names, paths, hosts)
// goes through escapeHtml.
//
// Cheap for the company's object: answers are kept a minute in the edge's
// cache (caches.default, by URL) and in the isolate (by host and version,
// unknown hosts too); what misses both counts against a limit per client
// (PROVENANCE_RATE) before the object is asked. A founder's app reading
// these in-process (AppGateway) is a client by its company, not by the
// address every Worker's subrequest shares (self-fetch.ts appCallerOf).
//
// /provenance/index.json (provenance-index.ts): every live app that
// publishes its provenance, A to Z by address, PROVENANCE_INDEX_PAGE a
// page (?after=<host>, "next" names the following page), from D1, kept a
// minute like the rest.
import { escapeHtml, type Env } from "../types";
import { brandOfHost, type Brand } from "../brand";
import { companyDo } from "../company-region";
import { siteFooter } from "./account-pages";
import { REPO_PAGE_CSS } from "../../capabilities/git/pages/repos-host";
import { repoPageUrl } from "../../capabilities/git/repos";
import type { AppTarget } from "../../capabilities/hosting/app-serve";
import { KEYS_PATH, NOT_COVERED_TEXT, PROVENANCE_PATH, SPEC_URL, keysResponse, statementOf, type ProvenanceStatement, type SourceView } from "../../capabilities/hosting/app-provenance";
import { HOST_NAME } from "../../capabilities/hosting/provenance-index";
import { appCallerOf } from "../self-fetch";

const e = escapeHtml;
/** /provenance/<host>[@<version>][.json], lowercased; a host has a dot and
 *  never ends in .json (no such top-level domain), so "index.json" or
 *  "localhost.json" is never an app's address */
export const ROUTE = /^\/provenance\/([a-z0-9][a-z0-9-]{0,62}\.[a-z0-9.-]{1,189}?)(?<!\.json)(?:@([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))?(\.json)?$/;

const HEADERS = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY", "Cache-Control": "public, max-age=60" };
const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** How long an answer is kept (edge cache, isolate), and how many in the isolate */
export const PROVENANCE_CACHE_MS = 60_000;
const VIEWS_MAX = 500;
/** Requests per client a minute that reach the company's object (without
 *  the PROVENANCE_RATE binding: per isolate) */
export const PROVENANCE_RATE_PER_MINUTE = 60;

/** Which app a live address is (as visitors' requests are resolved: worker.ts) */
export type ResolveHost = (host: string) => Promise<AppTarget | Response | null>;

type Found = { target: AppTarget; view: SourceView } | { missing: string } | { busy: true };
/** By "<host>@<version or live>": what the object said, a minute */
const views = new Map<string, { at: number; found: Promise<Found> }>();
/** Clients' requests this minute, per isolate (when there is no binding) */
const clients = new Map<string, { minute: number; n: number }>();

/** For tests: forget what is kept */
export function forgetProvenanceViews() {
  views.clear();
  clients.clear();
}

async function allowed(env: Env, request: Request): Promise<boolean> {
  const app = appCallerOf(request);
  const ip = app ? `app:${app}` : request.headers.get("cf-connecting-ip") || "unknown";
  if (env.PROVENANCE_RATE) return (await env.PROVENANCE_RATE.limit({ key: `provenance:${ip}` }).catch(() => ({ success: true }))).success;
  const minute = Math.floor(Date.now() / 60_000);
  const c = clients.get(ip);
  if (!c || c.minute !== minute) {
    if (clients.size > 5000) clients.clear();
    clients.set(ip, { minute, n: 1 });
    return true;
  }
  return ++c.n <= PROVENANCE_RATE_PER_MINUTE;
}

/** The routes; null for any other path */
export async function handleProvenanceSite(request: Request, env: Env, url: URL, resolve: ResolveHost, waitUntil: (p: Promise<unknown>) => void = () => {}): Promise<Response | null> {
  const p = url.pathname;
  const isRead = request.method === "GET" || request.method === "HEAD";
  const brand = brandOfHost(url.hostname);
  if (p === KEYS_PATH) return isRead ? keysResponse(env) : new Response("Not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  if (p !== PROVENANCE_PATH && !p.startsWith(PROVENANCE_PATH + "/")) return null;
  if (!isRead) return new Response("Not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  const cache = request.method === "GET" ? ((globalThis as { caches?: { default?: Cache } }).caches?.default ?? null) : null;
  // Decided once, on the lowercased path, for the cache key and the route
  // alike: every casing of an address shares one key and one answer (an
  // app's page lowercases the path too); the index's page is in its key
  const lower = p.toLowerCase();
  const isIndex = lower === PROVENANCE_INDEX_PATH;
  const key = new Request(`https://${url.hostname}${lower}${isIndex ? url.search : ""}`);
  const hit = cache ? await cache.match(key).catch(() => undefined) : undefined;
  if (hit) return hit;
  const res = isIndex ? await index(request, env, url, brand) : await answer(request, env, lower, brand);
  // (not a version's "not signed yet": the Link may point there any moment)
  if (cache && (res.status === 200 || (res.status === 404 && !p.includes("@")))) waitUntil(cache.put(key, res.clone()).catch(() => {}));
  return res;

  async function answer(request: Request, env: Env, p: string, brand: Brand): Promise<Response> {
    const m = p.match(ROUTE);
    const json = !!m?.[3];
    const cors = { ...HEADERS, "Access-Control-Allow-Origin": "*" };
    // (a version's: not kept, it may be signed any moment)
    const missing = (text: string) =>
      json ? Response.json({ error: text }, { status: 404, headers: m?.[2] ? { ...cors, "Cache-Control": "no-store" } : cors }) : page(404, brand, "Not found", `<p>${e(text)}</p>`);
    if (!m) return missing("Give a live address: /provenance/<host>.");
    const host = m[1];
    const version = m[2] || null;
    const vkey = `${host}@${version || "live"}`;
    let kept = views.get(vkey);
    if (!kept || Date.now() - kept.at > PROVENANCE_CACHE_MS) {
      if (!(await allowed(env, request))) return new Response("Too many requests: try again in a minute.", { status: 429, headers: { "Retry-After": "60", "Content-Type": "text/plain; charset=utf-8" } });
      kept = { at: Date.now(), found: find(env, resolve, host, version) };
      if (views.size >= VIEWS_MAX) views.delete(views.keys().next().value!);
      views.set(vkey, kept);
    }
    const found = await kept.found;
    if ("busy" in found) {
      views.delete(vkey);
      return json ? Response.json({ error: "Not available just now: try again in a minute." }, { status: 503 }) : page(503, brand, "Not available", "<p>Not available just now: try again in a minute.</p>");
    }
    if ("missing" in found) return missing(found.missing);
    const { target, view } = found;
    const repo = view.repo?.public ? repoPageUrl(target.slug, view.repo.name, brand.siteDomain) : null;
    const base = `https://${brand.siteDomain}${PROVENANCE_PATH}/${host}`;
    const keys = `https://${brand.siteDomain}${KEYS_PATH}`;
    // Exactly what was signed: the envelope of the live version (people's
    // "live now"), or of the version asked (where the app's Link points: kept
    // a day; signed again after a rollback, the one before still checks)
    if (json)
      return view.one?.envelope
        ? Response.json(view.one.envelope, { headers: version ? { ...cors, "Cache-Control": "public, max-age=86400" } : cors })
        : Response.json({ error: "This version's statement isn't signed (yet)." }, { status: 404, headers: { ...cors, "Cache-Control": "no-store" } });
    return page(200, brand, `App Provenance of ${host}`, version ? one({ host, base, keys, repo, slug: target.slug, view }) : summary({ host, base, keys, repo, slug: target.slug, view }));
  }
}

/** /provenance/index.json: a page of the apps that publish their
 *  provenance (provenance-index.ts) */
async function index(request: Request, env: Env, url: URL, brand: Brand): Promise<Response> {
  const cors = { ...HEADERS, "Access-Control-Allow-Origin": "*", "Content-Type": "application/json; charset=utf-8" };
  const extra = [...url.searchParams.keys()].some((k) => k !== "after");
  const after = indexAfter(url.searchParams.get("after"));
  if (after === null || extra) return Response.json({ error: "The only parameter is after=<host>: the address to continue after (an earlier page's next)." }, { status: 400, headers: cors });
  if (!(await allowed(env, request))) return new Response("Too many requests: try again in a minute.", { status: 429, headers: { "Retry-After": "60", "Content-Type": "text/plain; charset=utf-8" } });
  let got: Awaited<ReturnType<typeof provenanceIndexPage>>;
  try {
    got = await provenanceIndexPage(env.DB, after);
  } catch (err) {
    console.error("provenance index: not read", String(err).slice(0, 200));
    return Response.json({ error: "Not available just now: try again in a minute." }, { status: 503, headers: { ...cors, "Cache-Control": "no-store" } });
  }
  const self = `https://${brand.siteDomain}${PROVENANCE_INDEX_PATH}`;
  const body = {
    spec: SPEC_URL,
    keys: `https://${brand.siteDomain}${KEYS_PATH}`,
    apps: got.apps,
    next: got.next ? `${self}?after=${encodeURIComponent(got.next)}` : null
  };
  return new Response(JSON.stringify(body, null, 2), { headers: cors });
}

/** What the company's object says about a live address's app */
async function find(env: Env, resolve: ResolveHost, host: string, version: string | null): Promise<Found> {
  const target = await resolve(host).catch(() => null);
  if (!target || target instanceof Response || target.env !== "production") return { missing: "No live app publishes its provenance at this address." };
  let view: SourceView | null = null;
  try {
    view = await (companyDo(env, target.companyId) as unknown as { sourceView(app: string, version?: string): Promise<SourceView | null> }).sourceView(target.app, version || "live");
  } catch (err) {
    console.error("provenance page: not read", target.companyId, target.app, String(err).slice(0, 200));
    return { busy: true };
  }
  if (!view?.on) return { missing: "This app doesn't publish its provenance." };
  if (version && !view.one) return { missing: "This app has no published version with that id." };
  return { target, view };
}

function page(status: number, brand: Brand, title: string, main: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="light"><title>${e(title)}</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><style>${REPO_PAGE_CSS}
  .facts td { padding: 6px 16px; border-top: 1px solid var(--border-soft); vertical-align: top; }
  .facts tr:first-child td { border-top: none; }
  .facts td:first-child { color: var(--muted); white-space: nowrap; width: 1%; }
  .hash { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; color: var(--muted); overflow-wrap: anywhere; }
  h1 { font-size: 24px; font-weight: 600; margin-bottom: 4px; overflow-wrap: anywhere; }
  h2 { font-size: 16px; font-weight: 600; margin: 24px 0 8px; }
  p.lead { color: var(--muted); margin-bottom: 16px; }
  footer.container { display: flex; flex-wrap: wrap; gap: 16px; padding-top: 24px; padding-bottom: 32px; border-top: 1px solid var(--border-soft); font-size: 12px; }
</style></head>
<body><main class="container">${main}</main>
<footer class="container">${siteFooter(brand)}</footer></body></html>`;
  return new Response(html, { status, headers: { "Content-Type": "text/html;charset=utf-8", "Content-Security-Policy": CSP, ...HEADERS } });
}

const day = (iso: string) => e(iso.slice(0, 16).replace("T", " ")) + " UTC";
const short = (sha: string | null | undefined) => (sha ? e(sha.slice(0, 7)) : "");
type PageIn = { host: string; base: string; keys: string; repo: string | null; slug: string; view: SourceView };

const head = (o: PageIn) =>
  `<h1>App Provenance of ${e(o.host)}</h1><p class="lead">The app <strong>${e(o.view.app)}</strong> of ${e(o.slug)}. Its host signs which code runs here (<a href="${SPEC_URL}">App Provenance</a>).</p>`;
const table = (rows: [string, string][]) => `<div class="box"><table class="facts files">${rows.map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join("")}</table></div>`;
const commitCell = (repo: string | null, commit: string | null) =>
  repo && commit ? `<a class="mono" href="${e(repo)}/commits">${short(commit)}</a> in <a href="${e(repo)}">${e(repo.replace(/^https:\/\//, ""))}</a> · <code>git clone ${e(repo)}.git</code>` : "";

/** /provenance/<host>: the live version in a few lines, and the history */
function summary(o: PageIn): string {
  const live = o.view.versions.find((v) => v.version === o.view.live);
  const rows: [string, string][] = [
    ["Live version", live ? `<a class="mono" href="${e(o.base)}@${e(live.version)}">${e(live.version)}</a>` : e(o.view.live || "")],
    ...(live ? ([["Live since", day(live.liveSince)]] as [string, string][]) : []),
    ...(live?.commit && live.repo ? ([["Commit", commitCell(live.repo, live.commit)]] as [string, string][]) : []),
    [
      "Statement",
      live?.status === "signed"
        ? `<a href="${e(o.base)}@${e(live.version)}">files and hashes</a> · <a href="${e(o.base)}.json">signed statement</a> · <a href="${e(o.keys)}">public keys</a>`
        : "Not signed yet."
    ],
    ["Not covered", e(NOT_COVERED_TEXT)]
  ];
  return `${head(o)}${table(rows)}${history(o)}`;
}

/** /provenance/<host>@<version>: one version, its files and statement */
function one(o: PageIn): string {
  const v = o.view.one!;
  const st: ProvenanceStatement | null = statementOf(v.envelope);
  const rows: [string, string][] = [
    ["Version", `<span class="mono">${e(v.version)}</span>${v.version === o.view.live ? ` <span class="pill">Live</span>` : ""}`],
    ["Live since", day(v.liveSince)],
    ...(v.repo && v.commit ? ([["Commit", commitCell(v.repo, v.commit)]] as [string, string][]) : []),
    ...(st ? ([["Runtime", e(st.predicate.runtime)]] as [string, string][]) : []),
    [
      "Statement",
      v.envelope
        ? `Signed by ${e(st?.predicate.operator || "")} with key <span class="mono">${e(v.envelope.signatures[0]?.keyid || "")}</span>: <a href="${e(o.base)}@${e(v.version)}.json">statement</a> · <a href="${e(o.keys)}">public keys</a>`
        : "Not signed yet."
    ],
    ["Not covered", e(NOT_COVERED_TEXT)]
  ];
  const files = st
    ? `<h2>Files (${st.subject.length})</h2><div class="box"><table class="files">${st.subject
        .map((f) => `<tr><td class="name"><span class="mono">${e(f.name)}</span>${f.annotations?.inSource ? "" : ` <span class="pill">built at deploy, not in the repo</span>`}<div class="hash">sha256 ${e(f.digest.sha256)}</div></td></tr>`)
        .join("")}</table></div>`
    : "";
  const check = `<h2>Check it</h2><p>With <a href="${SPEC_URL}/blob/main/verify.js">verify.js</a>: <code>node verify.js https://${e(o.host)}</code>. It takes the keys only from <code>/.well-known/provenance-keys.json</code> on the statement's operator, and checks the DSSE signature (Ed25519). Clone the commit and compare each file's sha256 with the list.</p>`;
  return `${head(o)}${table(rows)}${files}${check}`;
}

function history(o: PageIn): string {
  if (o.view.versions.length < 2) return "";
  const rows = o.view.versions
    .map(
      (v) =>
        `<tr><td class="name"><a class="mono" href="${e(o.base)}@${e(v.version)}">${e(v.version)}</a>${v.version === o.view.live ? ` <span class="pill">Live</span>` : ""}<div class="hash">live since ${day(v.liveSince)}${v.commit && v.repo ? ` · commit <a class="mono" href="${e(v.repo)}/commits">${short(v.commit)}</a> in ${e(v.repo.replace(/^https:\/\//, ""))}` : ""} · ${v.status === "signed" ? `<a href="${e(o.base)}@${e(v.version)}.json">statement</a>` : "not signed yet"}</div></td></tr>`
    )
    .join("");
  return `<h2>Versions</h2><div class="box"><table class="files">${rows}</table></div>`;
}

// ---------- The index (provenance-index.ts writes its rows) ----------

/** The path on every brand site */
export const PROVENANCE_INDEX_PATH = "/provenance/index.json";
/** Apps per page */
export const PROVENANCE_INDEX_PAGE = 100;

/** One app as the index shows it */
export interface ProvenanceIndexEntry {
  hosts: string[];
  operator: string;
  version: string;
  /** The version's signed statement (DSSE envelope): what its Link points at */
  statement: string;
  /** The page for people */
  page: string;
  repository: string;
  liveSince: string;
}

/** A page of the index, after the address `after` (exclusive), A to Z by
 *  the first address; next: the address to continue after, or null. Only
 *  companies that exist (a deleted or trashed one's rows are left out).
 *  Before migration 0191: an empty list. */
export async function provenanceIndexPage(db: D1Database, after: string): Promise<{ apps: ProvenanceIndexEntry[]; next: string | null }> {
  let rows: { host: string; hosts: string; operator: string; version: string; repository: string; live_since: string }[];
  try {
    rows =
      (
        await db
          .prepare(
            `SELECT p.host, p.hosts, p.operator, p.version, p.repository, p.live_since FROM provenance_app p JOIN "company" c ON c.id = p.company_id
              WHERE p.host > ? ORDER BY p.host LIMIT ?`
          )
          .bind(after, PROVENANCE_INDEX_PAGE + 1)
          .all<{ host: string; hosts: string; operator: string; version: string; repository: string; live_since: string }>()
      ).results || [];
  } catch (e) {
    if (/no such table/i.test(String((e as Error)?.message || e))) return { apps: [], next: null };
    throw e;
  }
  const more = rows.length > PROVENANCE_INDEX_PAGE;
  const page = rows.slice(0, PROVENANCE_INDEX_PAGE);
  const apps = page.map((r): ProvenanceIndexEntry => {
    let hosts: string[] = [];
    try {
      hosts = (JSON.parse(r.hosts) as unknown[]).map(String);
    } catch {}
    if (!hosts.length) hosts = [r.host];
    const at = `https://${r.operator}/provenance/${r.host}`;
    return { hosts, operator: r.operator, version: r.version, statement: `${at}@${r.version}.json`, page: at, repository: r.repository, liveSince: r.live_since };
  });
  return { apps, next: more ? page[page.length - 1].host : null };
}

/** ?after=: an address (lowercase), or "" from the start; null: not one */
export function indexAfter(raw: string | null): string | null {
  const a = String(raw ?? "").trim().toLowerCase();
  if (!a) return "";
  return a.length <= 253 && HOST_NAME.test(a) ? a : null;
}
