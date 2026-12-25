// The registrant's email address, confirmed before a domain is bought
// (domain-sales.ts startPurchase; /domain-data says so in public): the Dutch
// Cyberbeveiligingswet (art. 49) wants a registrant's details checked before
// the domain works.
//
// - Confirmed already (registrantProof): the buyer's own account address,
//   when how they sign in proves it (Google or Microsoft say it is verified,
//   or our emailed link: auth.ts, user.emailVerified; never the store
//   reviewers' password login); or an address confirmed here before for a
//   purchase of this buyer (registrant_email_link, migration 0181). Not for
//   other buyers: each asks the address's owner themselves. The email and
//   the page say that one click covers this buyer's later domains too.
// - Else nothing is bought: we email that address a link
//   (askRegistrant). It opens /domain-confirm/<token>, signed out too; only
//   its button (a POST) confirms, since mail scanners open links. A random
//   token, stored hashed, CONFIRM_DAYS days, once.
// - The address may be a typo, so a stranger may read the email and the
//   page: they name the domain, the company and the address itself, nothing
//   else the buyer typed.
// - The registrar (Cloudflare) may also email the registrant its own link
//   after the registration, 15 days; not always (an address it verified
//   before needs no new check). Our texts say "may": registrarMayEmail.
import { atOpenprovider } from "./openprovider";
import { b64url, sha256Hex } from "../../platform/encode";
import { companyPath } from "../../platform/company-path";
import { releaseDailyAmount, reserveDailyLimit } from "../../platform/caps";
import { mailName, personName } from "../../platform/invite-why";
import { alertOwner } from "../../platform/owner-alert";
import { isReviewAddress } from "../../platform/review-login";
import { ipPrefix } from "../../platform/sign-in";
import { ALL_BRANDS, brandOfHost, type Brand } from "../../platform/brand";
import type { Env } from "../../platform/types";
import { CONSENT_HEADERS, teamPageHTML } from "../../mcp/pages/mcp-consent";
import { addressHash } from "../email/outreach";
import { addressKey, platformEmailOutcome, undeliverable } from "../email/mail";

/** Cloudflare's own link after a purchase, as our texts say it. "May": we
 *  can't see whether it sent one, and often it doesn't
 *  (developers.cloudflare.com/registrar/troubleshooting). Not for a domain
 *  at Openprovider: there each registry has its own rule (endingOf after). */
export const registrarMayEmail = (to = "you"): string =>
  `Cloudflare (the registrar) may email ${to} a link to confirm ${to === "you" ? "your address. If you get one, click it" : "their address. If they get one, they click it"} within 15 days, or the domain is suspended. No email? Then usually nothing is needed.`;

export const REGISTRANT_CONFIRM_PATH = "/domain-confirm/";
const TOKEN = /^opdc_[A-Za-z0-9_-]{43}$/;
/** How long the link works */
export const CONFIRM_DAYS = 5;
/** Asked again this soon: no second email */
export const ASK_AGAIN_MS = 5 * 60_000;
/** Emails a UTC day: per mailbox (addressKey), per IP (the page only: an AI's
 *  IP isn't the person's), per company, per buyer (companies are free), and in all */
export const CONFIRM_LIMITS = { address: 5, ip: 20, company: 10, user: 20, all: 500 } as const;

const ALL_KEY = "domain_confirm_email";

const hashOf = (token: string) => sha256Hex("domain-confirm:" + token);
const lower = (s: string) => s.trim().toLowerCase();
const noTable = (e: unknown) => /no such table/i.test(String((e as Error)?.message ?? e));
const told = (e: unknown) => String((e as Error)?.message || e).slice(0, 160);

/** What is kept with the registration (domain_registration.registrant_confirmed_*) */
export interface RegistrantProof {
  email: string;
  /** link: when it was clicked; sign-in: when it was checked */
  at: string;
  by: "sign-in" | "link";
}

/** Whether this buyer may register a domain with this address: its proof,
 *  null (not confirmed), or an error when that can't be read (then nothing
 *  is bought). */
