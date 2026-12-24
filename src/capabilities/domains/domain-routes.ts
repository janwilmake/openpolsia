// HTTP routes for connecting a founder's own domain (see domain-setup.ts):
//
// Owner only (session + company ownership; POST/DELETE also pass the
// worker's cross-site guard, isCrossSiteWrite, because they're under /api/):
//   GET    /api/company/:id/domains/:app/:env/status[?force=1]
//   POST   /api/company/:id/domains/:app/:env/connect   {hostname} (instead of its main address)
//   DELETE /api/company/:id/domains/:app/:env[?hostname=]  (its main address, or that one of its addresses)
//   POST   /api/company/:id/domains/:app/:env/bare      (the bare domain, or www of a bare address; DELETE: stop using it)
//   POST   /api/company/:id/domains/:app/:env/share     -> {url, text}
//   POST   /api/company/:id/domains/:app/setup          {domain, bare, www, preview, email, wildcard}
//          (what the founder ticked, each on its own) -> {zone, errors}
//   GET    /api/company/:id/wildcard/:zone[?force=1]    "*" of a zone (DELETE: stop using it)
//   POST   /api/company/:id/catchall/:zone              {app}: every subdomain to that app (DELETE: stop)
//   GET    /api/domains/cloudflare/start?company=&app=&env=[&zone=][&host=]
//          (zone: start from "*" of that zone when the app has no address there;
//          host: one of the app's addresses other than its main one)
//   GET    /api/domains/cloudflare/callback
//   GET    /api/domains/cloudflare/pending?state=       (what's in the way, or what Cloudflare said)
//   POST   /api/domains/cloudflare/replace              {state, replace} -> {result, state?}
//   POST   /api/domains/cloudflare/retry                {state} -> {result, state?} (Try again, same token)
//   GET    /api/domains/cloudflare/mail-start?company=  the email records (mail-domain.ts)
//   GET    /api/domains/cloudflare/mail-claim?company=&domain=&local=  prove the domain, take over an unverified claim
//   GET    /dashboard/:slug/domain?app=                   the domain page (domainPage, called by worker.ts)
// Public (no login; shows only the steps):
//   GET    /domain-steps/:token, /domain-steps/:token/check
// :env is "production" or "preview".

