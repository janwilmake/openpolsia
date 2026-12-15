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
// Waiting: a founder intro with a link, no company and no connected AI.
// A hidden field people leave empty: filled, back home, nothing kept. The
// address is never logged.
import { introLink, LINK_MAX } from "./founder-intro";
import { brandOfHost, brandText } from "./brand";
import type { Auth } from "./auth";
import { waitlistThanksHTML, type LandingForm } from "./pages/landing";
import { SIGN_IN_PATH } from "./sign-in";
import { isLang, langOf, langTag, stringsOf, type Lang } from "./strings";
import type { Env } from "./types";

export const WAITLIST_PATH = "/waitlist";
export const WAITLIST_THANKS_PATH = "/waitlist/thanks";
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

/** The address this browser gave, checked again (the cookie comes from the browser) */
function given(request: Request, url: URL): string | null {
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
    const link = given(request, url);
    // Signed out: to the sign-in page with what they gave, else home
    if (!session) return link ? toSignIn(url) : see("/");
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
  if (form.get("name")) return see("/");
  const asked = form.get("lang");
  const lang: Lang = isLang(asked) ? asked : langOf(request);
  const typed = String(form.get("url") || "").trim().slice(0, LINK_MAX);
  const link = waitlistUrl(typed);
  if (!link) return landingPage(request, url, lang, { error: stringsOf(lang).landing.badUrl, url: typed });
  const keep = cookie(url, link, COOKIE_DAYS * 86400);
  // Signed in already: kept now, on to the thank-you page
  const session = request.headers.has("cookie") ? await auth.api.getSession({ headers: request.headers }).catch(() => null) : null;
  return session ? see(WAITLIST_THANKS_PATH, [keep]) : toSignIn(url, [keep]);
}
