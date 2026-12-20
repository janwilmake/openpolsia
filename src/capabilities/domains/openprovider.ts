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

/** What a company is registered under: its number in the trade register, or
 *  its VAT number. A person's is refused where it can be told apart
 *  (holderNumbers). */
export type HolderNumber = "registration" | "vat";

const EEA = "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE IS LI NO".split(" ");

export interface Ending {
  registry: string;
  /** Not sold (now), and why, for us: nobody can buy a new one, one paid for
   *  anyway is refunded. What exists stays: renewals, status, moving out */
  off?: string;
  /** What the holder accepts: the registry's own terms */
  termsUrl: string;
  /** Countries the holder may live in (country codes); unset: any */
  holderIn?: string[];
  /** The holder's first name in full, not a letter */
  fullName?: boolean;
  /** Sold to companies only */
  companyOnly?: boolean;
  /** The numbers of the company its registry asks (only with companyOnly) */
  numbers?: HolderNumber[];
  /** Countries whose holders need more than we can pass on */
  notIn?: Record<string, string>;
  /** Who else its registry takes as a holder, and we don't (with holderIn) */
  others?: string;
  /** Its registry wants a person, not a company, as the administrative contact */
  adminPerson?: boolean;
  /** The holder's yes to its terms, as Openprovider wants it with the order */
  accept?: Record<string, string>;
  /** What happens between the payment and the registration, when that takes
   *  longer than minutes: for the page, and emailed once it is asked for */
  before?: string;
  /** The days it may take then, before the owner is told it is stuck (default 1) */
  days?: number;
  /** Its registry looks at the zone before it registers the name: a zone
   *  made just now gets until the next try to be served */
  zoneFirst?: boolean;
  /** How long until the website is on it, when that is more than minutes
   *  (measured 20 December 2026: .nl 53 minutes, .eu 13) */
  live?: string;
  /** What can come after the purchase, for the page and the email */
  after?: string;
  /** Free to move in, and the paid period stays (domain-openprovider.ts) */
  moveIn?: boolean;
  /** What else the holder agrees to, after "that": on the page, with the registry's terms */
  agree?: string;
  /** Moving out: how its code is made, where that differs from "request it in
   *  the control panel" (each ending's page at openprovider.help, read 20 December 2026) */
  code?: {
    /** For the owner: the step in Openprovider's control panel, or elsewhere */
    step?: string;
    /** For the founder: what to know about the code, e.g. how long it works */
    note?: string;
    /** Only the holder gets the code, from the registry itself: how, for the founder */
    holder?: string;
  };
}
/** What every holder of a domain there accepts, next to the registry's terms:
 *  each ending's page at openprovider.help/books/domains asks for an
 *  agreement between the provider and the holder, and links this text (last
 *  changed 7 January 2021, read 20 December 2026) */
export const OP_AGREEMENT = { name: "General registration agreement", url: "https://doc.openprovider.eu/Registration_Agreement", changed: "2021-01-07" };
/** No code to read there: making a new one shows it */
const RESET = "reset the authorization code (there is none to read: the reset makes it).";
const OFF_CONTRACT = "the reseller contract for it isn't signed, because of its terms (20 December 2026)";
/** The endings registered at Openprovider, each with its registry's rules
 *  (openprovider.help/books/domains, read 20 December 2026). Not here:
 *  .es (the admin contact must be a person with a national id number, which
 *  we don't ask), .pt (one contact per VAT number, papers checked by hand),
 *  .dk (nameservers registered with the registry first), .gr (two years at
 *  once), .lu; .ie, .no, .hr, .hu, .bg, .cy, .mt, .is (a local tie, papers,
 *  or other nameservers). */
