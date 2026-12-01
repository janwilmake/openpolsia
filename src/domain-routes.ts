// HTTP routes for connecting a founder's own domain (see domain-setup.ts):
//
// Owner only (session + company ownership; POST/DELETE also pass the
// worker's cross-site guard, isCrossSiteWrite, because they're under /api/):
//   GET    /api/company/:id/domains/:app/:env/status[?force=1]
//   POST   /api/company/:id/domains/:app/:env/connect   {hostname}
//   DELETE /api/company/:id/domains/:app/:env
//   POST   /api/company/:id/domains/:app/:env/bare      (DELETE: stop using it)
//   POST   /api/company/:id/domains/:app/:env/share     -> {url, text}
//   POST   /api/company/:id/domains/:app/setup          {domain, bare, www, preview, email, wildcard}
//          (what the founder ticked, each on its own) -> {zone, errors}
//   GET    /api/company/:id/wildcard/:zone[?force=1]    "*" of a zone (DELETE: stop using it)
//   GET    /api/domains/cloudflare/start?company=&app=&env=[&zone=][&find=1&keep=<state>]
//          (zone: start from "*" of that zone when the app has no address there)
//          (find: "Find the Worker", a sign-in with the read-only Workers scope; keep: the guided
//          step's waiting state, back on cancel, revoked once the new sign-in works)
//   GET    /api/domains/cloudflare/callback
//   GET    /api/domains/cloudflare/pending?state=       (what's in the way, or what Cloudflare said)
//   POST   /api/domains/cloudflare/replace              {state, replace} -> {result, state?}
//   POST   /api/domains/cloudflare/retry                {state} -> {result, state?} (Try again, same token)
//   GET    /api/domains/cloudflare/check?state=         -> {attached, watch, expired?} (names still on a Worker; read only)
//   GET    /api/domains/cloudflare/mail-start?company=  the email records (mail-domain.ts)
//   GET    /api/domains/cloudflare/mail-claim?company=&domain=&local=  prove the domain, take over an unverified claim
//   GET    /dashboard/:id/domain?app=                   the domain page (domainPage, called by worker.ts)
// Public (no login; shows only the steps):
//   GET    /domain-steps/:token, /domain-steps/:token/check
// :env is "production" or "preview".

