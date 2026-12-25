// Routes of domains bought here (domain-sales.ts), owner only (session +
// company ownership; the POSTs are under /api/, so the worker's cross-site
// guard applies):
//   GET  /dashboard/:slug/domains[?buy=<name>&years=<n>][?renew=<name>][?done=<code>]
//   POST /api/company/:id/registrations/checkout          the purchase form -> Stripe's Checkout page
//   POST /api/company/:id/registrations/transfer-in       a domain moved in from another registrar (domain-openprovider.ts; its form: ?transfer=<name>)
//   POST /api/company/:id/registrations/:domain/renew     a renewal by hand -> Stripe's Checkout page
//   POST /api/company/:id/registrations/:domain/transfer-out
//   POST /api/company/:id/registrations/:domain/dns       op=add (type, name, content, priority) | op=delete (id)
//   POST /api/company/:id/registrations/:domain/auto-renew on=1 | on=0 (off: the domain ends on its date)
// Without CF_REGISTRAR_TOKEN and CF_REGISTRAR_ACCOUNT_ID none of this
// exists (null: the worker goes on as before); with them every company
// can buy.
import { pricingV3BillingOn } from "../../platform/pricing";
import type { createAuth } from "../../platform/auth";
import { signInRedirect } from "../../platform/sign-in";
import { brandOfHost } from "../../platform/brand";
import { pendingCount } from "../../platform/confirmations";
import { recordAudit } from "../../platform/audit";
import { noStoreJson as json, type Company, type Env } from "../../platform/types";
import {
  DOMAIN_SALES,
  addRecord,
  dnsDetail,
  cleanBuyName,
  companyReg,
  companyRegs,
  dnsOf,
  eligibility,
  failedRenewalOpen,
  peekRegistration,
  liveReg,
  quote,
  regView,
  removeRecord,
  renewalPriceCents,
  updateRecord,
  requestTransferOut,
  startPurchase,
  startRenewal,
  savedCard,
  ONE_CLICK_BUSY_MS,
  getReg,
  maxYears,
  newPurchaseId,
  notSold,
  taxOn,
  type Quote,
  failReason,
  ownFault,
  beingChecked,
  CHECKING,
  type RegRow
} from "./domain-sales";
import { confirmedFor, registrantState } from "./registrant-email";
import { holderNeeds, registrarConfigured, sandboxOn } from "./registrar";
import { companyTransfersIn, dotted, startTransferIn, transferInEndings, transferInView } from "./domain-openprovider";
import { endingOf } from "./openprovider";
import { setDomainAutoRenew } from "./domain-manage";
import { askRenewOff, renewOffWaits } from "../../mcp/confirmed-act";
import { SALES_PAGE_HEADERS, domainSalesPageHTML, type BuyView, type SalesPageInput } from "./pages/domain-sales-page";
import { DNS_CHANGES_PER_DAY, reserveDailyLimit } from "../../platform/caps";
import { isPaidCompany, paidCeiling, payLifts } from "../../platform/paid-limits";
import { clearIdentity, completeIdentity, getIdentity, updateIdentity, type CompanyIdentity } from "../../platform/company-identity";
import { companyPath } from "../../platform/company-path";

type Auth = ReturnType<typeof createAuth>;

const PAGE_RE = /^\/dashboard\/([^/]+)\/domains\/?$/;
const API_RE = /^\/api\/company\/([^/]+)\/(?:registrations\/(?:(checkout)|([a-z0-9.-]{3,253})\/(renew|transfer-out|dns|auto-renew))|(identity))$/;

const TRANSFER_IN_RE = /^\/api\/company\/([^/]+)\/registrations\/transfer-in$/;

