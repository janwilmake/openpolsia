// Openprovider: the registrar of the endings Cloudflare doesn't have (.nl;
// OP_ENDINGS). Its answers come back in the shape of registrar.ts (CfAnswer,
// Registration), and registrar.ts picks the registrar by a domain's ending,
// so renewals, the daily refresh, reconcile and the import work on both.
// REST API v1 (api.openprovider.eu; v1beta ends 30 June 2027):
// https://developer.openprovider.com/
//
// - Login: OPENPROVIDER_USERNAME and OPENPROVIDER_PASSWORD (secrets: a
//   contact person with API access) give a token of 48 hours, kept in the
//   isolate. Never logged, like the auth codes of domains.
// - Money: a prepaid balance. A domain with auto-renew on but too little
//   balance is dropped on its date, so a renewal a founder paid is carried
//   out at once (carryOutRenewals, domain-openprovider.ts), and the owner
//   hears of a low balance.
// - Dates: renewal_date is the one that counts (for .nl some days before the
//   registry's own), so that is expires_at here.
// - Error codes: https://openprovider.help/books/api-integrations/page/api-error-codes
import { adminEmails, type Env } from "../../platform/types";
import { usdPerUnit } from "../ads/ads-fx";
import { eppPhone, type CfAnswer, type DomainCheck, type RegistrantContact, type Registration, type Workflow } from "./registrar";

const API = "https://api.openprovider.eu/v1";

const EEA = "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE IS LI NO".split(" ");

export interface Ending {
  registry: string;
  /** What the holder accepts: the registry's own terms */
  termsUrl: string;
  /** Countries the holder may live in (country codes); unset: any */
  holderIn?: string[];
  /** The holder's first name in full, not a letter */
  fullName?: boolean;
  /** Sold to companies only */
  companyOnly?: boolean;
  /** Its registry looks at the zone before it registers the name: a zone
   *  made just now gets until the next try to be served */
  zoneFirst?: boolean;
  /** What can come after the purchase, for the page and the email */
  after?: string;
  /** Free to move in, and the paid period stays (domain-openprovider.ts) */
  moveIn?: boolean;
}
/** The endings registered at Openprovider, each with its registry's rules
 *  (openprovider.help/books/domains, read 20 December 2026). Not here yet:
 *  .es, .it, .pt, .se, .ro, .sk, .fi, .lt, .lv, .ee and .dk (an id or company
 *  number of the holder), .gr (two years at once), .lu. Not at all: .ie, .no,
 *  .hr, .hu, .bg, .cy, .mt, .is (a local tie, papers, or other nameservers). */
