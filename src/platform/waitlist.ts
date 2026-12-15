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
// list. No email goes out, to them or to us. An emailed link opened in
// another browser has no cookie: the thank-you page, no address.
//
// An emailed sign-in link (sign-in.ts) asked for on the way to the
// thank-you page carries the address (and this browser's first visit) on
// the server, so the link works in another browser or on another device:
// a row in Better Auth's "verification" table next to the link's own,
// "waitlist:" + SHA-256 of the link's token, gone with the link (15
// minutes) or once used. Never in the link itself. Used, it does what the
// cookie does (keepFromLink).
//
// Waiting: a founder intro with a link, no company and no connected AI.
// A hidden field people leave empty (WAITLIST_HONEYPOT): filled, back
// home, nothing kept. Someone already in (a company, an AI connected) goes to
// the dashboard, nothing written. Opened inside an app (Instagram, X ...),
// the address goes along to the phone's own browser (start-flow.ts
// carryToBrowser). The address is never logged.
import { introLink, LINK_MAX } from "./founder-intro";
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
const toSignIn = (url: URL, cookies: string[] = []) => see(`${SIGN_IN_PATH}?next=${encodeURIComponent(WAITLIST_THANKS_PATH)}`, cookies);

type LandingPage = (request: Request, url: URL, lang: Lang, form?: LandingForm) => Response;

/** /waitlist (POST) and /waitlist/thanks (GET), or null for any other path. */
export async function handleWaitlist(request: Request, env: Env, url: URL, auth: Auth, landingPage: LandingPage): Promise<Response | null> {
  const p = url.pathname;
  if (p === WAITLIST_THANKS_PATH) {
    const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
    const link = waitlistGiven(request, url);
    // Signed out: to the sign-in page with what they gave, else home
    if (!session) return link ? toSignIn(url) : see("/");
    // Someone already in (a company, or an AI connected): not a waiting
    // list's; the dashboard, nothing written
    if (await alreadyIn(env.DB, session.user.id)) return see("/dashboard", link ? [cookie(url, "", 0)] : []);
    if (link) await keepLink(env.DB, session.user.id, link);
    const lang = langOf(request);
    const headers = new Headers({ "Content-Type": "text/html;charset=utf-8", "Content-Language": langTag(lang), "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
    if (link) headers.append("Set-Cookie", cookie(url, "", 0));
    return new Response(brandText(waitlistThanksHTML(lang), brandOfHost(url.hostname)), { headers });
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
