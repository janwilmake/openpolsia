// The admin's domain tools (admin.ts runs them, audited; scripts/opadmin.sh
// calls them), for domains moved into the registrar account from another
// Cloudflare account (Cloudflare's account-to-account move: dashboard only,
// research/domain-move-runbook.md):
//   GET  /admin/api/domains/unclaimed      registrations there without a row here
//   GET  /admin/api/domains/renewal-prices?limit=50&offset=0
//        imported domains: the stored renewal price against the domain's
//        own at Cloudflare now, and auto-renew here against Cloudflare's.
//        A report only: nothing charged, stored or changed at Cloudflare
//   POST /admin/api/domains/transfer-in-close {domain}: closes a move in from
//        another registrar that will never end (domain-openprovider.ts)
//   POST /admin/api/domains/order-close {domain}: closes a purchase whose
//        order got no answer, when its founder was refunded outside Stripe's
//        refund (domain-sales.ts closeRefundedOrder)
//   POST /admin/api/domains/copy-dns       {domain, sourceToken, apply?}: the
//        zone's records from the source account into a zone in the registrar
//        account (made on apply). A dry run by default: the diff. The token
//        is read once for this call: never stored, logged or answered.
//   POST /admin/api/domains/import         {domain, company, app?, sandbox?, renewalCostUsd?, autoRenew?}:
//        a registration in the registrar account without a row, attached to
//        a company (registrant and payer: its owner). The row is registered,
//        with Cloudflare's expiry. Auto-renew: the domain's own setting from
//        before the move (autoRenew, read in the source account), set at
//        Cloudflare too when it differs. Cloudflare turns auto-renew on when
//        a domain moves between accounts, so its "on" says nothing: without
//        autoRenew such a domain isn't imported. Off (or silent) at
//        Cloudflare without autoRenew: off stays off; renewals at the domain's own
//        renewal price at Cloudflare (renewalCostOf: the ending's standard
//        price only when Cloudflare gives none, with a warning; renewalCostUsd
//        overrides, and is needed above DOMAIN_SALES.importPriceCheckCents)
//        + 10%, charged to the owner's card RENEW_DAYS before
//        the end like any bought domain (no card yet: the owner adds one on
//        the domains page; until AUTO_RENEW_OFF_DAYS before the end, then
//        auto-renew goes off, as for a domain handed over). With app, put on
//        that app (www, with the bare domain sent on to it: it may run on www
//        elsewhere already); without, it is parked in the
//        company.
//   POST /admin/api/domains/edge-deploy, /zone-grant; GET /catchalls: the
//        catch-all's edge worker and zones (domain-catchall.ts)
import { closeTransferIn } from "./domain-openprovider";
import { parse } from "tldts";
import { noStoreJson as json, type Env } from "../../platform/types";
import { completeIdentity } from "../../platform/company-identity";
import { pricingV3BillingOn } from "../../platform/pricing";
import { DOMAIN_SALES, closeRefundedOrder, connectBought, contactOf, endingRenewalCost, isoOf, liveReg, newPurchaseId, regView, renewalPriceCents, toCents, txtText, unclaimedRegistrations, withMargin, type RegRow } from "./domain-sales";
import {
  addDns,
  checkDomains,
  domainRenewalFee,
  findRegistrarZone,
  getRegistrarDomain,
  getRegistration,
  listDns,
  listRegistrations,
  registrarConfigured,
  setAutoRenew,
  sourceCall,
  zoneFor,
  type DnsRecord
} from "./registrar";
import { MAIN_APP } from "./domain-setup";
import { getCatchall, handleCatchallAdmin } from "./domain-catchall";
import { CNAME_TARGET } from "./domain-guide";

const DAY = 86_400_000;
const DOMAIN = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const TOKEN = /^[A-Za-z0-9_-]{20,200}$/;
export const IMPORT_AGREEMENT = "imported: the registrant's own agreement with Cloudflare";

const cleanDomain = (v: unknown) => {
  const d = String(v ?? "").trim().toLowerCase().replace(/\.$/, "");
  return DOMAIN.test(d) ? d : null;
};