export async function registrantProof(env: Pick<Env, "DB" | "REVIEW_LOGIN">, o: { userId: string; email: string }, now = Date.now()): Promise<RegistrantProof | null | { error: string }> {
  const email = lower(o.email);
  try {
    const own = await env.DB.prepare(`SELECT 1 AS x FROM "user" WHERE id = ? AND lower(email) = ? AND emailVerified = 1`).bind(o.userId, email).first();
    if (own && !isReviewAddress(env, email)) return { email, at: new Date(now).toISOString(), by: "sign-in" };
    const row = await env.DB.prepare(`SELECT confirmed_at FROM registrant_email_link WHERE email = ? AND user_id = ? AND confirmed_at IS NOT NULL ORDER BY confirmed_at DESC LIMIT 1`)
      .bind(email, o.userId)
      .first<{ confirmed_at: string }>();
    return row ? { email, at: row.confirmed_at, by: "link" } : null;
  } catch (e) {
    console.error("registrant email not checked", told(e));
    return { error: `We can't check ${email} right now, so nothing was bought. Try again later${noTable(e) ? ", or use the address you sign in with" : ""}.` };
  }
}

/** The address on the purchase page: confirmed, or not yet, and whose the
 *  buyer said it is when they last asked (client). Never throws. */
export async function registrantState(env: Pick<Env, "DB" | "REVIEW_LOGIN">, o: { userId: string; email: string }): Promise<{ confirmed: boolean; client: boolean }> {
  const proof = await registrantProof(env, o);
  const last = await env.DB.prepare(`SELECT client FROM registrant_email_link WHERE email = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1`)
    .bind(lower(o.email), o.userId)
    .first<{ client: number }>()
    .catch(() => null);
  return { confirmed: !!proof && !("error" in proof), client: !!last?.client };
}

/** The address behind the confirmed page's "Buy" link (&confirmed=1): what
 *  this buyer last had confirmed for this domain, and whose. Null: none, or
 *  not readable. */
export async function confirmedFor(env: Pick<Env, "DB">, o: { userId: string; companyId: string; domain: string }): Promise<{ email: string; client: boolean } | null> {
  const row = await env.DB.prepare(`SELECT email, client FROM registrant_email_link WHERE user_id = ? AND company_id = ? AND domain = ? AND confirmed_at IS NOT NULL ORDER BY confirmed_at DESC LIMIT 1`)
    .bind(o.userId, o.companyId, o.domain)
    .first<{ email: string; client: number }>()
    .catch(() => null);
  return row && { email: row.email, client: !!row.client };
}

/** On the platform's list of addresses that bounced or complained (outreach.ts). Throws when it can't be read. */
async function suppressed(env: Pick<Env, "DB" | "OUTREACH_HASH_KEY">, email: string, now: number): Promise<boolean> {
  const hash = await addressHash(env.OUTREACH_HASH_KEY, email);
  // (without the key nothing is ever put on it)
  if (!hash) return false;
  return !!(await env.DB.prepare(`SELECT 1 AS x FROM mail_suppression WHERE address_hash = ? AND (expires_at IS NULL OR expires_at > ?)`).bind(hash, new Date(now).toISOString()).first());
}

const asked = (email: string) => `Confirm ${email} first: we emailed a link there. Once it is clicked, buy here. Nothing is paid yet.`;

/**
 * Email the address its link (limits permitting). emailed: what the buyer
 * hears; error: no link is on its way, and why.
 */
