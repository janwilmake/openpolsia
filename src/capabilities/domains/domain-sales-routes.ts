// Routes of domains bought here (domain-sales.ts), owner only (session +
// company ownership; the POSTs are under /api/, so the worker's cross-site
// guard applies):
//   GET  /dashboard/:id/domains[?buy=<name>&years=<n>][?renew=<name>][?done=<code>]
//   POST /api/company/:id/registrations/checkout          the purchase form -> Stripe's Checkout page
//   POST /api/company/:id/registrations/:domain/renew     a renewal by hand -> Stripe's Checkout page
//   POST /api/company/:id/registrations/:domain/transfer-out
//   POST /api/company/:id/registrations/:domain/dns       op=add (type, name, content, priority) | op=delete (id)
// Without CF_REGISTRAR_TOKEN none of this exists (null: the worker goes on
// as before). Without DOMAIN_SALES the page still shows domains bought
// earlier, but sells none.
import type { createAuth } from "../../platform/auth";
import { googleSignInRedirect } from "../../platform/auth";
import { brandOfHost } from "../../platform/brand";
import { noStoreJson as json, type Company, type Env } from "../../platform/types";
import {
  DOMAIN_SALES,
  addRecord,
  anyRegistrations,
  cleanBuyName,
  companyReg,
  companyRegs,
  dnsOf,
  eligibility,
  peekRegistration,
  liveReg,
  quote,
  regView,
  removeRecord,
  requestTransferOut,
  startPurchase,
  startRenewal,
  taxOn,
  type Quote
} from "./domain-sales";
import { registrarConfigured, salesOn, salesOnFor, sandboxOn } from "./registrar";
import { SALES_PAGE_HEADERS, domainSalesPageHTML, type BuyView, type SalesPageInput } from "./pages/domain-sales-page";
import { reserveDailyLimit } from "../../platform/caps";

type Auth = ReturnType<typeof createAuth>;

const PAGE_RE = /^\/dashboard\/([^/]+)\/domains\/?$/;
const API_RE = /^\/api\/company\/([^/]+)\/registrations\/(?:(checkout)|([a-z0-9.-]{3,253})\/(renew|transfer-out|dns))$/;

const DONE: Record<string, string> = {
  paid: "Paid. The domain is being registered: this page shows it in a minute.",
  bought: "Registered (sandbox).",
  renewed: "Renewal paid.",
  transfer: "Transfer requested: you get the authorization code by email within 5 days.",
  dns: "DNS record saved."
};

export async function handleDomainSalesRoutes(request: Request, env: Env, url: URL, auth: Auth): Promise<Response | null> {
  if (!registrarConfigured(env)) return null;
  const p = url.pathname;
  const page = p.match(PAGE_RE);
  const api = page ? null : p.match(API_RE);
  if (!page && !api) return null;
  // The token alone (DOMAIN_SALES off, nothing bought): as if none of this existed
  if (!salesOn(env) && !(await anyRegistrations(env))) return null;
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    if (page && request.method === "GET") return (await googleSignInRedirect(auth, request, p + url.search)) || Response.redirect(url.origin, 302);
    return json({ error: "Unauthorized" }, 401);
  }
  const companyId = decodeURIComponent((page || api)![1]);
  const company = await env.DB.prepare(`SELECT * FROM "company" WHERE id = ? AND user_id = ?`).bind(companyId, session.user.id).first<Company>();
  if (!company) return page ? Response.redirect(url.origin + "/dashboard", 302) : json({ error: "Not found" }, 404);
  // Not selling: only a company that bought domains here sees their page
  if (!salesOnFor(env, company) && !(await companyRegs(env.DB, company.id)).length) return null;
  const user = { id: session.user.id, email: String(session.user.email || "") };
  const back = (done: string) => Response.redirect(`${url.origin}/dashboard/${encodeURIComponent(company.id)}/domains?done=${done}`, 303);

  if (page) {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    const done = url.searchParams.get("done") || "";
    return render(env, url, company, user, { notice: DONE[done] ? { ok: true, text: DONE[done] } : null });
  }

  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const ct = request.headers.get("content-type") || "";
  const raw = await request.text().catch(() => "");
  if (raw.length > 8000) return json({ error: "Too large" }, 413);
  const form: Record<string, string> = ct.includes("application/json") ? safeJson(raw) : Object.fromEntries(new URLSearchParams(raw));
  const brand = brandOfHost(url.hostname);

  if (api![2] === "checkout") {
    const r = await startPurchase(env, { userId: user.id, userEmail: user.email, companyId: company.id, form, origin: url.origin, brand, ip: request.headers.get("cf-connecting-ip") });
    if (r.ok) return Response.redirect(r.url, 303);
    const years = Number(form.years) || 1;
    return render(env, url, company, user, { notice: { ok: false, text: r.error }, buyName: form.domain, years, form }, 400);
  }
  const domain = api![3];
  const action = api![4];
  if (action === "renew") {
    const r = await startRenewal(env, { userId: user.id, userEmail: user.email, companyId: company.id, domain, origin: url.origin, brand });
    return r.ok ? Response.redirect(r.url, 303) : render(env, url, company, user, { notice: { ok: false, text: r.error } }, 400);
  }
  if (action === "transfer-out") {
    const r = await requestTransferOut(env, { companyId: company.id, domain, userEmail: user.email });
    return r.ok ? back("transfer") : render(env, url, company, user, { notice: { ok: false, text: r.error } }, 400);
  }
  // dns
  const row = await companyReg(env.DB, company.id, domain);
  if (!row) return render(env, url, company, user, { notice: { ok: false, text: "No domain bought here by that name." } }, 404);
  if (!(await reserveDailyLimit(env.DB, `domain_dns:${company.id}`, 200))) return render(env, url, company, user, { notice: { ok: false, text: "Limit: 200 DNS changes a day." } }, 429);
  const r = form.op === "delete" ? await removeRecord(env, row, String(form.id || "")) : await addRecord(env, row, form);
  return r.ok ? back("dns") : render(env, url, company, user, { notice: { ok: false, text: r.error } }, 400);
}

