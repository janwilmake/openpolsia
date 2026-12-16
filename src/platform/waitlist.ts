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
// Who is waiting (isWaiting): someone signed in without a company of their
// own, a team or a connected AI. All of them, however they signed in:
// - the first sign-in of a new account without a place of its own to go
//   (next is /dashboard) lands on the thank-you page (sign-in.ts firstStop);
//   an OAuth consent, an invite, a takeover, a payer's or a domain's page
//   goes on where it went;
// - /dashboard shows them the same block (waitlistBlock) instead of "Get
//   started", and /start sends them there (start-flow.ts). With a company,
//   a team or an AI both are as they were.
// env.WAITLIST "off" ends this: new people go through /start again.
//
// The block: the links they gave with a remove on each, one field to add
// more (several at once: parseLinks), and the call block. POST
// /waitlist/links (signed in, same origin, a plain form), at most LINKS_MAX
// of LINK_MAX characters, one address once (linkKey). Typed by strangers:
// never fetched here, escaped wherever they show, rel="noopener nofollow ugc".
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
// - Once per account, on the first time an account made within
//   WELCOME_NEW_MS sees the block (either page): a plain email from Jan
//   (jan@<the brand's mail domain>, replies to WELCOME_REPLY_TO), within a
//   daily cap, with an idempotency key. Without a link it asks for one, so
//   it waits SETTLE_MS for them to add it there (waitlistTick, the 15-minute
//   cron, which also tries again what didn't go out). And a note to the
//   admins (ADMIN_EMAILS) with the address and the links, a second one with
//   their first phone number (a later change: only in the admins' list),
//   and one when their first link came after the note (migration 0163:
//   SETTLE_MS later, with all of them, once). The admins' notes stop at ADMIN_NOTES_PER_DAY
//   (the list still has everyone). Claimed first, after the page
//   (ctx.waitUntil).
//
// In the admins' list: everyone waiting who saw the block or gave a link.
// A hidden field people leave empty (WAITLIST_HONEYPOT): filled, back
// home, nothing kept. Someone already in (a company, an AI connected) goes to
// the dashboard, nothing written. Opened inside an app (Instagram, X ...),
// the address goes along to the phone's own browser (start-flow.ts
// carryToBrowser). The address is never logged.
import { introLink, LINK_MAX, LINKS_MAX } from "./founder-intro";
import { reserveDailyLimit } from "./caps";
import { alertAdmins } from "./owner-alert";
import { WELCOME_REPLY_TO } from "./connect-welcome";
import { platformEmailOutcome } from "../capabilities/email/mail";
import type { Brand } from "./brand";
import { sha256Hex } from "./encode";
import { readFirstTouch, type FirstTouch } from "./signup-source";
import { sourceOfNewAccount } from "./start-flow";
import { brandOf, brandOfHost, brandText } from "./brand";
import type { Auth } from "./auth";
import { waitlistThanksHTML, type LandingForm, type WaitlistView } from "./pages/landing";
import { SIGN_IN_PATH } from "./sign-in";
import { isLang, langOf, langTag, stringsOf, type Lang } from "./strings";
import type { Env } from "./types";

export const WAITLIST_PATH = "/waitlist";
export const WAITLIST_THANKS_PATH = "/waitlist/thanks";
export const WAITLIST_PHONE_PATH = "/waitlist/phone";
/** Add and remove links (waitlistBlock) */
export const WAITLIST_LINKS_PATH = "/waitlist/links";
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

/** How long someone gets to add their links before the mail that names them */
export const SETTLE_MS = 10 * 60_000;

/** Whether there is a waiting list (types.ts WAITLIST) */
export const waitlistOn = (env: Pick<Env, "WAITLIST">): boolean => env.WAITLIST !== "off";