export const ENDINGS: Record<string, Ending> = {
  nl: { registry: "SIDN", termsUrl: "https://www.sidn.nl/en/nl-domain-name/general-terms-and-conditions-for-nl-registrants", moveIn: true, live: "up to about an hour", agree: "Openprovider, the registrar, signs SIDN's agreement with the holder of the domain on the holder's behalf, with its own digital signature" },
  eu: { registry: "EURid", termsUrl: "https://eurid.eu/en/document-repository/", holderIn: EEA, others: "An EU citizen who lives elsewhere may have one too, but not through us yet.", code: { note: "The code works for 40 days." }, after: "EURid may email the holder to check who they are: answer in time, or the domain is suspended and can be deleted, without a refund." },
  be: { off: OFF_CONTRACT, registry: "DNS Belgium", termsUrl: "https://www.dnsbelgium.be/en/terms-and-conditions-be-domain-names", after: "DNS Belgium may ask the holder to prove who they are: the domain only works after that, and without an answer within 14 days it is deleted, without a refund." },
  de: {
    registry: "DENIC",
    termsUrl: "https://www.denic.de/en/domain-terms-and-conditions/",
    zoneFirst: true,
    code: { note: "The code works for 14 days: start the move at the new registrar within that time." },
    after: "DENIC may want proof of who the holder is and where they live: we email you then, answer within 30 days, or the domain goes offline. A holder outside Germany names someone in Germany who receives legal papers, when DENIC asks for it."
  },
  // (a private person: also date and place of birth, which we don't ask)
  fr: {
    registry: "Afnic",
    termsUrl: "https://www.afnic.fr/en/observatory-and-resources/documents-to-consult-or-download/",
    holderIn: [...EEA, "CH", "GP", "MQ", "GF", "RE", "YT", "PM", "BL", "MF", "NC", "PF", "WF", "TF"],
    // (Openprovider's list of countries has the other French territories, not this one)
    notIn: { MF: "our registrar's list of countries doesn't have Saint-Martin" },
    fullName: true,
    companyOnly: true,
    after: "Afnic may ask the holder to prove who they are: without an answer the domain is blocked."
  },
  at: { registry: "nic.at", termsUrl: "https://www.nic.at/en/terms", fullName: true, zoneFirst: true, code: { note: "The code works for 21 days." }, after: "nic.at may want proof of who the holder is: they email the holder, or we email you. Answer within 21 days, or the domain is lost, without a refund." },
  ch: { registry: "SWITCH", termsUrl: "https://www.nic.ch/terms/agb/", zoneFirst: true, code: { step: RESET }, after: "SWITCH or a Swiss authority may ask the holder to prove their details, or for an address in Switzerland for letters: without an answer the domain is revoked, without a refund." },
  li: { registry: "SWITCH", termsUrl: "https://www.nic.ch/terms/agb/", zoneFirst: true, code: { step: RESET }, after: "SWITCH or a Swiss authority may ask the holder to prove their details, or for an address in Switzerland for letters: without an answer the domain is revoked, without a refund." },
  pl: { off: OFF_CONTRACT, registry: "NASK", termsUrl: "https://www.dns.pl/en/pl_domain_name_regulations", zoneFirst: true, after: "NASK emails the holder a standard message about an agreement within 30 days: nothing to do." },
  cz: { registry: "CZ.NIC", termsUrl: "https://www.nic.cz/en/domains/for-holders/rules-and-policies/", fullName: true, code: { step: "request the authorization code. CZ.NIC emails it to the holder itself: tell them so.", note: "The code can also come from CZ.NIC, the .cz registry, in an email of its own to the holder. The holder can ask it there too: nic.cz/whois/send-password. It works for a short time only." }, after: "CZ.NIC may email the holder to check their details: without an answer the domain is cancelled." },
  si: { registry: "Register.si", termsUrl: "https://www.register.si/en/general-terms/", zoneFirst: true },
  // With the company's number, so companies only: a person would have to give
  // an id, passport or tax number.
  // (.it: an MX record isn't needed, Technical Guidelines 4.0 §3.1.2)
  it: {
    registry: "Registro .it",
    termsUrl: "https://www.nic.it/en/manage-your-it/forms-and-docs",
    holderIn: [...EEA, "CH", "GB", "SM", "VA"],
    companyOnly: true,
    numbers: ["vat"],
    zoneFirst: true,
    before: "The holder gets an email to confirm the request: they click it within 14 days, or the domain isn't registered and your payment is refunded.",
    days: 15,
    after: "Registro .it checks holders' details later on: without proof when it asks for it, the domain stops working after 30 days."
  },
  se: {
    registry: "Internetstiftelsen",
    termsUrl: "https://internetstiftelsen.se/en/domains/how-to-register-a-domain-name/terms-and-conditions-for-se-and-nu-domains/",
    companyOnly: true,
    numbers: ["registration"],
    accept: { iisse_acceptance: "1" },
    code: { step: RESET, note: "The code works for 14 days: start the move at the new registrar within that time." },
    before: "The holder gets an email to accept the registry's terms: they do that within 48 hours, or the domain isn't registered and your payment is refunded.",
    days: 3,
    after: "The holder also gets an email to confirm their address: they click it within 14 days, or the domain is suspended."
  },
  ro: { registry: "RoTLD", termsUrl: "https://www.rotld.ro/registration-agreement/", companyOnly: true, numbers: ["registration", "vat"], zoneFirst: true, code: { holder: "The .ro registry gives the code to the holder only: sign in at rotld.ro (.ro Domains, On-line Administration) and ask for the authorization code there. It works for 14 days." } },
  sk: { registry: "SK-NIC", termsUrl: "https://sk-nic.sk/en/documents/rules/", holderIn: EEA, companyOnly: true, numbers: ["registration"], zoneFirst: true, before: "Registering a .sk takes 1 to 4 working days.", days: 7 },
  fi: { registry: "Traficom", termsUrl: "https://www.traficom.fi/en/fi-domain-names", companyOnly: true, numbers: ["registration"], zoneFirst: true, code: { step: "reset the authorization code (the one it shows may have ended). It works for a short time: send it at once.", note: "The code works for a short time: start the move at the new registrar the day you get it." } },
  lt: { registry: "DOMREG", termsUrl: "https://www.domreg.lt/informacija/dokumentai/procedural-regulation.pdf", fullName: true, companyOnly: true, numbers: ["registration"], zoneFirst: true, code: { note: "The code works for 7 days: start the move at the new registrar within that time." }, after: "DOMREG checks holders' details: wrong ones can cost the domain." },
  // (no number of a holder outside Latvia)
  lv: {
    registry: "NIC.LV",
    termsUrl: "https://www.nic.lv/en/policy",
    companyOnly: true,
    notIn: { LV: "a holder in Latvia needs id numbers there that we don't ask" },
    adminPerson: true,
    after: "NIC.LV suspends a domain whose holder's details turn out wrong, until they are proven."
  },
  ee: { registry: "the Estonian Internet Foundation", termsUrl: "https://www.internet.ee/domains/ee-domain-regulation", companyOnly: true, numbers: ["vat"], zoneFirst: true, code: { step: "its control panel has no code for .ee: ask support@openprovider.com for it (1 to 2 working days)." }, before: "Registering a .ee can take up to 48 hours.", days: 3 }
};
export const OP_ENDINGS = new Set(Object.keys(ENDINGS));
/** The rules of a domain's ending; null: not one of Openprovider's. */
export const endingOf = (domain: string): (Ending & { ending: string }) | null => {
  const e = domain.toLowerCase().split(".").at(-1)!;
  return atOpenprovider(domain) ? { ...ENDINGS[e], ending: "." + e } : null;
};