export async function handleDomainsAdmin(request: Request, env: Env, url: URL): Promise<Response | null> {
  const p = url.pathname;
  if (!p.startsWith("/admin/api/domains/")) return null;
  // The catch-all's edge worker and granted zones (domain-catchall.ts)
  const catchall = await handleCatchallAdmin(request, env, url);
  if (catchall) return catchall;
  if (!registrarConfigured(env)) return json({ error: "CF_REGISTRAR_TOKEN and CF_REGISTRAR_ACCOUNT_ID aren't set" }, 400);
  if (p === "/admin/api/domains/unclaimed" && request.method === "GET") {
    const list = await unclaimedRegistrations(env);
    return list ? json({ unclaimed: list, count: list.length }) : json({ error: "Cloudflare didn't list the registrations" }, 502);
  }
  if (p === "/admin/api/domains/renewal-prices" && request.method === "GET") {
    return json(await renewalPriceReport(env, { limit: Number(url.searchParams.get("limit")) || 50, offset: Number(url.searchParams.get("offset")) || 0 }));
  }
  if (request.method !== "POST") return json({ error: "Not found" }, 404);
  let body: Record<string, unknown> = {};
  try {
    const v = JSON.parse(await request.text());
    if (v && typeof v === "object" && !Array.isArray(v)) body = v;
  } catch {}
  if (p === "/admin/api/domains/import") {
    const r = await importRegistration(env, body);
    return json(r, r.ok ? 200 : (r.status as number) || 400);
  }
  if (p === "/admin/api/domains/transfer-in-close") {
    const r = await closeTransferIn(env, body);
    return json(r, r.ok ? 200 : r.status);
  }
  if (p === "/admin/api/domains/order-close") {
    const domain = cleanDomain(body.domain);
    const row = domain ? await env.DB.prepare(`SELECT id, company_id FROM domain_registration WHERE domain = ? AND state IN ('paid', 'registering') ORDER BY created_at DESC LIMIT 1`).bind(domain).first<{ id: string; company_id: string }>() : null;
    const closed = row && (await closeRefundedOrder(env, row.id, "refunded another way"));
    return closed ? json({ ok: true, closed: closed.domain, company: closed.company_id, note: "Closed: not looked for, ordered or emailed about any more. The founder got no email from this." }) : json({ ok: false, error: "No open order of that domain without an answer from the registrar." }, 404);
  }
  if (p === "/admin/api/domains/copy-dns") {
    const r = await copyDns(env, body);
    return json(r, r.ok ? 200 : (r.status as number) || 400);
  }
  return json({ error: "Not found" }, 404);
}

type Out = { ok: true; [k: string]: unknown } | { ok: false; error: string; status?: number; [k: string]: unknown };

/** Cloudflare's renewal price of a domain (USD cents) and where it came
 *  from (source: logged and answered). The domain's own first: a price on
 *  the registration object, else the domain object's fees.renewal_fee
 *  (getRegistrarDomain), else the domain check of the name itself; only
 *  then, and not with ownOnly, the ending's standard price (a check of a
 *  random free name with the same ending). A premium name without a price
 *  of its own: premium (never the ending's). null when nothing says. */
export type RenewalCost = { cents: number; from: "own" | "ending"; source: string } | { premium: true } | null;
export async function renewalCostOf(env: Env, sandbox: boolean, domain: string, o: { registration?: unknown; ownOnly?: boolean } = {}): Promise<RenewalCost> {
  const onReg = domainRenewalFee(o.registration);
  if (onReg) return { cents: onReg.cents, from: "own", source: `the registration's ${onReg.field}` };
  const dom = await getRegistrarDomain(env, sandbox, domain);
  const onDomain = dom.ok ? domainRenewalFee(dom.result) : null;
  if (onDomain) return { cents: onDomain.cents, from: "own", source: `the domain's ${onDomain.field}` };
  const usdRenewal = (d: { pricing?: { currency: string; renewal_cost: string }; tier?: string } | undefined) =>
    d?.pricing?.currency === "USD" && (!d.tier || d.tier === "standard") ? toCents(d.pricing.renewal_cost) : null;
  const own = await checkDomains(env, sandbox, [domain]);
  const it = own.ok ? (own.result?.domains || []).find((x) => x.name.toLowerCase() === domain) : undefined;
  // A premium name renews at its own price: never the ending's
  if (it && ((it.tier && it.tier !== "standard") || it.reason === "domain_premium")) return { premium: true };
  const mine = usdRenewal(it);
  if (mine) return { cents: mine, from: "own", source: "the domain check of the name" };
  if (o.ownOnly) return null;
  const e = await endingRenewalCost(env, sandbox, domain);
  return e ? { cents: e.cents, from: "ending", source: `the .${e.suffix} standard price (Cloudflare gave none of the domain's own)` } : null;
}