/** A note to the admins, within ADMIN_NOTES_PER_DAY; past it, skipped */
async function noteAdmins(env: WaitlistEnv, subject: string, html: string): Promise<void> {
  if (await reserveDailyLimit(env.DB, "waitlist_admin_note", ADMIN_NOTES_PER_DAY).catch(() => false)) await alertAdmins(env, subject, html);
}
/** The hidden field people leave empty (a name no autofill knows) */
export const WAITLIST_HONEYPOT = "op_hp";
const COOKIE_DAYS = 1;
const cookieName = (url: URL) => (url.protocol === "https:" ? "__Host-op_waitlist" : "op_waitlist");
/** Before an address that came from an app's browser by a code
 *  (start-flow.ts openCarried): anyone can make one, so it only fills an empty list */
const CARRIED = "~";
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
export const waitlistCookie = (url: URL, link: string, carried = false): string => cookie(url, (carried ? CARRIED : "") + link, COOKIE_DAYS * 86400);

/** The address this browser gave, checked again (the cookie comes from the browser) */
export const waitlistGiven = (request: Request, url: URL): string | null => given(request, url)?.link ?? null;
function given(request: Request, url: URL): { link: string; carried: boolean } | null {
  const raw = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${cookieName(url)}=([^;]{1,1000})`))?.[1];
  if (!raw) return null;
  try {
    const v = decodeURIComponent(raw);
    const carried = v.startsWith(CARRIED);
    const link = waitlistUrl(carried ? v.slice(CARRIED.length) : v);
    return link ? { link, carried } : null;
  } catch {
    return null;
  }
}

/** What makes two addresses one: without www, http(s) or a last slash */
export const linkKey = (link: string): string => {
  const u = new URL(link);
  return u.hostname.replace(/^www\./, "") + u.pathname.replace(/\/+$/, "") + u.search + u.hash;
};

/** One or more addresses typed or pasted at once, with spaces, commas,
 *  semicolons or new lines between them; a comma inside one (a map) stays.
 *  bad: what isn't an address, as typed. Each checked as the home page's. */
export function parseLinks(raw: string): { links: string[]; bad: string[] } {
  const parts = raw
    .slice(0, LINKS_MAX * (LINK_MAX + 2))
    .split(/\s+|[,;](?=\s|$|https?:\/\/|(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/?#,;\s]|$))/i)
    .map((p) => p.replace(/^[,;]+|[,;]+$/g, ""))
    .filter(Boolean);
  const links = new Map<string, string>();
  const bad: string[] = [];
  for (const p of parts) {
    const link = waitlistUrl(p);
    if (!link) bad.push(p);
    else if (!links.has(linkKey(link))) links.set(linkKey(link), link);
  }
  return { links: [...links.values()], bad };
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
 *  name: the account's; only a plain first name is used. Without a link it
 *  asks for one, on the page that has the field and the number */
export function janWelcome(brand: Brand, name: string | null | undefined, link: string | null): { subject: string; text: string } {
  const first = String(name || "").trim().split(/\s+/)[0] || "";
  const hey = /^\p{L}[\p{L}'-]{0,29}$/u.test(first) ? `Hey ${first},` : "Hey,";
  const site = link ? link.replace(/^https:\/\//, "").replace(/\/$/, "") : "";
  return {
    subject: "hey from jan",
    text: `${hey}

Jan here, the guy behind ${brand.name}. Saw you signed up${site ? ` with ${site}` : ""}, cool!

Curious what you're working on. ${
      link
        ? `Easiest is a quick call: grab a time here https://${brand.siteDomain}/call, or leave your number here https://${brand.siteDomain}${WAITLIST_CALL_PATH} and I'll ring you.`
        : `Got a website or socials? Drop them here: https://${brand.siteDomain}${WAITLIST_CALL_PATH}

Easiest is a quick call: grab a time here https://${brand.siteDomain}/call, or leave your number on that same page and I'll ring you.`
    }