import type { Env, Company } from "./types";
import type { createAuth } from "./auth";
import { getPlan, isInactive } from "./plan";
import {
  addBareDomain,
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
import { removeAppDomain } from "./domains";
import { addWildcard, companyWildcards, getWildcard, removeWildcard, wildcardName, wildcardStatus } from "./domain-wildcard";
import {
  checkWorker,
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
import { reserveDailyCap, reserveDailyLimit } from "./caps";
import { cleanLocalPart, cleanMailDomain, getMailDomain, mailDomainView } from "./mail-domain";
import { mailPanelHTML } from "./pages/mail-panel";

type Auth = ReturnType<typeof createAuth>;

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

const OWNER_RE = /^\/api\/company\/([^/]+)\/domains\/([^/]+)\/(production|preview)(?:\/(status|connect|bare|share))?$/;
const SETUP_RE = /^\/api\/company\/([^/]+)\/domains\/([^/]+)\/setup$/;
const WILDCARD_RE = /^\/api\/company\/([^/]+)\/wildcard\/([a-z0-9.-]{3,253})$/;

/** The routes above, or null for any other path. Call it on the main host
 *  before the generic /api/company/:id/* proxy. */
export async function handleDomainRoutes(request: Request, env: Env, url: URL, auth: Auth): Promise<Response | null> {
  const p = url.pathname;
  if (p.startsWith("/domain-steps/")) return sharePage(request, env, url);
  if (p.startsWith("/api/domains/cloudflare/")) return cloudflareRoutes(request, env, url, auth);
  if (SETUP_RE.test(p) || WILDCARD_RE.test(p)) return setupRoutes(request, env, url, auth);
  const m = p.match(OWNER_RE);
  if (!m) return null;

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return json({ error: "Unauthorized" }, 401);
  const app = cleanAppName(decodeURIComponent(m[2]));
  const domainEnv = cleanEnv(m[3]);
  if (!app || !domainEnv) return json({ error: "Not found" }, 404);
  const company = await env.DB.prepare(`SELECT * FROM "company" WHERE id = ? AND user_id = ?`).bind(m[1], session.user.id).first<Company>();
  if (!company) return json({ error: "Not found" }, 404);

  const plan = await getPlan(env, session.user.id);
  const eligible = plan.subscribed && !isInactive(plan, company);
  const cloudflare = cloudflareConnectAvailable(env, session.user.email);
  const action = m[4] || "";
  const notEligible = () =>
    json(
      {
        error: plan.subscribed
          ? "This company isn't covered by your plan right now. Make it active to use your own domain."
          : "Your own domain is available on the Company plan. Start the free trial on your dashboard to use it (see /pricing).",
        eligible: false,
      },
      403
    );
  const respond = async (row: DomainRow | null, refresh: boolean, forceDns = false) =>
    json({ eligible, cloudflare, domain: row ? await domainStatus(env, row, { refresh: refresh && eligible, forceDns }) : null });

  if (action === "status" && request.method === "GET") {
    return respond(await getAppDomain(env.DB, company.id, app, domainEnv), true, url.searchParams.get("force") === "1");
  }
  if (action === "connect" && request.method === "POST") {
    if (!eligible) return notEligible();
    // Only apps that exist (the website always does)
    if (!(await appExists(env, company.id, app))) return json({ error: `There is no app called ${app}.` }, 404);
    const body = await request.json<{ hostname?: unknown }>().catch(() => ({}) as { hostname?: unknown });
    const r = await connectAppDomain(env, company.id, app, domainEnv, body.hostname);
    if (!r.ok) return json({ error: r.error }, r.status);
    return respond(r.row, false, true);
  }
  if (action === "" && request.method === "DELETE") {
    const r = await removeAppDomain(env, company.id, { app, env: domainEnv });
    if (!r.ok) return json({ error: "Couldn't remove the domain: " + r.error }, 502);
    return json({ eligible, cloudflare, domain: null });
  }

  const row = await getAppDomain(env.DB, company.id, app, domainEnv);
  if (!row) return json({ error: "Connect a domain first." }, 404);

  if (action === "bare" && request.method === "POST") {
    if (!eligible) return notEligible();
    const r = await addBareDomain(env, row);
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
    const base = (env.BETTER_AUTH_URL || url.origin).replace(/\/$/, "");
    const alias = await getAlias(env.DB, row.hostname);
    return json({ url: `${base}/domain-steps/${token}`, text: guideText(guideFor(row, alias)) });
  }
  return new Response("Method not allowed", { status: 405 });
}

/** The apps of a company (the website always exists). */
async function appExists(env: Env, companyId: string, app: string): Promise<boolean> {
  if (app === MAIN_APP) return true;
  const list = (await env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId))
    .fetch(new Request("https://do/apps"))
    .then((r) => r.json())
    .catch(() => ({ apps: [] }))) as { apps?: { name: string }[] };
  return (list.apps || []).some((a) => a.name === app);
}