/** Cloudflare's auto-renew of a registration: true, false, or null when it
 *  doesn't say. */
const autoRenewOf = (v: unknown): boolean | null => (v === true || v === "true" ? true : v === false || v === "false" ? false : null);

/** A registration in the registrar account attached to a company (see the top). */
export async function importRegistration(env: Env, b: Record<string, unknown>, now = Date.now()): Promise<Out> {
  const domain = cleanDomain(b.domain);
  if (!domain) return { ok: false, error: "domain: e.g. example.com" };
  const sandbox = b.sandbox === true;
  const ref = String(b.company ?? "").trim();
  if (!ref) return { ok: false, error: "company: its id or slug" };
  const company = await env.DB.prepare(`SELECT id, slug, user_id FROM "company" WHERE id = ?1 OR slug = lower(?1) LIMIT 1`).bind(ref).first<{ id: string; slug: string; user_id: string }>();
  if (!company) return { ok: false, error: `No company ${ref}`, status: 404 };
  const app = b.app === undefined || b.app === null || b.app === "" ? null : String(b.app).trim().toLowerCase();
  if (app !== null && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(app)) return { ok: false, error: "app: an app name (site is the website)" };
  const live = await liveReg(env.DB, domain);
  if (live) return { ok: false, error: `${domain} has a row already (${live.state}, company ${live.company_id})`, status: 409 };
  const g = await getRegistration(env, sandbox, domain);
  if (!g.ok || !g.result) return { ok: false, error: g.status === 404 ? `${domain} isn't in the registrar account${sandbox ? " (sandbox)" : ""}: accept the move first` : `Cloudflare: ${g.error?.message || g.status}`, status: g.status === 404 ? 404 : 502 };
  const reg = g.result;
  if (reg.status && !["active", "transfer_pending"].includes(reg.status)) return { ok: false, error: `Cloudflare says ${domain} is ${reg.status}: not imported`, status: 409 };
  // No end date: the renewal cron couldn't charge it while Cloudflare renews on our card
  if (!isoOf(reg.expires_at)) return { ok: false, error: `Cloudflare gives no end date for ${domain}: not imported (try again later)`, status: 409 };
  // Auto-renew: the domain's own setting from before the move. Cloudflare
  // turns it on when a domain moves between accounts (shufflesite.com, off
  // in the source account, said on here right after the move), so an "on"
  // here doesn't tell it: the admin gives it (autoRenew, the source
  // account's). Off at Cloudflare stays off. The registration doesn't say:
  // the list's entry; still nothing: off, and the admin warned
  if (b.autoRenew !== undefined && typeof b.autoRenew !== "boolean") return { ok: false, error: "autoRenew: true or false, the domain's auto-renew in the source account before the move" };
  const given = typeof b.autoRenew === "boolean" ? b.autoRenew : null;
  let atCloudflare = autoRenewOf(reg.auto_renew);
  if (atCloudflare === null) {
    const list = await listRegistrations(env, sandbox);
    atCloudflare = autoRenewOf(list?.items.find((x) => String(x.domain_name).toLowerCase() === domain)?.auto_renew);
  }
  if (given === null && atCloudflare === true)
    return {
      ok: false,
      error: `Cloudflare says auto-renew is on for ${domain}, but it turns auto-renew on when a domain moves between accounts: give autoRenew (true or false), the domain's setting in the source account before the move. Nothing imported.`,
      status: 409
    };
  const autoRenew = given ?? atCloudflare;
  let renewalCents: number | null = null;
  let priceFrom: "given" | "own" | "ending" = "given";
  let priceSource = "renewalCostUsd (given)";
  if (b.renewalCostUsd !== undefined) {
    renewalCents = toCents(b.renewalCostUsd);
    if (!renewalCents) return { ok: false, error: "renewalCostUsd: Cloudflare's renewal price a year, e.g. 10.44" };
  } else {
    const c = await renewalCostOf(env, sandbox, domain, { registration: reg });
    if (c && "premium" in c) return { ok: false, error: `${domain} is a premium name: give renewalCostUsd (its renewal price in Domain Registration)` };
    if (c) {
      renewalCents = c.cents;
      priceFrom = c.from;
      priceSource = c.source;
    }
    // A price this high is a premium name's: the admin confirms it (renewalCostUsd)
    if (renewalCents && renewalCents > DOMAIN_SALES.importPriceCheckCents) {
      return {
        ok: false,
        error: `Cloudflare's renewal price for ${domain} is US$${(renewalCents / 100).toFixed(2)} a year (${priceSource}): above US$${DOMAIN_SALES.importPriceCheckCents / 100}, so not imported. Check it in Domain Registration and give renewalCostUsd to confirm it.`,
        status: 409
      };
    }
  }
  if (!renewalCents) return { ok: false, error: `Cloudflare's renewal price for ${domain} isn't known: give renewalCostUsd (Domain Registration shows it)` };
  console.log("domain import renewal price", domain, (renewalCents / 100).toFixed(2), priceFrom, priceSource);
  // The domain's own setting at Cloudflare too, before the row: off never renews on our card
  if (given !== null && given !== atCloudflare) {
    const set = await setAutoRenew(env, sandbox, domain, given);
    if (!set.ok) return { ok: false, error: `Couldn't turn auto-renew ${given ? "on" : "off"} at Cloudflare for ${domain} (${set.error?.message || set.status}): nothing imported`, status: 502 };
  }
  const owner = await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(company.user_id).first<{ email: string | null }>();
  const identity = await completeIdentity(env.DB, company.id);
  const contact = identity ? contactOf(identity) : { email: owner?.email || "" };
  let zoneId: string | null = null;
  let zoneError: string | null = null;
  if (!sandbox) {
    const z = await zoneFor(env, domain);
    if (z.ok) zoneId = z.id;
    else zoneError = z.error;
  }
  const at = new Date(now).toISOString();
  const id = newPurchaseId();
  try {
    await env.DB.prepare(
      `INSERT INTO domain_registration (id, domain, company_id, user_id, app_name, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, agreed_version,
         registered_at, expires_at, auto_renew, cf_status, zone_id, checked_at, imported_at, margin_bps, created_at, updated_at, auto_renew_off_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 1, 'registered', ?6, 0, ?7, 0, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?9, ?9, ?16, ?9, ?9, ?17)`
    )
      .bind(
        id,
        domain,
        company.id,
        company.user_id,
        app || MAIN_APP,
        sandbox ? 1 : 0,
        renewalCents,
        JSON.stringify(contact),
        at,
        IMPORT_AGREEMENT,
        isoOf(reg.created_at) || at,
        isoOf(reg.expires_at),
        autoRenew === true ? 1 : 0,
        reg.status || "active",
        zoneId,
        DOMAIN_SALES.marginBps,
        // Off by the owner's own choice before the move: kept like one made here (the daily refresh keeps
        // it off); the same time as imported_at, so the owner still gets the email before the end (remindAutoRenewOff)
        given === false ? at : null
      )
      .run();
  } catch (e) {
    if (/UNIQUE|constraint/i.test(String(e))) return { ok: false, error: `${domain} has a row already`, status: 409 };
    throw e;
  }
  let row = (await env.DB.prepare(`SELECT * FROM domain_registration WHERE id = ?`).bind(id).first<RegRow>())!;
  let connected: { ok: true } | { ok: false; error: string } | null = null;
  if (app && !sandbox && zoneId) {
    connected = await connectBought(env, row);
    row = (await env.DB.prepare(`SELECT * FROM domain_registration WHERE id = ?`).bind(id).first<RegRow>())!;
  }
  const v = regView(row, now, pricingV3BillingOn(env));
  const left = row.expires_at ? (Date.parse(row.expires_at) - now) / DAY : null;
  const warnings = [
    ...(zoneError ? [`no DNS zone: ${zoneError}`] : []),
    ...(autoRenew === null ? [`Cloudflare didn't say whether auto-renew is on: stored off (nothing charged; the owner is emailed ${DOMAIN_SALES.offReminderDays} days before the end); check it in Domain Registration`] : []),
    ...(priceFrom === "ending" ? [`renewal price: the ending's standard price (US$${(row.renewal_cost_cents / 100).toFixed(2)}): Cloudflare gave none of the domain's own; check it in Domain Registration`] : []),
    ...(left !== null && left <= DOMAIN_SALES.renewDays ? [`ends in ${Math.floor(left)} days: the renewal charge is due now; without a card saved by ${DOMAIN_SALES.autoRenewOffDays} days before the end, auto-renew goes off`] : []),
    ...(!sandbox ? [`no card for renewals yet: the owner adds one on the domains page (one card covers all of the company's domains without one)`] : [])
  ];
  return {
    ok: true,
    imported: { ...v, company: company.slug },
    renewalPrice: { cloudflareUsd: renewalCents / 100, chargedUsd: renewalPriceCents(row, now) / 100, from: priceSource },
    autoRenewAtCloudflare: atCloudflare,
    ...(given !== null && given !== atCloudflare ? { autoRenewSetAtCloudflare: given } : {}),
    ...(connected ? (connected.ok ? { app: `being put on ${app}` } : { appNotConnected: connected.error }) : {}),
    ...(warnings.length ? { warnings } : {})
  };
}