Cheers,
Jan
`
  };
}

const escHtml = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** The admins' note: who, their links, their number */
const adminNote = (brand: Brand, email: string, links: string[], phone: string | null) =>
  `<p>On the ${escHtml(brand.name)} waiting list:</p><ul><li>Email: ${escHtml(email)}</li><li>Links: ${links.map((l) => `<a href="${escHtml(l)}" rel="noopener nofollow ugc">${escHtml(l)}</a>`).join("<br>") || "none"}</li><li>Phone: ${phone ? `${escHtml(phone)} (recording OK)` : "none yet"}</li></ul><p>The whole list: GET /admin/api/waitlist</p>`;

const listOf = (json: string | null | undefined): string[] => {
  try {
    return (JSON.parse(json || "[]") as unknown[]).filter((l): l is string => typeof l === "string");
  } catch {
    return [];
  }
};
/** Their links, the first one given first; a failed read: none */
async function linksOf(db: D1Database, userId: string): Promise<string[]> {
  return listOf((await db.prepare(`SELECT links FROM founder_intro WHERE user_id = ?`).bind(userId).first<{ links: string }>().catch(() => null))?.links);
}

/** Their list changed by `change` (null: as it is): written only over the
 *  list it was made from, so two tabs never lose each other's; false: not
 *  saved. first: it was empty and isn't now */
async function changeLinks(db: D1Database, userId: string, change: (links: string[]) => string[] | null): Promise<{ first: boolean } | false> {
  try {
    for (let i = 0; i < 5; i++) {
      const was = (await db.prepare(`SELECT links FROM founder_intro WHERE user_id = ?`).bind(userId).first<{ links: string }>())?.links ?? "[]";
      const links = listOf(was);
      const now = change(links);
      if (!now) return { first: false };
      const r = await db
        .prepare(
          `INSERT INTO founder_intro (user_id, links, updated_at) VALUES (?1, ?2, ?3)
           ON CONFLICT(user_id) DO UPDATE SET links = excluded.links, updated_at = excluded.updated_at WHERE founder_intro.links = ?4`
        )
        .bind(userId, JSON.stringify(now), new Date().toISOString(), was)
        .run();
      if (r.meta?.changes) return { first: !links.length && !!now.length };
    }
  } catch (e) {
    console.error("waitlist links not stored", String((e as Error)?.message || e).slice(0, 120));
  }
  return false;
}

/** Links added behind the ones there are, each address once, up to
 *  LINKS_MAX. full: some didn't fit. onlyEmpty: only as the first ones. A
 *  first link after the admins' note: one more note is due (waitlistTick) */
async function addLinks(db: D1Database, userId: string, links: string[], onlyEmpty = false): Promise<{ ok: boolean; full: string[] }> {
  let full: string[] = [];
  const r = await changeLinks(db, userId, (was) => {
    full = [];
    if (onlyEmpty && was.length) return null;
    const keys = new Set(was.map(linkKey));
    const now = [...was];
    for (const l of links) {
      if (keys.has(linkKey(l))) continue;
      if (now.length >= LINKS_MAX) full.push(l);
      else keys.add(linkKey(l)), now.push(l);
    }
    return now.length > was.length ? now : null;
  });
  if (r && r.first) {
    await db
      .prepare(`UPDATE waitlist_contact SET links_at = ? WHERE user_id = ? AND notified_at IS NOT NULL AND links_at IS NULL AND links_noted_at IS NULL`)
      .bind(new Date().toISOString(), userId)
      .run()
      .catch((e) => console.error("waitlist links note not due", String((e as Error)?.message || e).slice(0, 120)));
  }
  return { ok: !!r, full };
}

/** The admins have these links now: no note about them later */
const linksNoted = (db: D1Database, userId: string, at: string) =>
  db.prepare(`UPDATE waitlist_contact SET links_noted_at = ? WHERE user_id = ? AND links_noted_at IS NULL`).bind(at, userId).run().catch(() => {});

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

/** Someone waiting sees the block (the thank-you page or the dashboard):
 *  in the admins' list from now on, also without a link; a new account's
 *  welcome and note (welcomeNewSignup). Never throws. */
export async function seenWaiting(env: WaitlistEnv, user: WaitlistUser, brand: Brand, now = Date.now()): Promise<void> {
  await env.DB.prepare(`INSERT INTO waitlist_contact (user_id) VALUES (?) ON CONFLICT(user_id) DO NOTHING`).bind(user.id).run().catch(() => {});
  await welcomeNewSignup(env, user, brand, now);
}

/** A new account's first time there: the admins' note and Jan's welcome,
 *  each once per account; without a link the welcome waits (waitlistTick).
 *  Never throws. */
export async function welcomeNewSignup(env: WaitlistEnv, user: WaitlistUser, brand: Brand, now = Date.now()): Promise<void> {
  if (!(now - new Date(user.createdAt).getTime() <= WELCOME_NEW_MS)) return;
  const at = new Date(now).toISOString();
  const links = await linksOf(env.DB, user.id);
  if (await claim(env.DB, user.id, "notified_at", at)) {
    if (links.length) await linksNoted(env.DB, user.id, at);
    await noteAdmins(env, `Waiting list: ${user.email}`, adminNote(brand, user.email, links, null));
  }
  if (links.length) await sendWelcome(env, user, brand, links[0], at);
}

/** Jan's welcome, once per account */
async function sendWelcome(env: WaitlistEnv, user: Pick<WaitlistUser, "id" | "email" | "name">, brand: Brand, link: string | null, at: string): Promise<void> {
  if (!env.RESEND_API_KEY || !(await claim(env.DB, user.id, "welcome_at", at))) return;
  const free = await reserveDailyLimit(env.DB, "waitlist_welcome_email", WELCOME_PER_DAY).catch(() => false);
  const out = free
    ? await platformEmailOutcome(env.RESEND_API_KEY, { to: user.email, ...janWelcome(brand, user.name, link), brand, from: `jan@${brand.mailDomain}`, fromName: "Jan", replyTo: WELCOME_REPLY_TO, textIsData: true }, `waitlist-welcome:${user.id}`)
    : "refused";
  // Not sent: free for another try (the key keeps it to one email)
  if (out !== "sent") await env.DB.prepare(`UPDATE waitlist_contact SET welcome_at = NULL WHERE user_id = ?`).bind(user.id).run().catch(() => {});
}

/** No company, team or AI of theirs. u: the SQL of the user's id */
const WAITING_SQL = (u: string) => `NOT EXISTS (SELECT 1 FROM "company" c WHERE c.user_id = ${u})
              AND NOT EXISTS (SELECT 1 FROM company_member m WHERE m.user_id = ${u})
              AND NOT EXISTS (SELECT 1 FROM mcp_grant g WHERE g.user_id = ${u} AND g.revoked_at IS NULL)`;

/** The 15-minute cron: the welcomes that waited for a link (or didn't go
 *  out), and the notes about first links that came after the note. Only
 *  once SETTLE_MS went by, each once. */
export async function waitlistTick(env: WaitlistEnv, now = Date.now()): Promise<{ welcomes: number; notes: number }> {
  const at = new Date(now).toISOString();
  const settled = new Date(now - SETTLE_MS).toISOString();
  type Row = { id: string; email: string; name: string | null; brand: string | null; phone: string | null };
  const list = async (where: string, ...args: string[]) =>
    (await env.DB.prepare(`SELECT u.id, u.email, u.name, u.brand, w.phone FROM waitlist_contact w JOIN "user" u ON u.id = w.user_id WHERE ${where} LIMIT 50`).bind(...args).all<Row>()).results ?? [];
  // (an hour more than a new account's day: who came at the end of it)
  const welcomes = await list(`w.welcome_at IS NULL AND w.notified_at <= ?1 AND u."createdAt" > ?2 AND ${WAITING_SQL("u.id")}`, settled, new Date(now - WELCOME_NEW_MS - 3600_000).toISOString());
  for (const u of welcomes) await sendWelcome(env, u, brandOf(u.brand), (await linksOf(env.DB, u.id))[0] ?? null, at);
  let notes = 0;
  for (const u of await list(`w.links_at <= ?1 AND w.links_noted_at IS NULL`, settled)) {
    const links = await linksOf(env.DB, u.id);
    // All removed again: a next first one counts
    if (!links.length) {
      await env.DB.prepare(`UPDATE waitlist_contact SET links_at = NULL WHERE user_id = ?`).bind(u.id).run();
      continue;
    }
    await linksNoted(env.DB, u.id, at);
    await noteAdmins(env, `Waiting list: ${u.email} added links`, adminNote(brandOf(u.brand), u.email, links, u.phone));
    notes++;
  }
  return { welcomes: welcomes.length, notes };
}

/** The number they left, or null */
async function phoneOf(db: D1Database, userId: string): Promise<string | null> {
  return (await db.prepare(`SELECT phone FROM waitlist_contact WHERE user_id = ?`).bind(userId).first<{ phone: string | null }>().catch(() => null))?.phone ?? null;
}

/** The waiting list for the admins (GET /admin/api/waitlist): people with
 *  a link or a waitlist row (they saw the block), no company and no AI
 *  connected, newest first, each with all their links.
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
              AND ${WAITING_SQL("u.id")}
            ORDER BY u."createdAt" DESC LIMIT ?`
        )
        .bind(Math.max(1, Math.min(limit, 2000)))
        .all<AdminRow & { links: string | null }>()
    ).results ?? [];
  return rows.map((r) => ({ ...r, links: listOf(r.links) }));
}

