// The admin's domain tools (admin.ts runs them, audited; scripts/opadmin.sh
// calls them), for domains moved into the registrar account from another
// Cloudflare account (Cloudflare's account-to-account move: dashboard only,
// research/domain-move-runbook.md):
//   GET  /admin/api/domains/unclaimed      registrations there without a row here
//   POST /admin/api/domains/copy-dns       {domain, sourceToken, apply?}: the
//        zone's records from the source account into a zone in the registrar
//        account (made on apply). A dry run by default: the diff. The token
//        is read once for this call: never stored, logged or answered.
//   POST /admin/api/domains/import         {domain, company, app?, sandbox?, renewalCostUsd?}:
//        a registration in the registrar account without a row, attached to
//        a company (registrant and payer: its owner). The row is registered,
//        with Cloudflare's expiry and auto-renew; renewals at Cloudflare's
//        renewal price + 10%, charged to the owner's card RENEW_DAYS before
//        the end like any bought domain (no card yet: the owner adds one on
//        the domains page; until AUTO_RENEW_OFF_DAYS before the end, then
//        auto-renew goes off, as for a domain handed over). With app, put on
//        that app (www and the bare domain); without, it is parked in the
//        company.
//   POST /admin/api/domains/edge-deploy, /zone-grant; GET /catchalls: the
//        catch-all's edge worker and zones (domain-catchall.ts)
import { parse } from "tldts";
import { noStoreJson as json, type Env } from "../../platform/types";
import { completeIdentity } from "../../platform/company-identity";
import { pricingV3BillingOn, pricingV3On } from "../../platform/pricing";
import { DOMAIN_SALES, connectBought, contactOf, isoOf, liveReg, newPurchaseId, regView, toCents, txtText, unclaimedRegistrations, type RegRow } from "./domain-sales";
import { addDns, checkDomains, findRegistrarZone, getRegistration, listDns, registrarConfigured, sourceCall, zoneFor, type DnsRecord } from "./registrar";
import { MAIN_APP } from "./domain-setup";
import { handleCatchallAdmin } from "./domain-catchall";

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
  if (p === "/admin/api/domains/copy-dns") {
    const r = await copyDns(env, body);
    return json(r, r.ok ? 200 : (r.status as number) || 400);
  }
  return json({ error: "Not found" }, 404);
}

type Out = { ok: true; [k: string]: unknown } | { ok: false; error: string; status?: number; [k: string]: unknown };

/** Cloudflare's renewal price of a domain (USD cents): the domain's own
 *  check, else a check of a random free name with the same ending (one
 *  price per ending for standard names). null when neither says. */
export async function renewalCostOf(env: Env, sandbox: boolean, domain: string): Promise<{ cents: number; from: "own" | "ending" } | { premium: true } | null> {
  const usdRenewal = (d: { pricing?: { currency: string; renewal_cost: string }; tier?: string } | undefined) =>
    d?.pricing?.currency === "USD" && (!d.tier || d.tier === "standard") ? toCents(d.pricing.renewal_cost) : null;
  const own = await checkDomains(env, sandbox, [domain]);
  const it = own.ok ? (own.result?.domains || []).find((x) => x.name.toLowerCase() === domain) : undefined;
  // A premium name renews at its own price: never the ending's
  if (it && ((it.tier && it.tier !== "standard") || it.reason === "domain_premium")) return { premium: true };
  const mine = usdRenewal(it);
  if (mine) return { cents: mine, from: "own" };
  const suffix = parse(domain).publicSuffix;
  if (!suffix) return null;
  const probe = `op${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}.${suffix}`;
  const r = await checkDomains(env, sandbox, [probe]);
  const d = r.ok ? (r.result?.domains || []).find((x) => x.name.toLowerCase() === probe) : undefined;
  const cents = d?.registrable ? usdRenewal(d) : null;
  return cents ? { cents, from: "ending" } : null;
}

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
  let renewalCents: number | null = null;
  let priceFrom: "given" | "own" | "ending" = "given";
  if (b.renewalCostUsd !== undefined) {
    renewalCents = toCents(b.renewalCostUsd);
    if (!renewalCents) return { ok: false, error: "renewalCostUsd: Cloudflare's renewal price a year, e.g. 10.44" };
  } else {
    const c = await renewalCostOf(env, sandbox, domain);
    if (c && "premium" in c) return { ok: false, error: `${domain} is a premium name: give renewalCostUsd (its renewal price in Domain Registration)` };
    if (c) {
      renewalCents = c.cents;
      priceFrom = c.from;
    }
  }
  if (!renewalCents) return { ok: false, error: `Cloudflare's renewal price for ${domain} isn't known: give renewalCostUsd (Domain Registration shows it)` };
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
         registered_at, expires_at, auto_renew, cf_status, zone_id, checked_at, imported_at, margin_bps, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 1, 'registered', ?6, 0, ?7, 0, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?9, ?9, ?16, ?9, ?9)`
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
        reg.auto_renew === false ? 0 : 1,
        reg.status || "active",
        zoneId,
        DOMAIN_SALES.marginBps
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
  const v = regView(row, now, pricingV3On(env), pricingV3BillingOn(env));
  const left = row.expires_at ? (Date.parse(row.expires_at) - now) / DAY : null;
  const warnings = [
    ...(zoneError ? [`no DNS zone: ${zoneError}`] : []),
    ...(priceFrom === "ending" ? [`renewal price: the ending's standard price (US$${(row.renewal_cost_cents / 100).toFixed(2)}); check it in Domain Registration`] : []),
    ...(left !== null && left <= DOMAIN_SALES.renewDays ? [`ends in ${Math.floor(left)} days: the renewal charge is due now; without a card saved by ${DOMAIN_SALES.autoRenewOffDays} days before the end, auto-renew goes off`] : []),
    ...(!sandbox ? [`no card for renewals yet: the owner adds one on the domains page (one card covers all of the company's domains without one)`] : [])
  ];
  return {
    ok: true,
    imported: { ...v, company: company.slug },
    ...(connected ? (connected.ok ? { app: `being put on ${app}` } : { appNotConnected: connected.error }) : {}),
    ...(warnings.length ? { warnings } : {})
  };
}

// ---------- The DNS copy before a move ----------

export type CopyRecord = Pick<DnsRecord, "type" | "name" | "content" | "ttl" | "proxied" | "priority" | "comment" | "data">;
export const show = (r: CopyRecord) => `${r.type} ${r.name} ${r.content}${r.priority !== undefined && r.priority !== null ? ` (${r.priority})` : ""}${r.proxied ? " proxied" : ""}`;
export const keyOf = (r: CopyRecord) => {
  const content = r.type === "TXT" ? txtText(r.content) : String(r.content || "").toLowerCase().replace(/\.$/, "");
  return [r.type, r.name.toLowerCase(), content, r.type === "MX" ? (r.priority ?? "") : ""].join("|");
};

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
 *  added (as they are: proxied, TTL, priority, comment). Nothing deleted. */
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
    else add.push(r);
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
