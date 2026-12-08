// HTTP routes for email on the founder's own domain (see mail-domain.ts).
// Owner only (session + company ownership; they're under /api/, so they
// also pass the worker's cross-site guard, isCrossSiteWrite):
//   POST   /api/company/:id/mail-domain              {domain, localPart?}  set up (Company plan)
//   POST   /api/company/:id/mail-domain/check        {domain?} check at Resend now
//   POST   /api/company/:id/mail-domain/local-part   {localPart, domain?}
//   DELETE /api/company/:id/mail-domain?domain=      remove one (no domain: only when there is one)
// (domain left out: the company's default email domain; a company may have
// several, see mail-domain.ts)
// Connect with Cloudflare for the records: /api/domains/cloudflare/mail-start
// (domain-routes.ts). The section itself is on the domain page of the
// website (pages/mail-panel.ts).

import { noStoreJson as json, type Env, type Company } from "../../platform/types";
import { companyWithRole } from "../../platform/members";
import type { createAuth } from "../../platform/auth";
import { getPlan, passesGate } from "../../platform/plan";
import { cloudflareConnectAvailable, usesCloudflare } from "../domains/domain-cloudflare";
import { checkMailDomain, createMailDomain, getMailDomain, listMailDomains, removeMailDomain, setLocalPart } from "./mail-domain";

type Auth = ReturnType<typeof createAuth>;


const ROUTE_RE = /^\/api\/company\/([^/]+)\/mail-domain(?:\/(check|local-part))?$/;

/** The routes above (the domain page's mail panel), or null for any other path. */
export async function handleMailDomainRoutes(request: Request, env: Env, url: URL, auth: Auth): Promise<Response | null> {
  const m = url.pathname.match(ROUTE_RE);
  if (!m) return null;
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return json({ error: "Unauthorized" }, 401);
  const company = await companyWithRole<Company & Record<string, unknown>>(env.DB, m[1], session.user.id, "admin");
  if (!company) return json({ error: "Not found" }, 404);
  const action = m[2] || "";

  if (action === "" && request.method === "POST") {
    const plan = await getPlan(env, company.user_id);
    if (!passesGate(plan, company)) {
      return json(
        {
          error: plan.free
            ? "Email on your own domain needs a saved card with auto-recharge on: add one on your billing page (see /pricing)."
            : plan.subscribed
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
    if (r.takeover && cloudflareConnectAvailable(env) && typeof body.domain === "string") {
      const domain = body.domain.trim().toLowerCase().replace(/^www\./, "");
      if (await usesCloudflare(domain)) {
        const q = new URLSearchParams({ company: company.id, domain, local: typeof body.localPart === "string" ? body.localPart : "" });
        return json({ error: r.error, takeover: `/api/domains/cloudflare/mail-claim?${q}` }, r.status);
      }
    }
    return json({ error: r.error }, r.status);
  }
  if (action === "" && request.method === "DELETE") {
    // Which one: the domain asked for; without one, only when the company
    // has exactly one (never "the default" by accident)
    const asked = (url.searchParams.get("domain") || "").trim();
    const all = await listMailDomains(env.DB, company.id);
    const row = asked ? all.find((r) => r.domain === asked.toLowerCase()) : all.length === 1 ? all[0] : null;
    if (!row) {
      if (!all.length) return json({ ok: true });
      return json({ error: asked ? `${asked} isn't one of this company's email domains.` : "Say which domain to remove." }, 400);
    }
    const r = await removeMailDomain(env, company.id, false, { domain: row.domain });
    return r.ok ? json({ ok: true }) : json({ error: r.error }, r.status);
  }
  if (action === "local-part" && request.method === "POST") {
    const body = await request.json<{ localPart?: unknown; domain?: unknown }>().catch(() => ({}) as { localPart?: unknown; domain?: unknown });
    const r = await setLocalPart(env.DB, company.id, body.localPart, typeof body.domain === "string" ? body.domain : null);
    return r.ok ? json({ ok: true }) : json({ error: r.error }, r.status);
  }
  if (action === "check" && request.method === "POST") {
    const body = await request.json<{ domain?: unknown }>().catch(() => ({}) as { domain?: unknown });
    const row = await getMailDomain(env.DB, company.id, typeof body.domain === "string" ? body.domain : null);
    if (!row) return json({ error: "Set up your email domain first." }, 404);
    // At most every 20 seconds (Resend's rate limit is for the whole account)
    if (!row.last_checked_at || Date.now() - Date.parse(row.last_checked_at) > 20_000) await checkMailDomain(env, row);
    return json({ ok: true });
  }
  return new Response("Method not allowed", { status: 405 });
}