const DONE: Record<string, string> = {
  moved_in: "The domain has moved in. Its website, email and DNS stay as they were.",
  moving_in: "The move has started. We email you when it is done; nothing changes for the website or email meanwhile.",
  paid: "Paid. The domain is being registered: this page shows it in a minute.",
  renewed: "Renewal paid.",
  // The return of a setup-mode Checkout page opened before the /card route went (can go after 11 Dec 2026)
  card: "Card saved for renewals: nothing was charged. This page shows it in a minute.",
  transfer: "Transfer requested: you get the authorization code by email within 5 days.",
  transfer_holder: "Transfer requested: we emailed you how to get the authorization code from the registry.",
  dns: "DNS record saved.",
  renew_on: "Auto-renew is on.",
  renew_off: "Auto-renew is off: the domain ends on its date.",
  identity: "Company details saved.",
  identity_deleted: "This company's own details are deleted."
};

/** dashId: the company of /dashboard/<company>/domains, by its slug or id
 *  (worker.ts dashboardRef, company-path.ts) */
export async function handleDomainSalesRoutes(request: Request, env: Env, url: URL, auth: Auth, dashId?: string): Promise<Response | null> {
  if (!registrarConfigured(env)) return null;
  const p = url.pathname;
  const page = p.match(PAGE_RE);
  const api = page ? null : p.match(API_RE);
  const moveIn = page || api ? null : p.match(TRANSFER_IN_RE);
  if (!page && !api && !moveIn) return null;
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    if (page && request.method === "GET") return signInRedirect(request, p + url.search);
    return json({ error: "Unauthorized" }, 401);
  }
  const companyId = page && dashId ? dashId : decodeURIComponent((page || api || moveIn)![1]);
  const company = await env.DB.prepare(`SELECT * FROM "company" WHERE id = ? AND user_id = ?`).bind(companyId, session.user.id).first<Company>();
  if (!company) return page ? Response.redirect(url.origin + "/dashboard", 302) : json({ error: "Not found" }, 404);
  const user = { id: session.user.id, email: String(session.user.email || ""), name: session.user.name ?? null, image: session.user.image ?? null };
  const back = (done: string) => Response.redirect(url.origin + companyPath(company, `domains?done=${done}`), 303);

  if (page) {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    const done = url.searchParams.get("done") || "";
    // Back from a purchase (Stripe's page, or the sandbox's button): the banner says what really happened
    // (the purchase's own id in the address: only a purchase of this company is shown)
    const pid = url.searchParams.get("purchase") || "";
    const bought = (done === "paid" || done === "bought" || done === "pending") && /^dr_[0-9a-f-]{36}$/.test(pid) ? pid : null;
    return render(env, url, company, user, { notice: !bought && DONE[done] ? { ok: true, text: DONE[done] } : null, purchaseOf: bought, pending: done === "pending" });
  }

  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const ct = request.headers.get("content-type") || "";
  const raw = await request.text().catch(() => "");
  if (raw.length > 8000) return json({ error: "Too large" }, 413);
  const form: Record<string, string> = ct.includes("application/json") ? safeJson(raw) : Object.fromEntries(new URLSearchParams(raw));
  const brand = brandOfHost(url.hostname);

  if (moveIn) {
    const r = await startTransferIn(env, { companyId: company.id, userId: user.id, userEmail: user.email, form, ip: request.headers.get("cf-connecting-ip") });
    // The form again, without the code
    return r.ok ? back(r.state === "done" ? "moved_in" : "moving_in") : render(env, url, company, user, { notice: { ok: false, text: r.error }, transfer: String(form.domain || "") }, 400);
  }
  if (api![2] === "checkout") {
    const r = await startPurchase(env, { userId: user.id, userEmail: user.email, companyId: company.id, form, origin: url.origin, brand, ip: request.headers.get("cf-connecting-ip") });
    if (r.ok) return Response.redirect(r.url, 303);
    const years = Number(form.years) || 1;
    // The registrant's address gets a link first (registrant-email.ts): the same page, to buy on after the click
    const waits = !!r.confirm;
    // The one-button form (saved details): shown again as it was, with the new price; the full form: as typed (an unticked "save" isn't sent)
    return render(env, url, company, user, { notice: { ok: waits, text: r.error }, buyName: form.domain, years, ...(form.use_saved === "1" ? { registrant: form.registrant, numbers: { registration_number: form.registration_number || "", vat_number: form.vat_number || "" } } : { form: { save: "0", ...form } }) }, waits ? 200 : 400);
  }
  // The company's details (its identity: the registrant of new domains): save, or delete
  if (api![5] === "identity") {
    if (form.op === "delete") {
      if (form.confirm !== "1") return render(env, url, company, user, { notice: { ok: false, text: "Tick the box to delete the saved details." } }, 400);
      await clearIdentity(env.DB, company.id);
      return back("identity_deleted");
    }
    const r = await updateIdentity(env.DB, company.id, { ...form, postalCode: form.postal_code }, "page");
    return "error" in r ? render(env, url, company, user, { notice: { ok: false, text: r.error }, identityForm: form }, 400) : back("identity");
  }
  const domain = api![3];
  const action = api![4];
  if (action === "renew") {
    const r = await startRenewal(env, { userId: user.id, userEmail: user.email, companyId: company.id, domain, origin: url.origin, brand });
    return r.ok ? Response.redirect(r.url, 303) : render(env, url, company, user, { notice: { ok: false, text: r.error } }, 400);
  }
  if (action === "transfer-out") {
    const r = await requestTransferOut(env, { companyId: company.id, domain, userEmail: user.email });
    return r.ok ? back(r.note ? "transfer_holder" : "transfer") : render(env, url, company, user, { notice: { ok: false, text: r.error } }, 400);
  }
  const row = await companyReg(env.DB, company.id, domain);
  if (!row) return render(env, url, company, user, { notice: { ok: false, text: "No domain bought here by that name." } }, 404);
  // The auto-renew switch (off: the domain ends on its date; on: a card for renewals first)
  if (action === "auto-renew") {
    if (form.on !== "1" && form.on !== "0") return render(env, url, company, user, { notice: { ok: false, text: "Choose on or off." } }, 400);
    // Off lets the domain go: confirmed with the founder's passkey, as over MCP (confirmed-act.ts)
    if (form.on === "0" && renewOffWaits(row)) {
      const w = await askRenewOff(env.DB, { userId: user.id, grantId: null, origin: url.origin, row });
      return w.error ? render(env, url, company, user, { notice: { ok: false, text: w.error } }, 400) : Response.redirect(String(w.confirmUrl), 303);
    }
    const r = await setDomainAutoRenew(env, row, form.on === "1", url.origin);
    return r.ok ? back(form.on === "1" ? "renew_on" : "renew_off") : render(env, url, company, user, { notice: { ok: false, text: r.error } }, 400);
  }
  // dns
  const paid = await isPaidCompany(env.DB, company.id);
  if (!(await reserveDailyLimit(env.DB, `domain_dns:${company.id}`, paidCeiling(DNS_CHANGES_PER_DAY, paid))))
    return render(env, url, company, user, { notice: { ok: false, text: `Limit: ${paidCeiling(DNS_CHANGES_PER_DAY, paid)} DNS changes a day.${paid ? "" : payLifts(url.origin, false, true)}` } }, 429);
  const r = form.op === "delete" ? await removeRecord(env, row, String(form.id || "")) : form.op === "update" ? await updateRecord(env, row, String(form.id || ""), form) : await addRecord(env, row, form);
  await recordAudit(env.DB, {
    companyId: company.id,
    kind: "user",
    actorId: user.id,
    label: user.email,
    via: "page",
    action: `dns.${form.op === "delete" ? "deleteRecord" : form.op === "update" ? "updateRecord" : "addRecord"}`,
    detail: dnsDetail(row.domain, r),
    ok: r.ok
  });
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