/** POST .../domains/:app/setup and GET/DELETE .../wildcard/:zone (the owner). */
async function setupRoutes(request: Request, env: Env, url: URL, auth: Auth): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return json({ error: "Unauthorized" }, 401);
  const sm = url.pathname.match(SETUP_RE);
  const wm = url.pathname.match(WILDCARD_RE);
  const company = await env.DB.prepare(`SELECT * FROM "company" WHERE id = ? AND user_id = ?`).bind((sm || wm)![1], session.user.id).first<Company>();
  if (!company) return json({ error: "Not found" }, 404);
  const plan = await getPlan(env, session.user.id);
  const eligible = plan.subscribed && !isInactive(plan, company);
  if (wm) {
    const row = await getWildcard(env.DB, wm[2], company.id);
    if (!row) return json({ error: "Not found" }, 404);
    if (request.method === "DELETE") {
      await removeWildcard(env.DB, company.id, row.zone);
      return json({ wildcard: null });
    }
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    return json({ wildcard: await wildcardStatus(env, row, { refresh: eligible, force: url.searchParams.get("force") === "1" }) });
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!eligible) return json({ error: "Your own domain is available for active companies on the Company plan." }, 403);
  const app = cleanAppName(decodeURIComponent(sm![2]));
  if (!app) return json({ error: "Not found" }, 404);
  if (!(await appExists(env, company.id, app))) return json({ error: `There is no app called ${app}.` }, 404);
  const b = await request.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
  const r = await setupDomain(env, company.id, app, b.domain, {
    bare: b.bare === true,
    www: b.www === true,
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
    if (request.method === "GET" && (p.endsWith("/start") || p.endsWith("/callback"))) return Response.redirect(url.origin + "/dashboard", 302);
    return json({ error: "Unauthorized" }, 401);
  }
  const available = cloudflareConnectAvailable(env, session.user.email);
  // Back to the app's domain page with the result (the dashboard without a company)
  const back = (id?: string, code: CfResultCode = "failed", app = "site", domainEnv: DomainEnv = "production") =>
    Response.redirect(id ? domainPageUrl(url.origin, id, app, domainEnv, code) : `${url.origin}/dashboard?${new URLSearchParams({ domain_cf: code })}`, 302);

  if (p === "/api/domains/cloudflare/start" && request.method === "GET") {
    const companyId = url.searchParams.get("company") || "";
    const app = cleanAppName(url.searchParams.get("app"));
    const domainEnv = cleanEnv(url.searchParams.get("env"));
    if (!app || !domainEnv) return back();
    const company = await env.DB.prepare(`SELECT * FROM "company" WHERE id = ? AND user_id = ?`).bind(companyId, session.user.id).first<Company>();
    if (!company) return back();
    const plan = await getPlan(env, session.user.id);
    if (!available || !plan.subscribed || isInactive(plan, company)) return back(company.id, "failed", app, domainEnv);
    // From the "*" panel (zone=): start from "*" itself, so only its record
    // is made and no address of the app is touched
    const zone = url.searchParams.get("zone") || "";
    const w = zone ? await getWildcard(env.DB, zone, company.id) : null;
    if (zone && !w) return back(company.id, "expired", app, domainEnv);
    const row = w ? { company_id: company.id, app_name: app, env: domainEnv, hostname: wildcardName(w.zone), zone: w.zone } : await getAppDomain(env.DB, company.id, app, domainEnv);
    if (!row) return back(company.id, "expired", app, domainEnv);
    // Only for domains whose nameservers are Cloudflare's (what the internet uses)
    if (!(await usesCloudflare(row.zone || row.hostname))) return back(company.id, "not_cloudflare", app, domainEnv);
    // "Find the Worker": the guided step's waiting state goes along (back on cancel)
    return startConnect(env, session.user.id, row, { find: url.searchParams.get("find") === "1", keep: url.searchParams.get("keep") });
  }
  if (p === "/api/domains/cloudflare/mail-start" && request.method === "GET") {
    const company = await env.DB.prepare(`SELECT * FROM "company" WHERE id = ? AND user_id = ?`).bind(url.searchParams.get("company") || "", session.user.id).first<Company>();
    if (!company) return back();
    const plan = await getPlan(env, session.user.id);
    if (!available || !plan.subscribed || isInactive(plan, company)) return Response.redirect(mailPageUrl(url.origin, company.id, "failed"), 302);
    const row = await getMailDomain(env.DB, company.id);
    if (!row || row.status === "failed" || !row.resend_domain_id) return Response.redirect(mailPageUrl(url.origin, company.id, "expired"), 302);
    if (!(await usesCloudflare(row.domain))) return Response.redirect(mailPageUrl(url.origin, company.id, "not_cloudflare"), 302);
    return startMailConnect(env, session.user.id, company.id, row.domain);
  }
  if (p === "/api/domains/cloudflare/mail-claim" && request.method === "GET") {
    const company = await env.DB.prepare(`SELECT * FROM "company" WHERE id = ? AND user_id = ?`).bind(url.searchParams.get("company") || "", session.user.id).first<Company>();
    if (!company) return back();
    const plan = await getPlan(env, session.user.id);
    if (!available || !plan.subscribed || isInactive(plan, company)) return Response.redirect(mailPageUrl(url.origin, company.id, "failed"), 302);
    const d = await cleanMailDomain(url.searchParams.get("domain"));
    const lp = cleanLocalPart(url.searchParams.get("local"));
    if ("error" in d || "error" in lp) return Response.redirect(mailPageUrl(url.origin, company.id, "claim_failed"), 302);
    if (!(await usesCloudflare(d.domain))) return Response.redirect(mailPageUrl(url.origin, company.id, "not_cloudflare"), 302);
    return startMailConnect(env, session.user.id, company.id, d.domain, { claim: { localPart: lp.localPart } });
  }
  if (p === "/api/domains/cloudflare/callback" && request.method === "GET") {
    // Even when the button is off for this user now, a state they started
    // is finished (or refused) by handleCallback's own checks
    return Response.redirect(await handleCallback(env, url, session.user.id), 302);
  }
  // The waiting question (replace) or "Try again" (retry); /replace is the old name
  if ((p === "/api/domains/cloudflare/pending" || p === "/api/domains/cloudflare/replace") && request.method === "GET") {
    const info = await pendingInfo(env, session.user.id, url.searchParams.get("state") || "");
    return info ? json(info) : json({ error: "This question expired. Please connect with Cloudflare again." }, 404);
  }
  // A waiting question or Try again: the same checks as start, again
  const allowed: CfAllowed = async (companyId) => {
    if (!available) return false;
    const company = await env.DB.prepare(`SELECT * FROM "company" WHERE id = ? AND user_id = ?`).bind(companyId, session.user.id).first<Company>();
    if (!company) return false;
    const plan = await getPlan(env, session.user.id);
    return plan.subscribed && !isInactive(plan, company);
  };
  if (p === "/api/domains/cloudflare/replace" && request.method === "POST") {
    const body = await request.json<{ state?: unknown; replace?: unknown }>().catch(() => ({}) as { state?: unknown; replace?: unknown });
    return json(await confirmReplace(env, session.user.id, typeof body.state === "string" ? body.state : "", body.replace === true, allowed));
  }
  // While the founder removes names from their Worker: which are still there
  if (p === "/api/domains/cloudflare/check" && request.method === "GET") {
    return json(await checkWorker(env, session.user.id, url.searchParams.get("state") || "", allowed));
  }
  if (p === "/api/domains/cloudflare/retry" && request.method === "POST") {
    const body = await request.json<{ state?: unknown }>().catch(() => ({}) as { state?: unknown });
    return json(await retryConnect(env, session.user.id, typeof body.state === "string" ? body.state : "", allowed));
  }
  return json({ error: "Not found" }, 404);
}