import { noStoreJson as json, type Env, type Company } from "../../platform/types";
import { companyWithRole } from "../../platform/members";
import { companyPath } from "../../platform/company-path";
import { type createAuth } from "../../platform/auth";
import { signInRedirect } from "../../platform/sign-in";
import { companyPassesGate } from "../../platform/plan";
import {
  addAlias,
  cleanAppName,
  MAIN_APP,
  cleanEnv,
  connectAppDomain,
  setupDomain,
  domainStatus,
  getAlias,
  getAppDomain,
  guideFor,
  releaseAlias,
  rowByShareToken,
  shareToken,
  shareView,
  storedDomainStatuses,
  type DomainEnv,
  type DomainRow,
} from "./domain-setup";
import { guideText } from "./domain-guide";
import { companyCatchallZones, companyCatchalls, removeCatchall, setCatchall } from "./domain-catchall";
import { releaseDomain } from "./domains";
import { addWildcard, companyWildcards, getWildcard, removeWildcard, wildcardName, wildcardStatus } from "./domain-wildcard";
import {
  cloudflareConnectAvailable,
  confirmReplace,
  domainPageUrl,
  handleCallback,
  pendingInfo,
  retryConnect,
  startConnect,
  startMailConnect,
  mailPageUrl,
  usesCloudflare,
  type CfAllowed,
  type CfResultCode,
} from "./domain-cloudflare";
import { domainStepsNotFound, domainStepsPage } from "./pages/domain-steps";
import { domainPageHTML } from "./pages/domain-page";
import { reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import { cleanLocalPart, cleanMailDomain, defaultMailDomain, getMailDomain, mailDomainView, mailRemoveOn } from "../email/mail-domain";
import { mailPanelHTML } from "../email/pages/mail-panel";
import { DEFAULT_BRAND, brandOfHost, companyBrand, siteBrandOf } from "../../platform/brand";
import { companyAddress } from "../../platform/hosts";
import { pendingCount } from "../../platform/confirmations";
import { companyDo } from "../../platform/company-region";

type Auth = ReturnType<typeof createAuth>;


const OWNER_RE = /^\/api\/company\/([^/]+)\/domains\/([^/]+)\/(production|preview)(?:\/(status|connect|bare|share))?$/;
const SETUP_RE = /^\/api\/company\/([^/]+)\/domains\/([^/]+)\/setup$/;
const WILDCARD_RE = /^\/api\/company\/([^/]+)\/wildcard\/([a-z0-9.-]{3,253})$/;
const CATCHALL_RE = /^\/api\/company\/([^/]+)\/catchall\/([a-z0-9.-]{3,253})$/;

/** The routes above (the domain page's), or null for any other path. */
export async function handleDomainRoutes(request: Request, env: Env, url: URL, auth: Auth): Promise<Response | null> {
  const p = url.pathname;
  if (p.startsWith("/domain-steps/")) return sharePage(request, env, url);
  if (p.startsWith("/api/domains/cloudflare/")) return cloudflareRoutes(request, env, url, auth);
  if (SETUP_RE.test(p) || WILDCARD_RE.test(p)) return setupRoutes(request, env, url, auth);
  if (CATCHALL_RE.test(p)) return catchallRoutes(request, env, url, auth);
  const m = p.match(OWNER_RE);
  if (!m) return null;

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return json({ error: "Unauthorized" }, 401);
  const app = cleanAppName(decodeURIComponent(m[2]));
  const domainEnv = cleanEnv(m[3]);
  if (!app || !domainEnv) return json({ error: "Not found" }, 404);
  const company = await companyWithRole<Company & Record<string, unknown>>(env.DB, m[1], session.user.id, "admin");
  if (!company) return json({ error: "Not found" }, 404);

  const cloudflare = cloudflareConnectAvailable(env);
  const action = m[4] || "";
  const respond = async (row: DomainRow | null, refresh: boolean, forceDns = false) =>
    json({ cloudflare, domain: row ? await domainStatus(env, row, { refresh, forceDns }) : null });

  if (action === "status" && request.method === "GET") {
    return respond(await getAppDomain(env.DB, company.id, app, domainEnv), true, url.searchParams.get("force") === "1");
  }
  if (action === "connect" && request.method === "POST") {
    // Only apps that exist (the website always does)
    if (!(await appExists(env, company.id, app))) return json({ error: `There is no app called ${app}.` }, 404);
    const body = await request.json<{ hostname?: unknown }>().catch(() => ({}) as { hostname?: unknown });
    // The panel's "change": the main address is replaced (its other addresses stay)
    const r = await connectAppDomain(env, company.id, app, domainEnv, body.hostname, { replace: true });
    if (!r.ok) return json({ error: r.error }, r.status);
    return respond(r.row, false, true);
  }
  if (action === "" && request.method === "DELETE") {
    // The main address (the panel's), or one of the others by name
    const host = url.searchParams.get("hostname");
    const gone = host ? await appDomainByHostname(env.DB, company.id, app, domainEnv, host) : await getAppDomain(env.DB, company.id, app, domainEnv);
    if (gone) {
      const r = await releaseDomain(env, gone, false);
      if (!r.ok) return json({ error: "Couldn't remove the domain: " + r.error }, 502);
    }
    // The next main address (the oldest other one), if any
    const next = await getAppDomain(env.DB, company.id, app, domainEnv);
    return next ? respond(next, false) : json({ cloudflare, domain: null });
  }

  const row = await getAppDomain(env.DB, company.id, app, domainEnv);
  if (!row) return json({ error: "Connect a domain first." }, 404);

  if (action === "bare" && request.method === "POST") {
    const r = await addAlias(env, row);
    if (!r.ok) return json({ error: r.error }, r.status);
    return respond(row, false, true);
  }
  if (action === "bare" && request.method === "DELETE") {
    const alias = await getAlias(env.DB, row.hostname);
    if (alias) await releaseAlias(env, alias, false);
    return respond(row, false);
  }
  if (action === "share" && request.method === "POST") {
    const token = await shareToken(env.DB, row);
    // On Firmkit's site, its own (the page is in the brand of its host)
    const firmkit = siteBrandOf(url.hostname);
    const base = (firmkit && firmkit.id !== DEFAULT_BRAND.id ? url.origin : env.BETTER_AUTH_URL || url.origin).replace(/\/$/, "");
    const alias = await getAlias(env.DB, row.hostname);
    return json({ url: `${base}/domain-steps/${token}`, text: guideText(guideFor(row, alias)) });
  }
  return new Response("Method not allowed", { status: 405 });
}

/** One address of an app environment, by name. */
async function appDomainByHostname(db: D1Database, companyId: string, app: string, domainEnv: DomainEnv, hostname: string): Promise<DomainRow | null> {
  return db
    .prepare(`SELECT * FROM custom_domain WHERE hostname = ? AND company_id = ? AND app_name = ? AND env = ? AND added_by IS NULL`)
    .bind(hostname.trim().toLowerCase(), companyId, app, domainEnv)
    .first<DomainRow>();
}

/** The apps of a company (the website always exists). */
async function appExists(env: Env, companyId: string, app: string): Promise<boolean> {
  if (app === MAIN_APP) return true;
  const list = (await companyDo(env, companyId)
    .fetch(new Request("https://do/apps"))
    .then((r) => r.json())
    .catch(() => ({ apps: [] }))) as { apps?: { name: string }[] };
  return (list.apps || []).some((a) => a.name === app);
}

/** POST/DELETE .../catchall/:zone (owners and admins): the catch-all of a
 *  domain bought or moved here (domain-catchall.ts). */
async function catchallRoutes(request: Request, env: Env, url: URL, auth: Auth): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return json({ error: "Unauthorized" }, 401);
  const m = url.pathname.match(CATCHALL_RE)!;
  const company = await companyWithRole<Company & Record<string, unknown>>(env.DB, m[1], session.user.id, "admin");
  if (!company) return json({ error: "Not found" }, 404);
  if (request.method === "DELETE") {
    const r = await removeCatchall(env, company.id, m[2]);
    return r.ok ? json({ removed: r.zone }) : json({ error: r.error }, r.status);
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const b = await request.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
  const app = cleanAppName(String(b.app ?? ""));
  if (!app) return json({ error: "Unknown app name." }, 400);
  if (!(await appExists(env, company.id, app))) return json({ error: `There is no app called ${app}.` }, 404);
  const r = await setCatchall(env, company.id, m[2], app, { actor: session.user.id });
  return r.ok ? json({ zone: r.zone, app: r.app, live: r.live, ...(r.problem ? { problem: r.problem } : {}) }) : json({ error: r.error }, r.status);
}

/** POST .../domains/:app/setup and GET/DELETE .../wildcard/:zone (the owner). */
async function setupRoutes(request: Request, env: Env, url: URL, auth: Auth): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return json({ error: "Unauthorized" }, 401);
  const sm = url.pathname.match(SETUP_RE);
  const wm = url.pathname.match(WILDCARD_RE);
  const company = await companyWithRole<Company & Record<string, unknown>>(env.DB, (sm || wm)![1], session.user.id, "admin");
  if (!company) return json({ error: "Not found" }, 404);
  if (wm) {
    const row = await getWildcard(env.DB, wm[2], company.id);
    if (!row) return json({ error: "Not found" }, 404);
    if (request.method === "DELETE") {
      await removeWildcard(env.DB, company.id, row.zone);
      return json({ wildcard: null });
    }
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    return json({ wildcard: await wildcardStatus(env, row, { refresh: true, force: url.searchParams.get("force") === "1" }) });
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const app = cleanAppName(decodeURIComponent(sm![2]));
  if (!app) return json({ error: "Not found" }, 404);
  if (!(await appExists(env, company.id, app))) return json({ error: `There is no app called ${app}.` }, 404);
  const b = await request.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
  const r = await setupDomain(env, company.id, app, b.domain, {
    bare: typeof b.bare === "boolean" ? b.bare : undefined,
    www: typeof b.www === "boolean" ? b.www : undefined,
    preview: b.preview === true,
    // Email is the company's, set up from the website's page
    email: b.email === true && app === MAIN_APP,
    wildcard: b.wildcard === true,
  });
  if (!r.ok) return json({ error: r.error }, r.status);
  return json({ zone: r.zone, errors: r.errors });
}

async function cloudflareRoutes(request: Request, env: Env, url: URL, auth: Auth): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  const p = url.pathname;
  if (!session) {
    // Start: sign in, then back to this same address (its query too), as
    // the dashboard does; Cloudflare's callback: to the dashboard
    if (request.method === "GET" && p === "/api/domains/cloudflare/start") {
      return signInRedirect(request, url.pathname + url.search);
    }
    if (request.method === "GET" && p.endsWith("/callback")) return Response.redirect(url.origin + "/dashboard", 302);
    return json({ error: "Unauthorized" }, 401);
  }
  const available = cloudflareConnectAvailable(env);
  // Back to the app's domain page with the result (the dashboard without a company)
  const back = (company?: { slug: string }, code: CfResultCode = "failed", app = "site", domainEnv: DomainEnv = "production") =>
    Response.redirect(company ? domainPageUrl(url.origin, company, app, domainEnv, code) : `${url.origin}/dashboard?${new URLSearchParams({ domain_cf: code })}`, 302);

  if (p === "/api/domains/cloudflare/start" && request.method === "GET") {
    const companyId = url.searchParams.get("company") || "";
    const app = cleanAppName(url.searchParams.get("app"));
    const domainEnv = cleanEnv(url.searchParams.get("env"));
    if (!app || !domainEnv) return back();
    const company = await companyWithRole<Company & Record<string, unknown>>(env.DB, companyId, session.user.id, "admin");
    if (!company) return back();
    if (!available) return back(company, "failed", app, domainEnv);
    // From the "*" panel (zone=): start from "*" itself, so only its record
    // is made and no address of the app is touched
    const zone = url.searchParams.get("zone") || "";
    const w = zone ? await getWildcard(env.DB, zone, company.id) : null;
    if (zone && !w) return back(company, "expired", app, domainEnv);
    const host = url.searchParams.get("host");
    const row = w
      ? { company_id: company.id, app_name: app, env: domainEnv, hostname: wildcardName(w.zone), zone: w.zone }
      : host
        ? await appDomainByHostname(env.DB, company.id, app, domainEnv, host)
        : await getAppDomain(env.DB, company.id, app, domainEnv);
    if (!row) return back(company, "expired", app, domainEnv);
    // Only for domains whose nameservers are Cloudflare's (what the internet uses)
    if (!(await usesCloudflare(row.zone || row.hostname))) return back(company, "not_cloudflare", app, domainEnv);
    return startConnect(env, session.user.id, row);
  }
  if (p === "/api/domains/cloudflare/mail-start" && request.method === "GET") {
    const company = await companyWithRole<Company & Record<string, unknown>>(env.DB, url.searchParams.get("company") || "", session.user.id, "admin");
    if (!company) return back();
    if (!available || !(await companyPassesGate(env, company.id, company.user_id))) return Response.redirect(mailPageUrl(url.origin, company, "failed"), 302);
    const row = await getMailDomain(env.DB, company.id, url.searchParams.get("domain"));
    if (!row || row.status === "failed" || !row.resend_domain_id) return Response.redirect(mailPageUrl(url.origin, company, "expired"), 302);
    if (!(await usesCloudflare(row.domain))) return Response.redirect(mailPageUrl(url.origin, company, "not_cloudflare"), 302);
    return startMailConnect(env, session.user.id, company.id, row.domain);
  }
  if (p === "/api/domains/cloudflare/mail-claim" && request.method === "GET") {
    const company = await companyWithRole<Company & Record<string, unknown>>(env.DB, url.searchParams.get("company") || "", session.user.id, "admin");
    if (!company) return back();
    if (!available || !(await companyPassesGate(env, company.id, company.user_id))) return Response.redirect(mailPageUrl(url.origin, company, "failed"), 302);
    const d = await cleanMailDomain(url.searchParams.get("domain"));
    const lp = cleanLocalPart(url.searchParams.get("local"));
    if ("error" in d || "error" in lp) return Response.redirect(mailPageUrl(url.origin, company, "claim_failed"), 302);
    if (!(await usesCloudflare(d.domain))) return Response.redirect(mailPageUrl(url.origin, company, "not_cloudflare"), 302);
    return startMailConnect(env, session.user.id, company.id, d.domain, { claim: { localPart: lp.localPart } });
  }
  if (p === "/api/domains/cloudflare/callback" && request.method === "GET") {
    // Even when the button is off for this user now, a state they started
    // is finished (or refused) by handleCallback's own checks
    return Response.redirect(await handleCallback(env, url, session.user.id), 302);
  }
  // The waiting question (replace) or "Try again" (retry)
  if (p === "/api/domains/cloudflare/pending" && request.method === "GET") {
    const info = await pendingInfo(env, session.user.id, url.searchParams.get("state") || "");
    return info ? json(info) : json({ error: "This question expired. Please connect with Cloudflare again." }, 404);
  }
  // A waiting question or Try again: the same checks as start, again
  const allowed: CfAllowed = async (companyId) => {
    if (!available) return false;
    return !!(await companyWithRole<Company & Record<string, unknown>>(env.DB, companyId, session.user.id, "admin"));
  };
  if (p === "/api/domains/cloudflare/replace" && request.method === "POST") {
    const body = await request.json<{ state?: unknown; replace?: unknown }>().catch(() => ({}) as { state?: unknown; replace?: unknown });
    return json(await confirmReplace(env, session.user.id, typeof body.state === "string" ? body.state : "", body.replace === true, allowed));
  }
  if (p === "/api/domains/cloudflare/retry" && request.method === "POST") {
    const body = await request.json<{ state?: unknown }>().catch(() => ({}) as { state?: unknown });
    return json(await retryConnect(env, session.user.id, typeof body.state === "string" ? body.state : "", allowed));
  }
  return json({ error: "Not found" }, 404);
}