export async function askRegistrant(
  env: Env,
  o: { email: string; userId: string; company: { id: string; name: string }; domain: string; years: number; client: boolean; origin: string; brand: Brand; /** Of the page's request; null: the founder's AI asked */ ip: string | null },
  now = Date.now()
): Promise<{ emailed: string } | { error: string }> {
  const email = lower(o.email);
  const no = (why: string) => ({ error: `${why} Nothing was bought.` });
  const cant = no(`We can't email ${email}: use another address, or ask support.`);
  try {
    // Their mail would only work once the domain does
    const at = email.slice(email.lastIndexOf("@") + 1);
    if (at === o.domain || at.endsWith("." + o.domain)) return no(`${email} gets no email before ${o.domain} is registered: use another address.`);
    if (undeliverable(email) || (await suppressed(env, email, now))) return cant;
    // Whose address it is, as last said: also for the links already out (a client's page has no link to the maker's)
    await env.DB.prepare(`UPDATE registrant_email_link SET client = ? WHERE email = ? AND user_id = ? AND confirmed_at IS NULL`).bind(o.client ? 1 : 0, email, o.userId).run();
    const last = await env.DB.prepare(`SELECT sent_at FROM registrant_email_link WHERE email = ? AND user_id = ? AND sent_at IS NOT NULL AND confirmed_at IS NULL AND expires_at > ? ORDER BY sent_at DESC LIMIT 1`)
      .bind(email, o.userId, now)
      .first<{ sent_at: string }>();
    if (last && now - Date.parse(last.sent_at) < ASK_AGAIN_MS) return { emailed: asked(email) };
    const limits: [string, number][] = [
      [`domain_confirm_to:${(await sha256Hex(addressKey(email))).slice(0, 32)}`, CONFIRM_LIMITS.address],
      ...(o.ip === null ? [] : [[`domain_confirm_ip:${ipPrefix(o.ip)}`, CONFIRM_LIMITS.ip] as [string, number]]),
      [`domain_confirm:${o.company.id}`, CONFIRM_LIMITS.company],
      [`domain_confirm_user:${o.userId}`, CONFIRM_LIMITS.user],
      [ALL_KEY, CONFIRM_LIMITS.all]
    ];
    const day = new Date().toISOString().slice(0, 10);
    for (const [i, [key, n]] of limits.entries()) {
      if (await reserveDailyLimit(env.DB, key, n)) continue;
      // No email: the places taken for it are free again
      for (const [taken] of limits.slice(0, i)) await releaseDailyAmount(env.DB, taken, 1, day);
      if (key === ALL_KEY) {
        await alertOwner(env, "domain_confirm_cap", "Emails to confirm a registrant: the daily cap is reached", `<p>All ${n} emails for today went out: until tomorrow (UTC) a domain can only be bought with an address confirmed before. Raise CONFIRM_LIMITS.all (src/capabilities/domains/registrant-email.ts) if this is real use.</p>`, 24 * 3600_000).catch(() => false);
      }
      return no(last ? `Click the link we emailed ${email} before: no more emails today.` : `No more emails to confirm an address today: try again tomorrow (UTC).`);
    }
    const token = "opdc_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
    const hash = await hashOf(token);
    await env.DB.prepare(`INSERT INTO registrant_email_link (token_hash, email, user_id, company_id, domain, years, client, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(hash, email, o.userId, o.company.id, o.domain, o.years, o.client ? 1 : 0, new Date(now).toISOString(), now + CONFIRM_DAYS * 86400_000)
      .run();
    const url = o.origin.replace(/\/$/, "") + REGISTRANT_CONFIRM_PATH + token;
    const sent = await platformEmailOutcome(
      env.RESEND_API_KEY,
      {
        to: email,
        brand: o.brand,
        subject: `Confirm your email address for ${o.domain}`,
        text: [
          "Hi,",
          "",
          `${whoOf(o.company.name)} is buying the domain ${o.domain} through OpenPolsia, with ${email} as its owner's address. Is that yours?`,
          "",
          `Confirm it here: ${url}`,
          "",
          COVERS,
          "",
          `The link works ${CONFIRM_DAYS} days.${atOpenprovider(o.domain) ? "" : ` After the purchase, ${registrarMayEmail()}`}`,
          "",
          "Not yours, or you don't know this? Ignore this email: without your click, this domain isn't bought with your address.",
          "",
          "OpenPolsia"
        ].join("\n"),
        look: { links: [{ url, button: "Confirm it here", full: true }] }
      },
      `domain-confirm:${hash.slice(0, 32)}`
    );
    if (sent === "sent") {
      await env.DB.prepare(`UPDATE registrant_email_link SET sent_at = ? WHERE token_hash = ?`).bind(new Date(now).toISOString(), hash).run();
      return { emailed: asked(email) };
    }
    if (sent === "refused") {
      await env.DB.prepare(`DELETE FROM registrant_email_link WHERE token_hash = ?`).bind(hash).run();
      return cant;
    }
    // No answer: it may have gone out, so its link keeps working
    return no(`We couldn't email ${email} just now: try again in a minute.`);
  } catch (e) {
    console.error("registrant email not asked", told(e));
    return no(`We can't email ${email} to confirm it right now: try again later.`);
  }
}

/** One click, and what else it allows (registrantProof): in the email and on the page */
const COVERS = "Your click also covers domains they buy later with this address.";

/** Six digits or more, however they are spaced: a phone number */
const PHONE = /(?:\p{Nd}[\s().\-/+]*){6}/u;
/** Names a stranger would trust: the registrar, others like it, banks and
 *  payment firms. Part of a name, spaces and signs left out */
