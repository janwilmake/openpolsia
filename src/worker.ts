import { createAuth, googleSignInRedirect } from "./auth";
import { getPlan, isInactive, activateCompany, syncActiveCompanies, setPreferredActivation, nextSwitchAt, NEW_COMPANY_ACTIVE_SQL } from "./plan";
import { TASK_CREDITS, type Env, type Company } from "./types";
import { dashboardHTML } from "./pages/dashboard";
import { documentsPageHTML } from "./pages/documents";
import { tasksPageHTML } from "./pages/tasks";
import { emailsPageHTML } from "./pages/emails";
import {
  createOrGetCustomer,
  createCheckoutSession,
  createPortalSession,
  updateSubscriptionQuantity,
  handleWebhook,
} from "./stripe";
import { faviconResponse } from "./brand";
import { handleAdmin } from "./admin";
import { sendDailyReport, checkHealth } from "./monitor";
import { fromCloudflare, handleInboundMail, handleResendInbound, pruneInboundSeen } from "./inbound-mail";
import { checkMailDomains, removeMailDomain, sweepMailDomains } from "./mail-domain";
import { handleMailDomainRoutes } from "./mail-domain-routes";
import {
  isPlatformHost,
  isServable,
  getDomainByHostname,
  removeCompanyDomains,
  sweepDomains,
  targetOf,
} from "./domains";
import { parseAppHost, resolveAppHost, MAIN_APP, type AppTarget } from "./apps";
import { appEdge } from "./app-edge";
import { activeOwnDomains } from "./app-address";
import { PLATFORM_DOMAIN, companyAddress, isSitesApex, onPlatformDomain, onSitesDomain, siteLabel, slugOfCompanyAddress } from "./hosts";
import { handleDomainRoutes, domainPage } from "./domain-routes";
import { newCompanySlug } from "./slugs";
import { checkPendingDomains, aliasRedirect, storedDomainSummaries } from "./domain-setup";
import { cloudflareConnectAvailable, cleanupOAuthStates } from "./domain-cloudflare";
import { IMAGE_TRANSFORM_PATH, publicImageTransformResponse } from "./image-transform";
import { parseReposHost, handleReposHost, handleReposLogin } from "./repos-host";
import { pruneDailyCaps } from "./caps";
import { FILES_API_PATH, publicFilesResponse, handleOwnerFilesRoute, cleanupFiles, cleanupPrefix, sweepFileCleanups, reconcileFileUsage } from "./files";
import {
  STRIPE_API_HOST,
  CONNECT_WEBHOOK_PATH,
  handleConnectWebhook,
  retryStripeDeliveries,
  checkConnectWebhooks,
  refreshStaleAccounts,
  pruneStripeData,
  removeCompanyStripe,
  startLiveOnboarding,
  refreshAccount,
  getAccount,
  paymentsSummary,
  revokeAppRules,
  allowRefusedAppKind
} from "./stripe-connect";
import { handleStripeApi } from "./stripe-proxy";
import { runFeeRebates } from "./stripe-fee-rebates";
import { reconcileUsage } from "./usage-reconcile";
import { handleMcp, pruneMcpCalls } from "./mcp";
import { handleMcpUpload, pruneMcpUploads, UPLOAD_PATH } from "./mcp-upload";
import { handleMcpSecretLink, pruneMcpSecretLinks, SECRET_LINK_PATH } from "./mcp-secret";
import { handleMcpOAuth, listCompanyGrants, revokeCompanyGrants, revokeGrant, pruneMcpAuth, MCP_PATH } from "./mcp-oauth";

const DAILY_REPORT_CRON = "0 7 * * *";
const DOMAIN_CHECK_CRON = "*/15 * * * *";
import indexPageHTML from "../public/index.html";
import newPageHTML from "../public/new.html";
import aboutPageHTML from "../public/about.html";
import termsPageHTML from "../public/terms.html";
import privacyPageHTML from "../public/privacy.html";
import pricingPageHTML from "../public/pricing.html";

export { CompanyDO } from "./company-do";
// The fetch() gateway of app sandboxes (globalOutbound, via ctx.exports)
export { AppGateway } from "./apps";
// env.FILES of worker apps (their own folder in R2, via ctx.exports)
export { AppFiles } from "./app-files";
// The tail of stateless app sandboxes: their real CPU (metering, usage.ts)
export { AppTail } from "./app-tail";
// Apps' Durable Objects: one AppHost per object, and env.OBJECTS of the
// app's sandbox (via ctx.exports), see app-host.ts
export { AppHost, AppObjects } from "./app-host";
export type { Env } from "./types";

/** The company's custom domains for the dashboard cards (as stored, one
 *  line each: see domainSummary in domain-setup.ts), one list with app and
 *  env, and whether "Connect with Cloudflare" may be shown.
 *  The whole setup is on the domain page (/dashboard/:id/domain?app=). */
async function dashboardDomains(env: Env, companyId: string, waitUntil?: (p: Promise<unknown>) => void) {
  // The Payments section (payments-panel.ts), when payments are set up
  // here: charges read from Stripe for a mode whose events may not arrive,
  // waited for at most 1.5 s (the rest lands for the next refresh)
  // ... and the outside agents connected over MCP ("Connected agents",
  // mcp-oauth.ts; undefined before migration 0038: the box stays empty)
  const [customDomains, payments, mcpGrants] = await Promise.all([
    storedDomainSummaries(env.DB, companyId).catch(() => []),
    env.STRIPE_TEST_SECRET_KEY ? paymentsSummary(env, companyId, { fromStripe: true, waitMs: 1_500, waitUntil }).catch(() => null) : Promise.resolve(null),
    listCompanyGrants(env.DB, companyId).catch(() => undefined)
  ]);
  return { customDomains, domainCloudflare: cloudflareConnectAvailable(env), payments, mcpGrants };
}

