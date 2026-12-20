// Cloudflare Registrar API (beta, April 2026) on OpenPolsia's registrar
// account (CF_REGISTRAR_ACCOUNT_ID: a separate Cloudflare account from the
// platform's, so the registrar token's reach is that account only), for
// domains bought here (domain-sales.ts), and the zone and DNS records of
// those domains (their zones live in that account too).
// Docs: https://developers.cloudflare.com/registrar/registrar-api/ and
// https://developers.cloudflare.com/api/resources/registrar/
//
// - POST   /accounts/{a}/registrar/domain-check          {domains: [..20]}: availability and price (the source of truth)
// - POST   /accounts/{a}/registrar/registrations         {domain_name, years, auto_renew, privacy_mode, contacts}
//          201: done; 202: still running (poll registration-status). Billed
//          to the account's default payment method, non-refundable.
// - GET    /accounts/{a}/registrar/registrations         every registration (the daily reconcile)
// - GET    /accounts/{a}/registrar/registrations/{d}/registration-status
// - GET    /accounts/{a}/registrar/registrations/{d}
// - PATCH  /accounts/{a}/registrar/registrations/{d}     {auto_renew} (the only field it takes)
// - GET    /accounts/{a}/registrar/domains/{d}           the older API's domain object: its own
//          fees (renewal_fee), read by the import (domain-admin.ts)
// The sandbox: the same paths under registrar-sandbox (fake domains,
// nothing billed, no zone made; only .com and .net). Every call says which
// one (a row's own `sandbox`), so a sandbox row never reaches the real
// registrar and the other way round.
// Not in the API (beta): renewals by call, transfers out, contact updates.
// Token: CF_REGISTRAR_TOKEN (Registrar edit, Zone edit, DNS edit). Never logged.
import type { Env } from "../../platform/types";
import { alertOwner } from "../../platform/owner-alert";
import { CNAME_TARGET } from "./domain-guide";
import { ZONE_FAILED, ZONE_NEW, atOpenprovider, endingOf, openproviderConfigured, opCheck, opRegister, opRegistration, opRegistrations, opRegistrationStatus, opRenewalFee, opSetAutoRenew } from "./openprovider";

const API = "https://api.cloudflare.com/client/v4";

/** Domains are sold to every company, and those bought are followed
 *  (renewals, status): the token and the registrar account are set. */
export function registrarConfigured(env: Pick<Env, "CF_REGISTRAR_TOKEN" | "CF_REGISTRAR_ACCOUNT_ID">): boolean {
  return !!env.CF_REGISTRAR_TOKEN && !!env.CF_REGISTRAR_ACCOUNT_ID;
}

/** New purchases (and the crons) work on the sandbox. */
export function sandboxOn(env: Pick<Env, "DOMAIN_SALES_SANDBOX">): boolean {
  return env.DOMAIN_SALES_SANDBOX === "1";
}

export interface CfAnswer<T> {
  ok: boolean;
  /** HTTP status; 0 when Cloudflare couldn't be reached */
  status: number;
  result: T | null;
  error?: { code?: number; message: string };
  /** Paging of a list (Cloudflare's result_info): page counts or a cursor */
  info?: ResultInfo | null;
}

export interface ResultInfo {
  page?: number;
  per_page?: number;
  count?: number;
  total_count?: number;
  total_pages?: number;
  cursor?: string;
  cursors?: { after?: string };
}