// ---------- Imported domains' renewal prices, read again (a report) ----------

type PriceLine = {
  domain: string;
  company: string;
  storedUsd: number;
  chargedUsd: number;
  cloudflareUsd: number | null;
  wouldChargeUsd: number | null;
  from: string;
  autoRenew: { here: boolean | null; cloudflare: boolean | null };
};

/** Imported domains (registered), a page at a time: the renewal price
 *  stored here against the domain's own at Cloudflare now (renewalCostOf,
 *  ownOnly: never the ending's), and auto-renew here against Cloudflare's.
 *  Only reads (registration and domain GETs, a domain check): nothing is
 *  charged, stored or changed at Cloudflare. */
export async function renewalPriceReport(env: Env, o: { limit?: number; offset?: number } = {}) {
  const num = (v: number | undefined, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : d);
  const limit = Math.min(Math.max(num(o.limit, 50), 1), 100);
  const offset = Math.min(Math.max(num(o.offset, 0), 0), 1_000_000);
  const { results } = await env.DB.prepare(`SELECT * FROM domain_registration WHERE imported_at IS NOT NULL AND state = 'registered' ORDER BY domain LIMIT ? OFFSET ?`)
    .bind(limit + 1, offset)
    .all<RegRow>();
  const rows = (results || []).slice(0, limit);
  const differ: PriceLine[] = [];
  const unknown: PriceLine[] = [];
  const autoRenewDiffers: PriceLine[] = [];
  let same = 0;
  for (const row of rows) {
    const sandbox = row.sandbox === 1;
    const g = await getRegistration(env, sandbox, row.domain);
    const c = await renewalCostOf(env, sandbox, row.domain, { registration: g.ok ? g.result : undefined, ownOnly: true });
    const own = c && "cents" in c ? c : null;
    const line: PriceLine = {
      domain: row.domain,
      company: row.company_id,
      storedUsd: row.renewal_cost_cents / 100,
      chargedUsd: renewalPriceCents(row) / 100,
      cloudflareUsd: own ? own.cents / 100 : null,
      wouldChargeUsd: own ? withMargin(own.cents, row.margin_bps ?? DOMAIN_SALES.marginBps) / 100 : null,
      from: own ? own.source : c && "premium" in c ? "premium: no price of its own from Cloudflare" : "Cloudflare gave none of the domain's own",
      autoRenew: { here: row.auto_renew === null ? null : row.auto_renew === 1, cloudflare: g.ok ? autoRenewOf(g.result?.auto_renew) : null }
    };
    if (!own) unknown.push(line);
    else if (own.cents !== row.renewal_cost_cents) differ.push(line);
    else same++;
    if (line.autoRenew.cloudflare !== null && line.autoRenew.here !== line.autoRenew.cloudflare) autoRenewDiffers.push(line);
  }
  return {
    reportOnly: true,
    checked: rows.length,
    same,
    differ,
    unknown,
    autoRenewDiffers,
    ...((results || []).length > limit ? { nextOffset: offset + limit } : {})
  };
}

