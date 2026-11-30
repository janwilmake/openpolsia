import { createAuth } from "./auth";
import { getPlan, isInactive, isCompanyInactive, activateCompany, syncActiveCompanies, setPreferredActivation, nextSwitchAt, NEW_COMPANY_ACTIVE_SQL } from "./plan";
import { type Env, type Company } from "./types";
import { dashboardHTML } from "./pages/dashboard";
import { documentsPageHTML } from "./pages/documents";
import { tasksPageHTML } from "./pages/tasks";
import { emailsPageHTML } from "./pages/emails";
import {
  createOrGetCustomer,
  createCheckoutSession,
  createTaskPurchaseSession,
  createPortalSession,
  updateSubscriptionQuantity,
  handleWebhook,
} from "./stripe";
import { faviconResponse } from "./brand";
import { handleAdmin } from "./admin";
import { sendDailyReport, checkHealth } from "./monitor";
import { SIGNUP_PATH, isCountable, visitorHash, ipHash, referrerHost, injectSignupScript, readSignup, thanksPage } from "./site";
import { isAutomatedEmail } from "./cards";
import { addressIn, decodeMimeWords } from "./mail";
import { isImageTitle, imageResponse } from "./images";
import {
  isPlatformHost,
  isServable,
  getDomainByHostname,
  getCompanyDomain,
  refreshDomain,
  connectDomain,
  removeCompanyDomain,
  sweepDomains,
  domainView,
} from "./domains";
import { parseAppHost, serveAppHost } from "./apps";

const DAILY_REPORT_CRON = "0 7 * * *";
import indexPageHTML from "../public/index.html";
import newPageHTML from "../public/new.html";
import aboutPageHTML from "../public/about.html";
import termsPageHTML from "../public/terms.html";
import privacyPageHTML from "../public/privacy.html";
import pricingPageHTML from "../public/pricing.html";

export { CompanyDO } from "./company-do";
// The fetch() gateway of app sandboxes (globalOutbound, via ctx.exports)
export { AppGateway } from "./apps";
export type { Env } from "./types";

function generateId() {
  return crypto.randomUUID();
}

/** True only when an inbound email really comes from the founder: the
 *  envelope sender and the From address must both be exactly the owner's
 *  address, and SPF or DKIM must pass for the owner's domain. Anything else
 *  is treated as a normal (untrusted) email. */
/**
 * A request that changes something (not GET/HEAD) on /api/* or /admin/*
 * that another site started. Company websites and apps are subdomains of
 * openpolsia.com, so they are same-site: SameSite cookies don't stop them.
 * Browsers send Sec-Fetch-Site; without it, an Origin header (when sent)
 * must be this origin. Exempt: the Stripe webhook (server to server). Better
 * Auth's cross-site step, the Google OAuth callback, is a GET.
 */
function isCrossSiteWrite(request: Request, url: URL): boolean {
  if (request.method === "GET" || request.method === "HEAD") return false;
  const p = url.pathname;
  if (!(p.startsWith("/api/") || p === "/admin" || p.startsWith("/admin/"))) return false;
  if (p === "/api/webhooks/stripe") return false;
  const site = request.headers.get("sec-fetch-site");
  if (site) return site !== "same-origin";
  const origin = request.headers.get("origin");
  return !!origin && origin !== url.origin;
}

function isFromOwner(message: ForwardableEmailMessage, ownerEmail: string): boolean {
  const envelope = (message.from || "").trim().toLowerCase();
  const fromHeader = (message.headers.get("from") || "").toLowerCase();
  const fromAddr = (fromHeader.match(/<([^<>\s]+@[^<>\s]+)>/)?.[1] || fromHeader.trim()).replace(/^mailto:/, "");
  if (envelope !== ownerEmail || fromAddr !== ownerEmail) return false;
  const domain = ownerEmail.split("@")[1];
  const auth = [message.headers.get("authentication-results"), message.headers.get("arc-authentication-results")]
    .filter(Boolean)
    .join(" ; ")
    .toLowerCase();
  const esc = domain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const end = "(?=[\\s;)]|$)";
  const dkim = new RegExp(`dkim=pass[^;]*header\\.(?:d=${esc}|i=[^;\\s@]*@${esc})${end}`).test(auth);
  const spf = new RegExp(`spf=pass[^;]*smtp\\.mailfrom=[^;\\s@]*@${esc}${end}`).test(auth);
  return dkim || spf;
}