function safeJson(raw: string): Record<string, string> {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x ?? "")])) : {};
  } catch {
    return {};
  }
}

async function render(
  env: Env,
  url: URL,
  company: Company,
  user: { id: string; email: string },
  o: { notice?: SalesPageInput["notice"]; buyName?: string; years?: number; form?: Record<string, string> },
  status = 200
): Promise<Response> {
  // Registrations still running: finished here only when Cloudflare says it
  // succeeded (the page never registers, retries or refunds: the webhook
  // and the 15-minute tick do)
  let regs = await companyRegs(env.DB, company.id);
  if (regs.some((r) => r.state === "registering")) {
    for (const r of regs) if (r.state === "registering") await peekRegistration(env, r).catch((e) => console.log("domain peek failed", String(e).slice(0, 120)));
    regs = await companyRegs(env.DB, company.id);
  }
  const buyName = o.buyName ?? url.searchParams.get("buy");
  let buy: BuyView | null = null;
  if (buyName && salesOnFor(env, company)) {
    const years = Math.min(DOMAIN_SALES.maxYears, Math.max(1, Math.floor(Number(o.years ?? url.searchParams.get("years")) || 1)));
    const c = cleanBuyName(buyName);
    let q: Quote;
    if ("error" in c) q = { ok: false, error: c.error };
    else if (await liveReg(env.DB, c.domain)) q = { ok: true, available: false, domain: c.domain, reason: "taken" };
    else if (!(await reserveDailyLimit(env.DB, `domain_check:${company.id}`, DOMAIN_SALES.checksPerCompany))) q = { ok: false, error: "Limit: name checks for today are used up." };
    else q = await quote(env, c.domain, years, sandboxOn(env));
    const el = await eligibility(env, company.id);
    buy = {
      domain: "error" in c ? String(buyName).slice(0, 100) : c.domain,
      years,
      quote: q,
      refusal: el.ok ? null : el.error,
      sandbox: sandboxOn(env),
      tax: taxOn(env),
      form: o.form || { email: user.email }
    };
  }
  const renewName = url.searchParams.get("renew");
  const renewRow = renewName ? regs.find((r) => r.domain === renewName && r.state === "registered") : null;
  const renew = renewRow ? { domain: renewRow.domain, cents: renewRow.renewal_cost_cents + DOMAIN_SALES.marginCents, expiresAt: renewRow.expires_at, tax: taxOn(env) } : null;
  const items = await Promise.all(
    regs.map(async (r) => ({ view: regView(r), dns: r.state === "registered" && r.zone_id ? await dnsOf(env, r) : null }))
  );
  const html = domainSalesPageHTML({ company: { id: company.id, name: company.name }, brand: brandOfHost(url.hostname), notice: o.notice, buy, renew, regs: items });
  return new Response(html, { status, headers: SALES_PAGE_HEADERS });
}
