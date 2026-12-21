// A company's public revenue (research/verified-revenue.md), on the brand's
// site: /revenue/<slug> (the page), /revenue/<slug>.json (for agents and
// anyone checking: the in-toto statement, and its DSSE envelope once
// signed) and /revenue/<slug>.svg (a badge); each answer carries
// Link: <.../revenue/<slug>.json>; rel="revenue". Only while its owner's
// switch is on (revenue-public.ts): every view reads that row first, so off
// is off at once; the numbers come from the company's object (its daily
// snapshot: a view never reads Stripe or asks for one; none yet is "not
// computed yet") and are kept at the edge for an hour under a key that
// changes each time the switch goes on. Server-rendered, no script; the
// company's name goes through escapeHtml.
import { escapeHtml, type Env } from "../types";
import { brandOfHost, type Brand } from "../brand";
import { companyDo } from "../company-region";
import { siteFooter } from "./account-pages";
import { REVENUE_PATH, revenueUrl, shownCompany } from "../revenue-public";
import { COUNTED, PRIVACY_RULE, SETTLE_DAYS, type RevenueMonth, type RevenueSnapshot, type Shown } from "../../capabilities/payments/revenue";

const e = escapeHtml;
const ROUTE = /^\/revenue\/([a-z0-9]+(?:-[a-z0-9]+)*)(\.json|\.svg)?$/;
/** At the edge an hour; in a browser a minute (off is checked on every view that reaches us) */
const EDGE_SECONDS = 3600;
const BROWSER = "public, max-age=60";
const HEADERS = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** What anyone reads about where the numbers come from, on the page and in the JSON */
export const verifiedLine = (brand: Brand) => `${brand.name} reads these totals from the company's own Stripe account every day; nobody types them in.`;
/** The heading line */
export const readLine = (brand: Brand, computedAt: string) => `Revenue read by ${brand.name} from the company's Stripe account. Updated ${computedAt.slice(0, 16).replace("T", " ")} UTC.`;

