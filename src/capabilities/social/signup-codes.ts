// Sign-up codes for the social link (social-link.ts, migration 0148). Each
// business on a social link has a sign-up address for new social accounts:
// social@<its own mail domain> once that domain receives, else its own
// address on the platform's mail domain (<slug>@openpolsia.app). Password
// resets go there too, so the accounts stay the company's.
//
// Inbound mail (inbound-mail.ts) goes to the company's inbox as always.
// Besides, when a social link for the company is open, the mail was sent
// to its sign-up address, its From is one of the social networks' senders
// below and passed DMARC for that domain (inbound-mail.ts fromAuthenticated:
// a forged sender is never shown), and a code is in it, only the subject and
// the code are kept here (sealed), for 30 minutes: the link's page shows
// them so the contributor can finish a sign-up without asking anyone.
// Nothing else of the mail ever reaches the page.
//
// Small on purpose (inbound-mail.ts imports it): no other social code.
import { seal, open } from "../../platform/secrets";
import { companyAddress, companyAddresses } from "../../platform/hosts";
import type { Brand } from "../../platform/brand";
import { verifiedMailDomains } from "../email/mail";

/** How long a code is shown */
export const CODE_WINDOW_MS = 30 * 60_000;
/** Codes kept per company in that window (a flood shows no more) */
export const CODES_PER_COMPANY = 20;
/** The sign-up address's name on the company's own domain */
export const SIGNUP_LOCAL_PART = "social";

/** The networks' senders of sign-up and security codes: the From domain, or a subdomain of it */
export const SOCIAL_SENDERS: { network: string; label: string; domains: string[] }[] = [
  { network: "instagram", label: "Instagram", domains: ["instagram.com"] },
  { network: "facebook", label: "Facebook", domains: ["facebookmail.com", "facebook.com", "meta.com", "metamail.com"] },
  { network: "threads", label: "Threads", domains: ["threads.net", "threads.com"] },
  { network: "tiktok", label: "TikTok", domains: ["tiktok.com"] },
  { network: "x", label: "X", domains: ["x.com", "twitter.com"] },
  { network: "linkedin", label: "LinkedIn", domains: ["linkedin.com"] },
  { network: "pinterest", label: "Pinterest", domains: ["pinterest.com"] },
  { network: "google", label: "Google", domains: ["google.com", "youtube.com"] },
  { network: "bluesky", label: "Bluesky", domains: ["bsky.app", "bsky.social", "blueskyweb.xyz"] }
];

/** The network an authenticated From address is a sender of, or null. */
export function senderOf(from: string): { network: string; label: string } | null {
  const a = String(from || "").trim().toLowerCase();
  const at = a.lastIndexOf("@");
  if (at <= 0) return null;
  const domain = a.slice(at + 1);
  const s = SOCIAL_SENDERS.find((x) => x.domains.some((d) => domain === d || domain.endsWith("." + d)));
  return s ? { network: s.network, label: s.label } : null;
}

/** Words near which a code stands (several languages) */
const NEAR = /(code|kode|codice|código|codigo|verif|confirm|bestätig|bevestig|pin\b|otp\b|passcode|sign[- ]?in|log[- ]?in|security|sicherheit|beveilig|seguran|sécurité|securite)/gi;
/** A password reset (or recovery): never shown, it stays the company's */
const RESET_SUBJECT = /(password|passwort|wachtwoord|contraseña|contrasena|mot de passe|senha|reset|recover|forgot|vergessen|vergeten|olvid|oubli)/i;
const RESET_TEXT = /\b(reset|forgot|recover|change)\w*\b.{0,40}\bpassword|\bpassword\b.{0,40}\b(reset|forgot|recover)/i;
/** Bluesky's ABCDE-12345, Facebook's FB-12345, Google's G-123456 */
const DASHED = /(?<![A-Za-z0-9-])([A-Z0-9]{5}-[A-Z0-9]{5}|(?:FB|G)-\d{4,8})(?![A-Za-z0-9-])/;
/** 4 to 8 digits on their own (not a year, not part of a longer number, a price or a phone number) */
const DIGITS = /(?<![\d.,:/+#€$£-])(\d{4,8})(?![\d.,:/%-]?\d)/g;
/** 6 to 8 letters and digits, both in it (X's codes) */
const MIXED = /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9]{6,8}(?![A-Za-z0-9_-]))(?=[A-Za-z]*\d)(?=\d*[A-Za-z])([A-Za-z0-9]{6,8})(?![A-Za-z0-9_-])/;

const yearLike = (d: string) => d.length === 4 && +d >= 1900 && +d <= 2099;
function digitsIn(text: string): string | null {
  for (const m of text.matchAll(DIGITS)) if (!yearLike(m[1])) return m[1];
  return null;
}