/** The banner after a purchase, from the purchase's state now (the newest
 *  row of that name): being registered, registered, or not (with why, and
 *  the refund for a real one). closed: nothing the founder can fix, the
 *  ending isn't sold (now). */
export function purchaseNotice(row: RegRow, company: { slug: string }, pending = false, now = Date.now(), closed = false): { ok: boolean; text: string; again?: string } {
  const domain = row.domain;
  const box = row.sandbox ? " (sandbox)" : "";
  const again = companyPath(company, `domains?buy=${encodeURIComponent(domain)}&years=${row.years}`);
  // Timed out without a payment (no webhook came, the page's time is over): nothing was paid
  const stale = !!row.oneclick_at && now - Date.parse(row.oneclick_at) > ONE_CLICK_BUSY_MS;
  if (row.state === "expired" || (row.state === "checkout" && stale)) {
    return { ok: false, text: `Nothing was paid for ${domain}: the purchase timed out.`, again };
  }
  // Not settled yet: a one-click payment Stripe didn't answer clearly, or Stripe's page came back before its webhook
  if (row.state === "checkout") {
    return pending && row.oneclick_at
      ? { ok: true, text: `The payment for ${domain} is being confirmed: this page updates in a minute. Don't pay again.` }
      : { ok: true, text: `Paid. ${domain} is being registered${box}: this page shows it in a minute.` };
  }
  if (beingChecked(row)) return { ok: true, text: `Paid. ${domain}: ${CHECKING}` };
  if (row.state === "paid" || row.state === "registering") {
    const before = endingOf(domain)?.before;
    return { ok: true, text: before ? `Paid. ${domain} is being registered${box}. ${before}` : `Paid. ${domain} is being registered${box}: this page shows it in a minute.` };
  }
  if (row.state === "registered") return { ok: true, text: `${domain} is registered${box}.` };
  const money = row.sandbox ? "" : row.refunded_at ? " Your payment is refunded." : " Your payment will be refunded.";
  return { ok: false, text: `${domain} couldn't be registered${box}: ${failReason(row)}.${money}${closed || ownFault(row) ? "" : " Fix it below and try again."}` };
}

