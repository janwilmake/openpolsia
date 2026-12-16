// The home page's waiting list (pages/landing.ts, public/mcp.html): a
// website or social profile and GO, then the sign-in page, then the
// thank-you page. No AI to connect yet: Jan onboards people one by one, on
// a call.
//
// POST /waitlist (a plain form, no script needed; same origin only,
// worker.ts isCrossSiteWrite): the address is checked and kept in this
// browser only (WAITLIST_COOKIE: HttpOnly, SameSite=Lax, __Host- on https,
// a day), never in a link, then the sign-in page (sign-in.ts: Google,
// Microsoft or an emailed link, with its own limits; it makes the account
// as for anyone). /waitlist/thanks, signed in, puts the address in their
// founder intro's links (founder-intro.ts: shown on /account, theirs to
// change or delete, in their export, gone with the account) when they have
// none yet (the first one stays), ends the cookie and says they're on the
// list (and, for a new account, Jan's welcome and the admins' note: below).
// An emailed link opened in another browser has no cookie: the thank-you
// page, no address.
//
// An emailed sign-in link (sign-in.ts) asked for on the way to the
// thank-you page carries the address (and this browser's first visit) on
// the server, so the link works in another browser or on another device:
// a row in Better Auth's "verification" table next to the link's own,
// "waitlist:" + SHA-256 of the link's token, gone with the link (15
// minutes) or once used. Never in the link itself. Used, it does what the
// cookie does (keepFromLink).
//
// Jan's personal touch (waitlist_contact, migration 0151):
// - The thank-you page asks for a phone number so Jan can call (POST
//   /waitlist/phone, signed in, same origin; checked loosely by
//   waitlistPhone), only with the box ticked that the call may be recorded
//   (kept with the number: when, and the box's text as they saw it), or
//   offers a time on /call. /waitlist/call is the same block at a stable
//   address (sign-in first), for Jan's welcome email. At most
//   PHONE_CHANGES_PER_DAY numbers a person a day. The number is shown to the
//   admins only (GET /admin/api/waitlist, admin.ts) and in the person's own
//   export; gone with the account.
// - Once per account, on the first thank-you page of an account made within
//   WELCOME_NEW_MS: a plain email from Jan (jan@<the brand's mail domain>,
//   replies to WELCOME_REPLY_TO), within a daily cap, with an idempotency
//   key; and a note to the admins (ADMIN_EMAILS) with the address and the
//   link, and a second one with their first phone number (a later change:
//   only in the admins' list). The admins' notes stop at ADMIN_NOTES_PER_DAY
//   (the list still has everyone). Claimed first, after the page
//   (ctx.waitUntil).
//
// Waiting: a founder intro with a link, no company and no connected AI.
// A hidden field people leave empty (WAITLIST_HONEYPOT): filled, back
// home, nothing kept. Someone already in (a company, an AI connected) goes to
// the dashboard, nothing written. Opened inside an app (Instagram, X ...),
// the address goes along to the phone's own browser (start-flow.ts
// carryToBrowser). The address is never logged.
import { introLink, LINK_MAX } from "./founder-intro";
import { reserveDailyLimit } from "./caps";
import { alertAdmins } from "./owner-alert";
import { WELCOME_REPLY_TO } from "./connect-welcome";
import { platformEmailOutcome } from "../capabilities/email/mail";
import type { Brand } from "./brand";
import type { Look } from "./email-layout";
import { sha256Hex } from "./encode";
import { readFirstTouch, type FirstTouch } from "./signup-source";
import { sourceOfNewAccount } from "./start-flow";
import { brandOfHost, brandText } from "./brand";
import type { Auth } from "./auth";
import { waitlistThanksHTML, type LandingForm } from "./pages/landing";
import { SIGN_IN_PATH } from "./sign-in";
import { isLang, langOf, langTag, stringsOf, type Lang } from "./strings";
import type { Env } from "./types";