function generateId() {
  return crypto.randomUUID();
}

/**
 * A request that changes something (not GET/HEAD) on /api/* or /admin/*
 * that another site started. Company websites and apps are on openpolsia.app
 * (hosts.ts), another site, so SameSite cookies already keep the session
 * out of their requests; this check stays as the second line, and still
 * holds for the platform's other subdomains. Only same-origin counts:
 * browsers send Sec-Fetch-Site; without it, an Origin header (when sent)
 * must be this origin. Exempt: the Stripe webhook (server to server). Better
 * Auth's cross-site step, the Google OAuth callback, is a GET.
 * Also the MCP consent form (/oauth/consent, mcp-oauth.ts); the endpoints
 * MCP clients call (/oauth/register, /oauth/token, /mcp) take no cookies
 * and are meant for other origins.
 */
function isCrossSiteWrite(request: Request, url: URL): boolean {
  if (request.method === "GET" || request.method === "HEAD") return false;
  const p = url.pathname;
  if (!(p.startsWith("/api/") || p === "/admin" || p.startsWith("/admin/") || p === "/oauth/consent")) return false;
  if (p === "/api/webhooks/stripe") return false;
  const site = request.headers.get("sec-fetch-site");
  if (site) return site !== "same-origin";
  const origin = request.headers.get("origin");
  return !!origin && origin !== url.origin;
}

/**
 * Which app of which company a public host name serves, or null when it
 * isn't a company host. Every company and app request is resolved here to
 * (company, app, env) (kept for a few seconds per isolate, see
 * AppEdge.target) and then served at the edge (app-edge.ts):
 * - <slug>.openpolsia.app: the main app (the website), live
 * - <app>--<slug>.openpolsia.app, <app>--preview-<token>--<slug>...: see apps.ts
 * - a custom domain: the app and environment it was connected for
 * An openpolsia.app address whose app environment has an active own domain
 * carries it (ownHost): the edge sends visitors there (app-address.ts).
 * Hosts on openpolsia.com are never company hosts (null; worker.ts answers
 * 404 for the ones that aren't OpenPolsia's own, see hosts.ts).
 * (<slug>-repos.openpolsia.com, the repos host, is handled before this:
 * see repos-host.ts)
 */
async function resolveCompanyHost(request: Request, env: Env, hostname: string): Promise<AppTarget | Response | null> {
  const appHost = parseAppHost(hostname);
  if (appHost) return resolveAppHost(request, env, appHost);

  const label = siteLabel(hostname);
  if (label && label !== "www") {
    const company = await env.DB.prepare(`SELECT id, slug FROM "company" WHERE slug = ?`)
      .bind(label)
      .first<{ id: string; slug: string }>();
    if (!company) return new Response("Company not found", { status: 404 });
    // The website on an active own domain: its only address (AppEdge.serve redirects)
    const ownHost = (await activeOwnDomains(env.DB, company.id))[MAIN_APP]?.production;
    return { companyId: company.id, slug: company.slug, app: MAIN_APP, env: "production", via: "subdomain", ...(ownHost ? { ownHost } : {}) };
  }

  // Custom domains (Cloudflare for SaaS, see domains.ts): any other hostname
  // is a company's own domain, or unknown
  if (!isPlatformHost(hostname, env)) {
    const domain = await getDomainByHostname(env, hostname);
    // A bare domain (example.com) of a www address: visitors go on to www
    // (domain_alias, see domain-setup.ts)
    if (!domain || !isServable(domain)) {
      const redirect = await aliasRedirect(env, hostname, new URL(request.url));
      if (redirect) return redirect;
    }
    if (!domain || !isServable(domain)) return new Response("Not found", { status: 404 });
    const company = await env.DB.prepare(`SELECT id, slug FROM "company" WHERE id = ?`)
      .bind(domain.company_id)
      .first<{ id: string; slug: string }>();
    if (!company) return new Response("Not found", { status: 404 });
    const t = targetOf(domain);
    return { companyId: company.id, slug: company.slug, app: t.app, env: t.env, via: "custom-domain" };
  }
  return null;
}

/** The bounce text for mail to a company's old address, <slug>@openpolsia.com
 *  (also under its slug from before migration 0037): where to write now.
 *  Nothing is forwarded. null when it isn't one. */
async function movedAddressNote(env: Env, to: string): Promise<string | null> {
  const a = String(to || "").trim().toLowerCase();
  const at = a.lastIndexOf("@");
  if (at <= 0 || a.slice(at + 1) !== PLATFORM_DOMAIN) return null;
  const local = a.slice(0, at);
  if (!/^[a-z0-9_-]{1,64}$/.test(local)) return null;
  try {
    const row =
      (await env.DB.prepare(`SELECT slug FROM "company" WHERE slug = ?`).bind(local).first<{ slug: string }>()) ||
      (await env.DB.prepare(`SELECT c.slug FROM slug_rename r JOIN "company" c ON c.id = r.company_id WHERE r.old_slug = ? AND r.renamed_at IS NOT NULL`)
        .bind(local)
        .first<{ slug: string }>());
    return row?.slug ? `This address has moved. Please write to ${companyAddress(row.slug)}` : null;
  } catch {
    return null;
  }
}