/** The routes; null for any other path */
export async function handleRevenuePage(request: Request, env: Env, url: URL, waitUntil: (p: Promise<unknown>) => void = () => {}): Promise<Response | null> {
  const p = url.pathname;
  if (p !== REVENUE_PATH && !p.startsWith(REVENUE_PATH + "/")) return null;
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  const brand = brandOfHost(url.hostname);
  const m = p.toLowerCase().match(ROUTE);
  const kind = m?.[2] === ".json" ? "json" : m?.[2] === ".svg" ? "svg" : "html";
  const fail = (status: number, text: string) =>
    kind === "json"
      ? Response.json({ error: text }, { status, headers: { ...HEADERS, "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } })
      : kind === "svg"
        ? svgResponse(badge("revenue", "not shown"), "no-store", status)
        : page(status, brand, "Not found", `<h1>Not found</h1><p>${e(text)}</p>`, "no-store");
  if (!m) return fail(404, "Give a company: /revenue/<slug>.");
  const link = `<https://${url.hostname}${REVENUE_PATH}/${m[1]}.json>; rel="revenue"`;
  const co = await shownCompany(env.DB, m[1]).catch((err) => (console.error("revenue page: switch not read", String(err).slice(0, 160)), undefined));
  if (co === undefined) return fail(503, "Not available just now: try again in a minute.");
  if (!co) return fail(404, "This company doesn't show its revenue.");
  // On the other brand's site: to its own (one page per company)
  if (co.brand.siteDomain !== brand.siteDomain) return new Response(null, { status: 301, headers: { Location: revenueUrl(co.brand, co.slug) + (m[2] || ""), "Cache-Control": "public, max-age=300", ...HEADERS } });
  // The edge's copy: only of this time the switch went on
  const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  const key = new Request(`https://${url.hostname}${REVENUE_PATH}/${co.slug}${m[2] || ""}?on=${encodeURIComponent(co.onAt)}`);
  const hit = cache ? await cache.match(key).catch(() => undefined) : undefined;
  if (hit) return browserCopy(hit, link);
  let snap: RevenueSnapshot | null;
  try {
    snap = await (companyDo(env, co.id) as unknown as { revenueSnapshot(): Promise<RevenueSnapshot | null> }).revenueSnapshot();
  } catch (err) {
    console.error("revenue page: not read", co.id, String(err).slice(0, 200));
    return fail(503, "Not available just now: try again in a minute.");
  }
  // None yet (the first one failed, or it is still being computed): a view never asks for one
  const pageUrl = revenueUrl(brand, co.slug);
  // None yet, or made for another address (the slug or the brand changed
  // since): not shown until the next run makes one for this page
  if (!snap || snap.intoto?.subject?.[0]?.name !== pageUrl) return fail(503, "Not computed yet: the numbers are read from Stripe within a day.");
  const res =
    kind === "json"
      ? Response.json(jsonOf(snap, brand, co.name, pageUrl), { headers: { ...HEADERS, "Access-Control-Allow-Origin": "*", "Cache-Control": `public, max-age=${EDGE_SECONDS}` } })
      : kind === "svg"
        ? svgResponse(badgeOf(snap), `public, max-age=${EDGE_SECONDS}`)
        : page(200, brand, `${co.name}: revenue`, bodyOf(snap, brand, co.name, pageUrl), `public, max-age=${EDGE_SECONDS}`);
  if (cache) waitUntil(cache.put(key, res.clone()).catch(() => {}));
  return browserCopy(res, link);
}

/** The same answer with the browser's shorter time, and the statement's link */
function browserCopy(r: Response, link: string): Response {
  const out = new Response(r.body, r);
  out.headers.set("Cache-Control", BROWSER);
  out.headers.set("Link", link);
  return out;
}

/** The JSON: the in-toto statement of the numbers as published, and its
 *  DSSE envelope signed with App Provenance's key (signed: false only
 *  when the server has no usable PROVENANCE_KEY) */
export function jsonOf(snap: RevenueSnapshot, brand: Brand, name: string, pageUrl: string) {
  return {
    company: snap.statement.company,
    name,
    page: pageUrl,
    source: verifiedLine(brand),
    signed: !!snap.envelope,
    ...(snap.envelope && snap.keys
      ? { envelope: snap.envelope, keys: snap.keys, verify: "A DSSE envelope: Ed25519 over DSSE's pre-authentication encoding of the payload, with the key in keys whose kid is the signature's keyid (take the keys from the operator's own site, never from here); the payload is the statement below (in-toto Statement v1, predicate revenue/v1 of App Provenance)." }
      : {}),
    statement: snap.intoto
  };
}

const monthName = (ym: string) => new Date(ym + "-01T00:00:00Z").toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
const shown = (s: Shown | null | undefined) => (s ? e(s.text) : "");

const plural = (n: string, one: string, many: string) => (n === "1" ? one : many);
const dayName = (ymd: string) => new Date(ymd + "T00:00:00Z").toLocaleString("en-US", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
/** A month's line: closed as of its day; settling or so far */
export const stateText = (mo: RevenueMonth) =>
  mo.revised ? "revised: later refunds" : mo.state === "closed" && mo.asOf ? `as of ${dayName(mo.asOf)}` : mo.state === "current" ? "so far" : "settling";

function bodyOf(snap: RevenueSnapshot, brand: Brand, name: string, pageUrl: string): string {
  const st = snap.statement;
  const head = `<h1>${e(name)}</h1><p class="when">${e(readLine(brand, st.computedAt))}</p>`;
  if (!st.currency) return `${head}<p>No live Stripe account yet: nothing sold through ${e(brand.name)} so far.</p>${how(snap, brand, pageUrl)}`;
  const mrr = st.mrr
    ? `<p class="big">${shown(st.mrr.revenue)} <span class="muted">MRR on ${e(dayName(st.mrr.asOf))}, ${e(st.mrr.subscriptions)} ${plural(st.mrr.subscriptions, "subscription", "subscriptions")} (rounded; taken once a month)</span></p>`
    : "";
  const rows = [...st.months]
    .reverse()
    .map((mo) => `<tr><td>${e(monthName(mo.month))} <span class="muted">${e(stateText(mo))}</span></td><td class="n">${shown(mo.revenue)}</td><td class="n">${e(mo.customers)}</td></tr>`)
    .join("");
  const table = `<table><tr><th>Month</th><th class="n">Revenue (rounded)</th><th class="n">Paying customers (rounded)</th></tr>${rows}</table>`;
  // Per app, where we know it for sure; the rest is "other sales"
  const apps = [...new Set(st.months.flatMap((mo) => mo.apps.map((a) => a.app)))].sort();
  const split = apps.length
    ? `<h3>By app</h3><table><tr><th>Month</th>${apps.map((a) => `<th class="n">${e(a)}</th>`).join("")}<th class="n">Other sales</th></tr>${[...st.months]
        .reverse()
        .filter((mo) => mo.apps.length)
        .map((mo) => `<tr><td>${e(monthName(mo.month))}</td>${apps.map((a) => `<td class="n">${shown(mo.apps.find((x) => x.app === a)?.revenue) || "–"}</td>`).join("")}<td class="n">${shown(mo.other) || "–"}</td></tr>`)
        .join("")}</table><p class="small">Through an app: what the app sold through ${e(brand.name)}'s Stripe API. Other sales: the rest (payment links, invoices, sales from before).</p>`
    : "";
  return `${head}<p class="small">All amounts and counts are rounded. A month is shown ${SETTLE_DAYS} days after it ends, as of that day: later refunds not shown, unless they pass 10% of it (then a range, revised). Until then, and this month so far, a range.</p>${mrr}${table}${split}${how(snap, brand, pageUrl)}`;
}

function how(snap: RevenueSnapshot, brand: Brand, pageUrl: string): string {
  const st = snap.statement;
  const sig =
    snap.envelope && snap.keys
      ? `Signed by ${e(brand.name)} with key <span class="mono">${e(snap.envelope.signatures[0]?.keyid || "")}</span>: <a href="${e(pageUrl)}.json">statement</a> · <a href="${e(snap.keys)}">public keys</a>.`
      : `<a href="${e(pageUrl)}.json">Statement</a> (not signed).`;
  const left = [
    st.notCounted.otherCurrencyPayments !== "0" ? `${st.notCounted.otherCurrencyPayments} ${plural(st.notCounted.otherCurrencyPayments, "payment", "payments")} in another currency not counted.` : "",
    st.notCounted.subscriptionsNotInMrr !== "0" ? `${st.notCounted.subscriptionsNotInMrr} ${plural(st.notCounted.subscriptionsNotInMrr, "subscription", "subscriptions")} not counted in MRR (less than 14 days old, not paid yet or refunded, tiered, metered or fractional prices, another currency, or a discount that couldn't be read).` : "",
    st.notCounted.pausedSubscriptions !== "0" ? `${st.notCounted.pausedSubscriptions} ${plural(st.notCounted.pausedSubscriptions, "subscription", "subscriptions")} paused, not counted.` : ""
  ]
    .filter(Boolean)
    .join(" ");
  return `<h3>Where these numbers come from</h3><p>${e(verifiedLine(brand))} ${sig}</p><p class="small">${e(COUNTED)} ${e(PRIVACY_RULE)}${left ? " " + e(left) : ""}</p><p class="small">Badge: <code>&lt;img src="${e(pageUrl)}.svg" alt="Revenue (Stripe)"&gt;</code></p>`;
}

function page(status: number, brand: Brand, title: string, main: string, cacheControl: string): Response {
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${e(title)} — ${e(brand.name)}</title><link rel="icon" type="image/svg+xml" href="/favicon.svg"><style>
* { margin: 0; padding: 0; box-sizing: border-box; }
body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; color: #111; background: #fff; }
.container { max-width: 760px; margin: 0 auto; padding: 40px 24px 60px; }
h1 { font-family: Georgia, 'Times New Roman', serif; font-size: 36px; overflow-wrap: anywhere; }
h3 { font-size: 17px; margin: 32px 0 8px; }
p { font-size: 16px; line-height: 1.55; color: #222; margin-bottom: 8px; }
p.when, .muted { color: #666; font-size: 14px; }
p.big { font-size: 26px; font-weight: 600; margin: 20px 0; }
p.small { font-size: 13px; color: #555; }
table { width: 100%; border-collapse: collapse; font-size: 15px; margin-top: 16px; }
th, td { text-align: left; padding: 7px 10px 7px 0; border-top: 1px solid #e4e4e4; }
th { font-weight: 600; color: #444; border-top: none; }
.n { text-align: right; font-variant-numeric: tabular-nums; }
.mono, code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; overflow-wrap: anywhere; }
a { color: #111; text-underline-offset: 2px; }
footer { display: flex; flex-wrap: wrap; gap: 20px; font-size: 14px; border-top: 1px solid #ddd; margin-top: 48px; padding-top: 20px; }
@media (prefers-color-scheme: dark) { body { background: #1a1a1a; color: #e0e0e0; } p, table, th { color: #ccc; } a { color: #e0e0e0; } td { border-top-color: #333; } p.when, .muted, p.small { color: #999; } footer { border-top-color: #333; } }
</style></head><body><div class="container"><main>${main}</main><footer>${siteFooter(brand)}</footer></div></body></html>`;
  return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": CSP, "Cache-Control": cacheControl, ...HEADERS } });
}

// ---------- The badge ----------

/** MRR (taken once a month) when there is any, else the last closed month */
export function badgeOf(snap: RevenueSnapshot): string {
  const st = snap.statement;
  if (!st.currency) return badge("revenue (Stripe)", "none yet");
  if (st.mrr) return badge("revenue (Stripe)", `${st.mrr.revenue.text} MRR on ${dayName(st.mrr.asOf)}`);
  const last = st.months.filter((mo) => mo.state === "closed").at(-1);
  return badge("revenue (Stripe)", last ? `${last.revenue.text} in ${monthName(last.month)}` : "none yet");
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function badge(left: string, right: string): string {
  const w = (s: string) => Math.round(s.length * 6.6 + 14);
  const a = w(left);
  const b = w(right);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${a + b}" height="20" role="img" aria-label="${xml(left)}: ${xml(right)}"><title>${xml(left)}: ${xml(right)}</title><rect width="${a}" height="20" rx="3" fill="#555"/><rect x="${a}" width="${b}" height="20" rx="3" fill="#2f7a4f"/><rect x="${a}" width="4" height="20" fill="#2f7a4f"/><g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11" text-anchor="middle"><text x="${a / 2}" y="14">${xml(left)}</text><text x="${a + b / 2}" y="14">${xml(right)}</text></g></svg>`;
}

function svgResponse(svg: string, cacheControl: string, status = 200): Response {
  return new Response(svg, { status, headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'", "Cache-Control": cacheControl, "Access-Control-Allow-Origin": "*", ...HEADERS } });
}
