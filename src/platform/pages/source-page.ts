// The public page of an app's verified source (app-source.ts), on the
// brand's site: /source/<host> (the live version), /source/<host>@<version>
// (one version), each also as .json; and the platform's public key at
// /.well-known/firmkit-attest. Anyone may read them, a person or an agent:
// only apps whose live version has "source": "public", only live addresses
// (never a preview). Server-rendered, no script; everything from the app
// (names, paths, hosts) goes through escapeHtml.
import { escapeHtml, type Env } from "../types";
import { brandOfHost, type Brand } from "../brand";
import { companyDo } from "../company-region";
import { siteFooter } from "./account-pages";
import { REPO_PAGE_CSS } from "../../capabilities/git/pages/repos-host";
import { repoPageUrl } from "../../capabilities/git/repos";
import type { AppTarget } from "../../capabilities/hosting/app-serve";
import { ATTEST_PATH, NOT_COVERED_TEXT, SOURCE_PATH, attestKeysResponse, statementOf, type SourceStatement, type SourceVersionView, type SourceView } from "../../capabilities/hosting/app-source";

const e = escapeHtml;
/** /source/<host>[@<version>][.json] */
const SOURCE_ROUTE = /^\/source\/([a-z0-9][a-z0-9.-]{0,252}?)(?:@([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))?(\.json)?$/;

const HEADERS = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY", "Cache-Control": "public, max-age=60" };
const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Which app a live address is (as visitors' requests are resolved: worker.ts) */
export type ResolveHost = (host: string) => Promise<AppTarget | Response | null>;

/** The routes; null for any other path */
export async function handleSourceSite(request: Request, env: Env, url: URL, resolve: ResolveHost): Promise<Response | null> {
  const p = url.pathname;
  const isRead = request.method === "GET" || request.method === "HEAD";
  const brand = brandOfHost(url.hostname);
  if (p === ATTEST_PATH) return isRead ? attestKeysResponse(env, brand.siteDomain) : new Response("Not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  if (p !== SOURCE_PATH && !p.startsWith(SOURCE_PATH + "/")) return null;
  if (!isRead) return new Response("Not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  const m = p.toLowerCase().match(SOURCE_ROUTE);
  const json = !!m?.[3];
  const missing = (text: string) =>
    json ? Response.json({ error: text }, { status: 404, headers: { ...HEADERS, "Access-Control-Allow-Origin": "*" } }) : page(404, brand, "Not found", `<p>${e(text)}</p>`);
  if (!m) return missing("Give a live address: /source/<host>.");
  const host = m[1];
  const target = await resolve(host).catch(() => null);
  if (!target || target instanceof Response || target.env !== "production") return missing("No live app publishes its source at this address.");
  let view: SourceView | null = null;
  try {
    view = await (companyDo(env, target.companyId) as unknown as { sourceView(app: string): Promise<SourceView | null> }).sourceView(target.app);
  } catch (err) {
    console.error("source page: not read", target.companyId, target.app, String(err).slice(0, 200));
    return json ? Response.json({ error: "Not available just now: try again in a minute." }, { status: 503 }) : page(503, brand, "Not available", "<p>Not available just now: try again in a minute.</p>");
  }
  if (!view?.on) return missing("This app doesn't publish its source.");
  const one = m[2] ? view.versions.find((v) => v.version === m[2]) : null;
  if (m[2] && !one) return missing("This app has no published version with that id.");
  const shown = one || view.versions.find((v) => v.version === view!.live) || null;
  const repo = view.repo?.public ? repoPageUrl(target.slug, view.repo.name, brand.siteDomain) : null;
  const base = `https://${brand.siteDomain}${SOURCE_PATH}/${host}`;
  const keys = `https://${brand.siteDomain}${ATTEST_PATH}`;
  if (json) {
    const cors = { ...HEADERS, "Access-Control-Allow-Origin": "*" };
    // One version: exactly what was signed (its envelope)
    if (one) return one.envelope ? Response.json(one.envelope, { headers: cors }) : Response.json({ error: one.error || "Its statement isn't signed yet.", status: one.status }, { status: 404, headers: cors });
    return Response.json(
      {
        host,
        company: target.slug,
        app: view.app,
        live: view.live,
        repo,
        key: keys,
        notCovered: NOT_COVERED_TEXT,
        versions: view.versions.map((v) => ({ version: v.version, liveSince: v.liveSince, status: v.status, commit: v.commit, statement: v.envelope ? `${base}@${v.version}.json` : null, envelope: v.envelope }))
      },
      { headers: cors }
    );
  }
  return page(200, brand, `Source of ${host}`, body({ host, base, keys, repo, slug: target.slug, view, shown }));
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

function body(o: { host: string; base: string; keys: string; repo: string | null; slug: string; view: SourceView; shown: SourceVersionView | null }): string {
  const { host, base, keys, repo, view, shown } = o;
  const st: SourceStatement | null = statementOf(shown?.envelope);
  const isLive = shown?.version === view.live;
  const head = `<h1>Source of ${e(host)}</h1><p class="lead">The app <strong>${e(view.app)}</strong> of ${e(o.slug)}. Its host signs which code runs here.</p>`;
  if (!shown) return `${head}<p>The live version's statement isn't made yet.</p>${history(view, base)}`;
  const facts: [string, string][] = [
    ["Version", `<span class="mono">${e(shown.version)}</span>${isLive ? ` <span class="pill">Live</span>` : ""}`],
    ["Live since", day(shown.liveSince)],
    ...(repo && shown.commit ? ([["Commit", `<a class="mono" href="${e(repo)}/commits">${short(shown.commit)}</a> in <a href="${e(repo)}">${e(repo.replace(/^https:\/\//, ""))}</a> · <code>git clone ${e(repo)}.git</code>`]] as [string, string][]) : []),
    ...(st ? ([["Runtime", e(st.runtime)], ["Outside requests", st.outsideRequests ? "Allowed: its code may call other services." : "None: its code can't call other services."]] as [string, string][]) : []),
    [
      "Statement",
      shown.envelope
        ? `Signed by ${e(st?.signer || "")} with key <span class="mono">${e(shown.envelope.keyId)}</span>: <a href="${e(base)}@${e(shown.version)}.json">statement</a> · <a href="${e(keys)}">public key</a>`
        : `${shown.status === "failed" ? "Not signed" : "Waiting"}${shown.error ? `: ${e(shown.error)}` : "."}`
    ],
    ["Not covered", e(NOT_COVERED_TEXT)]
  ];
  const facts_ = `<div class="box"><table class="facts files">${facts.map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join("")}</table></div>`;
  const files = st
    ? `<h2>Files (${st.files.length})</h2><div class="box"><table class="files">${st.files
        .map((f) => `<tr><td class="name"><span class="mono">${e(f.path)}</span>${f.git ? "" : ` <span class="pill">built at deploy, not in git</span>`}<div class="hash">sha256 ${e(f.sha256)} · ${f.bytes.toLocaleString("en-US")} bytes</div></td></tr>`)
        .join("")}</table></div>`
    : "";
  const check = `<h2>Check it</h2><p>Decode the statement's <code>payload</code> (base64) and verify its <code>signature</code> with the Ed25519 key above. Clone the commit and compare each file's sha256 with the list.</p>`;
  return `${head}${facts_}${files}${check}${history(view, base)}`;
}

function history(view: SourceView, base: string): string {
  if (view.versions.length < 2) return "";
  const rows = view.versions
    .map(
      (v) =>
        `<tr><td class="name"><a class="mono" href="${e(base)}@${e(v.version)}">${e(v.version)}</a>${v.version === view.live ? ` <span class="pill">Live</span>` : ""}<div class="hash">live since ${day(v.liveSince)}${v.commit ? ` · commit ${short(v.commit)}` : ""} · ${v.envelope ? `<a href="${e(base)}@${e(v.version)}.json">statement</a>` : v.status === "failed" ? "not signed" : "waiting"}</div></td></tr>`
    )
    .join("");
  return `<h2>Versions</h2><div class="box"><table class="files">${rows}</table></div>`;
}