export default {
  // Monitoring: daily report at 07:00 UTC, AI health check every hour;
  // custom domains that aren't live yet are checked every 15 minutes.
  // Hourly too: the monthly refund of OpenPolsia's fee above the brackets
  // (stripe-fee-rebates.ts), a few companies per run.
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (controller.cron === DAILY_REPORT_CRON) {
      ctx.waitUntil(sendDailyReport(env));
      // Old daily counters (caps.ts)
      ctx.waitUntil(pruneDailyCaps(env.DB).catch((e) => console.log("daily cap prune failed", String(e).slice(0, 120))));
      // Release custom domains that are no longer covered
      ctx.waitUntil(sweepDomains(env).catch((e) => console.log("custom domain sweep failed", String(e).slice(0, 120))));
      // ... and email domains (mail-domain.ts), and old inbound webhook ids
      ctx.waitUntil(sweepMailDomains(env).catch((e) => console.log("mail domain sweep failed", String(e).slice(0, 120))));
      ctx.waitUntil(pruneInboundSeen(env.DB).catch((e) => console.log("inbound prune failed", String(e).slice(0, 120))));
      // Old Stripe events, deliveries and API log lines (stripe-connect.ts)
      ctx.waitUntil(pruneStripeData(env).catch((e) => console.log("stripe prune failed", String(e).slice(0, 120))));
      // Apps' cost checked against Cloudflare's own numbers (usage-reconcile.ts)
      ctx.waitUntil(reconcileUsage(env, { trigger: "cron" }).then((r) => { if (!r.ok) console.log("usage reconcile failed", String(r.error).slice(0, 200)); }));
      // MCP: expired codes and tokens, dead grants and clients; calls older than 30 days
      ctx.waitUntil(pruneMcpAuth(env.DB).catch((e) => console.log("mcp auth prune failed", String(e).slice(0, 120))));
      ctx.waitUntil(pruneMcpCalls(env.DB).catch((e) => console.log("mcp call prune failed", String(e).slice(0, 120))));
      ctx.waitUntil(pruneMcpUploads(env.DB).catch((e) => console.log("mcp upload prune failed", String(e).slice(0, 120))));
      ctx.waitUntil(pruneMcpSecretLinks(env.DB).catch((e) => console.log("mcp secret link prune failed", String(e).slice(0, 120))));
    } else if (controller.cron === DOMAIN_CHECK_CRON) {
      // Stripe events that apps didn't take yet (stripe-connect.ts)
      ctx.waitUntil(retryStripeDeliveries(env).catch((e) => console.log("stripe delivery retry failed", String(e).slice(0, 120))));
      // ... and the Connect webhook endpoints, checked at Stripe hourly
      ctx.waitUntil(checkConnectWebhooks(env).catch((e) => console.log("stripe webhook check failed", String(e).slice(0, 120))));
      // ... and new accounts whose status may be behind Stripe
      ctx.waitUntil(refreshStaleAccounts(env).catch((e) => console.log("stripe account refresh failed", String(e).slice(0, 120))));
      ctx.waitUntil(checkPendingDomains(env).catch((e) => console.log("custom domain check failed", String(e).slice(0, 120))));
      ctx.waitUntil(cleanupOAuthStates(env).catch((e) => console.log("oauth state cleanup failed", String(e).slice(0, 120))));
      // Email domains that aren't verified yet (mail-domain.ts)
      ctx.waitUntil(checkMailDomains(env).catch((e) => console.log("mail domain check failed", String(e).slice(0, 120))));
      // Files of deleted apps and companies that weren't all deleted yet
      ctx.waitUntil(sweepFileCleanups(env).catch((e) => console.log("files cleanup sweep failed", String(e).slice(0, 120))));
      // ... and the usage rows of a few companies checked against R2
      ctx.waitUntil(reconcileFileUsage(env).catch((e) => console.log("files reconcile failed", String(e).slice(0, 120))));
    } else {
      ctx.waitUntil(checkHealth(env));
      ctx.waitUntil(runFeeRebates(env).catch((e) => console.error("stripe fee rebates failed", String(e).slice(0, 200))));
    }
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    const hostname = url.hostname.toLowerCase().replace(/\.$/, "");

    // --- OpenPolsia's Stripe API for companies (stripe-proxy.ts): refused from the
    // internet (apps and the AI are answered in-process). "stripe" is a
    // reserved slug (slugs.ts), so no company has this host ---
    if (hostname === STRIPE_API_HOST || (env.LOCAL_DEV === "1" && hostname === "stripe.localhost.localhost")) {
      return handleStripeApi(request, env, { via: "public", waitUntil: (p) => ctx.waitUntil(p) });
    }

    // --- A company's Git repos: <slug>-repos.openpolsia.com (repos-host.ts),
    // on the platform domain, where no company host exists; in wrangler dev
    // (all on localhost.localhost) it is checked before the company hosts ---
    const reposHost = parseReposHost(hostname, env.LOCAL_DEV === "1");
    if (reposHost) return handleReposHost(request, env, reposHost);

    // --- www.openpolsia.com: on to openpolsia.com (path and query kept), so
    // sign-in cookies are set on the host Google sends people back to ---
    if (hostname === "www." + PLATFORM_DOMAIN) return Response.redirect(`https://${PLATFORM_DOMAIN}${url.pathname}${url.search}`, 301);

    // --- openpolsia.app itself (and www): nothing of a company's, so on to
    // OpenPolsia (path and query kept; a fixed host, no open redirect) ---
    if (isSitesApex(hostname)) return Response.redirect(`https://${PLATFORM_DOMAIN}${url.pathname}${url.search}`, 301);

    // --- Company hosts on openpolsia.com (<slug>.openpolsia.com,
    // <app>--<slug>...): moved to openpolsia.app without a redirect or a
    // second address (hosts.ts). Only openpolsia.com has OpenPolsia's
    // pages; stripe. and the repos hosts were answered above, and
    // fallback.openpolsia.com only carries founders' own domains (their
    // hostnames arrive, not this one) ---
    if (onPlatformDomain(hostname) && hostname !== PLATFORM_DOMAIN) {
      return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=300" } });
    }

    // --- Company websites and apps (subdomain, app hosts, custom domains):
    // static apps and worker apps without a database are answered here,
    // apps with a database by the company DO (app-edge.ts) ---
    const target = await appEdge.target(hostname, () => resolveCompanyHost(request, env, hostname));
    if (target instanceof Response) return target;
    if (target) return appEdge.serve(request, env, ctx, target);
    // Any other name on openpolsia.app (a.b.openpolsia.app, ...): never
    // OpenPolsia's own pages, which live on openpolsia.com only
    if (onSitesDomain(hostname)) return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });

    // The images API (image-transform.ts) is for the AI's bash and for apps,
    // which reach it in-process; from the internet it is refused
    if (url.pathname === IMAGE_TRANSFORM_PATH) return publicImageTransformResponse();
    // The files API (files.ts) likewise: for the AI's bash only
    if (url.pathname === FILES_API_PATH || url.pathname.startsWith(FILES_API_PATH + "/")) return publicFilesResponse();

    // Main host from here on: no state-changing requests from other sites
    if (isCrossSiteWrite(request, url)) {
      return Response.json({ error: "Cross-site request blocked" }, { status: 403 });
    }

    // Favicon (main domain only; company subdomains are handled above)
    if (url.pathname === "/favicon.svg" || url.pathname === "/favicon.ico") {
      return faviconResponse();
    }

    // --- MCP for outside agents: the endpoint (bearer tokens, mcp.ts) ---
    if (url.pathname === MCP_PATH) return handleMcp(request, env, ctx, url);
    // ... its one-time upload links (uploadLink; the link is the key, mcp-upload.ts)
    if (url.pathname.startsWith(UPLOAD_PATH)) return handleMcpUpload(request, env, ctx, url);

    const auth = createAuth(env);

    // ... its one-time secret links (uploadSecretLink; the link is the key
    // for curl, the page needs the owner signed in: mcp-secret.ts)
    if (url.pathname.startsWith(SECRET_LINK_PATH)) return handleMcpSecretLink(request, env, ctx, url, auth);

    // --- ... and its OAuth server with the consent page (mcp-oauth.ts) ---
    const mcpAuth = await handleMcpOAuth(request, env, url, auth);
    if (mcpAuth) return mcpAuth;

    // Handle all Better Auth routes (/api/auth/*)
    if (url.pathname.startsWith("/api/auth")) {
      return auth.handler(request);
    }

    // --- Owner admin: passkey-protected pages and the admin API (see admin.ts) ---
    const adminRes = await handleAdmin(request, env, auth, url);
    if (adminRes) return adminRes;

    // --- Owner sign-in for the repos host: hands the dashboard session over
    // as a short-lived signed token (see repos-host.ts) ---
    const reposLogin = await handleReposLogin(request, env, url, auth);
    if (reposLogin) return reposLogin;

    // --- Own domains: status, connect, Connect with Cloudflare, share page (see domain-routes.ts) ---
    const domainRes = await handleDomainRoutes(request, env, url, auth);
    if (domainRes) return domainRes;

    // --- Email on own domains: set up, check, remove (see mail-domain-routes.ts) ---
    const mailRes = await handleMailDomainRoutes(request, env, url, auth);
    if (mailRes) return mailRes;

    // --- Resend inbound webhook: email to companies' own domains (no auth,
    // signature verified; see inbound-mail.ts) ---
    if (url.pathname === "/webhooks/resend-inbound" && request.method === "POST") {
      return handleResendInbound(request, env);
    }

    // --- Stripe webhook (no auth, signature verified) ---
    if (url.pathname === "/api/webhooks/stripe" && request.method === "POST") {
      return handleWebhook(env, request);
    }
    // --- Stripe Connect webhook: events of companies' accounts, forwarded
    // to their apps (no auth, signature verified; stripe-connect.ts) ---
    const connectHook = url.pathname.match(new RegExp(`^${CONNECT_WEBHOOK_PATH}/(test|live)$`));
    if (connectHook && request.method === "POST") {
      return handleConnectWebhook(request, env, connectHook[1] as "test" | "live", (p) => ctx.waitUntil(p));
    }

    // --- Live payments: the founder onboards with Stripe (owner only).
    // POST {country} makes the account and answers an onboarding link; GET
    // (Stripe's return and refresh address) makes a new link, or goes back
    // to the dashboard once onboarding is done ---
    // --- The founder revokes a kind of live request allowed for an app, or
    // allows one they refused (Payments section; owner only, same-site
    // writes only) ---
    const ruleMatch = url.pathname.match(/^\/api\/company\/([^/]+)\/stripe\/(rules|refusals)\/([^/]+)\/(revoke|allow)$/);
    if (ruleMatch && request.method === "POST" && (ruleMatch[2] === "rules") === (ruleMatch[4] === "revoke")) {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
      const company = await env.DB.prepare(`SELECT id FROM "company" WHERE id = ? AND user_id = ?`).bind(ruleMatch[1], session.user.id).first<{ id: string }>();
      if (!company) return Response.json({ error: "Not found" }, { status: 404 });
      const done = ruleMatch[2] === "rules" ? (await revokeAppRules(env.DB, company.id, { id: ruleMatch[3] })) > 0 : await allowRefusedAppKind(env.DB, company.id, ruleMatch[3]);
      return done ? Response.json({ ok: true }) : Response.json({ error: "Not found" }, { status: 404 });
    }

    // --- The founder revokes an outside agent ("Connected agents"; owner
    // only, same-site writes only; mcp-oauth.ts) ---
    const grantMatch = url.pathname.match(/^\/api\/company\/([^/]+)\/mcp\/grants\/([^/]+)\/revoke$/);
    if (grantMatch && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
      const company = await env.DB.prepare(`SELECT id FROM "company" WHERE id = ? AND user_id = ?`).bind(grantMatch[1], session.user.id).first<{ id: string }>();
      if (!company) return Response.json({ error: "Not found" }, { status: 404 });
      return (await revokeGrant(env.DB, grantMatch[2], company.id)) ? Response.json({ ok: true }) : Response.json({ error: "Not found" }, { status: 404 });
    }

    const onboardMatch = url.pathname.match(/^\/api\/company\/([^/]+)\/stripe\/onboard$/);
    if (onboardMatch && (request.method === "POST" || request.method === "GET")) {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
      const company = await env.DB.prepare(`SELECT id FROM "company" WHERE id = ? AND user_id = ?`).bind(onboardMatch[1], session.user.id).first<{ id: string }>();
      if (!company) return Response.json({ error: "Not found" }, { status: 404 });
      const dashboard = `${url.origin}/dashboard/${company.id}`;
      const links = { returnUrl: `${url.origin}/api/company/${company.id}/stripe/onboard`, refreshUrl: `${url.origin}/api/company/${company.id}/stripe/onboard` };
      if (request.method === "GET") {
        const acct = await getAccount(env.DB, company.id, "live");
        if (!acct) return Response.redirect(dashboard, 302);
        const fresh = await refreshAccount(env, company.id, "live").catch(() => acct);
        if (fresh?.details_submitted) return Response.redirect(`${dashboard}?payments=connected`, 302);
        const r = await startLiveOnboarding(env, company.id, links).catch((e) => ({ error: String((e as Error)?.message || e).slice(0, 200), status: 502 }));
        return "url" in r ? Response.redirect(r.url, 302) : Response.redirect(`${dashboard}?payments=error`, 302);
      }
      const body = await request.json<{ country?: unknown }>().catch(() => ({}) as { country?: unknown });
      const r = await startLiveOnboarding(env, company.id, { ...links, country: typeof body.country === "string" ? body.country : undefined, email: session.user.email || undefined }).catch(
        (e) => ({ error: `Stripe isn't available right now: ${String((e as Error)?.message || e).slice(0, 200)}`, status: 502 })
      );
      return "url" in r ? Response.json({ url: r.url }) : Response.json({ error: r.error }, { status: r.status });
    }

    // --- Billing API ---
    if (url.pathname.startsWith("/api/billing")) {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session)
        return Response.json({ error: "Unauthorized" }, { status: 401 });

      const returnUrl = url.origin + "/dashboard";

      if (url.pathname === "/api/billing/checkout" && request.method === "POST") {
        const body = await request.json<{ quantity?: number }>();
        const quantity = body.quantity || 1;
        const customerId = await createOrGetCustomer(env, session.user.id, session.user.email);
        const checkoutUrl = await createCheckoutSession(env, customerId, quantity, returnUrl);
        return Response.json({ url: checkoutUrl });
      }

      if (url.pathname === "/api/billing/portal" && request.method === "POST") {
        const customerId = await createOrGetCustomer(env, session.user.id, session.user.email);
        const portalUrl = await createPortalSession(env, customerId, returnUrl);
        return Response.json({ url: portalUrl });
      }

      if (url.pathname === "/api/billing/update-quantity" && request.method === "POST") {
        const body = await request.json<{ quantity?: number; activateCompanyId?: string }>();
        const quantity = body.quantity;
        if (!quantity || quantity < 1 || quantity > 100) {
          return Response.json({ error: "Invalid quantity" }, { status: 400 });
        }
        // New slots go to the company the founder upgraded from, then the
        // oldest. Stored before the Stripe call, so the webhook (which may
        // come first) and the sync below fill the same slot.
        await setPreferredActivation(env, session.user.id, typeof body.activateCompanyId === "string" ? body.activateCompanyId : null);
        const result = await updateSubscriptionQuantity(env, session.user.id, quantity);
        if (!result.success) {
          await setPreferredActivation(env, session.user.id, null);
          return Response.json({ error: result.error }, { status: 400 });
        }
        await syncActiveCompanies(env, session.user.id, quantity);
        return Response.json({ ok: true, quantity });
      }

      return new Response("Not found", { status: 404 });
    }

    // --- API: Companies ---
    if (url.pathname === "/api/companies") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session)
        return Response.json({ error: "Unauthorized" }, { status: 401 });

      if (request.method === "POST") {
        const body = await request.json<{
          method: string;
          sourceInput?: string;
        }>();
        const id = generateId();
        const now = new Date().toISOString();

        // Generate a name based on method
        let name: string;
        if (body.method === "describe") {
          name = (body.sourceInput || "").slice(0, 60) || "My Company";
        } else if (body.method === "website") {
          try {
            name = new URL(body.sourceInput || "").hostname;
          } catch {
            name = "Website Company";
          }
        } else if (body.method === "existing") {
          const input = (body.sourceInput || "").trim();
          const host = input.match(/^(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)/i)?.[1];
          name = host || input.slice(0, 60) || "My Business";
        } else {
          name = "Surprise Co. #" + id.slice(0, 4);
        }

        // The slug: host name label and email address, words joined by
        // single hyphens, with a short id suffix for uniqueness (never a
        // reserved slug, see slugs.ts)
        const finalSlug = newCompanySlug(name, id);

        // A subscriber's new company is active when their plan has a free
        // slot, else inactive: its setup waits until they make it active
        // (see plan.ts). Decided in the INSERT itself, so two new companies
        // at once can't both take the last slot. Free plan: NULL (n/a).
        await env.DB.prepare(
          `INSERT INTO "company" (id, user_id, name, slug, description, method, source_input, created_at, active, activated_at)
           SELECT ?2, ?1, ?3, ?4, ?5, ?6, ?5, ?7, a.v, CASE WHEN a.v = 1 THEN ?7 END FROM (SELECT ${NEW_COMPANY_ACTIVE_SQL} AS v) AS a`
        )
          .bind(
            session.user.id,
            id,
            name,
            finalSlug,
            body.sourceInput || null,
            body.method,
            now
          )
          .run();

        // Initialize the Durable Object and create initial tasks
        const doId = env.COMPANY_DO.idFromName(id);
        const stub = env.COMPANY_DO.get(doId);
        await stub.fetch(
          new Request("https://do/init", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              method: body.method,
              sourceInput: body.sourceInput || undefined,
              companyId: id,
              companyName: name,
              companySlug: finalSlug,
              userEmail: session.user.email || undefined,
              userName: session.user.name || undefined,
            }),
          })
        );

        return Response.json({ id });
      }

      if (request.method === "GET") {
        const { results } = await env.DB.prepare(
          `SELECT * FROM "company" WHERE user_id = ? ORDER BY created_at DESC`
        )
          .bind(session.user.id)
          .all<Company>();
        return Response.json({ companies: results });
      }

      return new Response("Method not allowed", { status: 405 });
    }

    // --- API: Make a company active (subscribers; see plan.ts) ---
    const activateMatch = url.pathname.match(/^\/api\/companies\/([^/]+)\/activate$/);
    if (activateMatch && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session)
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      const body = await request.json<{ replaceCompanyId?: unknown }>().catch(() => ({} as { replaceCompanyId?: unknown }));
      const r = await activateCompany(
        env,
        session.user.id,
        activateMatch[1],
        typeof body.replaceCompanyId === "string" ? body.replaceCompanyId : undefined
      );
      if (!r.ok) {
        const { status, ...rest } = r;
        return Response.json(rest, { status });
      }
      return Response.json(r);
    }

    // --- API: Delete a company ---
    const deleteCompanyMatch = url.pathname.match(/^\/api\/companies\/([^/]+)$/);
    if (deleteCompanyMatch && request.method === "DELETE") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session)
        return Response.json({ error: "Unauthorized" }, { status: 401 });

      const companyId = deleteCompanyMatch[1];
      const company = await env.DB.prepare(
        `SELECT * FROM "company" WHERE id = ? AND user_id = ?`
      )
        .bind(companyId, session.user.id)
        .first<Company>();

      if (!company)
        return Response.json({ error: "Not found" }, { status: 404 });

      // Outside agents (MCP) lose access first
      await revokeCompanyGrants(env.DB, companyId).catch((e) =>
        console.log("mcp grant revoke on company delete failed", String(e).slice(0, 120))
      );

      // Destroy the Durable Object's data
      const doId = env.COMPANY_DO.idFromName(companyId);
      const stub = env.COMPANY_DO.get(doId);
      await stub.fetch(new Request("https://do/destroy", { method: "DELETE" }));

      // Release its custom domains (Cloudflare custom hostnames + D1 rows)
      // (force: the rows go even if Cloudflare fails; the failure is logged)
      await removeCompanyDomains(env, companyId, true).catch((e) =>
        console.log("custom domain release on company delete failed", String(e).slice(0, 120))
      );
      // ... and its email domain at Resend
      await removeMailDomain(env, companyId, true).catch((e) =>
        console.log("mail domain release on company delete failed", String(e).slice(0, 120))
      );
      // ... and its payment keys, test account and Stripe rows
      await removeCompanyStripe(env, companyId).catch((e) =>
        console.log("stripe cleanup on company delete failed", String(e).slice(0, 120))
      );

      await env.DB.prepare(`DELETE FROM "company" WHERE id = ? AND user_id = ?`)
        .bind(companyId, session.user.id)
        .run();

      // Its files in R2 go too, only now that the company row is gone:
      // queued in D1 first, so the cron finishes what this doesn't (files.ts)
      ctx.waitUntil(cleanupFiles(env, cleanupPrefix(company.id)));

      return Response.json({ ok: true });
    }

    // --- The founder's files: download, upload, delete, streamed to and
    // from R2 here, not through the DO (files.ts; owner only) ---
    const ownerFiles = await handleOwnerFilesRoute(
      env,
      request,
      url,
      () => auth.api.getSession({ headers: request.headers }),
      // Open dashboards refresh, with the new list (the DO caches it briefly)
      async (companyId) => {
        await env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)).fetch(new Request("https://do/files-changed", { method: "POST" }));
      }
    );
    if (ownerFiles) return ownerFiles;

    // --- API: Proxy to Company DO ---
    const companyApiMatch = url.pathname.match(
      /^\/api\/company\/([^/]+)(\/.*)/
    );
    if (companyApiMatch) {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session)
        return Response.json({ error: "Unauthorized" }, { status: 401 });

      const companyId = companyApiMatch[1];
      const doPath = companyApiMatch[2]; // e.g. /data, /documents, /documents/doc-1
      // Internal DO routes that owners can't call directly
      if (
        (doPath === "/tasks" && request.method === "POST") ||
        // The admin API's chat turns, task logs and eval setup (admin.ts)
        doPath.startsWith("/admin/") ||
        doPath.startsWith("/inbound/") ||
        doPath === "/wake" ||
        doPath.startsWith("/app-serve") ||
        doPath.startsWith("/apps/") ||
        doPath.startsWith("/analytics/") ||
        doPath.startsWith("/repos-host") ||
        doPath.startsWith("/files-changed") ||
        // Stripe event delivery to apps (stripe-connect.ts)
        doPath.startsWith("/stripe/")
      ) {
        return Response.json({ error: "Not found" }, { status: 404 });
      }

      // Verify ownership
      const company = await env.DB.prepare(
        `SELECT * FROM "company" WHERE id = ? AND user_id = ?`
      )
        .bind(companyId, session.user.id)
        .first<Company>();
      if (!company)
        return Response.json({ error: "Not found" }, { status: 404 });

      const doId = env.COMPANY_DO.idFromName(companyId);
      const stub = env.COMPANY_DO.get(doId);

      // --- Send email via Resend ---
      if (doPath === "/emails/send" && request.method === "POST") {
        const body = await request.json<{
          to: string;
          subject: string;
          body: string;
        }>();
        if (!body.to || !body.subject || !body.body) {
          return Response.json(
            { error: "to, subject, and body are required" },
            { status: 400 }
          );
        }

        const fromAddr = companyAddress(company.slug);

        // Send via Resend API
        const resendRes = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.RESEND_API_KEY}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            from: `${company.name} <${fromAddr}>`,
            to: [body.to],
            subject: body.subject,
            text: body.body
          })
        });

        if (!resendRes.ok) {
          const err = await resendRes.text();
          return Response.json(
            { error: "Failed to send email", details: err },
            { status: 502 }
          );
        }

        // Store the sent email in the DO
        await stub.fetch(
          new Request("https://do/emails", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              subject: body.subject,
              body: body.body,
              from_addr: fromAddr,
              to_addr: body.to,
              origin: "sent"
            })
          })
        );

        const resendData = await resendRes.json();
        return Response.json({ ok: true, resend_id: (resendData as any).id });
      }

      const companyOverLimit = isInactive(await getPlan(env, session.user.id), company);

      // Forward to DO with company metadata headers
      const doHeaders = new Headers(request.headers);
      doHeaders.set("x-company-id", company.id);
      doHeaders.set("x-company-slug", company.slug);
      doHeaders.set("x-company-name", company.name);
      doHeaders.set("x-company-user-id", company.user_id);
      doHeaders.set("x-user-email", session.user.email || "");
      doHeaders.set("x-user-name", session.user.name || "");
      doHeaders.set("x-company-over-limit", companyOverLimit ? "1" : "0");

      const doRes = await stub.fetch(
        // GET /analytics takes ?app, env and days; GET /app-logs ?app, env and limit;
        // GET /chat ?after, before and limit; GET /chat/rows ?ids
        new Request("https://do" + doPath + (["/analytics", "/app-logs", "/chat", "/chat/rows"].includes(doPath) ? url.search : ""), {
          method: request.method,
          headers: doHeaders,
          body:
            request.method !== "GET" && request.method !== "HEAD"
              ? request.body
              : undefined
        })
      );
      // The dashboard's refresh: the app domains (D1) next to the DO data,
      // as the server render has them
      if (doPath === "/data" && request.method === "GET" && doRes.ok) {
        const data = (await doRes.json()) as Record<string, unknown>;
        Object.assign(data, await dashboardDomains(env, company.id, (p) => ctx.waitUntil(p)));
        return Response.json(data);
      }
      return doRes;
    }

    // --- Dashboard routes: /dashboard, /dashboard/:id, /dashboard/:id/(documents|emails|tasks|domain) ---
    const dashboardMatch = url.pathname.match(
      /^\/dashboard(?:\/([^/]+)(?:\/(documents|emails|tasks|domain))?)?$/
    );
    if (dashboardMatch) {
      const session = await auth.api.getSession({ headers: request.headers });

      if (!session) {
        return (await googleSignInRedirect(auth, request, url.pathname)) || Response.redirect(url.origin, 302);
      }

      const { results: companies } = await env.DB.prepare(
        `SELECT * FROM "company" WHERE user_id = ? ORDER BY created_at DESC`
      )
        .bind(session.user.id)
        .all<Company>();

      const companyIdParam = dashboardMatch[1];
      const subpage = dashboardMatch[2]; // "documents", "emails", "tasks", "domain", or undefined

      // /dashboard — the most recently activated active company, else the
      // newest company (free users: no active flag), or show empty
      const defaultCompany =
        companies
          .filter((c) => c.active === 1)
          .sort((a, b) => ((b.activated_at || b.created_at || "") > (a.activated_at || a.created_at || "") ? 1 : -1))[0] ||
        companies[0];
      const selectedId = companyIdParam || defaultCompany?.id || null;
      const selectedCompany =
        companies.find((c) => c.id === selectedId) || null;

      // If a company ID was given but doesn't exist, redirect to /dashboard
      if (companyIdParam && !selectedCompany) {
        return Response.redirect(url.origin + "/dashboard", 302);
      }

      // /dashboard/:id/domain?app=<name>: one app's own-domain setup (domain-routes.ts)
      if (subpage === "domain" && selectedCompany) {
        return domainPage(env, url, session.user, selectedCompany);
      }

      // /dashboard/:id/documents
      if (subpage === "documents" && selectedCompany) {
        return new Response(documentsPageHTML(selectedCompany), {
          headers: { "Content-Type": "text/html;charset=utf-8" }
        });
      }

      // /dashboard/:id/emails
      if (subpage === "emails" && selectedCompany) {
        return new Response(emailsPageHTML(selectedCompany), {
          headers: { "Content-Type": "text/html;charset=utf-8" }
        });
      }

      // /dashboard/:id/tasks
      if (subpage === "tasks" && selectedCompany) {
        return new Response(tasksPageHTML(selectedCompany), {
          headers: { "Content-Type": "text/html;charset=utf-8" }
        });
      }

      // /dashboard or /dashboard/:id
      let companyData = null;
      if (selectedCompany) {
        const doId = env.COMPANY_DO.idFromName(selectedCompany.id);
        const stub = env.COMPANY_DO.get(doId);
        const res = await stub.fetch(new Request("https://do/data"));
        companyData = await res.json();
        // Custom domains as stored (the dashboard refreshes them from Cloudflare)
        Object.assign(companyData as any, await dashboardDomains(env, selectedCompany.id, (p) => ctx.waitUntil(p)));
      }

      // Fetch billing status
      const billing = await env.DB.prepare(
        `SELECT task_credits, tasks_used, subscription_status, subscribed_company_count, last_company_switch_at FROM user_billing WHERE user_id = ?`
      )
        .bind(session.user.id)
        .first<{ task_credits: number; tasks_used: number; subscription_status: string; subscribed_company_count: number; last_company_switch_at: string | null }>();

      const billingData = {
        hasActiveSubscription: billing?.subscription_status === "active",
        taskCredits: billing?.task_credits ?? TASK_CREDITS,
        tasksUsed: billing?.tasks_used ?? 0,
        subscribedCompanyCount: billing?.subscribed_company_count ?? 0,
        paymentFailed: billing?.subscription_status === "past_due" || billing?.subscription_status === "unpaid",
        nextSwitchAt: nextSwitchAt({
          subscribed: billing?.subscription_status === "active",
          count: billing?.subscribed_company_count ?? 0,
          lastSwitchAt: billing?.last_company_switch_at ?? null,
        }),
      };

      const name = session.user.name || session.user.email;
      return new Response(
        dashboardHTML(name, companies, selectedCompany, companyData, url.host, billingData),
        {
          headers: { "Content-Type": "text/html;charset=utf-8" }
        }
      );
    }

    // --- Static pages ---
    const staticPages: Record<string, string> = {
      "/": indexPageHTML,
      "/new": newPageHTML,
      "/about": aboutPageHTML,
      "/terms": termsPageHTML,
      "/privacy": privacyPageHTML,
      "/pricing": pricingPageHTML
    };
    const staticPage = staticPages[url.pathname];
    if (staticPage) {
      return new Response(staticPage, {
        headers: { "Content-Type": "text/html;charset=utf-8" }
      });
    }

    return new Response("Not found", { status: 404 });
  },

  // Email to <slug>@openpolsia.app (Cloudflare Email Routing). Email to a
  // company's own domain comes through Resend's webhook instead; both are
  // handled by handleInboundMail (inbound-mail.ts).
  // Only <slug>@openpolsia.app is a company's (hosts.ts): mail to
  // <slug>@openpolsia.com, if that zone still routes it here, is refused.
  async email(message: ForwardableEmailMessage, env: Env) {
    const slug = slugOfCompanyAddress(message.to);
    console.log("incoming email", slug);
    if (!slug) {
      message.setReject((await movedAddressNote(env, message.to)) || "Unknown recipient");
      return;
    }
    const company = await env.DB.prepare(`SELECT * FROM "company" WHERE slug = ?`).bind(slug).first<Company>();
    if (!company) {
      message.setReject("Unknown recipient");
      return;
    }
    const mail = await fromCloudflare(message);
    let founder: boolean | "error" = "error";
    try {
      founder = (await handleInboundMail(env, company, mail)).fromFounder;
    } finally {
      // Which authentication headers Email Routing writes (no addresses,
      // only whether each is by mx.cloudflare.net): the founder check needs
      // the topmost Authentication-Results and ARC-Authentication-Results
      console.log(`inbound auth shape [${mail.authShape}] founder=${founder} used=ar+arc`);
    }
  }
};