/** The purchase form's fields from the saved details (or just the founder's email). */
function formOf(i: Partial<CompanyIdentity> | null, email: string): Record<string, string> {
  if (!i) return { email };
  return {
    name: i.name || "",
    organization: i.organization || "",
    email: i.email || email,
    phone: i.phone || "",
    street: i.street || "",
    city: i.city || "",
    postal_code: i.postalCode || "",
    state: i.state || "",
    country: i.country || ""
  };
}

async function render(
  env: Env,
  url: URL,
  company: Company,
  user: { id: string; email: string; name?: string | null; image?: string | null },
  o: { notice?: SalesPageInput["notice"]; /** The domain of the move-in form */ transfer?: string; buyName?: string; years?: number; form?: Record<string, string>; /** Whose name they chose on the one-button form, and the company numbers typed there */ registrant?: string; numbers?: Record<string, string>; purchaseOf?: string | null; pending?: boolean; identityForm?: Record<string, string> },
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
  if (o.purchaseOf) {
    const row = await getReg(env.DB, o.purchaseOf);
    if (row && row.company_id === company.id) o = { ...o, notice: purchaseNotice(row, company, !!o.pending, Date.now(), !!(await notSold(env, row.domain, user.email))) };
  }
  const buyName = o.buyName ?? url.searchParams.get("buy");
  // The company's saved details: the summary (one button) when complete, else the form prefilled
  const savedRaw = await getIdentity(env.DB, company.id);
  const saved = await completeIdentity(env.DB, company.id);
  let buy: BuyView | null = null;
  // The saved address: confirmed before, and the client's when they last bought with it
  const email = saved && buyName ? await registrantState(env, { userId: user.id, email: saved.email }) : null;
  // From the confirmed page: the address just confirmed. Not the saved one: the form, with only that address in it
  const name = url.searchParams.get("confirmed") === "1" && buyName ? cleanBuyName(buyName) : null;
  const just = name && !("error" in name) ? await confirmedFor(env, { userId: user.id, companyId: company.id, domain: name.domain }) : null;
  const other = just && just.email !== saved?.email.trim().toLowerCase() ? just : null;
  if (buyName) {
    const c = cleanBuyName(buyName);
    const needs = "error" in c ? null : await holderNeeds(env, sandboxOn(env), c.domain);
    const years = Math.min("error" in c ? 1 : maxYears(c.domain), Math.max(needs?.minYears || 1, Math.floor(Number(o.years ?? url.searchParams.get("years")) || 1)));
    const no = "error" in c ? null : (await notSold(env, c.domain, user.email, brandOfHost(url.hostname).name)) || (needs?.extra ? "this ending can't be bought here yet" : null);
    let q: Quote;
    let live: RegRow | null = null;
    if ("error" in c) q = { ok: false, error: c.error };
    else if (no) q = { ok: true, available: false, domain: c.domain, reason: no };
    else if ((live = await liveReg(env.DB, c.domain)) && !(live.state === "checkout" && live.company_id === company.id && !(live.oneclick_at && Date.now() - Date.parse(live.oneclick_at) < ONE_CLICK_BUSY_MS)))
      // Taken, or this company's one-click payment for it under way (an open Checkout of its own may be replaced)
      q = { ok: true, available: false, domain: c.domain, reason: live.company_id === company.id && live.state === "checkout" ? "a payment for it is under way: this page shows it in a minute" : "taken" };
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
      form: o.form || { ...(savedRaw?.sameAs ? { save: "0" } : {}), ...(other ? { email: other.email, save: "0" } : formOf(savedRaw, user.email)), registrant: o.registrant ?? ((other ?? email)?.client ? "client" : "self"), ...o.numbers },
      saved,
      unconfirmed: !!email && !email.confirmed,
      // A failed submit, or the founder's "change": the full form
      edit: !!o.form || !!other || url.searchParams.get("edit") === "1" || ((!!needs?.organization || (!("error" in c) && !!endingOf(c.domain)?.companyOnly)) && !!saved && !saved.organization),
      purchaseId: newPurchaseId(),
      needsOrganization: needs?.organization,
      minYears: needs?.minYears,
      // One click: not in the sandbox, and not while Stripe Tax is on (the total would differ from the button)
      card: saved && !sandboxOn(env) && !taxOn(env) && q.ok && q.available ? ((await savedCard(env, user.id).catch(() => null))?.label ?? null) : null
    };
  }
  // Moving a domain in (only once the registrar for it is set). Moves that
  // run or just failed stay on the page when the ending isn't open any more
  const moveName = o.transfer ?? url.searchParams.get("transfer");
  const endings = transferInEndings(env, user.email);
  const moves = await companyTransfersIn(env.DB, company.id);
  const moveIn = endings.length || moves.length
    ? { endings: dotted(endings), view: moveName && endings.length ? await transferInView(env, company.id, moveName, endings) : null, open: moves }
    : null;
  const renewName = url.searchParams.get("renew");
  const renewRow = renewName ? regs.find((r) => r.domain === renewName && r.state === "registered") : null;
  const renew = renewRow ? { domain: renewRow.domain, cents: renewalPriceCents(renewRow), expiresAt: renewRow.expires_at, tax: taxOn(env) } : null;
  const items = await Promise.all(
    regs.map(async (r) => ({ view: regView(r, Date.now(), pricingV3BillingOn(env)), dns: r.state === "registered" && r.zone_id ? await dnsOf(env, r) : null, retry: failedRenewalOpen(r), closed: (r.state === "failed" || r.state === "refunded") && !!(await notSold(env, r.domain, user.email)) }))
  );
  const identity = { values: o.identityForm ? { ...o.identityForm, postalCode: o.identityForm.postal_code } : savedRaw || {}, saved: !!savedRaw && !savedRaw.sameAs, sameAs: savedRaw?.sameAs, open: !!o.identityForm };
  const html = domainSalesPageHTML({ company: { id: company.id, name: company.name, slug: company.slug }, brand: brandOfHost(url.hostname), notice: o.notice, buy, renew, moveIn, regs: items, identity, email: user.email, name: user.name ?? null, image: user.image ?? null, approvals: await pendingCount(env.DB, user.id) });
  return new Response(html, { status, headers: SALES_PAGE_HEADERS });
}