const POSES = /cloudflare|registrar|registry|godaddy|namecheap|networksolutions|verisign|tucows|hostinger|squarespace|porkbun|hostnet|mijndomein|paypal|mastercard|revolut|bunq|klarna|abnamro|sparkasse|santander|barclays|hsbc/;
/** The same, only as a word of its own ("Voedselbank" too: then "Someone") */
const POSES_WORD = /(?<!\p{L})(?:\p{L}*banks?|banking|banque|banco|ing|knab|visa|stripe|icann|sidn|transip|ionos|gandi|ovh)(?!\p{L})/u;

/** The company as a stranger may read it: its name is free text in an email
 *  from us. "Someone" when it holds an address, a phone number or two
 *  alphabets in one, or poses as us, a registrar or a bank. A name that is
 *  only a domain ("Bakker.nl") is a name (mailName). */
export function whoOf(name: string): string {
  const n = mailName(String(name ?? "").normalize("NFKC"), []);
  if (!n || n.length > 60 || PHONE.test(n) || (/\p{Script=Latin}/u.test(n) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(n))) return "Someone";
  // (accents off, 0 and 1 as the letters they pass for)
  const read = n.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/0/g, "o").replace(/1/g, "l");
  const squeezed = read.replace(/[^\p{L}\p{N}]/gu, "");
  if (POSES.test(squeezed) || POSES_WORD.test(read) || ALL_BRANDS.some((b) => squeezed.includes(b.name.toLowerCase()))) return "Someone";
  return /^[^\s]+\.\p{L}/u.test(n) && !/\s/.test(n) ? n : (personName(n) ?? "Someone");
}

const pageOf = (title: string, line: string, status = 200, extra: Partial<Parameters<typeof teamPageHTML>[0]> = {}) => new Response(teamPageHTML({ title, line, ...extra }), { status, headers: CONSENT_HEADERS });

/** GET and POST /domain-confirm/<token>: no sign-in, the link is the proof
 *  that the address got our email. GET changes nothing. */
export async function handleRegistrantConfirm(request: Request, env: Pick<Env, "DB">, url: URL, now = Date.now()): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return pageOf("Not here", "Open the link in your browser.", 405);
  const token = url.pathname.slice(REGISTRANT_CONFIRM_PATH.length);
  const unknown = () => pageOf("Unknown link", "This link doesn't exist.", 404);
  if (!TOKEN.test(token)) return unknown();
  const hash = await hashOf(token);
  type Row = { email: string; domain: string; years: number; client: number; company_id: string; expires_at: number; confirmed_at: string | null; name: string; slug: string };
  let row: Row | null;
  try {
    row = await env.DB.prepare(`SELECT l.email, l.domain, l.years, l.client, l.company_id, l.expires_at, l.confirmed_at, c.name, c.slug FROM registrant_email_link l JOIN "company" c ON c.id = l.company_id WHERE l.token_hash = ?`).bind(hash).first<Row>();
  } catch (e) {
    console.error("registrant link not read", told(e));
    return pageOf("Try again in a minute", "This link couldn't be opened just now.", 503);
  }
  if (!row) return unknown();
  const used = () => pageOf("Already confirmed", "This link was used: nothing more to do here.", 410);
  if (row.confirmed_at) return used();
  if (row.expires_at <= now) return pageOf("Link expired", `It worked ${CONFIRM_DAYS} days. Buying again sends a new one.`, 410);
  if (request.method === "GET") {
    return pageOf("Is this your email address?", `${whoOf(row.name)} is buying the domain ${row.domain} through ${brandOfHost(url.hostname).name}, with this address as its owner's. ${COVERS}`, 200, {
      box: row.email,
      button: { label: "Yes, confirm", action: url.pathname }
    });
  }
  const done = await env.DB.prepare(`UPDATE registrant_email_link SET confirmed_at = ? WHERE token_hash = ? AND confirmed_at IS NULL AND expires_at > ? RETURNING token_hash`).bind(new Date(now).toISOString(), hash, now).first();
  if (!done) return used();
  return pageOf("Confirmed", `${row.domain} can now be bought with ${row.email}.${atOpenprovider(row.domain) ? "" : ` After that, ${registrarMayEmail()}`}`, 200, {
    // The client can't open the buyer's page. (confirmed=1: it offers this address, not other details saved before)
    ...(row.client ? {} : { link: { label: `Buy ${row.domain}`, href: companyPath(row, `domains?buy=${encodeURIComponent(row.domain)}&years=${row.years}&confirmed=1`) } })
  });
}