export const WAITLIST_PATH = "/waitlist";
export const WAITLIST_THANKS_PATH = "/waitlist/thanks";
export const WAITLIST_PHONE_PATH = "/waitlist/phone";
/** The call block at a stable address, linked from Jan's welcome */
export const WAITLIST_CALL_PATH = "/waitlist/call";
/** Jan's welcome goes only to an account made this recently */
export const WELCOME_NEW_MS = 86400_000;
/** At most this many welcomes a day */
const WELCOME_PER_DAY = 300;
/** At most this many waiting-list notes to the admins a day (sign-ups and first numbers) */
export const ADMIN_NOTES_PER_DAY = 200;
/** At most this many numbers one person leaves a day */
export const PHONE_CHANGES_PER_DAY = 5;

/** A note to the admins, within ADMIN_NOTES_PER_DAY; past it, skipped */
async function noteAdmins(env: WaitlistEnv, subject: string, html: string): Promise<void> {
  if (await reserveDailyLimit(env.DB, "waitlist_admin_note", ADMIN_NOTES_PER_DAY).catch(() => false)) await alertAdmins(env, subject, html);
}
/** The hidden field people leave empty (a name no autofill knows) */
export const WAITLIST_HONEYPOT = "op_hp";
const COOKIE_DAYS = 1;
const cookieName = (url: URL) => (url.protocol === "https:" ? "__Host-op_waitlist" : "op_waitlist");
const cookie = (url: URL, value: string, maxAge: number) => `${cookieName(url)}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${url.protocol === "https:" ? "; Secure" : ""}`;

/** A website or a social profile as https://, or null. A bare domain
 *  (example.com), x.com/name, instagram.com/name, linkedin.com/in/name,
 *  tiktok.com/@name; http:// becomes https://. */
export function waitlistUrl(raw: unknown): string | null {
  const s = typeof raw === "string" ? raw.trim().replace(/^http:\/\//i, "https://") : "";
  return s && s.length <= LINK_MAX ? introLink(s) : null;
}

/** The cookie that keeps a checked address in this browser (also set again
 *  in the phone's own browser after an app's: start-flow.ts openCarried) */
export const waitlistCookie = (url: URL, link: string): string => cookie(url, link, COOKIE_DAYS * 86400);

/** The address this browser gave, checked again (the cookie comes from the browser) */
export function waitlistGiven(request: Request, url: URL): string | null {
  const raw = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${cookieName(url)}=([^;]{1,1000})`))?.[1];
  if (!raw) return null;
  try {
    return waitlistUrl(decodeURIComponent(raw));
  } catch {
    return null;
  }
}

/** A phone number to call, or null. Loose: spaces, dashes, dots, slashes
 *  and brackets go; 6 to 15 digits, with "+" (or "00") for a country code. */
export function waitlistPhone(raw: unknown): string | null {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s || s.length > 30) return null;
  const intl = /^(\+|00)/.test(s);
  const digits = s.replace(/^(\+|00)/, "").replace(/[\s().\-/]/g, "");
  return /^\d{6,15}$/.test(digits) ? (intl ? "+" : "") + digits : null;
}

/** Jan's welcome email: plain text, in his words (approved 15 Dec 2026).
 *  name: the account's; only a plain first name is used */
export function janWelcome(brand: Brand, name: string | null | undefined, link: string | null): { subject: string; text: string; personal: true; look: Look } {
  const first = String(name || "").trim().split(/\s+/)[0] || "";
  const hey = /^\p{L}[\p{L}'-]{0,29}$/u.test(first) ? `Hey ${first},` : "Hey,";
  const site = link ? link.replace(/^https:\/\//, "").replace(/\/$/, "") : "";
  return {
    subject: "hey from jan",
    personal: true,
    look: {
      links: [
        { url: `https://${brand.siteDomain}/call`, words: "grab a time here" },
        { url: `https://${brand.siteDomain}${WAITLIST_CALL_PATH}`, words: "leave your number here" }
      ]
    },
    text: `${hey}

Jan here, the guy behind ${brand.name}. Saw you signed up${site ? ` with ${site}` : ""}, cool!

Curious what you're working on. Easiest is a quick call: grab a time here https://${brand.siteDomain}/call, or leave your number here https://${brand.siteDomain}${WAITLIST_CALL_PATH} and I'll ring you.

Cheers,
Jan
`
  };
}