// ---------- The DNS copy before a move ----------

export type CopyRecord = Pick<DnsRecord, "type" | "name" | "content" | "ttl" | "proxied" | "priority" | "comment" | "data">;
export const show = (r: CopyRecord) => `${r.type} ${r.name} ${r.content}${r.priority !== undefined && r.priority !== null ? ` (${r.priority})` : ""}${r.proxied ? " proxied" : ""}`;
export const keyOf = (r: CopyRecord) => {
  const content = r.type === "TXT" ? txtText(r.content) : String(r.content || "").toLowerCase().replace(/\.$/, "");
  return [r.type, r.name.toLowerCase(), content, r.type === "MX" ? (r.priority ?? "") : ""].join("|");
};

/** A record as it goes into the new zone: as it was, but a CNAME to us is
 *  DNS only (behind the proxy we can't see that it reaches us, and nobody
 *  but us can change it there later). "*" stays proxied for a zone with a
 *  catch-all, which needs it. */
export function copiedAs<T extends CopyRecord>(r: T, catchall: boolean): T {
  const toUs = r.type === "CNAME" && String(r.content || "").toLowerCase().replace(/\.$/, "") === CNAME_TARGET;
  return toUs && r.proxied && !(catchall && r.name.startsWith("*.")) ? { ...r, proxied: false } : r;
}