/** The code in a sign-up email: in the subject when it says code-ish words,
 *  else close after such a word in the text. null: none, or a password
 *  reset (those stay in the company's inbox only). */
export function codeIn(subject: string, text: string): string | null {
  const s = String(subject || "").slice(0, 300);
  if (RESET_SUBJECT.test(s) || RESET_TEXT.test(String(text || "").slice(0, 3000))) return null;
  const dashed = s.match(DASHED);
  if (dashed) return dashed[1];
  if (new RegExp(NEAR.source, "i").test(s)) {
    const d = digitsIn(s);
    if (d) return d;
  }
  const body = String(text || "").slice(0, 6000);
  for (const m of body.matchAll(NEAR)) {
    const near = body.slice(m.index, m.index + 220);
    const found = near.match(DASHED)?.[1] || digitsIn(near) || near.slice(m[0].length).match(MIXED)?.[1];
    if (found) return found;
  }
  return null;
}

/** The business's sign-up address: social@ its own domain once that domain
 *  receives mail, else its address on the brand's mail domain. */
export async function signupAddress(db: D1Database, company: { id: string; slug: string }, brand: Brand): Promise<string> {
  const own = (await verifiedMailDomains(db, company.id).catch(() => [])).find((r) => Number(r.receiving) === 1 && r.domain);
  return own ? `${SIGNUP_LOCAL_PART}@${own.domain.toLowerCase()}` : companyAddress(company.slug, brand);
}

/** The addresses a code may come in on: the sign-up address (the
 *  platform's: on every brand's mail domain). */
async function signupAddresses(db: D1Database, company: { id: string; slug: string }): Promise<string[]> {
  const own = (await verifiedMailDomains(db, company.id).catch(() => [])).find((r) => Number(r.receiving) === 1 && r.domain);
  return own ? [`${SIGNUP_LOCAL_PART}@${own.domain.toLowerCase()}`] : companyAddresses(company.slug).map((a) => a.toLowerCase());
}

const NAME = "social-link:code";

/** An inbound email (stored in the inbox already): its subject and code
 *  kept for the open social link's page, when it is one. from: the
 *  authenticated From address ("" when it wasn't: never kept). */
export async function noteSignupCode(
  env: { DB: D1Database; BETTER_AUTH_SECRET?: string },
  company: { id: string; slug: string },
  mail: { to: string; from: string; subject: string; text: string },
  now = Date.now()
): Promise<boolean> {
  if (!env.BETTER_AUTH_SECRET || !company.slug) return false;
  const sender = senderOf(mail.from);
  if (!sender) return false;
  // Only while a social link for this company is open (else nothing is kept)
  const open = await env.DB.prepare(
    `SELECT 1 AS x FROM social_link WHERE revoked_at IS NULL AND expires_at > ? AND EXISTS (SELECT 1 FROM json_each(social_link.companies) WHERE value = ?) LIMIT 1`
  )
    .bind(now, company.id)
    .first()
    .catch(() => null);
  if (!open) return false;
  const to = String(mail.to || "").trim().toLowerCase();
  if (!(await signupAddresses(env.DB, company)).includes(to)) return false;
  const code = codeIn(mail.subject, mail.text);
  if (!code) return false;
  const subject = String(mail.subject || "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim().slice(0, 120);
  const sealed = await seal(env.BETTER_AUTH_SECRET, company.id, NAME, JSON.stringify({ s: subject, c: code }));
  await env.DB.prepare(`DELETE FROM social_link_code WHERE at < ?`).bind(now - CODE_WINDOW_MS).run();
  // Within the cap, in the one statement that adds it
  const added = await env.DB.prepare(
    `INSERT INTO social_link_code (company_id, network, sealed, at) SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM social_link_code WHERE company_id = ? AND at >= ?) < ? RETURNING id`
  )
    .bind(company.id, sender.network, sealed, now, company.id, now - CODE_WINDOW_MS, CODES_PER_COMPANY)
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

/** The codes of these companies from the last 30 minutes, newest first. */
export async function signupCodes(env: { DB: D1Database; BETTER_AUTH_SECRET: string }, companyIds: string[], now = Date.now()): Promise<SignupCode[]> {
  if (!companyIds.length) return [];
  await env.DB.prepare(`DELETE FROM social_link_code WHERE at < ?`).bind(now - CODE_WINDOW_MS).run().catch(() => {});
  const { results } = await env.DB.prepare(
    `SELECT company_id, network, sealed, at FROM social_link_code WHERE at >= ? AND company_id IN (${companyIds.map(() => "?").join(", ")}) ORDER BY at DESC LIMIT 50`
  )
    .bind(now - CODE_WINDOW_MS, ...companyIds)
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