const escHtml = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** The admins' note: who, their link, their number */
const adminNote = (brand: Brand, email: string, link: string | null, phone: string | null) =>
  `<p>On the ${escHtml(brand.name)} waiting list:</p><ul><li>Email: ${escHtml(email)}</li><li>Link: ${link ? escHtml(link) : "none"}</li><li>Phone: ${phone ? `${escHtml(phone)} (recording OK)` : "none yet"}</li></ul><p>The whole list: GET /admin/api/waitlist</p>`;

/** Their first link, or null */
async function firstLink(db: D1Database, userId: string): Promise<string | null> {
  const r = await db.prepare(`SELECT links FROM founder_intro WHERE user_id = ?`).bind(userId).first<{ links: string }>().catch(() => null);
  try {
    const l = JSON.parse(r?.links || "[]")[0];
    return typeof l === "string" ? l : null;
  } catch {
    return null;
  }
}

/** Claims a column of their waitlist_contact row once; true when this call did */
async function claim(db: D1Database, userId: string, col: "welcome_at" | "notified_at", at: string): Promise<boolean> {
  const r = await db
    .prepare(`INSERT INTO waitlist_contact (user_id, ${col}) VALUES (?1, ?2) ON CONFLICT(user_id) DO UPDATE SET ${col} = excluded.${col} WHERE waitlist_contact.${col} IS NULL RETURNING user_id`)
    .bind(userId, at)
    .first()
    .catch((e) => (console.error("waitlist contact not claimed", String((e as Error)?.message || e).slice(0, 120)), null));
  return !!r;
}

type WaitlistEnv = Pick<Env, "DB" | "RESEND_API_KEY" | "ADMIN_EMAILS">;
type WaitlistUser = { id: string; email: string; name?: string | null; createdAt: Date | string };

/** A new account's first thank-you page: Jan's welcome and the admins'
 *  note, each once per account. Never throws. */
export async function welcomeNewSignup(env: WaitlistEnv, user: WaitlistUser, brand: Brand, now = Date.now()): Promise<void> {
  if (!(now - new Date(user.createdAt).getTime() <= WELCOME_NEW_MS)) return;
  const at = new Date(now).toISOString();
  const link = await firstLink(env.DB, user.id);
  if (await claim(env.DB, user.id, "notified_at", at)) await noteAdmins(env, `Waiting list: ${user.email}`, adminNote(brand, user.email, link, null));
  if (!env.RESEND_API_KEY || !(await claim(env.DB, user.id, "welcome_at", at))) return;
  const free = await reserveDailyLimit(env.DB, "waitlist_welcome_email", WELCOME_PER_DAY).catch(() => false);
  const out = free
    ? await platformEmailOutcome(env.RESEND_API_KEY, { to: user.email, ...janWelcome(brand, user.name, link), brand, from: `jan@${brand.mailDomain}`, fromName: "Jan", replyTo: WELCOME_REPLY_TO, textIsData: true }, `waitlist-welcome:${user.id}`)
    : "refused";
  // Not sent: free for a later thank-you page (the key keeps it to one email)
  if (out !== "sent") await env.DB.prepare(`UPDATE waitlist_contact SET welcome_at = NULL WHERE user_id = ?`).bind(user.id).run().catch(() => {});
}

/** The number they left, or null */
async function phoneOf(db: D1Database, userId: string): Promise<string | null> {
  return (await db.prepare(`SELECT phone FROM waitlist_contact WHERE user_id = ?`).bind(userId).first<{ phone: string | null }>().catch(() => null))?.phone ?? null;
}