/** Records added to a zone of the registrar account as they are (proxied,
 *  TTL, priority, comment): copyDns and Use Firmkit DNS (domain-dns-move.ts). */
export async function addRecords(env: Env, zoneId: string, add: CopyRecord[]): Promise<{ added: string[]; failed: string[] }> {
  const added: string[] = [];
  const failed: string[] = [];
  for (const r of add) {
    const body = {
      type: r.type,
      name: r.name,
      ttl: r.ttl || 1,
      ...(r.data ? { data: r.data } : { content: r.content }),
      ...(["A", "AAAA", "CNAME"].includes(r.type) ? { proxied: !!r.proxied } : {}),
      ...(typeof r.priority === "number" ? { priority: r.priority } : {}),
      ...(r.comment ? { comment: String(r.comment).slice(0, 100) } : {})
    };
    const a = await addDns(env, zoneId, body as Omit<DnsRecord, "id">);
    if (a.ok) added.push(show(r));
    else failed.push(`${show(r)}: ${a.error?.message || a.status}`);
  }
  return { added, failed };
}

/** Why a source record isn't copied, or null. */
function notCopied(r: DnsRecord, domain: string): string | null {
  if (r.type === "SOA") return "the zone's own";
  if (r.type === "NS" && r.name.toLowerCase() === domain) return "the zone's own nameservers";
  if (r.meta?.origin_worker_id) return "a Worker's custom domain: set it up again in the target account";
  if (r.meta?.email_routing) return "Cloudflare Email Routing's: turn Email Routing on again in the target account";
  if (r.meta?.read_only) return "read-only at Cloudflare";
  return null;
}

/** Every record of the source zone (another account's token). */
async function sourceRecords(token: string, domain: string): Promise<{ ok: true; zoneId: string; records: DnsRecord[] } | { ok: false; error: string; status: number }> {
  const z = await sourceCall<{ id: string; name: string }[]>(token, `/zones?name=${encodeURIComponent(domain)}&per_page=5`);
  if (!z.ok) return { ok: false, error: `The source token can't list zones (${z.status}): it needs Zone Read and DNS Read on the source account`, status: 400 };
  const zone = (z.result || []).find((x) => String(x.name).toLowerCase() === domain);
  if (!zone) return { ok: false, error: `No zone ${domain} in the source token's account`, status: 404 };
  const records: DnsRecord[] = [];
  for (let page = 1; page <= 50; page++) {
    const r = await sourceCall<DnsRecord[]>(token, `/zones/${encodeURIComponent(zone.id)}/dns_records?per_page=100&page=${page}`);
    if (!r.ok) return { ok: false, error: `The source token can't read the records (${r.status}): it needs DNS Read`, status: 400 };
    records.push(...(r.result || []));
    if (!r.info?.total_pages || page >= r.info.total_pages || !(r.result || []).length) break;
  }
  return { ok: true, zoneId: zone.id, records };
}

