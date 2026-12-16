// Sign-up codes for the social link (social-link.ts, migration 0149). Each
// business on a social link has a sign-up address of its own, only for new
// social accounts: social@<its default mail domain> once that domain receives,
// else <slug>+social@<the platform's mail domain> (never the company's
// general address). Password resets go there too, so the accounts stay the
// company's.
//
// Inbound mail (inbound-mail.ts) goes to the company's inbox as always.
// Besides, only the subject and the code of an email are kept here (sealed,
// 30 minutes, for one link) when all of these hold:
// - it was sent to the sign-up address;
// - its From is one of the networks' account senders below and passed DMARC
//   for that domain (inbound-mail.ts fromAuthenticated: a forged sender, or
//   a Google Doc shared from google.com, is never shown);
// - an open social link asks for a network that sender stands for, and the
//   company has no account of its own there yet (once it is connected, its
//   login and security codes never show);
// - it reads as a sign-up (sign up, verify your email, confirm your
//   account), not a login, two-factor, new device, security, recovery or
//   password email, and the code stands in the subject or within a few
//   words of a code word (never a number from a footer or a postal address).
// The link's page shows them so the contributor can finish a sign-up
// without asking anyone. Nothing else of the mail ever reaches the page.
//
// Small on purpose (inbound-mail.ts imports it): no other social code.
import { seal, open } from "../../platform/secrets";
import { companyAddress, companyAddresses } from "../../platform/hosts";
import type { Brand } from "../../platform/brand";
import { senderRow, verifiedMailDomains, type MailDomainIdentityRow } from "../email/mail";

/** How long a code is shown */
export const CODE_WINDOW_MS = 30 * 60_000;
/** Codes kept per company in that window (a flood shows no more) */
export const CODES_PER_COMPANY = 20;
/** The sign-up address's name on the company's own domain */
export const SIGNUP_LOCAL_PART = "social";
/** Its tag on the platform's mail domain: <slug>+social@openpolsia.app */
export const SIGNUP_TAG = "+social";

/** The networks' account senders: the From domain, or a subdomain of it,
 *  and the networks (social.ts ids) its codes are for. Google only from
 *  accounts.google.com and YouTube: google.com also sends Drive shares,
 *  Forms and Calendar invites anyone can trigger. */
export const SOCIAL_SENDERS: { network: string; label: string; domains: string[]; networks: string[] }[] = [
  { network: "instagram", label: "Instagram", domains: ["instagram.com"], networks: ["instagram"] },
  { network: "facebook", label: "Facebook", domains: ["facebookmail.com", "meta.com", "metamail.com"], networks: ["facebook", "instagram", "threads"] },
  { network: "threads", label: "Threads", domains: ["threads.net", "threads.com"], networks: ["threads"] },
  { network: "tiktok", label: "TikTok", domains: ["tiktok.com"], networks: ["tiktok"] },
  { network: "x", label: "X", domains: ["x.com", "twitter.com"], networks: ["x"] },
  { network: "linkedin", label: "LinkedIn", domains: ["linkedin.com"], networks: ["linkedin", "linkedin_page"] },
  { network: "pinterest", label: "Pinterest", domains: ["pinterest.com"], networks: ["pinterest"] },
  { network: "google", label: "Google", domains: ["accounts.google.com", "youtube.com"], networks: ["youtube", "gbp"] },
  { network: "bluesky", label: "Bluesky", domains: ["bsky.app", "bsky.social", "blueskyweb.xyz"], networks: ["bluesky"] }
];

/** The sender an authenticated From address is, or null. */
export function senderOf(from: string): (typeof SOCIAL_SENDERS)[number] | null {
  const a = String(from || "").trim().toLowerCase();
  const at = a.lastIndexOf("@");
  if (at <= 0) return null;
  const domain = a.slice(at + 1);
  return SOCIAL_SENDERS.find((x) => x.domains.some((d) => domain === d || domain.endsWith("." + d))) || null;
}