export const ENDINGS: Record<string, Ending> = {
  nl: { registry: "SIDN", termsUrl: "https://www.sidn.nl/en/nl-domain-name/general-terms-and-conditions-for-nl-registrants", moveIn: true },
  eu: { registry: "EURid", termsUrl: "https://eurid.eu/en/document-repository/", holderIn: EEA, after: "EURid may email the holder to check who they are: answer in time, or the domain is suspended and can be deleted, without a refund." },
  be: { registry: "DNS Belgium", termsUrl: "https://www.dnsbelgium.be/en/terms-and-conditions-be-domain-names", after: "DNS Belgium may ask the holder to prove who they are: the domain only works after that, and without an answer within 14 days it is deleted, without a refund." },
  de: {
    registry: "DENIC",
    termsUrl: "https://www.denic.de/en/domain-terms-and-conditions/",
    zoneFirst: true,
    after: "DENIC may want proof of who the holder is and where they live: we email you then, answer within 30 days, or the domain goes offline. A holder outside Germany names someone in Germany who receives legal papers, when DENIC asks for it."
  },
  // (a private person: also date and place of birth, which we don't ask)
  fr: {
    registry: "Afnic",
    termsUrl: "https://www.afnic.fr/en/observatory-and-resources/documents-to-consult-or-download/",
    holderIn: [...EEA, "CH", "GP", "MQ", "GF", "RE", "YT", "PM", "BL", "MF", "NC", "PF", "WF", "TF"],
    fullName: true,
    companyOnly: true,
    after: "Afnic may ask the holder to prove who they are: without an answer the domain is blocked."
  },
  at: { registry: "nic.at", termsUrl: "https://www.nic.at/en/terms", fullName: true, zoneFirst: true, after: "nic.at may want proof of who the holder is: they email the holder, or we email you. Answer within 21 days, or the domain is lost, without a refund." },
  ch: { registry: "SWITCH", termsUrl: "https://www.nic.ch/terms/agb/", zoneFirst: true, after: "SWITCH or a Swiss authority may ask the holder to prove their details, or for an address in Switzerland for letters: without an answer the domain is revoked, without a refund." },
  li: { registry: "SWITCH", termsUrl: "https://www.nic.ch/terms/agb/", zoneFirst: true, after: "SWITCH or a Swiss authority may ask the holder to prove their details, or for an address in Switzerland for letters: without an answer the domain is revoked, without a refund." },
  pl: { registry: "NASK", termsUrl: "https://www.dns.pl/en/pl_domain_name_regulations", zoneFirst: true, after: "NASK emails the holder a standard message about an agreement within 30 days: nothing to do." },
  cz: { registry: "CZ.NIC", termsUrl: "https://www.nic.cz/en/domains/for-holders/rules-and-policies/", fullName: true, after: "CZ.NIC may email the holder to check their details: without an answer the domain is cancelled." },
  si: { registry: "Register.si", termsUrl: "https://www.register.si/en/general-terms/", zoneFirst: true }
};
export const OP_ENDINGS = new Set(Object.keys(ENDINGS));
/** The rules of a domain's ending; null: not one of Openprovider's. */
export const endingOf = (domain: string): (Ending & { ending: string }) | null => {
  const e = domain.toLowerCase().split(".").at(-1)!;
  return atOpenprovider(domain) ? { ...ENDINGS[e], ending: "." + e } : null;
};

/** A domain of one of those endings (the registrable name itself). */
export const atOpenprovider = (domain: string): boolean => {
  const l = String(domain || "").toLowerCase().split(".");
  return l.length === 2 && !!l[0] && OP_ENDINGS.has(l[1]);
};

export function openproviderConfigured(env: Pick<Env, "OPENPROVIDER_USERNAME" | "OPENPROVIDER_PASSWORD">): boolean {
  return !!env.OPENPROVIDER_USERNAME && !!env.OPENPROVIDER_PASSWORD;
}

/** Who may buy or move in a domain there: OPENPROVIDER_OPEN=1 everyone;
 *  before that only our own people (ADMIN_EMAILS). Open to founders only once
 *  the terms, the privacy page and the list of providers name Openprovider
 *  (30 days' notice): it receives the holder's details. */
export function openproviderOpen(env: Env, userEmail: string | null | undefined): boolean {
  if (!openproviderConfigured(env) || !env.CF_REGISTRAR_TOKEN || !env.CF_REGISTRAR_ACCOUNT_ID) return false;
  return env.OPENPROVIDER_OPEN === "1" || (!!userEmail && adminEmails(env).includes(userEmail.toLowerCase()));
}

/** The registrar of a domain, for texts. */
export const registrarOf = (domain: string): "Openprovider" | "Cloudflare" => (atOpenprovider(domain) ? "Openprovider" : "Cloudflare");
/** The company behind it, for invoices and agreements. */
export const registrarCompany = (domain: string): string => (atOpenprovider(domain) ? "Openprovider (Hosting Concepts B.V.)" : "Cloudflare, Inc.");

const split = (domain: string) => {
  const i = domain.indexOf(".");
  return { name: domain.slice(0, i), extension: domain.slice(i + 1) };
};

// ---------- The API ----------

/** Not in our account (320, 365, 500: not with Openprovider) */
const NOT_OURS = new Set([320, 365, 500]);
/** The registry or Openprovider is down for now (10, 17, 11, 502, 4005) */
const DOWN = new Set([10, 11, 17, 502, 4005]);
/** Too many calls (50, 4007: blocked for 20 minutes) */
const LIMITED = new Set([50, 4007]);
/** The prepaid balance is too low */
export const OP_NO_BALANCE = new Set([310, 920]);
/** Can't be renewed yet (324), renewed already (325, 342: seconds ago) */
export const OP_TOO_EARLY = 324;
const RENEWED = new Set([325, 342]);
/** Nothing changed: the setting was so already */
const UNCHANGED = new Set([1, 18]);