/** GET /dashboard/:slug/domain?app=<name>: the domain page of one app (the
 *  whole setup: connect, steps, Connect with Cloudflare, preview address,
 *  share, remove). The caller (worker.ts) has checked the session and that
 *  the company is this founder's. Unknown app: back to the dashboard. */
export async function domainPage(env: Env, url: URL, user: { id: string; email?: string | null; name?: string | null; image?: string | null }, company: Company): Promise<Response> {
  const app = cleanAppName(url.searchParams.get("app"));
  const dashboard = Response.redirect(url.origin + companyPath(company), 302);
  if (!app) return dashboard;
  const list = (await companyDo(env, company.id)
    .fetch(new Request("https://do/apps"))
    .then((r) => r.json())
    .catch(() => ({ apps: [] }))) as { apps?: { name: string; kind?: string | null; preview?: unknown }[] };
  const info = (list.apps || []).find((a) => a && a.name === app) || null;
  const [production, preview] = await Promise.all([getAppDomain(env.DB, company.id, app, "production"), getAppDomain(env.DB, company.id, app, "preview")]);
  // Only apps that exist (the website always has its page), or a domain left
  if (!info && app !== MAIN_APP && !production && !preview) return dashboard;
  const statuses = (await storedDomainStatuses(env.DB, company.id)).filter((s) => s.app === app);
  // "*" of the company's domains (the zones of this app's addresses first)
  const wildcards = await Promise.all((await companyWildcards(env.DB, company.id)).map((w) => wildcardStatus(env, w)));
  const zones = [...new Set([production?.zone, preview?.zone].filter((z): z is string => !!z))];
  // Domains bought or moved here: "All subdomains" (domain-catchall.ts)
  const catchalls = await companyCatchalls(env.DB, company.id);
  const catchall = (await companyCatchallZones(env.DB, company.id)).map((zone) => {
    const c = catchalls.find((x) => x.zone === zone);
    return c ? { zone, app: c.app_name, live: c.state === "live", ...(c.error ? { problem: c.error } : {}) } : { zone, app: null, live: false };
  });
  // Bought here: when each renews or ends (on its row above)
  const registered = (
    await env.DB.prepare(
      `SELECT domain, substr(expires_at, 1, 10) AS ends, (auto_renew = 1 AND auto_renew_off_at IS NULL) AS renews FROM domain_registration WHERE company_id = ? AND state = 'registered' AND sandbox = 0`
    )
      .bind(company.id)
      .all<{ domain: string; ends: string | null; renews: number }>()
      .catch(() => ({ results: [] as { domain: string; ends: string | null; renews: number }[] }))
  ).results?.map((r) => ({ domain: r.domain, ends: r.ends, renews: !!r.renews })) ?? [];
  // Email from hello@<their domain>: on the website's page only
  let mail: string | null = null;
  let emailTick = false;
  if (app === MAIN_APP) {
    // The website's domain's, else the default one (the panel shows one;
    // never a domain set up for another app)
    const own = production?.zone ? await getMailDomain(env.DB, company.id, production.zone).catch(() => null) : null;
    const row = own || (await defaultMailDomain(env.DB, company.id).catch(() => null));
    emailTick = !own || own.status === "failed";
    mail = mailPanelHTML({
      companyId: company.id,
      slug: company.slug,
      address: companyAddress(company.slug, await companyBrand(env.DB, company.id)),
      eligible: await companyPassesGate(env, company.id, company.user_id),
      cloudflare: cloudflareConnectAvailable(env),
      // Suggested: the domain of the website's own address
      suggest: production?.zone || null,
      view: row ? await mailDomainView(row, company.slug, await mailRemoveOn(env.DB, company.id)) : null,
      result: url.searchParams.get("mail_cf"),
    });
  }
  const html = domainPageHTML({
    company: { id: company.id, name: company.name, slug: company.slug },
    app,
    cloudflare: cloudflareConnectAvailable(env),
    // The main addresses in the panels; the app's other addresses listed
    production: statuses.find((s) => s.hostname === production?.hostname) || null,
    preview: statuses.find((s) => s.hostname === preview?.hostname) || null,
    others: statuses
      .filter((s) => s.hostname !== production?.hostname && s.hostname !== preview?.hostname)
      .map((s) => ({ hostname: s.hostname, env: s.env, live: s.live })),
    // A preview address once the app has a preview (or one is connected)
    showPreview: !!preview || (!!info?.kind && !!info.preview),
    mail,
    wildcards,
    catchall,
    registered,
    emailTick,
    // Zones of this app's addresses without "*": offered with one tick
    wildcardOffer: zones.filter((z) => !wildcards.some((w) => w.zone === z)),
    brand: brandOfHost(url.hostname),
    email: user.email || "",
    name: user.name ?? null,
    image: user.image ?? null,
    approvals: await pendingCount(env.DB, user.id),
  });
  return new Response(html, {
    headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin" },
  });
}