/** The source zone's records against the registrar account's zone of the
 *  domain; on apply, that zone made (when missing) and the missing records
 *  added (as they are: proxied, TTL, priority, comment; CNAMEs to us as DNS
 *  only, copiedAs). Nothing deleted. */
export async function copyDns(env: Env, b: Record<string, unknown>): Promise<Out> {
  const domain = cleanDomain(b.domain);
  if (!domain || parse(domain).domain !== domain) return { ok: false, error: "domain: the registrable domain, e.g. example.com" };
  const token = typeof b.sourceToken === "string" ? b.sourceToken.trim() : "";
  if (!TOKEN.test(token)) return { ok: false, error: "sourceToken: an API token of the source account (Zone Read, DNS Read), used for this call only" };
  if (token === env.CF_REGISTRAR_TOKEN) return { ok: false, error: "sourceToken is the registrar account's own token: give the source account's" };
  const apply = b.apply === true;
  const src = await sourceRecords(token, domain);
  if (!src.ok) return src;
  const target = await findRegistrarZone(env, domain);
  if (!target.ok) return { ok: false, error: `Registrar account: ${target.error}`, status: 502 };
  if (target.zone?.id === src.zoneId) return { ok: false, error: "The source zone is the registrar account's own zone: nothing to copy", status: 409 };
  let have: DnsRecord[] = [];
  if (target.zone) {
    const l = await listDns(env, target.zone.id);
    if (!l.ok) return { ok: false, error: "Cloudflare didn't list the target zone's records", status: 502 };
    have = l.result || [];
  }
  const haveKeys = new Set(have.map(keyOf));
  const catchall = !!(await getCatchall(env.DB, domain).catch(() => null));
  const skipped: string[] = [];
  const add: DnsRecord[] = [];
  const same: string[] = [];
  const srcKeys = new Set<string>();
  for (const r of src.records) {
    const why = notCopied(r, domain);
    if (why) {
      skipped.push(`${show(r)}: ${why}`);
      continue;
    }
    srcKeys.add(keyOf(r));
    if (haveKeys.has(keyOf(r))) same.push(show(r));
    else add.push(copiedAs(r, catchall));
  }
  const targetOnly = have.filter((r) => !srcKeys.has(keyOf(r)) && !notCopied(r, domain)).map(show);
  const diff = { toAdd: add.map(show), alreadyThere: same, onlyInTarget: targetOnly, notCopied: skipped };
  if (!apply) {
    return {
      ok: true,
      dryRun: true,
      domain,
      targetZone: target.zone ? { id: target.zone.id, status: target.zone.status } : "none yet: made on apply",
      ...diff,
      next: 'Check the list (MX, SPF, DKIM, DMARC of the mail provider), then the same call with "apply": true.'
    };
  }
  const z = await zoneFor(env, domain);
  if (!z.ok) return { ok: false, error: `The zone couldn't be made in the registrar account: ${z.error}`, status: 502 };
  const { added, failed } = await addRecords(env, z.id, add);
  const after = await findRegistrarZone(env, domain);
  const zone = after.ok && after.zone ? after.zone : { id: z.id, status: z.status };
  return {
    ok: failed.length === 0,
    ...(failed.length ? { error: `${failed.length} record(s) not added`, status: 502 } : {}),
    domain,
    targetZone: { id: zone.id, status: zone.status, ...("name_servers" in zone && zone.name_servers ? { nameServers: zone.name_servers } : {}) },
    added,
    failed,
    alreadyThere: same,
    onlyInTarget: targetOnly,
    notCopied: skipped
  } as Out;
}