/** Its ending isn't sold now (Ending.off): what the founder reads, or null.
 *  `who`: the name to say it under; unset, we. */
export const offSale = (domain: string, who?: string): string | null => {
  const e = endingOf(domain);
  return e?.off ? `${who ? `${who} doesn't` : "we don't"} sell ${e.ending} domains yet` : null;
};

/** A domain of one of those endings (the registrable name itself). */
export const atOpenprovider = (domain: string): boolean => {
  const l = String(domain || "").toLowerCase().split(".");
  return l.length === 2 && !!l[0] && OP_ENDINGS.has(l[1]);
};

export function openproviderConfigured(env: Pick<Env, "OPENPROVIDER_USERNAME" | "OPENPROVIDER_PASSWORD">): boolean {
  return !!env.OPENPROVIDER_USERNAME && !!env.OPENPROVIDER_PASSWORD;
}

/** The endings open to every founder: OPENPROVIDER_OPEN, a list ("nl,eu,si";
 *  capitals, dots and spaces don't matter). Only ones we sell count, so "1",
 *  "true", "all", "*" or a typing mistake opens nothing. */
export function openEndings(env: Pick<Env, "OPENPROVIDER_OPEN">): Set<string> {
  const list = String(env.OPENPROVIDER_OPEN ?? "").toLowerCase().split(/[\s,;]+/).map((e) => e.replace(/^\./, ""));
  return new Set(list.filter((e) => OP_ENDINGS.has(e) && !ENDINGS[e].off));
}

/** May this person buy or move in a domain of that one's ending there: an
 *  open ending everyone, the others only our own people (ADMIN_EMAILS). An
 *  ending opens once a real order of it went well. */