/** After a call that hung: no calls until then, so a daily run over many
 *  domains doesn't wait for each (Cloudflare's come in the same run). */
let silentUntil = 0;
const SILENT_MS = 5 * 60_000;

let token: { value: string; user: string; until: number } | null = null;
/** For the checks: forget the login. */
export function forgetOpenproviderLogin(): void {
  token = null;
  silentUntil = 0;
}

async function login(env: Env): Promise<string | null> {
  if (token && token.user === env.OPENPROVIDER_USERNAME && token.until > Date.now()) return token.value;
  const res = await fetch(`${API}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: env.OPENPROVIDER_USERNAME, password: env.OPENPROVIDER_PASSWORD, ip: "0.0.0.0" }),
    signal: AbortSignal.timeout(10_000)
  });
  const d = (await res.json().catch(() => null)) as { code?: number; data?: { token?: string } } | null;
  if (!d?.data?.token) {
    console.log("openprovider login refused", res.status, d?.code);
    return null;
  }
  // 48 hours there; a day here
  token = { value: d.data.token, user: env.OPENPROVIDER_USERNAME!, until: Date.now() + 86_400_000 };
  return token.value;
}

const answer = <T>(status: number, code: number | undefined, message: string): CfAnswer<T> => ({ ok: false, status, result: null, error: { code, message } });

/** Code of an answer of ours: the call never left (no login, or Openprovider
 *  hung a moment ago), so nothing can have started there. */
export const OP_NOT_SENT = -1;

async function call<T>(env: Env, method: string, path: string, body?: unknown, again = true): Promise<CfAnswer<T>> {
  if (!openproviderConfigured(env)) return answer(0, OP_NOT_SENT, "Openprovider isn't configured.");
  if (silentUntil > Date.now()) return answer(0, OP_NOT_SENT, "Openprovider didn't answer a moment ago.");
  // Only the path's shape in the log: no names, ids or codes
  const shape = path.split("?")[0].replace(/\d+/g, ":id");
  let sent = false;
  try {
    const t = await login(env);
    if (!t) return answer(0, OP_NOT_SENT, "Openprovider refused our login.");
    sent = true;
    const res = await fetch(API + path, {
      method,
      headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(method === "GET" ? 15_000 : 60_000)
    });
    const d = (await res.json().catch(() => null)) as { code?: number; data?: T; desc?: string } | null;
    const code = typeof d?.code === "number" ? d.code : undefined;
    // The token ended, or the password changed: one new login
    if ((code === 196 || res.status === 401) && again) {
      token = null;
      return call(env, method, path, body, false);
    }
    if (res.ok && code === 0) return { ok: true, status: res.status, result: (d!.data as T) ?? null };
    console.log("openprovider api error", method, shape, res.status, code);
    // With a code it is a clear answer, also when the HTTP status is 500 (how
    // Openprovider sends its refusals): 400. Without one nothing is known
    const status = code === undefined || code === 0 ? (res.status === 429 ? 429 : 502) : NOT_OURS.has(code) ? 404 : DOWN.has(code) ? 503 : LIMITED.has(code) ? 429 : 400;
    return answer(status, code, String(d?.desc || `Openprovider returned ${res.status}`).slice(0, 300));
  } catch (e) {
    if ((e as Error)?.name === "TimeoutError") silentUntil = Date.now() + SILENT_MS;
    console.log("openprovider request failed", method, shape, String((e as Error)?.name || "error"));
    return answer(0, sent ? undefined : OP_NOT_SENT, "Couldn't reach Openprovider.");
  }
}

// ---------- Prices ----------

interface OpPrice {
  reseller?: { currency?: string; price?: number };
}
/** What we pay (reseller: the member price), in USD: a price in euros at the
 *  ECB's rate of the day, rounded up to the cent. Never a guess: no price or
 *  no rate is null. */
async function usdPrice(p: OpPrice | undefined): Promise<number | null> {
  const of = p?.reseller;
  if (!of?.currency || !(Number(of.price) > 0)) return null;
  const rate = await usdPerUnit(of.currency).catch(() => 0);
  return rate > 0 ? Math.ceil(Number((Number(of.price) * rate * 100).toFixed(4))) / 100 : null;
}

// ---------- Domains ----------

interface OpDomain {
  id: number;
  domain?: { name?: string; extension?: string };
  /** ACT, REQ (asked for), PEN (waits for information), SCH (a later transfer), RRQ (restore asked), FAI, DEL */
  status?: string;
  autorenew?: string;
  renewal_date?: string;
  creation_date?: string;
  active_date?: string;
}

/** "2027-03-29 23:59:59" as ISO (UTC: the same day must always be the same
 *  string, renewals are keyed by it), or undefined. */
export function opDate(v: unknown): string | undefined {
  const m = String(v ?? "").match(/^(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d:\d\d))?/);
  if (!m || m[1].startsWith("0000")) return undefined;
  const t = Date.parse(`${m[1]}T${m[2] || "00:00:00"}Z`);
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
}

const nameOf = (d: OpDomain) => `${d.domain?.name || ""}.${d.domain?.extension || ""}`.toLowerCase();
/** Deleted or a request that failed: not a domain we have. */
const gone = (d: OpDomain) => d.status === "DEL" || d.status === "FAI";

function registrationOf(d: OpDomain): Registration & { waits?: true } {
  return {
    ...(d.status === "PEN" ? { waits: true as const } : {}),
    domain_name: nameOf(d),
    status: d.status === "ACT" ? "active" : d.status === "REQ" || d.status === "PEN" || d.status === "SCH" ? "registration_pending" : d.status === "RRQ" ? "redemption_period" : d.status,
    created_at: opDate(d.creation_date) || opDate(d.active_date),
    // Only the renewal date: the registry's own (expiration_date) is another
    // day, and renewals are keyed by this one. Not given: not known
    expires_at: opDate(d.renewal_date) || null,
    // "default" is the account's own setting: not known here
    auto_renew: d.autorenew === "on" ? true : d.autorenew === "off" ? false : undefined
  };
}

/** A domain in our account. 404: not there (also deleted, or a request that failed). */
async function find(env: Env, domain: string): Promise<CfAnswer<OpDomain>> {
  const n = split(domain);
  const r = await call<{ results?: OpDomain[] | null; total?: number }>(env, "GET", `/domains?domain_name_pattern=${encodeURIComponent(n.name)}&extension=${encodeURIComponent(n.extension)}&limit=100`);
  if (!r.ok) return { ...r, result: null };
  const mine = (r.result?.results || []).filter((d) => nameOf(d) === domain);
  const d = mine.find((x) => !gone(x));
  return d ? { ok: true, status: 200, result: d } : answer(404, undefined, `${domain} isn't in our account.`);
}

export async function opRegistration(env: Env, domain: string): Promise<CfAnswer<Registration>> {
  const r = await find(env, domain);
  return r.ok && r.result ? { ok: true, status: 200, result: registrationOf(r.result) } : { ...r, result: null };
}

/** Every domain in our account. complete: as many as Openprovider counts. null: no answer. */
export async function opRegistrations(env: Env): Promise<{ items: Registration[]; complete: boolean } | null> {
  const all: OpDomain[] = [];
  let total: number | null = null;
  for (let page = 0; page < 50; page++) {
    const r = await call<{ results?: OpDomain[] | null; total?: number }>(env, "GET", `/domains?limit=500&offset=${page * 500}`);
    if (!r.ok) return null;
    const list = r.result?.results || [];
    all.push(...list);
    if (typeof r.result?.total === "number") total = r.result.total;
    if (list.length < 500) break;
  }
  return { items: all.filter((d) => !gone(d)).map(registrationOf), complete: total !== null && all.length === total };
}

/** Auto-renew at Openprovider: from the balance, on the renewal date. */
export async function opSetAutoRenew(env: Env, domain: string, on: boolean): Promise<CfAnswer<Workflow>> {
  const f = await find(env, domain);
  if (!f.ok || !f.result) return { ...f, result: null };
  const r = await call<{ status?: string }>(env, "PUT", `/domains/${f.result.id}`, { id: f.result.id, autorenew: on ? "on" : "off" });
  return r.ok || (r.error?.code !== undefined && UNCHANGED.has(r.error.code)) ? { ok: true, status: 200, result: { state: "succeeded" } } : { ...r, result: null };
}

/** What a year's renewal costs us, as registrar.ts domainRenewalFee reads it
 *  (USD; a price in euros at the ECB's rate of the day, rounded up). */
export async function opRenewalFee(env: Env, domain: string): Promise<CfAnswer<Record<string, unknown>>> {
  const n = split(domain);
  const r = await call<{ price?: OpPrice }>(
    env,
    "GET",
    `/domains/prices?domain.name=${encodeURIComponent(n.name)}&domain.extension=${encodeURIComponent(n.extension)}&operation=renew&period=1`
  );
  if (!r.ok) return { ...r, result: null };
  const fee = await usdPrice(r.result?.price);
  if (!fee) return answer(503, undefined, "Openprovider's renewal price isn't known right now.");
  return { ok: true, status: 200, result: { fees: { renewal_fee: fee, currency: "USD" } } };
}

/** Whether names are free, with what a year costs us (registrar.ts checkDomains). */
export async function opCheck(env: Env, names: string[]): Promise<CfAnswer<{ domains: DomainCheck[] }>> {
  const r = await call<{ results?: { domain?: string; status?: string; is_premium?: boolean; price?: OpPrice }[] }>(env, "POST", "/domains/check", { domains: names.map(split), with_price: true });
  if (!r.ok) return { ...r, result: null };
  const domains: DomainCheck[] = [];
  for (const d of r.result?.results || []) {
    const name = String(d.domain || "").toLowerCase();
    if (d.status !== "free") domains.push({ name, registrable: false, reason: "domain_unavailable" });
    else if (d.is_premium) domains.push({ name, registrable: true, tier: "premium" });
    else {
      const first = await usdPrice(d.price);
      const year = first ? await opRenewalFee(env, name) : null;
      const renewal = (year?.result as { fees?: { renewal_fee?: number } } | null | undefined)?.fees?.renewal_fee;
      if (!first || !renewal) return answer(503, undefined, "The price isn't known right now. Try again in a few minutes.");
      domains.push({ name, registrable: true, tier: "standard", pricing: { currency: "USD", registration_cost: first.toFixed(2), renewal_cost: renewal.toFixed(2) } });
    }
  }
  return { ok: true, status: 200, result: { domains } };
}

/** "Street and number" as Openprovider takes it, in parts: "Kerkstraat 12-B",
 *  "Plein 1944 5", "12 Main Street", "Hauptstr. 5, 2. OG". null: no number
 *  in it that is surely the house's. */
export function streetParts(v: string): { street: string; number: string; suffix: string } | null {
  // ("12 - 14", "12 t/m 14", "12 / 3 / 4": one word each)
  const t = String(v || "").replace(/,/g, " ").replace(/(\d)\s*(?:t\/m|[-–])\s*(?=\d)/gi, "$1-").replace(/(\d)\s*\/\s*(?=\d)/g, "$1/").trim().split(/\s+/).filter(Boolean);
  const HOUSE = /^(\d{1,6})([a-z][a-z0-9]{0,3})?((?:[-/][a-z0-9]{1,4}){0,3})$/i;
  const UNIT = /^(apt|app|appt|apartment|appartement|unit|bus|box|bte|bt|bo[iî]te|etage|étage|etg|floor|verdieping|stock|og|top|stiege|t[üu]r|kamer|room|suite|flat|lok|m|no|nr)\.?$/i;
  const STREET = /^(rue|avenue|ave|av|boulevard|bd|place|all[ée]e|chemin|impasse|quai|route|cours|square|passage|street|st|road|rd|lane|drive|way|stra(ss|ß)e|str|straat|laan|weg|plein|gasse|platz|allee)\.?$/i;
  const MONTH = /^(jan|feb|mrt|m[aä]rz|mars|maart|april|avril|mei|mai(?!n)|may$|jun|juin|jul|juil|aug|ao[uû]t|sep|o[kc]t|nov|de[czs]|déc)/i;
  const digit = (w?: string) => /^\d/.test(w || "");
  const ordinal = (w: string) => /^\d+(e|de|ste|er|st|nd|rd|th|\.)$/i.test(w);
  const year = (w: string) => /^(1\d{3}|\d{2,4}-\d{2,4})$/.test(w);
  const tail = (a?: string, b?: string) => [a, (b || "").replace(/^[-/]/, "")].filter(Boolean).join("-");
  // "12 Main Street", "12 bis rue de la Paix", not "18 Septemberplein 12" or "1e Dwarsstraat 7"
  const first = ordinal(t[0] || "") ? null : t[0]?.match(HOUSE);
  if (first && t.length > 1) {
    const more = /^(bis|ter|quater)$/i.test(t[1]) && t.length > 2 ? 1 : 0;
    if (!digit(t[1 + more]) && (STREET.test(t[1 + more]) || !HOUSE.test(t.at(-1)!))) {
      const street = t.slice(1 + more);
      // (another number in it that is no date or year: which one is the house's?)
      if (!STREET.test(street[0]) && street.some((w) => digit(w) && !year(w) && !ordinal(w))) return null;
      return { street: street.join(" "), number: first[1], suffix: [tail(first[2], first[3]), more ? t[1] : ""].filter(Boolean).join(" ") };
    }
  }
  for (let i = 1; i < t.length; i++) {
    const m = t[i].match(HOUSE);
    // (a year or a range in the street's name: "Plein 1944 5", "Plein 40-45 12")
    if (!m || (year(t[i]) && digit(t[i + 1]))) continue;
    const rest = t.slice(i + 1);
    // ("Rue du 4 Septembre 10": the number comes later)
    if (rest.length > 4 || rest.some((w, n) => n > 0 && digit(w) && !UNIT.test(rest[n - 1]) && !/^[a-z]$/i.test(rest[n - 1]))) continue;
    // Not surely the house's: "Flat 2, 10 Downing Street", "Appartement 4 12 rue Foch"
    if (rest.some((w) => STREET.test(w)) || t.slice(0, i).some((w, n) => digit(w) && !year(w) && !ordinal(w) && !MONTH.test(t[n + 1] || ""))) return null;
    const suffix = [tail(m[2], m[3]), ...rest].filter(Boolean).join(" ").replace(/[^\p{L}\p{N} /-]/gu, "");
    return suffix.length > 15 ? null : { street: t.slice(0, i).join(" "), number: m[1], suffix };
  }
  return null;
}

/** What the registry would refuse in a holder's details, asked before
 *  anything is paid; null: nothing. */
export function holderProblem(c: RegistrantContact, domain: string): string | null {
  const r = endingOf(domain);
  if (!r) return null;
  if (r.holderIn && !r.holderIn.includes(c.countryCode.toUpperCase())) return `A ${r.ending} domain needs a holder with an address in ${r.holderIn.includes("CH") ? "the EU, Iceland, Liechtenstein, Norway or Switzerland" : "the EU, Iceland, Liechtenstein or Norway"}.`;
  if (r.companyOnly && !c.organization) return `A ${r.ending} domain is sold here to companies only: fill in the organization.`;
  if (r.fullName && /^\p{L}\.?([.-]+\p{L}\.?)*$/u.test(c.name.trim().split(/\s+/)[0])) return `Write the holder's first name in full: the ${r.ending} registry doesn't take initials.`;
  if (/\b(postbus|antwoordnummer|p\.? ?o\.? ?box|postfach)\b/i.test(c.street)) return `The ${r.ending} registry wants a street address, not a PO box.`;
  if (!streetParts(c.street)) return `Write the street with its house number, like "Kerkstraat 12 A": Openprovider needs it.`;
  return null;
}

/** The holder (and contact) of a new domain: a customer record there. */
async function holder(env: Env, c: RegistrantContact): Promise<CfAnswer<{ handle?: string }>> {
  const at = streetParts(c.street) || { street: c.street, number: "", suffix: "" };
  const names = c.name.trim().split(/\s+/);
  const last = names.length > 1 ? names.slice(1).join(" ") : names[0];
  // +31.612345678: the country's code, and the rest in two parts
  const [country, rest = ""] = eppPhone(c.phone).split(".");
  return call(env, "POST", "/customers", {
    ...(c.organization ? { company_name: c.organization } : {}),
    name: { first_name: names[0], last_name: last, initials: names.map((n) => n[0].toUpperCase() + ".").join(""), full_name: c.name.trim() },
    address: { street: at.street, number: at.number, ...(at.suffix ? { suffix: at.suffix } : {}), zipcode: c.postalCode, city: c.city, country: c.countryCode.toUpperCase(), ...(c.state ? { state: c.state } : {}) },
    phone: { country_code: country, area_code: rest.slice(0, 2), subscriber_number: rest.slice(2) },
    email: c.email
  });
}

/** Register a free domain for a year, the founder (or their client) as its
 *  holder, on these nameservers. Paid from our balance. Too little balance is
 *  ours to solve, not the founder's: answered as "try again later" (503). */
export async function opRegister(env: Env, o: { domain: string; contact: RegistrantContact; nameServers: string[] }): Promise<CfAnswer<Workflow>> {
  const h = await holder(env, o.contact);
  if (!h.ok || !h.result?.handle) return { ...h, ok: false, status: h.ok ? 502 : h.status, result: null };
  const handle = h.result.handle;
  const r = await call<{ status?: string; activation_date?: string; renewal_date?: string }>(env, "POST", "/domains", {
    domain: split(o.domain),
    period: 1,
    autorenew: "on",
    owner_handle: handle,
    admin_handle: handle,
    tech_handle: handle,
    name_servers: o.nameServers.map((name, i) => ({ name, seq_nr: i + 1 }))
  });
  if (!r.ok) return { ...r, status: r.error?.code !== undefined && (OP_NO_BALANCE.has(r.error.code) || NS_NOT_READY.has(r.error.code)) ? 503 : r.status, result: null };
  const d = r.result || {};
  if (d.status === "PEN") return { ok: true, status: 202, result: { state: "action_required", error: { message: WAITS } } };
  if (d.status !== "ACT") return { ok: true, status: 202, result: { state: "in_progress" } };
  return { ok: true, status: 201, result: { state: "succeeded", context: { domain_name: o.domain, registration: { domain_name: o.domain, status: "active", created_at: opDate(d.activation_date), expires_at: opDate(d.renewal_date) || null, auto_renew: true } } } };
}

/** The registry's look at the nameservers failed: tried again (the zone is new) */
const NS_NOT_READY = new Set([244, 245]);
/** Not a refusal: the zone was made just now, the next try registers */
export const ZONE_NEW = -2;

/** PEN: the registry or Openprovider waits for something */
const WAITS = "Openprovider waits for information: its control panel says what.";

/** A registration asked for, as registrar.ts registrationStatus answers it
 *  (404: not there, or it failed). */
export async function opRegistrationStatus(env: Env, domain: string): Promise<CfAnswer<Workflow>> {
  const r = await opRegistration(env, domain);
  if (!r.ok || !r.result) return { ...r, result: null };
  if ((r.result as { waits?: true }).waits) return { ok: true, status: 200, result: { state: "action_required", error: { message: WAITS } } };
  return { ok: true, status: 200, result: r.result.status === "active" ? { state: "succeeded", context: { domain_name: domain, registration: r.result } } : { state: "in_progress" } };
}

/** Renew for a year, now (paid from our balance; can't be undone). */
export async function opRenew(env: Env, domain: string): Promise<CfAnswer<{ status?: string }>> {
  const f = await find(env, domain);
  if (!f.ok || !f.result) return { ...f, result: null };
  const r = await call<{ status?: string }>(env, "POST", `/domains/${f.result.id}/renew`, { id: f.result.id, domain: split(domain), period: 1 });
  return r.error?.code !== undefined && RENEWED.has(r.error.code) ? { ok: true, status: 200, result: { status: "ACT" } } : r;
}

/** Move a domain in from another registrar. The holder's details and the
 *  nameservers stay as the registry has them (.nl gives both), so the
 *  website and the email don't notice, and no details are typed over. */
export async function opTransferIn(env: Env, domain: string, authCode: string): Promise<CfAnswer<{ status?: string }>> {
  return call(env, "POST", "/domains/transfer", {
    domain: split(domain),
    auth_code: authCode,
    autorenew: "on",
    import_contacts_from_registry: true,
    import_nameservers_from_registry: true
  });
}

/** Our prepaid balance, and its currency when the account says it. */
export async function opBalance(env: Env): Promise<number | null> {
  const r = await call<{ balance?: number }>(env, "GET", "/resellers");
  return r.ok && typeof r.result?.balance === "number" ? r.result.balance : null;
}