/** Serve a company's website (website/* documents from its DO): sign-up
 *  posts, image bytes, visit counting and the website-home fallback. Used
 *  for <slug>.openpolsia.com and for the company's own custom domain. */
async function serveCompanySite(request: Request, env: Env, ctx: ExecutionContext, company: Company): Promise<Response> {
  const url = new URL(request.url);
  const doId = env.COMPANY_DO.idFromName(company.id);
  const stub = env.COMPANY_DO.get(doId);

  // Sign-ups from the website's forms (the injected script posts JSON;
  // a plain form post to the page itself works too)
  if (request.method === "POST") {
    const signup = await readSignup(request);
    const visitor = await visitorHash(request, company.id, env.BETTER_AUTH_SECRET);
    // IP alone (any browser), for the sign-up confirmation limit
    const ip = await ipHash(request, company.id, env.BETTER_AUTH_SECRET);
    const res = await stub.fetch(
      new Request("https://do/site/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...signup, visitor, ip })
      })
    );
    const out = (await res.json()) as { ok?: boolean; error?: string };
    if (signup.json || url.pathname === SIGNUP_PATH) return Response.json(out, { status: res.status });
    return thanksPage(res.ok, res.ok ? "Thanks! You're on the list." : out.error || "Something went wrong.");
  }

  // Determine which document to serve
  const docPath =
    url.pathname === "/" ? "website/index.html" : "website" + url.pathname;

  // Fetch the document from the DO (look up by title; the home page
  // falls back to the best full HTML page)
  const res = await stub.fetch(
    new Request(
      docPath === "website/index.html"
        ? "https://do/website-home"
        : "https://do/documents-by-title/" + encodeURIComponent(docPath)
    )
  );

  if (res.ok) {
    const doc = (await res.json()) as {
      id: string;
      title: string;
      content: string;
    };
    // Images are stored as base64 and served as bytes (not counted as visits)
    if (isImageTitle(docPath)) return imageResponse(doc.content, docPath);
    // Guess content type from the path
    const contentType = docPath.endsWith(".html")
      ? "text/html;charset=utf-8"
      : docPath.endsWith(".css")
        ? "text/css;charset=utf-8"
        : docPath.endsWith(".js")
          ? "application/javascript;charset=utf-8"
          : docPath.endsWith(".json")
            ? "application/json;charset=utf-8"
            : "text/plain;charset=utf-8";
    if (contentType.startsWith("text/html")) {
      if (request.method === "GET" && isCountable(request)) {
        const visitor = await visitorHash(request, company.id, env.BETTER_AUTH_SECRET);
        ctx.waitUntil(
          stub.fetch(
            new Request("https://do/site/hit", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ visitor, referrer: referrerHost(request) })
            })
          )
        );
      }
      return new Response(injectSignupScript(doc.content), {
        headers: { "Content-Type": contentType }
      });
    }
    return new Response(doc.content, {
      headers: { "Content-Type": contentType }
    });
  }

  // Document not found
  return new Response("Document not found", { status: 404 });
}