/** GET /dashboard/:id/domain?app=<name>: the domain page of one app (the
 *  whole setup: connect, steps, Connect with Cloudflare, preview address,
 *  share, remove). The caller (worker.ts) has checked the session and that
 *  the company is this founder's. Unknown app: back to the dashboard. */
export async function domainPage(env: Env, url: URL, user: { id: string; email?: string | null }, company: Company): Promise<Response> {
  const app = cleanAppName(url.searchParams.get("app"));
  const dashboard = Response.redirect(`${url.origin}/dashboard/${encodeURIComponent(company.id)}`, 302);
  if (!app) return dashboard;
  const list = (await env.COMPANY_DO.get(env.COMPANY_DO.idFromName(company.id))
    .fetch(new Request("https://do/apps"))
    .then((r) => r.json())
    .catch(() => ({ apps: [] }))) as { apps?: { name: string; kind?: string | null; preview?: unknown }[] };
  const info = (list.apps || []).find((a) => a && a.name === app) || null;
  const [production, preview] = await Promise.all([getAppDomain(env.DB, company.id, app, "production"), getAppDomain(env.DB, company.id, app, "preview")]);
  // Only apps that exist (the website always has its page), or a domain left
  if (!info && app !== MAIN_APP && !production && !preview) return dashboard;
  const plan = await getPlan(env, user.id);
  const inactive = plan.subscribed && isInactive(plan, company);
  const statuses = (await storedDomainStatuses(env.DB, company.id)).filter((s) => s.app === app);
  // "*" of the company's domains (the zones of this app's addresses first)
  const wildcards = await Promise.all((await companyWildcards(env.DB, company.id)).map((w) => wildcardStatus(env, w)));
  const zones = [...new Set([production?.zone, preview?.zone].filter((z): z is string => !!z))];
  // Email from hello@<their domain>: on the website's page only
  let mail: string | null = null;
  let emailTick = false;
  if (app === MAIN_APP) {
    const row = await getMailDomain(env.DB, company.id).catch(() => null);
    emailTick = !row || row.status === "failed";
    mail = mailPanelHTML({
      companyId: company.id,
      slug: company.slug,
      eligible: plan.subscribed && !inactive,
      inactive,
      cloudflare: cloudflareConnectAvailable(env, user.email),
      // Suggested: the domain of the website's own address
      suggest: production?.zone || null,
      view: row ? await mailDomainView(row, company.slug) : null,
      result: url.searchParams.get("mail_cf"),
    });
  }
  const html = domainPageHTML({
    company: { id: company.id, name: company.name },
    app,
    eligible: plan.subscribed && !inactive,
    inactive,
    cloudflare: cloudflareConnectAvailable(env, user.email),
    production: statuses.find((s) => s.env === "production") || null,
    preview: statuses.find((s) => s.env === "preview") || null,
    // A preview address once the app has a preview (or one is connected)
    showPreview: !!preview || (!!info?.kind && !!info.preview),
    mail,
    wildcards,
    emailTick,
    // Zones of this app's addresses without "*": offered with one tick
    wildcardOffer: zones.filter((z) => !wildcards.some((w) => w.zone === z)),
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
  return new Response(domainStepsPage(await shareView(env, row, false), n), { headers: headers("text/html;charset=utf-8", n) });
}
