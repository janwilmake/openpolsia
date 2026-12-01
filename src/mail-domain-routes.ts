// HTTP routes for email on the founder's own domain (see mail-domain.ts).
// Owner only (session + company ownership; they're under /api/, so they
// also pass the worker's cross-site guard, isCrossSiteWrite):
//   POST   /api/company/:id/mail-domain              {domain, localPart?}  set up (Company plan)
//   POST   /api/company/:id/mail-domain/check        check at Resend now
//   POST   /api/company/:id/mail-domain/local-part   {localPart}
//   DELETE /api/company/:id/mail-domain              remove (back to <slug>@openpolsia.app)
// Connect with Cloudflare for the records: /api/domains/cloudflare/mail-start
// (domain-routes.ts). The section itself is on the domain page of the
// website (pages/mail-panel.ts).

import type { Env, Company } from "./types";
import type { createAuth } from "./auth";
import { getPlan, isInactive } from "./plan";
import { cloudflareConnectAvailable, usesCloudflare } from "./domain-cloudflare";
import { checkMailDomain, createMailDomain, getMailDomain, removeMailDomain, setLocalPart } from "./mail-domain";

type Auth = ReturnType<typeof createAuth>;

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

const ROUTE_RE = /^\/api\/company\/([^/]+)\/mail-domain(?:\/(check|local-part))?$/;

/** The routes above, or null for any other path. Call it on the main host
 *  before the generic /api/company/:id/* proxy. */
export async function handleMailDomainRoutes(request: Request, env: Env, url: URL, auth: Auth): Promise<Response | null> {
  const m = url.pathname.match(ROUTE_RE);
  if (!m) return null;
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return json({ error: "Unauthorized" }, 401);
  const company = await env.DB.prepare(`SELECT * FROM "company" WHERE id = ? AND user_id = ?`).bind(m[1], session.user.id).first<Company>();
  if (!company) return json({ error: "Not found" }, 404);
  const action = m[2] || "";

  if (action === "" && request.method === "POST") {
    const plan = await getPlan(env, session.user.id);
    if (!plan.subscribed || isInactive(plan, company)) {
      return json(
        {
          error: plan.subscribed
            ? "This company isn't covered by your plan right now. Make it active to use email on your own domain."
            : "Email on your own domain comes with the Company plan (see /pricing)."
        },
        403
      );
    }
    const body = await request.json<{ domain?: unknown; localPart?: unknown }>().catch(() => ({}) as { domain?: unknown; localPart?: unknown });
    const r = await createMailDomain(env, company.id, { domain: body.domain, localPart: body.localPart });
    if (r.ok) return json({ ok: true });
    // Another company's unverified claim: proving the zone with Cloudflare takes it over
    if (r.takeover && cloudflareConnectAvailable(env, session.user.email) && typeof body.domain === "string") {
      const domain = body.domain.trim().toLowerCase().replace(/^www\./, "");
      if (await usesCloudflare(domain)) {
        const q = new URLSearchParams({ company: company.id, domain, local: typeof body.localPart === "string" ? body.localPart : "" });
        return json({ error: r.error, takeover: `/api/domains/cloudflare/mail-claim?${q}` }, r.status);
      }
    }
    return json({ error: r.error }, r.status);
  }
  if (action === "" && request.method === "DELETE") {
    const r = await removeMailDomain(env, company.id);
    return r.ok ? json({ ok: true }) : json({ error: r.error }, r.status);
  }
  if (action === "local-part" && request.method === "POST") {
    const body = await request.json<{ localPart?: unknown }>().catch(() => ({}) as { localPart?: unknown });
    const r = await setLocalPart(env.DB, company.id, body.localPart);
    return r.ok ? json({ ok: true }) : json({ error: r.error }, r.status);
  }
  if (action === "check" && request.method === "POST") {
    const row = await getMailDomain(env.DB, company.id);
    if (!row) return json({ error: "Set up your email domain first." }, 404);
    // At most every 20 seconds (Resend's rate limit is for the whole account)
    if (!row.last_checked_at || Date.now() - Date.parse(row.last_checked_at) > 20_000) await checkMailDomain(env, row);
    return json({ ok: true });
  }
  return new Response("Method not allowed", { status: 405 });
}