function nonce(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
}

async function sharePage(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  const m = url.pathname.match(/^\/domain-steps\/([A-Za-z0-9_-]{32})(\/check)?\/?$/);
  const row = m ? await rowByShareToken(env.DB, m[1]) : null;
  const headers = (type: string, n?: string) => ({
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    ...(n ? { "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${n}'; script-src 'nonce-${n}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` } : {}),
  });
  if (m?.[2]) {
    if (!row) return new Response(JSON.stringify({ error: "This link doesn't work anymore." }), { status: 404, headers: headers("application/json") });
    // Each check asks DNS a few questions: a limit per link and for all links
    const allowed = (await reserveDailyLimit(env.DB, "domain_share_check:" + m[1], 200)) && (await reserveDailyCap(env.DB, "domain_share_check"));
    const v = await shareView(env, row, allowed);
    return new Response(JSON.stringify({ hostname: v.hostname, live: v.live, stage: v.stage, checks: v.checks }), { headers: headers("application/json") });
  }
  const n = nonce();
  if (!row) return new Response(domainStepsNotFound(n), { status: 404, headers: headers("text/html;charset=utf-8", n) });
  return new Response(domainStepsPage(await shareView(env, row, false), n, brandOfHost(url.hostname)), { headers: headers("text/html;charset=utf-8", n) });
}