/** The word a code goes with (several languages) */
const CODE_WORD = /\b(code|codes|kode|codice|código|codigo|pin|otp|passcode)\b/gi;
/** A sign-up: create an account, verify an email, confirm an account */
const SIGNUP =
  /(sign(?:ing)?[- ]?up|create (?:your |an |a new )?account|new account|registration|register|verify (?:your )?(?:[\w-]+ )?(?:email|e-mail|account|address)|verification|confirm (?:your )?(?:[\w-]+ )?(?:email|e-mail|account|address|registration)|confirmation|activat|welcome|bestätig|bevestig|registr|confirma|vérif|verific)/i;
/** Not a sign-up: a login, a second factor, a new device, security, recovery, a password */
const NOT_SIGNUP =
  /(log(?:ged)?[- ]?in|sign(?:ed)?[- ]?in\b|signin|(?:two|2)[- ]?(?:factor|step)|2fa|\bmfa\b|new device|device|unrecognized|unusual|suspicious|security|sicherheit|beveilig|seguran|sécurité|recover|password|passwort|wachtwoord|contraseña|mot de passe|senha|reset|forgot|vergessen|vergeten|it[’']?s you|is this you|was this you|authenticat|backup)/i;
/** The same in an email's text: only the strong ones (a sign-up's footer may say "security") */
const NOT_SIGNUP_TEXT =
  /(attempt(?:ed)? to (?:log|sign) in|tried to (?:log|sign) in|(?:to|and|then|can) log[- ]?in\b|log(?:ged)?[- ]?in (?:attempt|to|from|code)|login (?:attempt|code|from)|new (?:login|sign-in|device)|(?:two|2)[- ]?(?:factor|step)|\b2fa\b|recovery|recover your|reset (?:your )?password|forgot (?:your )?password|it[’']?s you|was this you)/i;
/** Where a footer starts: nothing after it counts (addresses, unsubscribe lines) */
const FOOTER = /\n[^\n]*(©|\(c\) ?\d{4}|copyright|unsubscribe|this (?:e-?mail|message) was (?:sent|intended)|you(?:'re| are) receiving|privacy policy|help cent(?:er|re)|manage (?:your )?(?:email|notification)|corporation|corp\.|inc\.|ltd\.|gmbh|b\.v\.)/i;
/** Bluesky's ABCDE-12345, Facebook's FB-12345, Google's G-123456 */
const DASHED = /(?<![A-Za-z0-9-])([A-Z0-9]{5}-[A-Z0-9]{5}|(?:FB|G)-\d{4,8})(?![A-Za-z0-9-])/;
/** 4 to 8 digits on their own (not part of a longer number, a price or a phone number) */
const DIGITS = /(?<![\d.,:/+#€$£-])(\d{4,8})(?![\d.,:/%-]?\d)/g;
/** 6 to 8 letters and digits, both in it (X's codes) */
const MIXED = /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9]{6,8}(?![A-Za-z0-9_-]))(?=[A-Za-z]*\d)(?=\d*[A-Za-z])([A-Za-z0-9]{6,8})(?![A-Za-z0-9_-])/;
/** A number in a postal address: a street or a suite after it, a state or "Suite" before it */
const STREET_AFTER = /^\s+(?:[NSEW]\.?\s+)?(?:[A-Z][\w.'-]*\s+){0,3}(?:st|street|ave|avenue|blvd|boulevard|road|rd|way|dr|drive|lane|ln|place|pl|plaza|square|sq|straat|weg|laan|plein|strasse|straße)\b/i;
const STREET_BEFORE = /(?:[Ss]uite|[Ss]te\.?|[Uu]nit|[Ff]loor|[Bb]ox|\b[A-Z]{2})\s*$/;

const yearLike = (d: string) => d.length === 4 && +d >= 1900 && +d <= 2099;
function digitsIn(text: string): string | null {
  for (const m of text.matchAll(DIGITS)) {
    const after = text.slice(m.index + m[1].length, m.index + m[1].length + 40);
    const before = text.slice(Math.max(0, m.index - 8), m.index);
    if (!yearLike(m[1]) && !STREET_AFTER.test(after) && !STREET_BEFORE.test(before)) return m[1];
  }
  return null;
}
const codeOf = (text: string, mixed = false) => text.match(DASHED)?.[1] || digitsIn(text) || (mixed ? text.match(MIXED)?.[1] : null) || null;

/** The code of a sign-up email, or null: no code next to a code word, or
 *  not a sign-up (a login, two-factor, new device, security, recovery or
 *  password email: those stay in the company's inbox only). */
export function codeIn(subject: string, text: string): string | null {
  const s = String(subject || "").replace(/\s+/g, " ").slice(0, 300);
  if (NOT_SIGNUP.test(s)) return null;
  const full = String(text || "").slice(0, 6000);
  const body = full.slice(0, full.search(FOOTER) >= 0 ? full.search(FOOTER) : full.length);
  if (NOT_SIGNUP_TEXT.test(body.slice(0, 3000))) return null;
  const signup = SIGNUP.test(s) || SIGNUP.test(body.slice(0, 2000));
  if (!signup) return null;
  // In the subject: with a code word, or a sign-up's subject that is (nearly) only the code
  if (new RegExp(CODE_WORD.source, "i").test(s) || SIGNUP.test(s)) {
    const c = s.match(DASHED)?.[1] || digitsIn(s);
    if (c) return c;
  }
  // In the text: within a few words of a code word, and that sentence no login's
  for (const m of body.matchAll(CODE_WORD)) {
    const near = body.slice(Math.max(0, m.index - 40), m.index + m[0].length + 80);
    if (NOT_SIGNUP.test(near)) continue;
    const c = codeOf(body.slice(m.index + m[0].length, m.index + m[0].length + 80), true) || codeOf(body.slice(Math.max(0, m.index - 30), m.index));
    if (c) return c;
  }
  return null;
}

/** The default email domain when it receives mail (signupAddress). */
const signupRow = (rows: MailDomainIdentityRow[]): MailDomainIdentityRow | null => {
  const r = senderRow(rows);
  return r && Number(r.receiving) === 1 ? r : null;
};

/** The business's sign-up address: social@ its default email domain once
 *  that domain receives mail (never another of its domains, e.g. one set up
 *  for one app), else <slug>+social@ the brand's mail domain. */
export async function signupAddress(db: D1Database, company: { id: string; slug: string }, brand: Brand): Promise<string> {
  const own = signupRow(await verifiedMailDomains(db, company.id).catch(() => []));
  return own ? `${SIGNUP_LOCAL_PART}@${own.domain.toLowerCase()}` : companyAddress(company.slug + SIGNUP_TAG, brand);
}

/** The addresses a code may come in on: the sign-up address (the
 *  platform's: on every brand's mail domain), and social@ on each of its
 *  receiving domains (an account made with one before keeps getting its
 *  codes). */
async function signupAddresses(db: D1Database, company: { id: string; slug: string }): Promise<string[]> {
  const rows = await verifiedMailDomains(db, company.id).catch(() => []);
  const own = rows.filter((r) => Number(r.receiving) === 1 && r.domain).map((r) => `${SIGNUP_LOCAL_PART}@${r.domain.toLowerCase()}`);
  return signupRow(rows) ? own : [...own, ...companyAddresses(company.slug + SIGNUP_TAG).map((a) => a.toLowerCase())];
}

/** An address on the platform's mail domain without its sign-up tag
 *  (worker.ts email(): <slug>+social@ reaches the company like <slug>@). */
export function untagSignup(address: string): string {
  const a = String(address || "").trim();
  const at = a.lastIndexOf("@");
  return at > 0 && a.slice(0, at).toLowerCase().endsWith(SIGNUP_TAG) ? a.slice(0, at - SIGNUP_TAG.length) + a.slice(at) : a;
}

const NAME = "social-link:code";

/** An inbound email (stored in the inbox already): its subject and code
 *  kept for the open social link's page, when it is one (the top of this
 *  file). from: the authenticated From address ("" when it wasn't: never
 *  kept). The newest open link that asks for one of the sender's networks
 *  the company has no account on yet gets it (two links: only that one). */
export async function noteSignupCode(
  env: { DB: D1Database; BETTER_AUTH_SECRET?: string },
  company: { id: string; slug: string },
  mail: { to: string; from: string; subject: string; text: string },
  now = Date.now()
): Promise<boolean> {
  if (!env.BETTER_AUTH_SECRET || !company.slug) return false;
  const sender = senderOf(mail.from);
  if (!sender) return false;
  const to = String(mail.to || "").trim().toLowerCase();
  if (!(await signupAddresses(env.DB, company)).includes(to)) return false;
  const code = codeIn(mail.subject, mail.text);
  if (!code) return false;
  // The networks of this sender the company has no account of its own on yet
  const own = ((await env.DB.prepare(`SELECT DISTINCT network FROM social_account WHERE company_id = ? AND owner_kind = 'founder'`).bind(company.id).all<{ network: string }>().catch(() => null))?.results || []).map((r) => r.network);
  const missing = sender.networks.filter((n) => !own.includes(n));
  if (!missing.length) return false;
  // The newest open link for this company that asks for one of them
  const { results } = await env.DB.prepare(
    `SELECT id, networks FROM social_link WHERE revoked_at IS NULL AND expires_at > ? AND EXISTS (SELECT 1 FROM json_each(social_link.companies) WHERE value = ?) ORDER BY created_at DESC LIMIT 20`
  )
    .bind(now, company.id)
    .all<{ id: string; networks: string }>()
    .catch(() => ({ results: [] as { id: string; networks: string }[] }));
  const link = (results || []).find((l) => {
    try {
      const asked = JSON.parse(l.networks);
      return Array.isArray(asked) && missing.some((n) => asked.includes(n));
    } catch {
      return false;
    }
  });
  if (!link) return false;
  const subject = String(mail.subject || "").replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim().slice(0, 120);
  const sealed = await seal(env.BETTER_AUTH_SECRET, company.id, NAME, JSON.stringify({ s: subject, c: code }));
  await env.DB.prepare(`DELETE FROM social_link_code WHERE at < ?`).bind(now - CODE_WINDOW_MS).run();
  // Within the cap, in the one statement that adds it
  const added = await env.DB.prepare(
    `INSERT INTO social_link_code (link_id, company_id, network, sealed, at) SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM social_link_code WHERE company_id = ? AND at >= ?) < ? RETURNING id`
  )
    .bind(link.id, company.id, sender.network, sealed, now, company.id, now - CODE_WINDOW_MS, CODES_PER_COMPANY)
    .first();
  return !!added;
}

export interface SignupCode {
  companyId: string;
  network: string;
  label: string;
  subject: string;
  code: string;
  at: number;
}

/** One link's codes of these companies from the last 30 minutes, newest first. */
export async function signupCodes(env: { DB: D1Database; BETTER_AUTH_SECRET: string }, linkId: string, companyIds: string[], now = Date.now()): Promise<SignupCode[]> {
  if (!companyIds.length) return [];
  await env.DB.prepare(`DELETE FROM social_link_code WHERE at < ?`).bind(now - CODE_WINDOW_MS).run().catch(() => {});
  const { results } = await env.DB.prepare(
    `SELECT company_id, network, sealed, at FROM social_link_code WHERE link_id = ? AND at >= ? AND company_id IN (${companyIds.map(() => "?").join(", ")}) ORDER BY at DESC LIMIT 50`
  )
    .bind(linkId, now - CODE_WINDOW_MS, ...companyIds)
    .all<{ company_id: string; network: string; sealed: string; at: number }>()
    .catch(() => ({ results: [] as { company_id: string; network: string; sealed: string; at: number }[] }));
  const out: SignupCode[] = [];
  for (const r of results || []) {
    let v: { s?: unknown; c?: unknown } | null = null;
    try {
      v = JSON.parse((await open(env.BETTER_AUTH_SECRET, r.company_id, NAME, r.sealed)) || "null");
    } catch {}
    if (!v || typeof v.c !== "string") continue;
    out.push({
      companyId: r.company_id,
      network: r.network,
      label: SOCIAL_SENDERS.find((s) => s.network === r.network)?.label || r.network,
      subject: typeof v.s === "string" ? v.s : "",
      code: v.c,
      at: Number(r.at)
    });
  }
  return out;
}

/** The daily cron: codes past their 30 minutes. */
export async function pruneSignupCodes(db: D1Database, now = Date.now()): Promise<void> {
  await db.prepare(`DELETE FROM social_link_code WHERE at < ?`).bind(now - CODE_WINDOW_MS).run();
}