/** The waiting list for the admins (GET /admin/api/waitlist): people with
 *  a link or a waitlist row, no company and no AI connected, newest first.
 *  terms_at, terms_version: when they last accepted the terms and which
 *  (terms-versions.ts; null: never), for Jan before a call */
type AdminRow = { email: string; name: string; brand: string | null; created_at: string; phone: string | null; phone_at: string | null; consented_at: string | null; consent_text: string | null; welcome_at: string | null; terms_at: string | null; terms_version: string | null };
export async function waitlistForAdmin(db: D1Database, limit = 500): Promise<(AdminRow & { links: string[] })[]> {
  const rows =
    (
      await db
        .prepare(
          `SELECT u.email, u.name, u.brand, u."createdAt" AS created_at, fi.links, w.phone, w.phone_at, w.consented_at, w.consent_text, w.welcome_at,
                  (SELECT t.at FROM user_terms t WHERE t.user_id = u.id AND t.status = 'accepted' ORDER BY t.at DESC, t.version_id DESC LIMIT 1) AS terms_at,
                  (SELECT t.version_id FROM user_terms t WHERE t.user_id = u.id AND t.status = 'accepted' ORDER BY t.at DESC, t.version_id DESC LIMIT 1) AS terms_version
             FROM "user" u LEFT JOIN founder_intro fi ON fi.user_id = u.id LEFT JOIN waitlist_contact w ON w.user_id = u.id
            WHERE (w.user_id IS NOT NULL OR (fi.links IS NOT NULL AND fi.links != '[]'))
              AND NOT EXISTS (SELECT 1 FROM "company" c WHERE c.user_id = u.id)
              AND NOT EXISTS (SELECT 1 FROM company_member m WHERE m.user_id = u.id)
              AND NOT EXISTS (SELECT 1 FROM mcp_grant g WHERE g.user_id = u.id AND g.revoked_at IS NULL)
            ORDER BY u."createdAt" DESC LIMIT ?`
        )
        .bind(Math.max(1, Math.min(limit, 2000)))
        .all<AdminRow & { links: string | null }>()
    ).results ?? [];
  return rows.map((r) => {
    let links: string[] = [];
    try {
      links = JSON.parse(r.links || "[]");
    } catch {}
    return { ...r, links };
  });
}

/** Their link, when their intro has none yet (the first one stays) */
async function keepLink(db: D1Database, userId: string, link: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO founder_intro (user_id, links, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT(user_id) DO UPDATE SET links = excluded.links, updated_at = excluded.updated_at WHERE founder_intro.links = '[]'`
    )
    .bind(userId, JSON.stringify([link]), new Date().toISOString())
    .run()
    .catch((e) => console.error("waitlist link not stored", String((e as Error)?.message || e).slice(0, 120)));
}

const linkKey = async (token: string) => "waitlist:" + (await sha256Hex(token));

/** An emailed sign-in link to the thank-you page was made (sign-in.ts): the
 *  address this browser gave and its first visit go with it, on the server */
export async function rememberForLink(db: D1Database, request: Request, url: URL, token: string, expiresAt: Date): Promise<void> {
  const link = waitlistGiven(request, url);
  if (!link) return;
  const now = new Date().toISOString();
  const value = JSON.stringify({ u: link, s: readFirstTouch(request.headers.get("cookie")) });
  await db
    .batch([
      db.prepare(`DELETE FROM "verification" WHERE identifier LIKE 'waitlist:%' AND "expiresAt" < ?`).bind(now),
      db.prepare(`INSERT INTO "verification" (id, identifier, value, "expiresAt", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), await linkKey(token), value, expiresAt.toISOString(), now, now)
    ])
    .catch((e) => console.error("waitlist link not kept", String((e as Error)?.message || e).slice(0, 120)));
}