async function call<T>(env: Env, method: string, path: string, body?: unknown, waitMs?: number): Promise<CfAnswer<T>> {
  try {
    const res = await fetch(API + path, {
      method,
      ...(waitMs ? { signal: AbortSignal.timeout(waitMs) } : {}),
      headers: { Authorization: `Bearer ${env.CF_REGISTRAR_TOKEN}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const data = (await res.json().catch(() => null)) as { success?: boolean; result?: T; errors?: { code?: number; message?: string; source?: { pointer?: string } }[]; result_info?: ResultInfo } | null;
    if (!res.ok || !data?.success) {
      const err = data?.errors?.[0];
      console.log("cloudflare registrar api error", method, path.split("?")[0].replace(/[0-9a-f]{32}/g, ":id"), res.status, err?.code);
      return { ok: false, status: res.status, result: (data?.result as T) ?? null, error: { code: err?.code, message: errorText(data?.errors, res.status) } };
    }
    return { ok: true, status: res.status, result: (data.result as T) ?? null, info: data.result_info ?? null };
  } catch (e) {
    console.log("cloudflare registrar request failed", method, String(e).slice(0, 120));
    return { ok: false, status: 0, result: null, error: { message: "Couldn't reach Cloudflare." } };
  }
}

/** The registrar account: CF_REGISTRAR_ACCOUNT_ID, a separate account from
 *  the platform's (openpolsia.com and the Cloudflare for SaaS zone). Never
 *  a fallback to the platform's account. */
export async function accountId(env: Env): Promise<string | null> {
  return env.CF_REGISTRAR_ACCOUNT_ID || null;
}

async function registrarPath(env: Env, sandbox: boolean, rest: string): Promise<string | null> {
  const a = await accountId(env);
  return a ? `/accounts/${encodeURIComponent(a)}/${sandbox ? "registrar-sandbox" : "registrar"}${rest}` : null;
}

const noAccount = <T>(): CfAnswer<T> => ({ ok: false, status: 0, result: null, error: { message: "The Cloudflare account isn't configured." } });

// ---------- Registrar ----------

export interface DomainCheck {
  name: string;
  registrable: boolean;
  tier?: "standard" | "premium" | string;
  /** domain_unavailable, domain_premium, extension_not_supported_via_api, extension_not_supported, extension_disallows_registration */
  reason?: string;
  pricing?: { currency: string; registration_cost: string; renewal_cost: string };
}

/** POST domain-check: 1 to 20 names. */
export async function checkDomains(env: Env, sandbox: boolean, names: string[]): Promise<CfAnswer<{ domains: DomainCheck[] }>> {
  // (our callers ask for one ending at a time, or for none of Openprovider's)
  if (!sandbox && openproviderConfigured(env) && names.length && names.every(atOpenprovider)) return opCheck(env, names.slice(0, 20));
  const p = await registrarPath(env, sandbox, "/domain-check");
  if (!p) return noAccount();
  return call(env, "POST", p, { domains: names.slice(0, 20) });
}

/** The registrant, as the founder typed it on the purchase page. */
export interface RegistrantContact {
  name: string;
  organization?: string;
  email: string;
  /** E.164 as stored, e.g. +31612345678; sent as +31.612345678 (eppPhone),
   *  the form the create reference's examples use (the sandbox refused the
   *  undotted form with "Invalid data", 7 Dec 2026) */
  phone: string;
  street: string;
  city: string;
  /** State or province: required by the registrar (cleanContact asks for it; never sent empty) */
  state?: string;
  postalCode: string;
  /** ISO 3166-1 alpha-2, e.g. NL */
  countryCode: string;
  /** The company's numbers, only for an ending that asks them (openprovider.ts
   *  holderNumbers), kept with that purchase and not in the saved details */
  registrationNumber?: string;
  vatNumber?: string;
}

export interface Registration {
  domain_name: string;
  /** active, registration_pending, transfer_pending, expired, suspended, redemption_period, pending_delete */
  status?: string;
  created_at?: string;
  expires_at?: string | null;
  auto_renew?: boolean;
  privacy_mode?: string;
  locked?: boolean;
}

/** A registration or update workflow. */
export interface Workflow {
  completed?: boolean;
  /** pending, in_progress, action_required, blocked, succeeded, failed */
  state: string;
  created_at?: string;
  updated_at?: string;
  links?: { self?: string; resource?: string };
  context?: { domain_name?: string; registration?: Partial<Registration> };
  error?: { code?: string | number; message?: string };
}

/** Cloudflare's errors as one line: every message, each with the field it
 *  points at ("Invalid data (/registrant/phone)"), so the founder and we see
 *  what to fix rather than only the first, generic message. */
export function errorText(errors: { code?: number; message?: string; source?: { pointer?: string } }[] | undefined, status: number): string {
  const parts = (errors || [])
    .map((e) => {
      const m = String(e?.message || "").trim();
      const at = e?.source?.pointer ? ` (${e.source.pointer})` : "";
      return m ? m + at : "";
    })
    .filter(Boolean);
  return (parts.length ? [...new Set(parts)].join("; ") : `Cloudflare returned ${status}`).slice(0, 300);
}

/** The phone as the registrar takes it: `+{country code}.{number}` (e.g.
 *  +31.612345678; the create reference's examples), from E.164
 *  (+31612345678, what cleanContact stores). The country calling code's
 *  length follows the ITU zones: 1 and 7 are one digit; in each zone the
 *  listed two-digit codes, else three digits. Anything already dotted, or
 *  not +digits, is sent as is. */
export function eppPhone(phone: string): string {
  const p = String(phone || "").trim();
  if (!/^\+\d{4,15}$/.test(p)) return p;
  const d = p.slice(1);
  const two = new Set(["20", "27", "30", "31", "32", "33", "34", "36", "39", "40", "41", "43", "44", "45", "46", "47", "48", "49", "51", "52", "53", "54", "55", "56", "57", "58", "60", "61", "62", "63", "64", "65", "66", "81", "82", "84", "86", "90", "91", "92", "93", "94", "95", "98"]);
  const len = d[0] === "1" || d[0] === "7" ? 1 : two.has(d.slice(0, 2)) ? 2 : 3;
  return `+${d.slice(0, len)}.${d.slice(len)}`;
}

/** The registrant contact as the API takes it (contacts.registrant). */
export function contactBody(c: RegistrantContact) {
  return {
    email: c.email,
    phone: eppPhone(c.phone),
    postal_info: {
      name: c.name,
      ...(c.organization ? { organization: c.organization } : {}),
      address: { street: c.street, city: c.city, ...(c.state ? { state: c.state } : {}), postal_code: c.postalCode, country_code: c.countryCode }
    }
  };
}

/** What an ending asks from the holder beyond a name, address, phone and
 *  email (Cloudflare's GET extensions/{ending}, its registration_schema). */
export interface HolderNeeds {
  /** postal_info.organization is required (.io, .ai, .co, .me, .uk and more) */
  organization: boolean;
  /** Required contact_extensions we can't fill in (.us, .ca, a .uk schema that changed) */
  extra: boolean;
  /** The fewest years (.ai: 2) */
  minYears: number;
}

const endingName = (domain: string): string => domain.toLowerCase().slice(domain.indexOf(".") + 1);
const isUk = (ending: string): boolean => ending === "uk" || ending.endsWith(".uk");
/** When Cloudflare doesn't answer: what it asked on 20 December 2026. A name
 *  that needs more than we know is refused by Cloudflare, and refunded. */
const NEEDS_ORGANIZATION = new Set(["ac", "ai", "art", "ca", "co", "io", "me", "us"]);
const needsSeen = new Map<string, { until: number; needs: HolderNeeds }>();
export const resetHolderNeeds = () => needsSeen.clear();

/** Asked before anything is paid (kept for an hour; no answer in 3 seconds:
 *  what we know, for a minute). */
export async function holderNeeds(env: Env, sandbox: boolean, domain: string, now = Date.now()): Promise<HolderNeeds> {
  const none = { organization: false, extra: false, minYears: 1 };
  if (atOpenprovider(domain)) return none;
  const ending = endingName(domain);
  const seen = needsSeen.get(ending);
  if (seen && now < seen.until) return seen.needs;
  const p = await registrarPath(env, sandbox, `/extensions/${encodeURIComponent(ending)}`);
  const r = p ? await call<{ registration_schema?: any }>(env, "GET", p, undefined, 3000) : null;
  const s = r?.ok ? r.result?.registration_schema : null;
  if (!s?.properties) {
    if (r?.status === 401 || r?.status === 403) await alertOwner(env, "registrar_extensions", "Cloudflare doesn't let us read what an ending needs", `<p>GET registrar/extensions answered ${r.status}: CF_REGISTRAR_TOKEN needs to read the Registrar. Until then only the endings in NEEDS_ORGANIZATION (registrar.ts) are asked for it before payment.</p>`, 86400_000).catch(() => undefined);
    const needs = { organization: isUk(ending) || NEEDS_ORGANIZATION.has(ending), extra: ending === "us" || ending === "ca" || ending.endsWith(".ca"), minYears: ending === "ai" ? 2 : 1 };
    needsSeen.set(ending, { until: now + 60_000, needs });
    return needs;
  }
  const asks = (o: any): string[] => (Array.isArray(o?.required) ? o.required : []);
  const known = isUk(ending) ? ["registrant_type"] : [];
  const ext = asks(s).includes("contact_extensions") ? s.properties.contact_extensions : null;
  const needs: HolderNeeds = {
    organization: asks(s.properties.contacts?.properties?.registrant?.properties?.postal_info).includes("organization"),
    extra: !!ext && (!known.length || asks(ext).some((k) => !known.includes(k))),
    minYears: Math.max(1, Number(s.properties.years?.minimum) || 1)
  };
  needsSeen.set(ending, { until: now + 3600_000, needs });
  return needs;
}

/** Why this holder can't have that name, before anything is paid, or null. */
export function holderRefusal(domain: string, needs: HolderNeeds, c: RegistrantContact, years: number): string | null {
  const ending = "." + endingName(domain);
  if (needs.extra) return `A ${ending} domain needs details of its holder that we can't pass on yet: it can't be bought here.`;
  if (years < needs.minYears) return `A ${ending} domain is bought for at least ${needs.minYears} years.`;
  if (needs.organization && !c.organization) return `A ${ending} domain needs an organization in the holder's details: your company's name, or your own full name if you have no company.`;
  if (isUk(endingName(domain)) && c.countryCode.toUpperCase() === "GB") return `A ${ending} domain for a holder in the UK needs a kind of holder and a company number, which we can't pass on yet: it can't be bought here.`;
  return null;
}

const LEGAL_FORM = /(^|[\s,])(b\.?v\.?|n\.?v\.?|b\.?v\.?b\.?a\.?|s\.?r\.?l\.?|gmbh|a\.?g\.?|u\.?g\.?|ltd\.?|limited|inc\.?|incorporated|corp\.?|corporation|llc|l\.l\.c\.|plc|s\.?a\.?|s\.?a\.?s\.?|s\.?[aà]\.?r\.?l\.?|kg|a\/s|lda\.?|ltda\.?|oü|kft\.?|llp|sasu|s\.?l\.?u\.?|s\.?p\.?a\.?|s\.?l\.?|a\.?b\.?|a\.?s\.?|aps|oy|oyj|sp\. z o\.o\.|s\.r\.o\.|d\.o\.o\.|pty|pte)$/i;
/** Nominet's kind of holder, for one outside the UK (holderRefusal): a
 *  person, a company by its legal form, else another kind of organization. */
export function ukHolder(c: RegistrantContact): "FIND" | "FCORP" | "FOTHER" {
  const same = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
  if (!c.organization || same(c.organization) === same(c.name)) return "FIND";
  return LEGAL_FORM.test(c.organization.trim()) ? "FCORP" : "FOTHER";
}

/** POST registrations: bills our account's card (not in the sandbox). The
 *  founder is the registrant; WHOIS privacy where the registry allows it;
 *  auto-renew on (domain-sales.ts charges the founder before Cloudflare
 *  does, and turns it off when that fails). */
export async function registerDomain(env: Env, sandbox: boolean, o: { domain: string; years: number; contact: RegistrantContact; madeZone?: (id: string) => Promise<unknown> }): Promise<CfAnswer<Workflow>> {
  if (!sandbox && atOpenprovider(o.domain)) {
    // Its DNS is ours: the zone first, for its nameservers
    const f = await findRegistrarZone(env, o.domain);
    const made = f.ok && !f.zone ? await createZone(env, o.domain) : null;
    if (made?.result?.id) await o.madeZone?.(made.result.id);
    const z = (f.ok && f.zone) || made?.result;
    if (!z?.name_servers || z.name_servers.length < 2) return { ok: false, status: 503, result: null, error: { code: ZONE_FAILED, message: `Its DNS zone couldn't be made right now (${(!f.ok && f.error) || made?.error?.message || "no nameservers"}).` } };
    // .de: the registry wants an address in the zone before it registers the name. The record connecting it makes anyway
    if (endingOf(o.domain)?.zoneFirst) {
      const have = await listDns(env, z.id);
      const at = have.ok && (have.result || []).some((r) => r.name.toLowerCase() === o.domain && ["A", "AAAA", "CNAME"].includes(r.type));
      if (!have.ok || (!at && !(await addDns(env, z.id, { type: "CNAME", name: o.domain, content: CNAME_TARGET, proxied: false, ttl: 1 })).ok)) return { ok: false, status: 503, result: null, error: { code: ZONE_NEW, message: "Its DNS zone isn't ready yet." } };
      if (made || !at) return { ok: false, status: 503, result: null, error: { code: ZONE_NEW, message: "Its DNS zone was made just now: the next try registers it." } };
    }
    return opRegister(env, { domain: o.domain, contact: o.contact, nameServers: z.name_servers });
  }
  const p = await registrarPath(env, sandbox, "/registrations");
  if (!p) return noAccount();
  return call(env, "POST", p, {
    domain_name: o.domain,
    years: o.years,
    auto_renew: true,
    privacy_mode: "redaction",
    contacts: { registrant: contactBody(o.contact) },
    ...(isUk(endingName(o.domain)) ? { contact_extensions: { registrant_type: ukHolder(o.contact) } } : {})
  });
}

/** GET registration-status (404: no workflow for the domain). */
export async function registrationStatus(env: Env, sandbox: boolean, domain: string): Promise<CfAnswer<Workflow>> {
  if (!sandbox && atOpenprovider(domain)) return opRegistrationStatus(env, domain);
  const p = await registrarPath(env, sandbox, `/registrations/${encodeURIComponent(domain)}/registration-status`);
  if (!p) return noAccount();
  return call(env, "GET", p);
}

/** GET registrations/{domain} (404: not in our account). */
export async function getRegistration(env: Env, sandbox: boolean, domain: string): Promise<CfAnswer<Registration>> {
  if (!sandbox && atOpenprovider(domain)) return opRegistration(env, domain);
  const p = await registrarPath(env, sandbox, `/registrations/${encodeURIComponent(domain)}`);
  if (!p) return noAccount();
  return call(env, "GET", p);
}

/** GET registrar/domains/{domain}: the older Registrar API's domain object
 *  (the one the dashboard's Manage domains page reads; no longer in the API
 *  reference). It carries the domain's own fees, among them its renewal
 *  fee, which the registrations API doesn't give for a domain already
 *  registered (domain-check prices only names that are free). Read only:
 *  domainRenewalFee reads the price from it. 404 or an error: not known. */
export async function getRegistrarDomain(env: Env, sandbox: boolean, domain: string): Promise<CfAnswer<Record<string, unknown>>> {
  if (!sandbox && atOpenprovider(domain)) return opRenewalFee(env, domain);
  const p = await registrarPath(env, sandbox, `/domains/${encodeURIComponent(domain)}`);
  if (!p) return noAccount();
  return call(env, "GET", p);
}

/** A domain's own renewal fee a year (USD cents) in a Cloudflare domain or
 *  registration object, and the field it came from: fees.renewal_fee (the
 *  domain object), else renewal_fee, renewal_price, renewal_cost or
 *  pricing.renewal_cost. A currency other than USD, or no positive amount:
 *  null (never a guess). */
export function domainRenewalFee(o: unknown): { cents: number; field: string } | null {
  if (!o || typeof o !== "object") return null;
  const obj = o as Record<string, unknown>;
  const sub = (k: string) => (obj[k] && typeof obj[k] === "object" && !Array.isArray(obj[k]) ? (obj[k] as Record<string, unknown>) : null);
  const fees = sub("fees");
  const pricing = sub("pricing");
  const candidates: [string, unknown, unknown][] = [
    ["fees.renewal_fee", fees?.renewal_fee, fees?.currency ?? obj.currency],
    ["renewal_fee", obj.renewal_fee, obj.currency],
    ["renewal_price", obj.renewal_price, obj.currency],
    ["renewal_cost", obj.renewal_cost, obj.currency],
    ["pricing.renewal_cost", pricing?.renewal_cost, pricing?.currency ?? obj.currency]
  ];
  for (const [field, v, currency] of candidates) {
    if (v === undefined || v === null || v === "") continue;
    if (currency !== undefined && currency !== null && String(currency).toUpperCase() !== "USD") continue;
    const n = typeof v === "number" || typeof v === "string" ? Number(v) : NaN;
    // Positive in cents, not only in dollars: a fee under half a cent is never a $0 renewal
    const cents = Number.isFinite(n) ? Math.round(n * 100) : 0;
    if (cents > 0) return { cents, field };
  }
  return null;
}

/** PATCH registrations/{domain} {auto_renew}. A 202 (still running) counts
 *  as done: the next status read shows it. */
export async function setAutoRenew(env: Env, sandbox: boolean, domain: string, on: boolean): Promise<CfAnswer<Workflow>> {
  if (!sandbox && atOpenprovider(domain)) return opSetAutoRenew(env, domain, on);
  const p = await registrarPath(env, sandbox, `/registrations/${encodeURIComponent(domain)}`);
  if (!p) return noAccount();
  return call(env, "PATCH", p, { auto_renew: on });
}

/** GET registrations: every domain registered in the registrar account
 *  (the daily reconcile and the refresh's confirmation). Follows
 *  Cloudflare's result_info: a cursor (cursor / cursors.after) or page
 *  numbers (total_pages), at most 50 requests. `complete` only when
 *  result_info's total_count is known and equals what was collected: a
 *  caller never concludes "not there" from a list that may be cut short (listCovers).
 *  null when Cloudflare didn't answer. */
export async function listRegistrations(env: Env, sandbox: boolean): Promise<RegistrationList | null> {
  const here = await cloudflareRegistrations(env, sandbox);
  if (!here || sandbox || !openproviderConfigured(env)) return here;
  // Openprovider's too; its silence says nothing about Cloudflare's domains
  const there = await opRegistrations(env);
  return { items: [...here.items, ...(there?.items || [])], complete: here.complete, opComplete: !!there?.complete };
}

/** complete: Cloudflare's part; opComplete: Openprovider's (left out: not asked). */
export interface RegistrationList {
  items: Registration[];
  complete: boolean;
  opComplete?: boolean;
}

/** Whether a domain that isn't in the list is really not there: its own registrar's part is complete. */
export const listCovers = (l: RegistrationList, sandbox: boolean, domain: string): boolean => (!sandbox && atOpenprovider(domain) ? l.opComplete === true : l.complete);

async function cloudflareRegistrations(env: Env, sandbox: boolean): Promise<{ items: Registration[]; complete: boolean } | null> {
  const items: Registration[] = [];
  const seen = new Set<string>();
  let total: number | null = null;
  let cursor: string | null = null;
  for (let page = 1; page <= 50; page++) {
    const q: string = cursor ? `cursor=${encodeURIComponent(cursor)}&per_page=100` : `page=${page}&per_page=100`;
    const p = await registrarPath(env, sandbox, `/registrations?${q}`);
    if (!p) return null;
    const r = await call<Registration[]>(env, "GET", p);
    if (!r.ok || !Array.isArray(r.result)) return null;
    for (const x of r.result) {
      const d = String(x?.domain_name || "").toLowerCase();
      if (d && !seen.has(d)) {
        seen.add(d);
        items.push(x);
      }
    }
    const info = r.info;
    if (typeof info?.total_count === "number") total = info.total_count;
    const next = info?.cursors?.after || info?.cursor || null;
    if (next && next !== cursor && r.result.length) {
      cursor = next;
      continue;
    }
    if (!cursor && typeof info?.total_pages === "number" && page < info.total_pages) continue;
    break;
  }
  return { items, complete: total !== null && items.length === total };
}

// ---------- The domain's zone and DNS records (our account) ----------

export interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
  ttl?: number;
  priority?: number;
  comment?: string | null;
  /** SRV, CAA and the like: their fields */
  data?: Record<string, unknown> | null;
  meta?: { read_only?: boolean; origin_worker_id?: string; email_routing?: boolean } | null;
}

/** The zone of a domain in the registrar account, without making one:
 *  null when there is none. */
export async function findRegistrarZone(env: Env, domain: string): Promise<{ ok: true; zone: { id: string; status?: string; name_servers?: string[] } | null } | { ok: false; error: string }> {
  const a = await accountId(env);
  if (!a) return { ok: false, error: "The Cloudflare account isn't configured." };
  const found = await call<{ id: string; name: string; status?: string; name_servers?: string[] }[]>(env, "GET", `/zones?name=${encodeURIComponent(domain)}&account.id=${encodeURIComponent(a)}&per_page=5`);
  if (!found.ok) return { ok: false, error: found.error?.message || "Cloudflare refused." };
  const z = (found.result || []).find((x) => String(x.name).toLowerCase() === domain);
  return { ok: true, zone: z ? { id: z.id, status: z.status, name_servers: z.name_servers } : null };
}

/** The zone of a domain bought here: found in our account, or made (a
 *  registration through the dashboard makes it; the API may not). */
export async function zoneFor(env: Env, domain: string): Promise<{ ok: true; id: string; status?: string } | { ok: false; error: string }> {
  const f = await findRegistrarZone(env, domain);
  if (!f.ok) return f;
  if (f.zone) return { ok: true, id: f.zone.id, status: f.zone.status };
  const made = await call<{ id: string; status?: string }>(env, "POST", "/zones", { name: domain, account: { id: env.CF_REGISTRAR_ACCOUNT_ID }, type: "full" });
  if (!made.ok || !made.result?.id) return { ok: false, error: made.error?.message || "Cloudflare refused." };
  return { ok: true, id: made.result.id, status: made.result.status };
}

/** A new zone in the registrar account (Use Firmkit DNS): its id, status
 *  and the 2 nameservers Cloudflare gave it. */
export async function createZone(env: Env, domain: string): Promise<CfAnswer<{ id: string; status?: string; name_servers?: string[] }>> {
  return call(env, "POST", "/zones", { name: domain, account: { id: env.CF_REGISTRAR_ACCOUNT_ID }, type: "full" });
}

/** A zone of the registrar account by id: its status (pending, active, moved) */
export async function getZone(env: Env, zoneId: string): Promise<CfAnswer<{ id: string; name: string; status?: string; name_servers?: string[]; created_on?: string }>> {
  return call(env, "GET", `/zones/${encodeURIComponent(zoneId)}`);
}

/** Ask Cloudflare to check a pending zone's nameservers now (rate-limited there) */
export async function activationCheck(env: Env, zoneId: string): Promise<CfAnswer<{ id: string }>> {
  return call(env, "PUT", `/zones/${encodeURIComponent(zoneId)}/activation_check`);
}

/** Delete a zone of the registrar account (a DNS move dropped while pending) */
export async function deleteZone(env: Env, zoneId: string): Promise<CfAnswer<{ id: string }>> {
  return call(env, "DELETE", `/zones/${encodeURIComponent(zoneId)}`);
}

/** Every record of a zone (pages of 100, at most 50). */
export async function listDns(env: Env, zoneId: string): Promise<CfAnswer<DnsRecord[]>> {
  const all: DnsRecord[] = [];
  for (let page = 1; page <= 50; page++) {
    const r = await call<DnsRecord[]>(env, "GET", `/zones/${encodeURIComponent(zoneId)}/dns_records?per_page=100&page=${page}`);
    if (!r.ok) return r;
    all.push(...(r.result || []));
    if (!r.info?.total_pages || page >= r.info.total_pages || !(r.result || []).length) break;
  }
  return { ok: true, status: 200, result: all };
}

export async function addDns(env: Env, zoneId: string, rec: Omit<DnsRecord, "id"> & { data?: unknown }): Promise<CfAnswer<DnsRecord>> {
  return call(env, "POST", `/zones/${encodeURIComponent(zoneId)}/dns_records`, rec);
}

/** PATCH a record: only the fields given change. */
export async function updateDns(env: Env, zoneId: string, id: string, rec: Partial<Omit<DnsRecord, "id">>): Promise<CfAnswer<DnsRecord>> {
  return call(env, "PATCH", `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(id)}`, rec);
}

// ---------- Another Cloudflare account (the DNS copy before a move) ----------

/** A read of another Cloudflare account with a token given at run time
 *  (domain-admin.ts copyDns). The token is never stored, logged or put in
 *  an error: failures say only the status. */
export async function sourceCall<T>(token: string, path: string): Promise<CfAnswer<T>> {
  try {
    const res = await fetch(API + path, { headers: { Authorization: `Bearer ${token}` } });
    const data = (await res.json().catch(() => null)) as { success?: boolean; result?: T; result_info?: ResultInfo; errors?: { code?: number; message?: string }[] } | null;
    if (!res.ok || !data?.success) return { ok: false, status: res.status, result: null, error: { code: data?.errors?.[0]?.code, message: `Cloudflare answered ${res.status} for the source account` } };
    return { ok: true, status: res.status, result: (data.result as T) ?? null, info: data.result_info ?? null };
  } catch {
    return { ok: false, status: 0, result: null, error: { message: "Couldn't reach Cloudflare." } };
  }
}

export async function deleteDns(env: Env, zoneId: string, id: string): Promise<CfAnswer<{ id: string }>> {
  return call(env, "DELETE", `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(id)}`);
}