const tokenKey = async (token: string) => "waitlist:" + (await sha256Hex(token));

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
      db.prepare(`INSERT INTO "verification" (id, identifier, value, "expiresAt", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), await tokenKey(token), value, expiresAt.toISOString(), now, now)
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
    .bind(await tokenKey(token), new Date().toISOString())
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
  // (asked for by whoever knew the address: only as the first one)
  if (link) await addLinks(db, userId, [link], true);
}

/** Whether they wait; null: it can't be read now */
async function readWaiting(db: D1Database, userId: string): Promise<boolean | null> {
  return db
    .prepare(`SELECT ${WAITING_SQL("?1")} AS x`)
    .bind(userId)
    .first<{ x: number }>()
    .then((r) => !!r?.x)
    .catch((e) => (console.error("waitlist: account not read", String((e as Error)?.message || e).slice(0, 120)), null));
}
/** They own or are in a company, or have an AI connected. A failed read: no */
const alreadyIn = async (db: D1Database, userId: string): Promise<boolean> => (await readWaiting(db, userId)) === false;
/** Someone on the waiting list, for /dashboard and /start. A failed read: no (as they were) */
export const isWaiting = async (env: Pick<Env, "DB" | "WAITLIST">, userId: string): Promise<boolean> => waitlistOn(env) && (await readWaiting(env.DB, userId)) === true;

/** What the block shows them */
export const waitingView = async (db: D1Database, userId: string): Promise<WaitlistView> => {
  const [phone, links] = await Promise.all([phoneOf(db, userId), linksOf(db, userId)]);
  return { phone, links };
};

const see = (to: string, cookies: string[] = []) => {
  const headers = new Headers({ Location: to, "Cache-Control": "no-store" });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(null, { status: 303, headers });
};
const toSignIn = (url: URL, cookies: string[] = [], next = WAITLIST_THANKS_PATH) => see(`${SIGN_IN_PATH}?next=${encodeURIComponent(next)}`, cookies);

/** Where the block was: back there after its forms (a name, never an address) */
const cameFrom = (form: URLSearchParams): { home: string; from?: "dashboard" } => (form.get("from") === "dashboard" ? { home: "/dashboard", from: "dashboard" } : { home: WAITLIST_THANKS_PATH });

type LandingPage = (request: Request, url: URL, lang: Lang, form?: LandingForm) => Response;

const thanksPage = (url: URL, lang: Lang, call: WaitlistView, cookies: string[] = [], status = 200) => {
  const headers = new Headers({ "Content-Type": "text/html;charset=utf-8", "Content-Language": langTag(lang), "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(brandText(waitlistThanksHTML(lang, call), brandOfHost(url.hostname)), { status, headers });
};

/** /waitlist (POST), /waitlist/thanks and /waitlist/call (GET),
 *  /waitlist/phone and /waitlist/links (POST), or null for any other path. ctx: the emails go after the page. */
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
    const { home, from } = cameFrom(form);
    const again = async (error: WaitlistView["error"], status: number) => thanksPage(url, lang, { links: await linksOf(env.DB, session.user.id), from, error, value }, [], status);
    if (!phone) return again("phone", 400);
    // No number without the OK that the call may be recorded
    if (form.get("record") !== "1") return again("consent", 400);
    // Kept with the OK (when, and the box as they saw it), a few times a day
    // at most (past that, the page shows the number kept); the admins hear
    // of the first number only
    const before = await phoneOf(env.DB, session.user.id);
    if (before !== phone && !(await reserveDailyLimit(env.DB, `waitlist_phone:${session.user.id}`, PHONE_CHANGES_PER_DAY).catch(() => false))) return see(home);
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
    if (!stored) return again("failed", 503);
    if (before === null) {
      const brand = brandOfHost(url.hostname);
      await later(
        linksOf(env.DB, session.user.id).then(async (links) => {
          if (links.length) await linksNoted(env.DB, session.user.id, at);
          await noteAdmins(env, `Waiting list: ${session.user.email} left a phone number`, adminNote(brand, session.user.email, links, phone));
        })
      );
    }
    return see(home);
  }
  // Their links: add (one or more), or remove one
  if (p === WAITLIST_LINKS_PATH) {
    if (request.method !== "POST") return see(WAITLIST_THANKS_PATH);
    const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
    if (!session) return toSignIn(url, [], WAITLIST_CALL_PATH);
    const userId = session.user.id;
    if (await alreadyIn(env.DB, userId)) return see("/dashboard");
    const body = await request.text().catch(() => "");
    const form = new URLSearchParams(body.length <= 4 * LINKS_MAX * LINK_MAX ? body : "");
    const asked = form.get("lang");
    const lang: Lang = isLang(asked) ? asked : langOf(request);
    const { home, from } = cameFrom(form);
    const again = async (error: WaitlistView["error"], value: string, status: number) => thanksPage(url, lang, { ...(await waitingView(env.DB, userId)), from, error, value }, [], status);
    const gone = form.get("remove");
    if (gone !== null) {
      const ok = await changeLinks(env.DB, userId, (was) => (was.includes(gone) ? was.filter((l) => l !== gone) : null));
      return ok ? see(home) : again("linkFailed", "", 503);
    }
    const raw = String(form.get("links") || "");
    const { links, bad } = parseLinks(raw);
    const r = links.length ? await addLinks(env.DB, userId, links) : { ok: true, full: [] };
    if (!r.ok) return again("linkFailed", raw.trim(), 503);
    if (r.full.length) return again("linkMany", "", 400);
    // What isn't an address stays in the field; the rest is added
    return bad.length || !links.length ? again("link", bad.join(" ").slice(0, LINK_MAX), 400) : see(home);
  }
  // The call block on its own (from Jan's welcome): signed in first
  if (p === WAITLIST_CALL_PATH) {
    const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
    if (!session) return toSignIn(url, [], WAITLIST_CALL_PATH);
    if (await alreadyIn(env.DB, session.user.id)) return see("/dashboard");
    await later(seenWaiting(env, session.user, brandOfHost(url.hostname)));
    return thanksPage(url, langOf(request), await waitingView(env.DB, session.user.id));
  }
  if (p === WAITLIST_THANKS_PATH) {
    const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
    const link = given(request, url);
    // Signed out: to the sign-in page with what they gave, else home
    if (!session) return link ? toSignIn(url) : see("/");
    // Someone already in (a company, or an AI connected): not a waiting
    // list's; the dashboard, nothing written
    if (await alreadyIn(env.DB, session.user.id)) return see("/dashboard", link ? [cookie(url, "", 0)] : []);
    if (link) await addLinks(env.DB, session.user.id, [link.link], link.carried);
    await later(seenWaiting(env, session.user, brandOfHost(url.hostname)));
    return thanksPage(url, langOf(request), await waitingView(env.DB, session.user.id), link ? [cookie(url, "", 0)] : []);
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
