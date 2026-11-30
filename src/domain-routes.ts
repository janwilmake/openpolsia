// HTTP routes for connecting a founder's own domain (see domain-setup.ts):
//
// Owner only (session + company ownership; POST/DELETE also pass the
// worker's cross-site guard, isCrossSiteWrite, because they're under /api/):
//   GET    /api/company/:id/domains/:app/:env/status[?force=1]
//   POST   /api/company/:id/domains/:app/:env/connect   {hostname}
//   DELETE /api/company/:id/domains/:app/:env
//   POST   /api/company/:id/domains/:app/:env/bare      (DELETE: stop using it)
//   POST   /api/company/:id/domains/:app/:env/share     -> {url, text}
//   GET    /api/domains/cloudflare/start?company=&app=&env=
//   GET    /api/domains/cloudflare/callback
//   GET    /api/domains/cloudflare/replace?state=       (what's in the way)
//   POST   /api/domains/cloudflare/replace              {state, replace}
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
  domainStatus,
  getAlias,
  getAppDomain,
  guideFor,
  releaseAlias,
  rowByShareToken,
  shareToken,
  shareView,
  type DomainRow,
} from "./domain-setup";
import { guideText } from "./domain-guide";
import { removeAppDomain } from "./domains";
import { cloudflareConnectAvailable, confirmReplace, handleCallback, replaceInfo, startConnect, usesCloudflare } from "./domain-cloudflare";
import { domainStepsNotFound, domainStepsPage } from "./pages/domain-steps";
import { reserveDailyCap, reserveDailyLimit } from "./caps";

type Auth = ReturnType<typeof createAuth>;

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

const OWNER_RE = /^\/api\/company\/([^/]+)\/domains\/([^/]+)\/(production|preview)(?:\/(status|connect|bare|share))?$/;

/** The routes above, or null for any other path. Call it on the main host
 *  before the generic /api/company/:id/* proxy. */
export async function handleDomainRoutes(request: Request, env: Env, url: URL, auth: Auth): Promise<Response | null> {
  const p = url.pathname;
  if (p.startsWith("/domain-steps/")) return sharePage(request, env, url);
  if (p.startsWith("/api/domains/cloudflare/")) return cloudflareRoutes(request, env, url, auth);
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
    if (app !== MAIN_APP) {
      const list = (await env.COMPANY_DO.get(env.COMPANY_DO.idFromName(company.id))
        .fetch(new Request("https://do/apps"))
        .then((r) => r.json())
        .catch(() => ({ apps: [] }))) as { apps?: { name: string }[] };
      if (!(list.apps || []).some((a) => a.name === app)) return json({ error: `There is no app called ${app}.` }, 404);
    }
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

async function cloudflareRoutes(request: Request, env: Env, url: URL, auth: Auth): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  const p = url.pathname;
  if (!session) {
    if (request.method === "GET" && (p.endsWith("/start") || p.endsWith("/callback"))) return Response.redirect(url.origin + "/dashboard", 302);
    return json({ error: "Unauthorized" }, 401);
  }
  const available = cloudflareConnectAvailable(env, session.user.email);
  const dashboard = (id?: string, code = "failed", app = "site", domainEnv = "production") =>
    Response.redirect(`${url.origin}/dashboard${id ? "/" + encodeURIComponent(id) : ""}?${new URLSearchParams({ domain_cf: code, app, env: domainEnv })}`, 302);

  if (p === "/api/domains/cloudflare/start" && request.method === "GET") {
    const companyId = url.searchParams.get("company") || "";
    const app = cleanAppName(url.searchParams.get("app"));
    const domainEnv = cleanEnv(url.searchParams.get("env"));
    if (!app || !domainEnv) return dashboard(companyId);
    const company = await env.DB.prepare(`SELECT * FROM "company" WHERE id = ? AND user_id = ?`).bind(companyId, session.user.id).first<Company>();
    if (!company) return dashboard();
    const plan = await getPlan(env, session.user.id);
    if (!available || !plan.subscribed || isInactive(plan, company)) return dashboard(company.id, "failed", app, domainEnv);
    const row = await getAppDomain(env.DB, company.id, app, domainEnv);
    if (!row) return dashboard(company.id, "expired", app, domainEnv);
    // Only for domains whose nameservers are Cloudflare's (what the internet uses)
    if (!(await usesCloudflare(row.zone || row.hostname))) return dashboard(company.id, "not_cloudflare", app, domainEnv);
    return startConnect(env, session.user.id, row);
  }
  if (p === "/api/domains/cloudflare/callback" && request.method === "GET") {
    // Even when the button is off for this user now, a state they started
    // is finished (or refused) by handleCallback's own checks
    return Response.redirect(await handleCallback(env, url, session.user.id), 302);
  }
  if (p === "/api/domains/cloudflare/replace" && request.method === "GET") {
    const info = await replaceInfo(env, session.user.id, url.searchParams.get("state") || "");
    return info ? json(info) : json({ error: "This question expired. Please connect with Cloudflare again." }, 404);
  }
  if (p === "/api/domains/cloudflare/replace" && request.method === "POST") {
    const body = await request.json<{ state?: unknown; replace?: unknown }>().catch(() => ({}) as { state?: unknown; replace?: unknown });
    const result = await confirmReplace(env, session.user.id, typeof body.state === "string" ? body.state : "", body.replace === true);
    return json({ result });
  }
  return json({ error: "Not found" }, 404);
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
