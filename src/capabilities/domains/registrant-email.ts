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
//   other buyers: each asks the address's owner themselves.
// - Else nothing is bought: we email that address a link
//   (askRegistrant). It opens /domain-confirm/<token>, signed out too; only
//   its button (a POST) confirms, since mail scanners open links. A random
//   token, stored hashed, CONFIRM_DAYS days, once.
// - The address may be a typo, so a stranger may read the email and the
//   page: they name the domain, the company and the address itself, nothing
//   else the buyer typed.
// - The registrar (Cloudflare) also emails the registrant its own link after
//   the registration, 15 days: that one stays, and our texts name both.
import { b64url, sha256Hex } from "../../platform/encode";
import { reserveDailyLimit } from "../../platform/caps";
import { personName } from "../../platform/invite-why";
import { isReviewAddress } from "../../platform/review-login";
import type { Brand } from "../../platform/brand";
import type { Env } from "../../platform/types";
import { CONSENT_HEADERS, teamPageHTML } from "../../mcp/pages/mcp-consent";
import { addressHash } from "../email/outreach";
import { platformEmailOutcome, undeliverable } from "../email/mail";

export const REGISTRANT_CONFIRM_PATH = "/domain-confirm/";
const TOKEN = /^opdc_[A-Za-z0-9_-]{43}$/;
/** How long the link works */
export const CONFIRM_DAYS = 5;
/** Asked again this soon: no second email */
export const ASK_AGAIN_MS = 5 * 60_000;
/** Emails a UTC day: per company, per buyer (companies are free), per address, and in all */
export const CONFIRM_LIMITS = { company: 10, user: 20, address: 5, all: 500 } as const;
/** A link nobody clicked is deleted this long after it ended */
const KEEP_UNUSED_MS = 7 * 86400_000;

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
  o: { email: string; userId: string; company: { id: string; name: string }; domain: string; years: number; client: boolean; origin: string; brand: Brand },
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
    const last = await env.DB.prepare(`SELECT sent_at FROM registrant_email_link WHERE email = ? AND user_id = ? AND sent_at IS NOT NULL AND confirmed_at IS NULL AND expires_at > ? ORDER BY sent_at DESC LIMIT 1`)
      .bind(email, o.userId, now)
      .first<{ sent_at: string }>();
    if (last && now - Date.parse(last.sent_at) < ASK_AGAIN_MS) return { emailed: asked(email) };
    const limits: [string, number][] = [
      [`domain_confirm:${o.company.id}`, CONFIRM_LIMITS.company],
      [`domain_confirm_user:${o.userId}`, CONFIRM_LIMITS.user],
      [`domain_confirm_to:${(await sha256Hex(email)).slice(0, 32)}`, CONFIRM_LIMITS.address],
      ["domain_confirm_email", CONFIRM_LIMITS.all]
    ];
    for (const [key, n] of limits) {
      if (!(await reserveDailyLimit(env.DB, key, n))) return no(last ? `Click the link we emailed ${email} before: no more emails today.` : `No more emails to confirm an address today: try again tomorrow (UTC).`);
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
          `${whoOf(o.company.name)} is buying the domain ${o.domain}, with ${email} as its owner's address. Is that yours?`,
          "",
          `Confirm it here: ${url}`,
          "",
          `The link works ${CONFIRM_DAYS} days. After the purchase, Cloudflare (the registrar) emails you a link of its own: click that one too.`,
          "",
          "Not yours, or you don't know this? Ignore this email: the domain isn't bought with your address without your click.",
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

/** The company as a stranger may read it: not a name that passes for an address or for us */
const whoOf = (name: string) => personName(name) ?? "Someone";

const pageOf = (title: string, line: string, status = 200, extra: Partial<Parameters<typeof teamPageHTML>[0]> = {}) => new Response(teamPageHTML({ title, line, ...extra }), { status, headers: CONSENT_HEADERS });

/** GET and POST /domain-confirm/<token>: no sign-in, the link is the proof
 *  that the address got our email. GET changes nothing. */
export async function handleRegistrantConfirm(request: Request, env: Pick<Env, "DB">, url: URL, now = Date.now()): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return pageOf("Not here", "Open the link in your browser.", 405);
  const token = url.pathname.slice(REGISTRANT_CONFIRM_PATH.length);
  const unknown = () => pageOf("Unknown link", "This link doesn't exist.", 404);
  if (!TOKEN.test(token)) return unknown();
  const hash = await hashOf(token);
  type Row = { email: string; domain: string; years: number; client: number; company_id: string; expires_at: number; confirmed_at: string | null; name: string };
  let row: Row | null;
  try {
    row = await env.DB.prepare(`SELECT l.email, l.domain, l.years, l.client, l.company_id, l.expires_at, l.confirmed_at, c.name FROM registrant_email_link l JOIN "company" c ON c.id = l.company_id WHERE l.token_hash = ?`).bind(hash).first<Row>();
  } catch (e) {
    console.error("registrant link not read", told(e));
    return pageOf("Try again in a minute", "This link couldn't be opened just now.", 503);
  }
  if (!row) return unknown();
  const used = () => pageOf("Already confirmed", "This link was used: nothing more to do here.", 410);
  if (row.confirmed_at) return used();
  if (row.expires_at <= now) return pageOf("Link expired", `It worked ${CONFIRM_DAYS} days. Buying again sends a new one.`, 410);
  if (request.method === "GET") {
    return pageOf("Is this your email address?", `${whoOf(row.name)} is buying the domain ${row.domain}, with this address as its owner's.`, 200, {
      box: row.email,
      button: { label: "Yes, confirm", action: url.pathname }
    });
  }
  const done = await env.DB.prepare(`UPDATE registrant_email_link SET confirmed_at = ? WHERE token_hash = ? AND confirmed_at IS NULL AND expires_at > ? RETURNING token_hash`).bind(new Date(now).toISOString(), hash, now).first();
  if (!done) return used();
  return pageOf("Confirmed", `${row.domain} can now be bought with ${row.email}. Cloudflare, the registrar, emails you a link of its own after that: click it within 15 days.`, 200, {
    // The client can't open the buyer's page
    ...(row.client ? {} : { link: { label: `Buy ${row.domain}`, href: `/dashboard/${encodeURIComponent(row.company_id)}/domains?buy=${encodeURIComponent(row.domain)}&years=${row.years}` } })
  });
}

/** Daily (cron): links nobody clicked, some days after they ended. */
export async function pruneRegistrantLinks(db: D1Database, now = Date.now()): Promise<void> {
  await db.prepare(`DELETE FROM registrant_email_link WHERE confirmed_at IS NULL AND expires_at < ?`).bind(now - KEEP_UNUSED_MS).run();
}