export default {
  // Monitoring: daily report at 07:00 UTC, AI health check every hour.
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (controller.cron === DAILY_REPORT_CRON) {
      ctx.waitUntil(sendDailyReport(env));
      // Release custom domains that are no longer covered or never went live
      ctx.waitUntil(sweepDomains(env).catch((e) => console.log("custom domain sweep failed", String(e).slice(0, 120))));
    } else {
      ctx.waitUntil(checkHealth(env));
    }
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    const hostname = url.hostname.toLowerCase().replace(/\.$/, "");

    // --- Apps: <app>--<slug>.openpolsia.com and <app>--preview--<slug>... (see apps.ts) ---
    const appHost = parseAppHost(hostname);
    if (appHost) return serveAppHost(request, env, appHost);

    // --- Subdomain routing: serve website/* documents from the company's DO ---
    const subdomainMatch =
      hostname.match(/^([a-z0-9_-]+)\.openpolsia\.com$/) ||
      hostname.match(/^([a-z0-9_-]+)\.localhost\.localhost$/);
    if (subdomainMatch && subdomainMatch[1] !== "www") {
      const company = await env.DB.prepare(`SELECT * FROM "company" WHERE slug = ?`)
        .bind(subdomainMatch[1])
        .first<Company>();
      if (!company) return new Response("Company not found", { status: 404 });
      return serveCompanySite(request, env, ctx, company);
    }

    // --- Custom domains (Cloudflare for SaaS, see domains.ts): any other
    // hostname is a company's own domain, or unknown ---
    if (!isPlatformHost(hostname, env)) {
      const domain = await getDomainByHostname(env, hostname);
      if (!domain || !isServable(domain)) return new Response("Not found", { status: 404 });
      const company = await env.DB.prepare(`SELECT * FROM "company" WHERE id = ?`)
        .bind(domain.company_id)
        .first<Company>();
      if (!company) return new Response("Not found", { status: 404 });
      return serveCompanySite(request, env, ctx, company);
    }

    // Main host from here on: no state-changing requests from other sites
    if (isCrossSiteWrite(request, url)) {
      return Response.json({ error: "Cross-site request blocked" }, { status: 403 });
    }

    // Favicon (main domain only; company subdomains are handled above)
    if (url.pathname === "/favicon.svg" || url.pathname === "/favicon.ico") {
      return faviconResponse();
    }

    const auth = createAuth(env);

    // Handle all Better Auth routes (/api/auth/*)
    if (url.pathname.startsWith("/api/auth")) {
      return auth.handler(request);
    }

    // --- Owner admin: passkey-protected pages and the admin API (see admin.ts) ---
    const adminRes = await handleAdmin(request, env, auth, url);
    if (adminRes) return adminRes;

    // --- Stripe webhook (no auth, signature verified) ---
    if (url.pathname === "/api/webhooks/stripe" && request.method === "POST") {
      return handleWebhook(env, request);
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

      if (url.pathname === "/api/billing/buy-tasks" && request.method === "POST") {
        const body = await request.json<{ quantity?: number }>();
        const quantity = body.quantity || 10;
        const customerId = await createOrGetCustomer(env, session.user.id, session.user.email);
        const checkoutUrl = await createTaskPurchaseSession(env, customerId, quantity, returnUrl);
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

      if (url.pathname === "/api/billing/status" && request.method === "GET") {
        const billing = await env.DB.prepare(
          `SELECT task_credits, tasks_used, subscription_status, subscribed_company_count FROM user_billing WHERE user_id = ?`
        )
          .bind(session.user.id)
          .first<{ task_credits: number; tasks_used: number; subscription_status: string; subscribed_company_count: number }>();

        return Response.json({
          hasActiveSubscription: billing?.subscription_status === "active",
          taskCredits: billing?.task_credits ?? 50,
          tasksUsed: billing?.tasks_used ?? 0,
          subscribedCompanyCount: billing?.subscribed_company_count ?? 0,
        });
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

        // Generate a Twitter-style slug (letters, numbers, underscores only)
        const slug =
          name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "_")
            .replace(/^_|_$/g, "")
            .slice(0, 11) || id.slice(0, 8);
        // Ensure uniqueness by appending short id suffix
        const finalSlug = slug + "_" + id.slice(0, 4);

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

      // Destroy the Durable Object's data
      const doId = env.COMPANY_DO.idFromName(companyId);
      const stub = env.COMPANY_DO.get(doId);
      await stub.fetch(new Request("https://do/destroy", { method: "DELETE" }));

      // Release its custom domain (Cloudflare custom hostname + D1 row)
      // (force: the row goes even if Cloudflare fails; the failure is logged)
      await removeCompanyDomain(env, companyId, true).catch((e) =>
        console.log("custom domain release on company delete failed", String(e).slice(0, 120))
      );

      await env.DB.prepare(`DELETE FROM "company" WHERE id = ? AND user_id = ?`)
        .bind(companyId, session.user.id)
        .run();

      return Response.json({ ok: true });
    }

    // --- API: Custom domain (owner only; before the generic DO proxy) ---
    const domainApiMatch = url.pathname.match(/^\/api\/company\/([^/]+)\/domain$/);
    if (domainApiMatch) {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session)
        return Response.json({ error: "Unauthorized" }, { status: 401 });

      const companyId = domainApiMatch[1];
      const company = await env.DB.prepare(
        `SELECT * FROM "company" WHERE id = ? AND user_id = ?`
      )
        .bind(companyId, session.user.id)
        .first<Company>();
      if (!company)
        return Response.json({ error: "Not found" }, { status: 404 });

      // Only companies covered by an active (trial or paid) subscription
      // (and active: see plan.ts)
      const plan = await getPlan(env, session.user.id);
      const subscribed = plan.subscribed;
      const eligible = subscribed && !isInactive(plan, company);
      const notEligible = () =>
        Response.json(
          {
            error: subscribed
              ? "This company isn't covered by your subscription. Add a company to your plan to use your own domain."
              : "Your own domain is available on the Company plan. Start the free trial on your dashboard to use it (see /pricing).",
            eligible: false,
          },
          { status: 403 }
        );

      if (request.method === "GET") {
        let row = await getCompanyDomain(env, companyId);
        // Only covered companies move forward (TXT check, Cloudflare create)
        if (row && eligible) row = await refreshDomain(env, row);
        return Response.json({ eligible, domain: domainView(row) });
      }

      if (request.method === "POST") {
        if (!eligible) return notEligible();
        const body = await request.json<{ hostname?: unknown }>().catch(() => ({} as { hostname?: unknown }));
        const r = await connectDomain(env, companyId, body.hostname);
        if (!r.ok) return Response.json({ error: r.error }, { status: r.status });
        return Response.json({ eligible, domain: domainView(r.row) });
      }

      if (request.method === "DELETE") {
        const r = await removeCompanyDomain(env, companyId);
        if (!r.ok) return Response.json({ error: "Couldn't remove the domain: " + r.error }, { status: 502 });
        return Response.json({ eligible, domain: null });
      }

      return new Response("Method not allowed", { status: 405 });
    }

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
        doPath.startsWith("/inbound/") ||
        doPath === "/wake" ||
        doPath.startsWith("/app-serve") ||
        doPath.startsWith("/apps/") ||
        (doPath.startsWith("/site/") && doPath !== "/site/stats" && doPath !== "/site/leads.csv")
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

        const fromAddr = `${company.slug}@openpolsia.com`;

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

      return stub.fetch(
        new Request("https://do" + doPath, {
          method: request.method,
          headers: doHeaders,
          body:
            request.method !== "GET" && request.method !== "HEAD"
              ? request.body
              : undefined
        })
      );
    }

    // --- Dashboard routes: /dashboard, /dashboard/:id, /dashboard/:id/(documents|emails|tasks) ---
    const dashboardMatch = url.pathname.match(
      /^\/dashboard(?:\/([^/]+)(?:\/(documents|emails|tasks))?)?$/
    );
    if (dashboardMatch) {
      const session = await auth.api.getSession({ headers: request.headers });

      if (!session) {
        const signInRes = await auth.api.signInSocial({
          body: { provider: "google", callbackURL: url.pathname }
        });
        if (signInRes.url) return Response.redirect(signInRes.url, 302);
        return Response.redirect(url.origin, 302);
      }

      const { results: companies } = await env.DB.prepare(
        `SELECT * FROM "company" WHERE user_id = ? ORDER BY created_at DESC`
      )
        .bind(session.user.id)
        .all<Company>();

      const companyIdParam = dashboardMatch[1];
      const subpage = dashboardMatch[2]; // "documents", "emails", "tasks", or undefined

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
        // Custom domain as stored (the dashboard refreshes it from Cloudflare)
        (companyData as any).customDomain = domainView(await getCompanyDomain(env, selectedCompany.id).catch(() => null));
      }

      // Fetch billing status
      const billing = await env.DB.prepare(
        `SELECT task_credits, tasks_used, subscription_status, subscribed_company_count, last_company_switch_at FROM user_billing WHERE user_id = ?`
      )
        .bind(session.user.id)
        .first<{ task_credits: number; tasks_used: number; subscription_status: string; subscribed_company_count: number; last_company_switch_at: string | null }>();

      const billingData = {
        hasActiveSubscription: billing?.subscription_status === "active",
        taskCredits: billing?.task_credits ?? 50,
        tasksUsed: billing?.tasks_used ?? 0,
        subscribedCompanyCount: billing?.subscribed_company_count ?? 0,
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

  async email(message: ForwardableEmailMessage, env: Env) {
    // Extract slug from the "to" address: <slug>@openpolsia.com
    const toAddr = message.to;

    const slug = toAddr.split("@")[0]?.toLowerCase();
    console.log("incoming email", slug);
    if (!slug) {
      message.setReject("Invalid recipient");
      return;
    }

    // Look up company by slug
    const company = await env.DB.prepare(
      `SELECT * FROM "company" WHERE slug = ?`
    )
      .bind(slug)
      .first<Company>();

    if (!company) {
      message.setReject("Unknown recipient");
      return;
    }

    // Read the raw email to extract subject and body
    const rawEmail = await new Response(message.raw).text();
    const subject = decodeMimeWords(message.headers.get("subject") || "").replace(/[\r\n]+\s*/g, " ").trim() || "(no subject)";

    // Extract a plain text body from the raw email (simple approach)
    let body = "";
    const contentType = message.headers.get("content-type") || "";
    if (contentType.includes("multipart")) {
      // Try to find the text/plain part
      const boundaryMatch = contentType.match(/boundary="?([^";\s]+)"?/);
      if (boundaryMatch) {
        const boundary = boundaryMatch[1];
        const parts = rawEmail.split("--" + boundary);
        for (const part of parts) {
          if (part.includes("text/plain")) {
            const bodyStart = part.indexOf("\r\n\r\n") || part.indexOf("\n\n");
            if (bodyStart !== -1) {
              body = part.slice(bodyStart + 4).trim();
              break;
            }
          }
        }
      }
      if (!body) {
        // Fallback: try text/html part
        const boundaryMatch2 = contentType.match(/boundary="?([^";\s]+)"?/);
        if (boundaryMatch2) {
          const parts = rawEmail.split("--" + boundaryMatch2[1]);
          for (const part of parts) {
            if (part.includes("text/html")) {
              const bodyStart =
                part.indexOf("\r\n\r\n") || part.indexOf("\n\n");
              if (bodyStart !== -1) {
                body = part
                  .slice(bodyStart + 4)
                  .replace(/<[^>]+>/g, "")
                  .trim();
                break;
              }
            }
          }
        }
      }
    } else {
      // Simple single-part email
      const bodyStart =
        rawEmail.indexOf("\r\n\r\n") || rawEmail.indexOf("\n\n");
      if (bodyStart !== -1) {
        body = rawEmail.slice(bodyStart + 4).trim();
      }
    }

    if (!body) {
      body = "(empty)";
    }

    // Insert email into the company's Durable Object
    const doId = env.COMPANY_DO.idFromName(company.id);
    const stub = env.COMPANY_DO.get(doId);

    // An email from the founder is an instruction for the AI: make it a task
    const owner = await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(company.user_id).first<{ email: string }>();
    const ownerEmail = (owner?.email || "").toLowerCase();
    const fromFounder = !!ownerEmail && isFromOwner(message, ownerEmail);
    // Auto-replies, bounces and the company's own mail are never answered:
    // that would loop (an out-of-office reply to our reply, and so on)
    const automated = isAutomatedEmail(message.headers, message.from, `${company.slug}@openpolsia.com`, subject);
    if (fromFounder && !automated) {
      // A chat turn, answered by email in the same thread. Drop the quoted
      // earlier conversation.
      const fresh = body.split(/\r?\n(?:On .{5,200} wrote:|-{2,} ?Original Message|>)/)[0].trim().slice(0, 4000) || body.slice(0, 4000);
      await stub.fetch(
        new Request("https://do/inbound/founder-email", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            content: fresh,
            subject,
            messageId: message.headers.get("message-id") || "",
            references: message.headers.get("references") || "",
            inactive: await isCompanyInactive(env, company.user_id, company.id)
          })
        })
      );
    }
    // A customer email a person wrote waits for a reply: the daily routine
    // (or the founder in chat) drafts one as a card. Automated mail doesn't.
    const needsReply = !fromFounder && !automated;
    await stub.fetch(
      new Request("https://do/emails", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          subject,
          body,
          // The From header's address (what a reply goes to), else the envelope
          from_addr: addressIn(message.headers.get("from")) || message.from,
          to_addr: toAddr,
          reply_to: addressIn(message.headers.get("reply-to")) || undefined,
          // The AI sees mail from outside only inside untrusted markers
          origin: fromFounder ? "founder" : "external",
          needs_reply: needsReply
        })
      })
    );
  }
};