export function openproviderOpen(env: Env, userEmail: string | null | undefined, domain: string): boolean {
  if (!openproviderConfigured(env) || !env.CF_REGISTRAR_TOKEN || !env.CF_REGISTRAR_ACCOUNT_ID || !atOpenprovider(domain)) return false;
  return openEndings(env).has(domain.toLowerCase().split(".")[1]) || (!!userEmail && adminEmails(env).includes(userEmail.toLowerCase()));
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
/** Can't be renewed yet (324; 19307: only in the last 28 days, such as .de) */
export const OP_TOO_EARLY = new Set([324, 19307]);
/** Renewed already (325; 342: seconds ago) */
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

/** A clear no to an order, that a later try can turn into a yes: nothing started there */
export const opNotStarted = (code: number | undefined): boolean => code !== undefined && (code === ZONE_FAILED || OP_NO_BALANCE.has(code) || NS_NOT_READY.has(code));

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

/** VAT numbers, without the country's letters in front, and one as it is
 *  written (forms: Registro .it's Technical Guidelines 4.0, Appendix N).
 *  Where a person's number has a form of its own, only a company's: BG and CZ
 *  (a person's has 9 or 10 digits), CY (0 or 9 first), ES (K L M X Y Z, or
 *  digits first), LV, PT (1, 2, 3, 45; 7
 *  and 8 too: estates and sole traders), SE, SK (1 first). Elsewhere a sole
 *  trader's looks like a company's. A country not here has no VAT number, or
 *  one whose form we don't know, or one every person's tax number looks like
 *  (VAT_LIKE_PERSON): refused. */
const VAT: Record<string, [RegExp, string]> = {
  AT: [/^U\d{8}$/, "ATU12345678"], BE: [/^[01]\d{9}$/, "BE0123456789"], BG: [/^\d{9}$/, "BG123456789"], CH: [/^E\d{9}(MWST|TVA|IVA)?$/, "CHE123456789MWST"], CY: [/^[1-8]\d{7}[A-Z]$/, "CY10123456X"],
  CZ: [/^\d{8}$/, "CZ12345678"], DE: [/^\d{9}$/, "DE123456789"], DK: [/^\d{8}$/, "DK12345678"], EE: [/^\d{9}$/, "EE123456789"], ES: [/^[A-HJNP-SUVW]\d{7}[A-Z0-9]$/, "ESB12345678"], FI: [/^\d{8}$/, "FI12345678"],
  FR: [/^[A-Z0-9]{2}\d{9}$/, "FR12123456789"], GB: [/^(\d{9}|\d{12}|GD\d{3}|HA\d{3})$/, "GB123456789"], HU: [/^\d{8}$/, "HU12345678"],
  IS: [/^\d{5,6}$/, "IS12345"], IT: [/^\d{11}$/, "IT12345678901"], LI: [/^E\d{9}(MWST|TVA|IVA)?$/, "CHE123456789MWST"], LT: [/^(\d{9}|\d{12})$/, "LT123456789"],
  LU: [/^\d{8}$/, "LU12345678"], LV: [/^[4-9]\d{10}$/, "LV40123456789"], MT: [/^\d{8}$/, "MT12345678"], NL: [/^\d{9}B\d{2}$/, "NL123456789B01"], NO: [/^[89]\d{8}MVA$/, "NO912345678MVA"], PL: [/^\d{10}$/, "PL1234567890"],
  PT: [/^(5\d|6\d|9[0189])\d{7}$/, "PT501234567"], RO: [/^\d{2,10}$/, "RO12345678"], SE: [/^\d\d[2-9]\d{9}$/, "SE556677889901"], SK: [/^[2-9]\d{9}$/, "SK2012345678"], SM: [/^\d{5}$/, "SM12345"]
};
/** The letters in front, where they aren't the country's own code */
const VAT_PREFIX: Record<string, string> = { LI: "CH" };
/** A person's own number there has the form of a company's VAT number: the
 *  Croatian OIB, the Slovenian tax number, the Greek AFM, the Irish PPS. Not
 *  taken until we can look a number up (VIES) */
const VAT_LIKE_PERSON = new Set(["HR", "SI", "GR", "IE"]);
/** The chambers' codes in front of an Italian REA number (also the ones that
 *  merged: Forlì, Pesaro, Sardinia's of 2005) */
const REA = "AG AL AN AO AP AQ AR AT AV BA BG BI BL BN BO BR BS BT BZ CA CB CE CH CI CL CN CO CR CS CT CZ EN FC FE FG FI FM FO FR GE GO GR IM IS KR LC LE LI LO LT LU MB MC ME MI MN MO MS MT NA NO NU OG OR OT PA PC PD PE PG PI PN PO PR PS PT PU PV PZ RA RC RE RG RI RM RN RO SA SI SO SP SR SS SU SV TA TE TN TO TP TR TS TV UD VA VB VC VE VI VR VS VT VV".split(" ").join("|");

/** A company's number in its country's trade register: its form (capitals,
 *  without spaces, dots, hyphens and, unless `raw`, slashes), how it is
 *  written there, and one as an example. Only forms a person's number there
 *  doesn't have (a tax, id or social security number). A country not here:
 *  refused, we can't tell the two apart. */
interface Register {
  form: RegExp;
  like: string;
  as?: (m: RegExpMatchArray) => string;
  raw?: true;
}
const UID: Register = { form: /^CHE(\d{3})(\d{3})(\d{3})(MWST|TVA|IVA)?$/, like: "CHE-123.456.789", as: (m) => `CHE-${m[1]}.${m[2]}.${m[3]}` };
const REGISTER: Record<string, Register> = {
  AT: { form: /^(?:FN)?(\d{1,6})([A-Z])$/, like: "FN 123456a", as: (m) => `FN ${m[1]}${m[2].toLowerCase()}` },
  BE: { form: /^(?:BE|KBO|BCE)?([01]\d{9})$/, like: "0123.456.789", as: (m) => m[1] },
  // (EIK; a person's has 10 digits)
  BG: { form: /^\d{9}$/, like: "123456789" },
  CH: UID,
  CY: { form: /^(?:HE|ΗΕ)(\d{1,6})$/, like: "HE 123456", as: (m) => `HE ${m[1]}` },
  // (IČO, also as the VAT number: CZ and the same 8 digits)
  CZ: { form: /^(?:I[ČC]O?|CZ)?(\d{8})$/, like: "12345678", as: (m) => m[1] },
  DE: { form: /^(?:AMTSGERICHT\D*?)?(HRA|HRB|GNR|GSR|PR|VR)(\d{1,6})([A-Z]{0,3})(?:,?(?:AMTSGERICHT|REGISTERGERICHT)\D*|\(\D*\))?$/, like: "HRB 12345", as: (m) => [m[1].replace(/^G(N|S)R$/, (x) => (x === "GNR" ? "GnR" : "GsR")), m[2], m[3]].filter(Boolean).join(" ") },
  DK: { form: /^(?:CVR(?:NR)?|DK)?(\d{8})$/, like: "12345678", as: (m) => m[1] },
  EE: { form: /^(?:EE)?(\d{8})$/, like: "12345678", as: (m) => m[1] },
  // (a company's NIF begins with a letter, a person's with digits or K L M X Y Z)
  ES: { form: /^[A-HJNP-SUVW]\d{7}[A-Z0-9]$/, like: "B12345678" },
  FI: { form: /^(?:FI)?(\d{7})(\d)$/, like: "1234567-8", as: (m) => `${m[1]}-${m[2]}` },
  // (SIREN, also from a SIRET: the company's number and 5 digits of the branch)
  FR: { form: /^(?:SIREN|SIRET(?=\d{14}$))?(\d{9})(\d{5})?$/, like: "123456789", as: (m) => m[1] },
  // (letters of Companies House only: a national insurance number has two, 6 digits and one more)
  GB: { form: /^(\d{8}|(AC|CE|CS|FC|GE|GS|IC|IP|LP|NC|NF|NI|NL|NP|OC|OE|PC|RC|RS|SA|SC|SE|SF|SG|SI|SL|SO|SP|SR|SZ|ZC)\d{6}|R0\d{6})$/, like: "01234567" },
  GR: { form: /^\d{12}$/, like: "123456789000" },
  // (MBS; a person's OIB has 11 digits)
  HR: { form: /^\d{9}$/, like: "080123456" },
  // (the court's number first, 01 to 20; a person's tax number begins with 8)
  HU: { form: /^(0[1-9]|1\d|20)(\d{2})(\d{6})$/, like: "01-09-123456", as: (m) => `${m[1]}-${m[2]}-${m[3]}` },
  IE: { form: /^\d{5,6}$/, like: "123456" },
  // (a birthday's first digit, plus 4)
  IS: { form: /^([4-7]\d{5})(\d{4})$/, like: "560882-0419", as: (m) => `${m[1]}-${m[2]}` },
  // (two letters and 7 digits is an id card or a passport too: the letters are a
  // province's, and 7 digits only where the REA has got that far)
  IT: { form: new RegExp(`^(?:(\\d{11})|(${REA})(\\d{5,6})|(MI|NA|RM|TO)(\\d{7}))$`), like: "12345678901 or MI-1234567", as: (m) => m[1] || `${m[2] || m[4]}-${m[3] || m[5]}` },
  LI: { form: /^(?:CHE(\d{3})(\d{3})(\d{3})|FL(\d{4})(\d{3})(\d{3})(\d))$/, like: "FL-0002.123.456-7", as: (m) => (m[1] ? `CHE-${m[1]}.${m[2]}.${m[3]}` : `FL-${m[4]}.${m[5]}.${m[6]}-${m[7]}`) },
  LT: { form: /^(\d{7}|\d{9})$/, like: "123456789" },
  // (A: a trader, who is a person)
  LU: { form: /^[B-K]\d{3,6}$/, like: "B123456" },
  LV: { form: /^[4-9]\d{10}$/, like: "40123456789" },
  MT: { form: /^C(\d{3,6})$/, like: "C 12345", as: (m) => `C ${m[1]}` },
  NL: { form: /^(?:KVK(?:NR|NUMMER)?)?(\d{8})$/, like: "12345678 (the KVK number)", as: (m) => m[1] },
  NO: { form: /^(?:NO|ORGNR)?([89]\d{8})(?:MVA)?$/, like: "912345678", as: (m) => m[1] },
  // (KRS or REGON; not the NIP, which a person has too)
  PL: { form: /^(?:(?:KRS)?(0\d{9})|(?:REGON)?(\d{9}|\d{14}))$/, like: "0000123456 (KRS)", as: (m) => m[1] || m[2] },
  PT: { form: /^(5\d|6\d|9[0189])\d{7}$/, like: "501234567" },
  // (F: a person's business; without the letter it could be a CNP)
  RO: { form: /^([JC]\d{1,2}\/\d{1,6}\/\d{4}|[JC]\d{13})$/, like: "J40/1234/2020", raw: true },
  // (with the hyphen, or the registry refuses it; a person's has a month in the middle, under 20)
  SE: { form: /^(\d\d[2-9]\d{3})(\d{4})$/, like: "556677-8899", as: (m) => `${m[1]}-${m[2]}` },
  SI: { form: /^\d{7}(\d{3})?$/, like: "1234567" },
  SK: { form: /^(?:I[ČC]O?)?(\d{8})$/, like: "12345678", as: (m) => m[1] }
};

/** The numbers an ending asks, from what was typed: written as the registry
 *  wants them, only those it asks (the others aren't kept). One that isn't a
 *  company's number in the holder's country is left out, as if not given. */
export function holderNumbers(domain: string, country: string, typed: { registration?: unknown; vat?: unknown }): Pick<RegistrantContact, "registrationNumber" | "vatNumber"> {
  const asks = endingOf(domain)?.numbers || [];
  const c = country.toUpperCase();
  const out: Pick<RegistrantContact, "registrationNumber" | "vatNumber"> = {};
  const text = (v: unknown) => String(v ?? "").normalize("NFC").toUpperCase().replace(/[\s.:]/g, "").replace(/[–—]/g, "-").slice(0, 60);
  if (asks.includes("vat")) {
    const typedVat = text(typed.vat);
    // (Hungary's as it is written at home: the kind of VAT payer and the county
    // after it. Only with its hyphens: a person's number has 11 digits too)
    let v = (c === "HU" && typedVat.replace(/^((?:HU)?\d{8})-[1-5]-\d\d$/, "$1")) || typedVat;
    v = v.replace(/[-/]/g, "");
    // (Northern Ireland has letters of its own)
    const at = c === "GB" && v.startsWith("XI") ? "XI" : VAT_PREFIX[c] || c;
    // (the country's own letters too: LI for Liechtenstein)
    const front = [at, c].find((x) => v.startsWith(x));
    if (front) v = v.slice(front.length);
    if (c === "NO" && /^\d{9}$/.test(v)) v += "MVA";
    if (VAT[c]?.[0].test(v)) out.vatNumber = at + v;
  }
  if (asks.includes("registration")) {
    const of = REGISTER[c];
    const v = text(typed.registration);
    const m = of && (of.raw ? v : v.replace(/[-/]/g, "")).match(of.form);
    if (m) out.registrationNumber = of.as ? of.as(m) : m[0];
  }
  return out;
}

/** A text of Openprovider's without the holder's numbers: it goes to our
 *  table, the owner's email and the log. */
function withoutNumbers(s: string, c: RegistrantContact): string {
  for (const n of [c.registrationNumber, c.vatNumber, c.vatNumber?.slice(2)]) {
    const plain = (n || "").replace(/[^A-Z0-9]/gi, "");
    if (plain.length >= 4) s = s.replace(new RegExp([...plain].join("[\\s./-]*"), "gi"), "(number)");
  }
  return s;
}

/** "the company's VAT number", for texts; null: the ending asks none. */
export function numbersAsked(domain: string): string | null {
  const n = endingOf(domain)?.numbers;
  return n?.length ? `the company's ${n.map((k) => (k === "vat" ? "VAT number" : "registration number")).join(" and ")}` : null;
}

/** Where a holder may live, in words. */
const placeText = (list: string[]): string => {
  const more = [["CH", "Switzerland"], ["GB", "the UK"], ["SM", "San Marino"], ["VA", "Vatican City"], ["GP", "the French overseas territories"]].filter(([c]) => list.includes(c)).map(([, name]) => name);
  const all = ["the EU", "Iceland", "Liechtenstein", "Norway", ...more];
  return `${all.slice(0, -1).join(", ")} or ${all.at(-1)}`;
};

/** What the registry would refuse in a holder's details, asked before
 *  anything is paid; null: nothing. */
export function holderProblem(c: RegistrantContact, domain: string): string | null {
  const r = endingOf(domain);
  if (!r) return null;
  const country = c.countryCode.toUpperCase();
  if (r.ending === ".se" && /^(\d{6}|\d{8})-\d{4}\./.test(domain)) return "The .se registry doesn't take names that look like a Swedish personal number.";
  if (r.holderIn && !r.holderIn.includes(country)) return `A ${r.ending} domain needs a holder with an address in ${placeText(r.holderIn)}.${r.others ? ` ${r.others}` : ""}`;
  if (r.notIn?.[country]) return `A ${r.ending} domain can't be bought here for this holder: ${r.notIn[country]}.`;
  if (r.companyOnly && !c.organization) return `A ${r.ending} domain is sold here to companies only: fill in the organization.`;
  if (r.numbers?.includes("vat") && VAT_LIKE_PERSON.has(country)) return `A ${r.ending} domain can't be bought here yet for a company in ${country}: its registry asks for the company's VAT number, and there a person's own tax number looks the same, which we don't take.`;
  // Left out by holderNumbers: not typed, not a company's, or from a country whose form we don't know
  const ask = (what: string, like: string | undefined) =>
    like
      ? `Fill in the company's ${what} as it is written in ${country}, like ${like}: the ${r.ending} registry asks for it. Not a person's id or tax number.`
      : `A ${r.ending} domain can't be bought here yet for a company in ${country}: its registry asks for the company's ${what}, and we can't check one from there.`;
  if (r.numbers?.includes("registration") && !c.registrationNumber) return ask("registration number", REGISTER[country]?.like);
  if (r.numbers?.includes("vat") && !c.vatNumber) return ask("VAT number", VAT[country]?.[1]);
  if (r.ending === ".it" && country === "IT" && !/^[a-z]{2}$/i.test((c.state || "").trim())) return "Write the province as its two letters, like MI: the .it registry needs it.";
  if (r.fullName && /^\p{L}\.?([.-]+\p{L}\.?)*$/u.test(c.name.trim().split(/\s+/)[0])) return `Write the holder's first name in full: the ${r.ending} registry doesn't take initials.`;
  if (/\b(postbus|antwoordnummer|p\.? ?o\.? ?box|postfach)\b/i.test(c.street)) return `The ${r.ending} registry wants a street address, not a PO box.`;
  if (!streetParts(c.street)) {
    const how = `Write the street with its house number, like "Kerkstraat 12 A": the registrar needs one.`;
    return /\d/.test(c.street) ? how : `${how} An address without a number can't be used: take another address of the holder that has one.`;
  }
  return null;
}

/** The holder (and contact) of a new domain: a customer record there.
 *  person: only the contact person, without the company (adminPerson). */
async function holder(env: Env, c: RegistrantContact, domain: string, person = false): Promise<CfAnswer<{ handle?: string }>> {
  const at = streetParts(c.street) || { street: c.street, number: "", suffix: "" };
  const names = c.name.trim().split(/\s+/);
  const last = names.length > 1 ? names.slice(1).join(" ") : names[0];
  // +31.612345678: the country's code, and the rest in two parts
  const [country, rest = ""] = eppPhone(c.phone).split(".");
  const ending = split(domain).extension;
  const italian = ending === "it" && c.countryCode.toUpperCase() === "IT";
  // (an Italian company's number goes without the letters in front, as the registry has it)
  const vat = italian ? c.vatNumber?.replace(/^IT/, "") : c.vatNumber;
  // Beside the general field, what these endings read from the contact (GET
  // /domains/additional-data/customers per ending, read 20 December 2026; the
  // other ones have none). Always as a company, never a person's field
  const own =
    ending === "fi"
      ? { org_type: "1" }
      : ending === "se" && c.registrationNumber
        ? { company_registration_number: c.registrationNumber }
        : ending === "sk" && c.registrationNumber
          ? { user_type: "CORP", customer_uin: c.registrationNumber }
          : null;
  return call(env, "POST", "/customers", {
    ...(c.organization && !person ? { company_name: c.organization } : {}),
    ...(vat && !person ? { vat } : {}),
    ...(c.registrationNumber && !person ? { additional_data: { company_registration_number: c.registrationNumber } } : {}),
    ...(own && !person ? { extension_additional_data: [{ name: ending, data: own }] } : {}),
    name: { first_name: names[0], last_name: last, initials: names.map((n) => n[0].toUpperCase() + ".").join(""), full_name: c.name.trim() },
    address: { street: at.street, number: at.number, ...(at.suffix ? { suffix: at.suffix } : {}), zipcode: c.postalCode, city: c.city, country: c.countryCode.toUpperCase(), ...(c.state ? { state: italian ? c.state.trim().toUpperCase() : c.state } : {}) },
    phone: { country_code: country, area_code: rest.slice(0, 2), subscriber_number: rest.slice(2) },
    email: c.email
  });
}

/** Our contract for that ending isn't signed (309): only we can solve it. */
export const OP_NO_CONTRACT = 309;
/** What the owner does then, for the alerts. */
export const SIGN_CONTRACT = "Sign it in the Openprovider control panel: Account, Contracts.";

/** Register a free domain for a year, the founder (or their client) as its
 *  holder, on these nameservers. Paid from our balance. Too little balance is
 *  ours to solve, not the founder's: answered as "try again later" (503). */
export async function opRegister(env: Env, o: { domain: string; contact: RegistrantContact; nameServers: string[] }): Promise<CfAnswer<Workflow>> {
  const r = await order(env, o);
  return r.error?.message ? { ...r, error: { ...r.error, message: withoutNumbers(r.error.message, o.contact) } } : r;
}

async function order(env: Env, o: { domain: string; contact: RegistrantContact; nameServers: string[] }): Promise<CfAnswer<Workflow>> {
  const rules = endingOf(o.domain);
  const h = await holder(env, o.contact, o.domain);
  if (!h.ok || !h.result?.handle) return { ...h, ok: false, status: h.ok ? 502 : h.status, result: null };
  const handle = h.result.handle;
  const person = rules?.adminPerson ? await holder(env, o.contact, o.domain, true) : h;
  if (!person.ok || !person.result?.handle) return { ...person, ok: false, status: person.ok ? 502 : person.status, result: null };
  const r = await call<{ status?: string; activation_date?: string; renewal_date?: string }>(env, "POST", "/domains", {
    domain: split(o.domain),
    period: 1,
    autorenew: "on",
    owner_handle: handle,
    admin_handle: person.result.handle,
    tech_handle: handle,
    ...(rules?.accept ? { additional_data: rules.accept } : {}),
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
/** The zone couldn't be made: nothing was asked at the registry */
export const ZONE_FAILED = -3;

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