/** That link was used and signed in userId: its address saved as the
 *  cookie's would be (checked again; only into an empty list), its first
 *  visit only for an account made within the hour without one; nothing for
 *  someone already in */
export async function keepFromLink(db: D1Database, token: string, userId: string): Promise<void> {
  const row = await db
    .prepare(`DELETE FROM "verification" WHERE identifier = ? AND "expiresAt" > ? RETURNING value`)
    .bind(await linkKey(token), new Date().toISOString())
    .first<{ value: string }>()
    .catch(() => null);
  if (!row) return;
  let o: { u?: unknown; s?: FirstTouch | null } = {};
  try {
    o = JSON.parse(row.value);
  } catch {
    return;
  }
  // Someone already in: nothing from a link, not even where they came from
  if (await alreadyIn(db, userId)) return;
  // Where they came from: only for an account made just now (start-flow.ts)
  if (o.s) await sourceOfNewAccount(db, userId, o.s);
  const link = waitlistUrl(o.u);
  if (link) await keepLink(db, userId, link);
}

/** They own or are in a company, or have an AI connected. A failed read: no */
async function alreadyIn(db: D1Database, userId: string): Promise<boolean> {
  const r = await db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM "company" WHERE user_id = ?1) OR EXISTS (SELECT 1 FROM company_member WHERE user_id = ?1)
          OR EXISTS (SELECT 1 FROM mcp_grant WHERE user_id = ?1 AND revoked_at IS NULL) AS x`
    )
    .bind(userId)
    .first<{ x: number }>()
    .catch((e) => (console.error("waitlist: account not read", String((e as Error)?.message || e).slice(0, 120)), null));
  return !!r?.x;
}

const see = (to: string, cookies: string[] = []) => {
  const headers = new Headers({ Location: to, "Cache-Control": "no-store" });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(null, { status: 303, headers });
};
const toSignIn = (url: URL, cookies: string[] = [], next = WAITLIST_THANKS_PATH) => see(`${SIGN_IN_PATH}?next=${encodeURIComponent(next)}`, cookies);

type LandingPage = (request: Request, url: URL, lang: Lang, form?: LandingForm) => Response;

const thanksPage = (url: URL, lang: Lang, call: Parameters<typeof waitlistThanksHTML>[1], cookies: string[] = [], status = 200) => {
  const headers = new Headers({ "Content-Type": "text/html;charset=utf-8", "Content-Language": langTag(lang), "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(brandText(waitlistThanksHTML(lang, call), brandOfHost(url.hostname)), { status, headers });
};

/** /waitlist (POST), /waitlist/thanks (GET) and /waitlist/phone (POST), or
 *  null for any other path. ctx: the emails go after the page. */
export async function handleWaitlist(request: Request, env: Env, url: URL, auth: Auth, landingPage: LandingPage, ctx?: Pick<ExecutionContext, "waitUntil">): Promise<Response | null> {
  const p = url.pathname;
  const later = async (work: Promise<void>) => (ctx ? ctx.waitUntil(work.catch(() => {})) : await work.catch(() => {}));
  if (p === WAITLIST_PHONE_PATH) {
    if (request.method !== "POST") return see(WAITLIST_THANKS_PATH);
    const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
    if (!session) return see("/");
    if (await alreadyIn(env.DB, session.user.id)) return see("/dashboard");
    const body = await request.text().catch(() => "");
    const form = new URLSearchParams(body.length <= 2000 ? body : "");
    const asked = form.get("lang");
    const lang: Lang = isLang(asked) ? asked : langOf(request);
    const raw = String(form.get("phone") || "");
    const value = raw.trim().slice(0, 30);
    const phone = waitlistPhone(raw);
    if (!phone) return thanksPage(url, lang, { error: "phone", value }, [], 400);
    // No number without the OK that the call may be recorded
    if (form.get("record") !== "1") return thanksPage(url, lang, { error: "consent", value }, [], 400);
    // Kept with the OK (when, and the box as they saw it), a few times a day
    // at most (past that, the page shows the number kept); the admins hear
    // of the first number only
    const before = await phoneOf(env.DB, session.user.id);
    if (before !== phone && !(await reserveDailyLimit(env.DB, `waitlist_phone:${session.user.id}`, PHONE_CHANGES_PER_DAY).catch(() => false))) return see(WAITLIST_THANKS_PATH);
    const at = new Date().toISOString();
    const stored = await env.DB.prepare(
      `INSERT INTO waitlist_contact (user_id, phone, phone_at, consented_at, consent_text) VALUES (?1, ?2, ?3, ?3, ?4)
       ON CONFLICT(user_id) DO UPDATE SET phone = excluded.phone, phone_at = excluded.phone_at, consented_at = excluded.consented_at, consent_text = excluded.consent_text`
    )
      .bind(session.user.id, phone, at, stringsOf(lang).landing.callRecord)
      .run()
      .then(() => true)
      .catch((e) => (console.error("waitlist phone not stored", String((e as Error)?.message || e).slice(0, 120)), false));
    // Not kept (no table yet, the database down): said, never dropped quietly
    if (!stored) return thanksPage(url, lang, { error: "failed", value }, [], 503);
    if (before === null) {
      const brand = brandOfHost(url.hostname);
      await later(firstLink(env.DB, session.user.id).then((link) => noteAdmins(env, `Waiting list: ${session.user.email} left a phone number`, adminNote(brand, session.user.email, link, phone))));
    }
    return see(WAITLIST_THANKS_PATH);
  }
  // The call block on its own (from Jan's welcome): signed in first
  if (p === WAITLIST_CALL_PATH) {
    const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
    if (!session) return toSignIn(url, [], WAITLIST_CALL_PATH);
    if (await alreadyIn(env.DB, session.user.id)) return see("/dashboard");
    return thanksPage(url, langOf(request), { phone: await phoneOf(env.DB, session.user.id) });
  }
  if (p === WAITLIST_THANKS_PATH) {
    const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
    const link = waitlistGiven(request, url);
    // Signed out: to the sign-in page with what they gave, else home
    if (!session) return link ? toSignIn(url) : see("/");
    // Someone already in (a company, or an AI connected): not a waiting
    // list's; the dashboard, nothing written
    if (await alreadyIn(env.DB, session.user.id)) return see("/dashboard", link ? [cookie(url, "", 0)] : []);
    if (link) await keepLink(env.DB, session.user.id, link);
    await later(welcomeNewSignup(env, session.user, brandOfHost(url.hostname)));
    return thanksPage(url, langOf(request), { phone: await phoneOf(env.DB, session.user.id) }, link ? [cookie(url, "", 0)] : []);
  }
  if (p !== WAITLIST_PATH) return null;
  if (request.method !== "POST") return see("/");
  const body = await request.text().catch(() => "");
  const form = new URLSearchParams(body.length <= 4000 ? body : "");
  // The hidden field: a bot. Home, nothing kept
  if (form.get(WAITLIST_HONEYPOT)) return see("/");
  const asked = form.get("lang");
  const lang: Lang = isLang(asked) ? asked : langOf(request);
  // Checked as sent; only the copy shown back is cut
  const raw = String(form.get("url") || "");
  const link = waitlistUrl(raw);
  if (!link) return landingPage(request, url, lang, { error: stringsOf(lang).landing.badUrl, url: raw.trim().slice(0, LINK_MAX) });
  const keep = waitlistCookie(url, link);
  // Signed in already: kept now, on to the thank-you page
  const session = request.headers.has("cookie") ? await auth.api.getSession({ headers: request.headers }).catch(() => null) : null;
  return session ? see(WAITLIST_THANKS_PATH, [keep]) : toSignIn(url, [keep]);
}
