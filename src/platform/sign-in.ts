// Sign-in for founders and their teams: /sign-in offers Google and, under
// Other, a link emailed to an address the visitor types and Microsoft (when
// its secrets are set: auth.ts); the home page's window has the same
// (pages/sign-in-choices.ts, pages/join.ts) and posts here. Every founder page that needs a session sends a signed-out
// visitor here (signInRedirect), with where to go after (next: a path on
// this site only, safeNext). The admin pages don't: they stay Google and a
// passkey (admin.ts).
//
// The emailed link (/sign-in/link?token=...):
// - minted by Better Auth's magic-link plugin on a server-only instance
//   (auth.ts emailLinkAuth): 32 letters, stored as its SHA-256, bound to
//   the address, EMAIL_LINK_MINUTES, consumed atomically by its first use;
// - opening it shows a button with the whole address (a mail scanner that
//   opens links uses nothing up); the button's POST (same-origin only,
//   worker.ts isCrossSiteWrite) signs in: that address's account, else a
//   new one with the address verified, as a first Google sign-in makes one
//   (no gate at sign-up; the plan's and the card's gates come later, the
//   same for every account);
// - it works in any browser, not only the one that asked for it: people
//   ask on a laptop and open their mail on a phone. A link someone else
//   asked for and sent you can only sign you in as their address, and the
//   button says which, and whom it signs out;
// - any session the browser had ends (signed out), and the new one is a
//   fresh token (no fixation);
// - an account that signs in with Google or Microsoft is never opened by a
//   link (the mailbox alone would skip that provider's 2-step checks): the
//   email says which to use instead, and the link page refuses (unused).
// - asked for in an app's browser (X, Instagram ...), where Google refuses:
//   the link goes on to /start/open/<code> (start-flow.ts carryToBrowser),
//   which brings the first visit along to the browser it opens in;
// - its page has the line about the terms too (below), and its button
//   accepts them: it may be another browser than the one that asked, or a
//   link someone else asked for;
// - where it goes after: only a few pages (linkNext: the dashboard, the
//   account, an invite, a transfer, /start), never an OAuth consent or any other
//   page a link someone else asked for could carry you to. The browser that
//   started an OAuth connection, and asked for the link, goes back to it by
//   its own cookie (connect-back.ts); any other starts it again from the AI
//   app, signed in.
// Every sign-in without a place of its own to go (goesHome) ends at a
// connection that waits in this browser, when there is one (openConnect).
// The way in (signup-source.ts entry): each button here (Google, Microsoft,
// an emailed link) puts one word for how the visitor got here into the
// first-visit cookie (entryOf), and the account it makes keeps the last one.
// From where it goes after (next), what the home page's field left (a link
// in the waiting list's cookie) and the page's own word (WAY_FIELD: the
// window's script, or ?way= on this page): see entryOf. An emailed link
// that makes an account in a browser without that word:
// "email-link-other-browser".
// A few addresses may sign in with a password, for app stores' reviewers,
// when REVIEW_LOGIN or REVIEW_LOGIN_2 names them: review-login.ts.
// The terms: under every way in, on the page itself (also as a step of "Get
// started", inside an app's browser, and on the emailed link's page): "By
// signing in you accept our Terms and confirm you're 18+ · Privacy policy"
// (the DPA is part of the terms; the privacy policy is a link to read). When the sign-in completes, the version in
// force is stored as accepted by that account, new or existing ("sign-in",
// terms-versions.ts): by the callback for Google and Microsoft (auth.ts
// signInPageAuth), by the link's button here. Only from a page that showed
// the line (AGREED). Wherever the page was asked for (the dashboard, the
// waiting list, an OAuth consent, a payer's or a domain's page), the line is
// there. Apps' visitors never come here (app-auth.ts).
// No line or box about emails (Jan, 18 Dec).
// Asking for a link (all counted by IP, an IPv6 address by its /64; the
// keys hashed): SIGNIN_RATE (a rate limiting binding, 5 a minute) per IP
// and per address from that IP; a day, per IP and per address from that
// IP (429: these count only the asker's own tries, so nobody else can use
// up an address's), then in all (DAILY_CAPS.signin_email; 80% alerts the
// owner). The limiter fails closed. Then the page answers at once, the
// same for every address: whether it has an account, the link and the
// email happen after (waitUntil), so neither the answer nor its time
// tells. Per address over all IPs, SIGN_IN_EMAILS_PER_ADDRESS_DAY only
// stops sending (the same page).
import { EMAIL_LINK_MINUTES, EMAIL_LINK_TOKEN, authBaseURL, emailLinkAddress, emailLinkAuth, googleSignInRedirect, microsoftOn, microsoftSignInRedirect, providerWords, signInPageAuth, signsInWithGoogle, type Auth } from "./auth";
import { DAILY_CAPS, capDay, reserveDailyLimit } from "./caps";
import { boundTo, linkCompany } from "./invite-link";
import { endOthers, isConnect, keepConnect, openConnect } from "./connect-back";
import { BACK_PATH, waitingPath } from "./key-path";
import { D1ReadOnlyError, isReadOnlyDb } from "./db-read-only";
import { alertOwner } from "./owner-alert";
import { sha256Hex } from "./encode";
import { isReviewAddress, reviewLoginOn, reviewPage, reviewSignIn } from "./review-login";
import { recordCountry } from "./founder-country";
import { FOR_INTERVIEW, START_PATH, carryToBrowser, countField, countStart, firstVisit, inAppOf, isOpenPath, isStartPath } from "./start-flow";
import { signInMessageHTML, signInStepHTML } from "./pages/start-pages";
import { FROM_FIELD, WAY_FIELD } from "./pages/sign-in-choices";
import { entryName, readFirstTouch, recordEntry, withEntry } from "./signup-source";
import { agreeHTML, fill, langOf, langSwitch, langTag, stringsOf, type Lang, type Strings } from "./strings";
import { recordAccepted } from "./terms-versions";
import { WAITLIST_THANKS_PATH, keepFromLink, rememberForLink, takesLink, waitlistGiven } from "./waitlist";
import { waitlistOn, type Env } from "./types";
import { FIRST_RUN_PATH } from "./first-run";
import { brandOfHost } from "./brand";
import { sendPlatformEmail as sendMail } from "../capabilities/email/mail";
import { AGREED, CONSENT_HEADERS, signInPageHTML, teamPageHTML } from "../mcp/pages/mcp-consent";

export const SIGN_IN_PATH = "/sign-in";
export const SIGN_IN_LINK_PATH = "/sign-in/link";
/** Sign-in emails (a link, or "use Google") one IP (IPv6: its /64) asks
 *  for one address a day; more: 429, to that IP only */
export const SIGN_IN_EMAILS_PER_ADDRESS_IP_DAY = 5;
/** ... one IP asks for a day, over all addresses */
export const SIGN_IN_EMAILS_PER_IP_DAY = 20;
/** ... one address gets a day, over all IPs; more: not sent, the same page */
export const SIGN_IN_EMAILS_PER_ADDRESS_DAY = 20;
const EMAIL = /^[^\s@<>(),;:"\[\]]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$/;
const HOME = "/dashboard";

/** Where to go after signing in: a path on this site (its query kept),
 *  else /dashboard. Refused: absolute and protocol-relative addresses,
 *  backslashes and control characters (a browser drops tabs and newlines,
 *  so "/\t/evil.example" would become "//evil.example"), and the sign-in
 *  pages themselves. */
export function safeNext(raw: string | null | undefined, origin: string): string {
  const s = String(raw ?? "");
  if (!s.startsWith("/") || s.startsWith("//") || s.length > 4000 || /[\\\u0000-\u001f\u007f]/.test(s)) return HOME;
  try {
    const u = new URL(s, origin);
    // After parsing too: dot segments can make "//" ("/.//evil.example",
    // "/a/..//", "/%2e//"), which a browser takes as another host
    if (u.origin !== origin || u.pathname.startsWith("//") || u.pathname === SIGN_IN_PATH || u.pathname.startsWith(SIGN_IN_PATH + "/") || u.pathname.startsWith("/sign-out")) return HOME;
    return u.pathname + u.search;
  } catch {
    return HOME;
  }
}

/** Where an emailed link may go after signing in: the dashboard (a
 *  company's page), the account, an invite, a transfer or a step of the
 *  start flow (start-flow.ts), paying for a company (payer.ts, from an
 *  email) or the waiting list's thank-you page or call block (waitlist.ts), without a query;
 *  anything else (an OAuth consent, an approval) is the dashboard. */
const LINK_NEXT = [/^\/waitlist\/(?:thanks|call)$/, /^\/start\/(?:interview|plan)$/, /^\/dashboard(?:\/[A-Za-z0-9_-]{1,80}){0,2}$/, /^\/account$/, /^\/invite\/opiv_[A-Za-z0-9_-]{43}$/, /^\/transfer\/opxf_[A-Za-z0-9_-]{43}$/, /^\/pay\/[\w-]{1,100}$/];
export function linkNext(raw: string | null | undefined, origin: string): string {
  const next = safeNext(raw, origin);
  return LINK_NEXT.some((re) => re.test(next)) || isStartPath(next) ? next : HOME;
}

/** Where the first sign-in of a new account goes when it has no place of its
 *  own to go (the dashboard): the interview with their own AI (first-run.ts;
 *  until 18 Dec 2026 the waiting list's page, waitlist.ts). Every
 *  later one: where it was going. (An emailed link for someone on their way
 *  to a page linkNext doesn't allow goes to the dashboard, which tells them
 *  to go back there: OWN.) */
/** In an emailed link whose next became the dashboard: they were on their way
 *  to an AI app's consent ("1") or another page of their own ("page"). The
 *  dashboard says so (account-pages.ts NOTICES) instead of the waiting list */
const OWN = /^(?:1|page)$/;
const ownOf = (next: string): string => (next.split("?")[0] === HOME ? "" : next.startsWith("/oauth/") ? "1" : "page");
const firstStop = (env: Env, next: string): string | undefined => (next.split("?")[0] === HOME && waitlistOn(env) ? FIRST_RUN_PATH : undefined);

/** No place of its own to go: a connect that waits in this browser may have it (connect-back.ts) */
const goesHome = (next: string): boolean => next === HOME || next === FIRST_RUN_PATH;

/** The page's own word (WAY_FIELD): the nav's Sign in, a door page's form */
const PAGE_WAY = /^(?:nav-signin|door-[a-z0-9-]{1,40})$/;
/** ?way= or the field, when it is one */
const pageWay = (v: string | null | undefined): string | undefined => (PAGE_WAY.test(v ?? "") ? v! : undefined);

/** The way in of a sign-in to `next` (signup-source.ts entry). way: the
 *  page's word; fromField: the address came from the home page's field;
 *  givenLink: this browser gave a link in the home or a door page's field
 *  (the waiting list's cookie); client: the AI app whose connect opened it */
export function entryOf(next: string, o: { way?: string | null; fromField?: boolean; givenLink?: boolean; client?: string | null } = {}): string {
  const path = next.split("?")[0];
  const way = pageWay(o.way) ?? "";
  if (o.fromField) return "home-field-email";
  if (path.startsWith("/oauth/")) return entryName(o.client) ? `ai-consent:${entryName(o.client)}` : "ai-consent";
  if (path.startsWith("/invite/")) return "invite";
  if (path.startsWith("/transfer/")) return "takeover";
  if (path === FIRST_RUN_PATH) return o.givenLink ? "home-field-link" : way || "interview";
  if (path === WAITLIST_THANKS_PATH) return way || "door";
  if (isOpenPath(path)) return "in-app";
  if (path === START_PATH || isStartPath(path)) return "start";
  if (path === HOME) return way || "signin-page";
  return `page-${entryName(path.split("/")[1]) || "home"}`;
}

/** The key an IP is counted by: an IPv6 address by its /64 */
export function ipPrefix(ip: string): string {
  const v = ip.trim().toLowerCase().split("%")[0];
  if (!v.includes(":")) return v;
  const [head, tail] = v.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const full = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "") || "0").join(":") + "::/64";
}

/** A signed-out visitor of `next` (a path here): on to the sign-in page,
 *  then back. switchAccount: the page also for someone signed in (as
 *  another account than the page wants). */
export function signInRedirect(request: Request, next: string, opts: { switchAccount?: boolean } = {}): Response {
  const origin = new URL(request.url).origin;
  const to = new URL(SIGN_IN_PATH, origin);
  to.searchParams.set("next", safeNext(next, origin));
  if (opts.switchAccount) to.searchParams.set("switch", "1");
  return new Response(null, { status: 302, headers: { Location: to.toString(), "Cache-Control": "no-store" } });
}

const pageOf = (title: string, line: string, status = 200, extra: Partial<Parameters<typeof teamPageHTML>[0]> = {}) =>
  new Response(teamPageHTML({ title, line, ...extra }), { status, headers: CONSENT_HEADERS });
type Words = Strings["signIn"];
/** Where a page here is shown: from a step of "Get started" (next) it looks
 *  like the steps (start-pages.ts) */
interface At {
  lang: Lang;
  url: URL;
  next: string;
  /** The company of the invite link they come from (invite-link.ts) */
  joining?: string | null;
}
/** A message page here: two of the sign-in texts, in the visitor's language */
const say = ({ lang, url, next }: At, title: keyof Words, line: keyof Words, status: number, vars: Record<string, string> = {}, button?: Parameters<typeof teamPageHTML>[0]["button"], more = "", agree?: string) => {
  const s = stringsOf(lang).signIn;
  const o = { title: fill(s[title], vars), line: fill(s[line], vars) + (more && ` ${more}`), button, agree };
  if (isStartPath(next)) return new Response(signInMessageHTML({ brand: brandOfHost(url.hostname), lang, path: next }, o), { status, headers: CONSENT_HEADERS });
  return pageOf(o.title, o.line, status, { lang: langTag(lang), button, agree });
};
/** The sign-in page, as a step of "Get started" or on its own */
const signInPage = (request: Request, env: Env, { lang, url, next, joining }: At, o: { error?: string; email?: string; fromField?: boolean; signedInAs?: string; chooseAccount?: boolean; way?: string }): string => {
  const v = { action: SIGN_IN_PATH, next, microsoft: microsoftOn(env), brand: brandOfHost(url.hostname), lang, joining, ...o };
  if (!isStartPath(next)) return signInPageHTML(v);
  const path = `${SIGN_IN_PATH}?next=${encodeURIComponent(next)}${o.signedInAs ? "&switch=1" : ""}`;
  return signInStepHTML({ ...v, path }, { ...v, back: startBack(next) });
};
const minutes = { minutes: String(EMAIL_LINK_MINUTES) };
const see = (to: string) => new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store" } });

/** /sign-in and /sign-in/link (GET and POST; the POSTs same-origin only,
 *  worker.ts), or null for any other path. */
export async function handleSignIn(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, auth: Auth): Promise<Response | null> {
  const p = url.pathname;
  if (p !== SIGN_IN_PATH && p !== SIGN_IN_LINK_PATH) return null;
  const m = request.method;
  if (m !== "GET" && m !== "HEAD" && m !== "POST") return pageOf("Not here", "Open the link in your browser.", 405);
  const switched = p === SIGN_IN_PATH ? langSwitch(request, url) : null;
  if (switched) return switched;
  const lang = langOf(request);
  const s = stringsOf(lang).signIn;
  const form = m === "POST" ? await readForm(request) : null;
  const asked = safeNext(form ? form.get("next") : url.searchParams.get("next"), url.origin);
  // (a sign-in that failed at Microsoft comes back without the link's key: key-path.ts)
  // (... or without any next, its state gone: a connect this browser has open, connect-back.ts)
  const lost = m !== "POST" && p === SIGN_IN_PATH && url.searchParams.has("failed") && !url.searchParams.has("next");
  // (... only for who is signed out: a session that came meanwhile may not be who started it)
  const session = m === "POST" || p !== SIGN_IN_PATH ? null : await auth.api.getSession({ headers: request.headers }).catch(() => null);
  const next = (asked === BACK_PATH ? waitingPath(request) : lost && !session ? await openConnect(request, env, url) : null) ?? asked;
  const at: At = { lang, url, next, joining: p === SIGN_IN_PATH ? await linkCompany(env.DB, next) : null };
  const again = { label: s.title, action: SIGN_IN_PATH, fields: { next } };
  if (p === SIGN_IN_LINK_PATH) return emailLinkPage(request, env, ctx, url, auth, form, linkNext(next, url.origin), again, lang);

  // --- The page ---
  if (m !== "POST") {
    if (session && url.searchParams.get("switch") !== "1") return see(url.origin + next);
    // Inside X, Instagram ...: Google refuses there; out to the phone's own
    // browser, with what this one had (start-flow.ts carryToBrowser)
    const out = session ? null : await carryToBrowser(request, env, url, next);
    if (out) return see(out);
    // Google or Microsoft came back without a sign-in: Microsoft confirmed no
    // email (microsoftUserInfo), else it was cancelled or took too long
    const failed = url.searchParams.get("failed");
    const why = url.searchParams.get("error");
    const error = failed === "microsoft" && (!why || why === "unable_to_get_user_info") ? s.microsoftFailed : failed === "google" || failed === "microsoft" ? fill(s.notFinished, { provider: failed === "google" ? "Google" : "Microsoft" }) : undefined;
    // switch=1 (another account asked for): Google's account chooser too
    const html = signInPage(request, env, at, { error, signedInAs: session ? String(session.user.email || "") : undefined, chooseAccount: url.searchParams.get("switch") === "1", way: pageWay(url.searchParams.get(WAY_FIELD)) });
    return firstVisit(request, env, ctx, url, new Response(html, { status: 200, headers: CONSENT_HEADERS }));
  }

  // --- Its buttons ---
  let via = String(form?.get("via") || "");
  // The platform's D1 read-only for a few minutes (db-read-only.ts): no
  // sign-in can be saved, so the 503 that says why (entry.ts), not "too many"
  if (isReadOnlyDb(env.DB) && ["google", "microsoft", "email"].includes(via)) throw new D1ReadOnlyError();
  // An email address typed in the home page's website field (pages/join.ts),
  // going on with it: this page with Other open and the address in it, in an
  // answer to a POST (never in a web address). In an app's browser, where
  // the rest here doesn't work: the link at once
  const fromField = form?.get(FROM_FIELD) === "email";
  const way = pageWay(form?.get(WAY_FIELD));
  if (via === "other") {
    if (!inAppOf(request)) return new Response(signInPage(request, env, at, { email: String(form?.get("email") || "").trim().slice(0, 254), fromField, way }), { status: 200, headers: CONSENT_HEADERS });
    via = "email";
  }
  // From Start (start-flow.ts): the step counted, no one named
  if ((next === START_PATH || next === FIRST_RUN_PATH) && (via === "google" || via === "microsoft" || via === "email")) ctx.waitUntil(countStart(env.DB, "signin", { detail: next === FIRST_RUN_PATH ? `${FOR_INTERVIEW}-${via}` : via, brand: brandOfHost(url.hostname), lang, request }));
  // Under the line about the terms: kept with the sign-in, stored when it completes
  if (form?.get(AGREED) === "1" && (via === "google" || via === "microsoft")) auth = signInPageAuth(env, url);
  // The way in, with the button's answer (an account it makes keeps it)
  const entry = entryOf(next, { way, fromField, givenLink: !!waitlistGiven(request, url), client: readFirstTouch(request.headers.get("cookie"))?.c });
  // Where it ends: without a place of its own to go, at the connect this
  // browser has open (the counts and the way in above stay the page's)
  const to = (goesHome(next) && (await openConnect(request, env, url))) || next;
  const kept = isConnect(to) ? await keepConnect(request, env, url, to, via === "email" ? String(form?.get("email") || "").trim().toLowerCase() : undefined) : null;
  const mark = (res: Response) => {
    const out = withEntry(request, url, res, entry);
    if (kept) out.headers.append("Set-Cookie", kept);
    return out;
  };
  const failed = (provider: string) => ({ errorCallbackURL: `${SIGN_IN_PATH}?next=${encodeURIComponent(to)}&failed=${provider}`, newUserURL: firstStop(env, to) });
  if (via === "google") return mark((await googleSignInRedirect(auth, request, to, { selectAccount: form?.get("switch") === "1", ...failed("google") }).catch(() => null)) || say(at, "cant", "cantUse", 503, { provider: "Google" }, again));
  if (via === "microsoft") return mark((await microsoftSignInRedirect(auth, env, request, to, failed("microsoft")).catch(() => null)) || say(at, "cant", "cantUse", 503, { provider: "Microsoft" }, again));
  if (via === "email") {
    const email = String(form?.get("email") || "").trim().toLowerCase();
    // (the page in an app's browser shows it: start-flow.ts)
    if (!EMAIL.test(email) && isOpenPath(next)) return see(`${next}?e=1`);
    if (!EMAIL.test(email)) return new Response(signInPage(request, env, at, { error: s.badEmail, email: email.slice(0, 254), fromField, way }), { status: 400, headers: CONSENT_HEADERS });
    // The app stores' reviewers: a password instead of an email (review-login.ts)
    if (isReviewAddress(env, email)) return reviewPage(SIGN_IN_PATH, next, email);
    if (fromField) ctx.waitUntil(countField(env.DB, request, brandOfHost(url.hostname), lang, ["email-signin"]));
    const sent = mark(await sendSignInEmail(request, env, ctx, url, email, next, lang, entry, !!kept));
    // Join pressed before (invite-link.ts): for this address only from now on
    const bound = await boundTo(request, env, url, email);
    if (bound) sent.headers.append("Set-Cookie", bound);
    return sent;
  }
  if (via === "review" && reviewLoginOn(env)) return reviewSignIn(request, env, url, auth, form!, to, SIGN_IN_PATH, await ipKeyOf(request));
  return see(`${SIGN_IN_PATH}?next=${encodeURIComponent(next)}`);
}

/** The asker's IP, hashed, as the limits here count it */
const ipKeyOf = async (request: Request) => (await sha256Hex("signin-ip:" + ipPrefix(request.headers.get("cf-connecting-ip") || "unknown"))).slice(0, 32);

/** The sign-in page as a step of "Get started": back to the home page */
const startBack = (next: string) => (next === START_PATH ? "/" : undefined);

async function readForm(request: Request): Promise<URLSearchParams> {
  const body = await request.text().catch(() => "");
  return new URLSearchParams(body.length <= 8000 ? body : "");
}

/** "Email me a link": the asker's limits, then the same page at once; the
 *  email (a sign-in link, or, when its account signs in with Google or
 *  Microsoft, which to use) goes out after the answer (waitUntil). */
async function sendSignInEmail(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, email: string, next: string, lang: Lang, entry: string, connecting: boolean): Promise<Response> {
  const at: At = { lang, url, next };
  const ip = ipPrefix(request.headers.get("cf-connecting-ip") || "unknown");
  const hash = async (s: string) => (await sha256Hex(s)).slice(0, 32);
  const ipKey = await ipKeyOf(request);
  const pairKey = await hash(`signin-to-from:${email}|${ip}`);
  const toKey = await hash("signin-to:" + email);
  // A burst (the binding; none, or an error: refused)
  const burst = async (key: string) => {
    if (!env.SIGNIN_RATE) return false;
    try {
      return (await env.SIGNIN_RATE.limit({ key })).success === true;
    } catch (e) {
      console.log("sign-in rate limit failed", String(e).slice(0, 120));
      return false;
    }
  };
  if (!(await burst("ip:" + ipKey)) || !(await burst("pair:" + pairKey))) return say(at, "triesTitle", "tries", 429);
  // A day, the asker's own tries (D1 fails: refused)
  const day = (await reserveDailyLimit(env.DB, `signin_link_ip:${ipKey}`, SIGN_IN_EMAILS_PER_IP_DAY)) && (await reserveDailyLimit(env.DB, `signin_link_pair:${pairKey}`, SIGN_IN_EMAILS_PER_ADDRESS_IP_DAY));
  if (!day) return say(at, "emailsTitle", "emails", 429);
  // In all
  const cap = DAILY_CAPS.signin_email;
  if (!(await reserveDailyLimit(env.DB, "signin_email", cap))) {
    ctx.waitUntil(
      alertOwner(env, "signin_email_cap", "Sign-in emails: the daily cap is reached", `<p>All ${cap} sign-in emails for today went out; the sign-in page says to use Google or Microsoft until tomorrow (UTC). Raise DAILY_CAPS.signin_email (src/platform/caps.ts) if this is real use.</p>`).catch(() => false)
    );
    return say(at, "pausedTitle", "paused", 503, {}, { label: stringsOf(lang).signIn.title, action: SIGN_IN_PATH, fields: { next } });
  }
  ctx.waitUntil(emailSignIn(env, url, email, toKey, linkNext(next, url.origin), lang, request, ownOf(next), entry).catch((e) => console.log("sign-in email failed", String((e as Error)?.message || e).slice(0, 120))));
  const s = stringsOf(lang).signIn;
  return say(at, "sentTitle", "sent", 200, { email, ...minutes }, undefined, next === START_PATH || connecting ? s.sameBrowser : isOpenPath(next) ? s.inAppSent : "");
}

/** After the answer: the address's own daily limit (over it: nothing
 *  sent), the 80% alert, then the email. */
async function emailSignIn(env: Env, url: URL, email: string, toKey: string, next: string, lang: Lang, request: Request, own: string, entry: string): Promise<void> {
  if (!(await reserveDailyLimit(env.DB, `signin_link_to:${toKey}`, SIGN_IN_EMAILS_PER_ADDRESS_DAY))) return;
  const cap = DAILY_CAPS.signin_email;
  const used = Number(
    await env.DB.prepare(`SELECT n FROM daily_cap WHERE day = ? AND kind = 'signin_email'`)
      .bind(capDay())
      .first<number>("n")
      .catch(() => 0)
  );
  if (used >= Math.ceil(cap * 0.8)) {
    await alertOwner(env, "signin_email_80", "Sign-in emails: 80% of today's cap", `<p>${used} of ${cap} sign-in emails for today went out. At ${cap} the sign-in page says to use Google or Microsoft until tomorrow (UTC). Raise DAILY_CAPS.signin_email (src/platform/caps.ts) if this is real use.</p>`).catch(() => false);
  }
  // The links on the brand's own site (authBaseURL: a fixed host, never the request's)
  const { baseURL: base, brand } = authBaseURL(env, url);
  const providers = await providerWords(env.DB, email, stringsOf(lang).signIn.or);
  // Named OpenPolsia: sendMail puts the brand's name in
  const t = (k: keyof Strings["mail"]) => fill(stringsOf(lang).mail[k], { brand: "OpenPolsia", email, provider: providers ?? "", ...minutes });
  let text: string[], link: string;
  if (providers) {
    link = `${base}${SIGN_IN_PATH}?next=${encodeURIComponent(next)}`;
    text = [t("use"), link];
  } else {
    let minted = "";
    await emailLinkAuth(env, url, (t) => (minted = t))
      .api.signInMagicLink({ body: { email }, headers: new Headers() })
      .catch((e: unknown) => console.log("sign-in link not made", String((e as Error)?.message || e).slice(0, 120)));
    if (!minted) return;
    // On the way to the waiting list's thank-you page: its address goes with
    // the link on the server, for another browser (waitlist.ts)
    if (takesLink(next)) await rememberForLink(env.DB, request, url, minted, new Date(Date.now() + EMAIL_LINK_MINUTES * 60_000), entry);
    link = `${base}${SIGN_IN_LINK_PATH}?token=${minted}&next=${encodeURIComponent(next)}${own && next === HOME ? `&own=${own}` : ""}`;
    text = [t("as"), link, "", t("works")];
  }
  const sent = await sendMail(env.RESEND_API_KEY, {
    to: email,
    subject: t("subject"),
    text: [t("hi"), "", ...text, "", t("ignore"), "", "OpenPolsia"].join("\n"),
    look: { links: [{ url: link, button: stringsOf(lang).signIn.title, full: true }], lang: langTag(lang) },
    brand
  }).catch(() => false);
  if (!sent) console.log("sign-in email not sent");
}

/** The emailed link: GET shows whom it signs in (nothing used); the
 *  button's POST uses it up and signs in. */
async function emailLinkPage(
  request: Request,
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  url: URL,
  auth: Auth,
  form: URLSearchParams | null,
  next: string,
  again: { label: string; action: string; fields: Record<string, string> },
  lang: Lang
): Promise<Response> {
  const at: At = { lang, url, next };
  const token = String((form ? form.get("token") : url.searchParams.get("token")) || "");
  // On the way to an AI app's consent: Sign in here goes back there, in the browser it began in
  const own = (next === HOME && OWN.exec((form ? form.get("own") : url.searchParams.get("own")) || "")?.[0]) || "";
  const retry = async () => ({ ...again, fields: { next: (own === "1" && (await openConnect(request, env, url))) || again.fields.next } });
  const expired = async () => say(at, "expiredTitle", "expired", 410, minutes, await retry());
  const now = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  // Opened again by someone signed in (the email as their way in: 17 Dec
  // 2026, four times in a quarter of an hour): on to the page, as /sign-in
  // itself does. The link signs no one in
  const onward = url.origin + next + (own ? `?own=${own}` : "");
  const dead = () => (now && request.method !== "POST" ? see(onward) : expired());
  if (!EMAIL_LINK_TOKEN.test(token)) return dead();
  const email = await emailLinkAddress(env.DB, token);
  if (!email) return dead();
  // Never into an account that signs in with Google or Microsoft (checked before it is used up)
  if (await signsInWithGoogle(env.DB, email)) {
    const words = (await providerWords(env.DB, email, stringsOf(lang).signIn.or)) || "Google";
    return say(at, "useTitle", "use", 403, { email, provider: words }, await retry());
  }
  // The connect this browser asked this very link for (connect-back.ts)
  const connect = goesHome(next) ? await openConnect(request, env, url, email) : null;
  const current = now ? String(now.user.email || "").toLowerCase() : "";
  if (request.method !== "POST") {
    // Signed in as that address already: on, the link left unused
    if (current === email) return see(connect ? url.origin + connect : onward);
    const s = stringsOf(lang).signIn;
    const other = now ? fill(s.signsOut, { email: String(now.user.email || "") }) : "";
    return say(at, "confirmTitle", "confirm", 200, { email }, { label: s.title, action: SIGN_IN_LINK_PATH, fields: { token, next, ...(own ? { own } : {}) } }, other, agreeHTML(lang, s.agree));
  }
  const known = await env.DB.prepare(`SELECT 1 AS x FROM "user" WHERE lower(email) = ?`).bind(email).first().catch(() => true);
  const r = await emailLinkAuth(env, url, () => {})
    .api.magicLinkVerify({ query: { token }, headers: request.headers, returnHeaders: true })
    .catch(() => null);
  const res = r?.response;
  const u = res && "user" in res ? res.user : null;
  if (!res || !u?.id || !("token" in res)) return expired();
  // (checked above: a session for any other address ends at once, no cookies)
  if (String(u.email || "").toLowerCase() !== email) {
    await env.DB.prepare(`DELETE FROM "session" WHERE token = ?`).bind(String(res.token)).run().catch(() => null);
    return expired();
  }
  // The session this browser had ends: only the new one, a fresh token
  if (now) await auth.api.signOut({ headers: request.headers }).catch(() => null);
  ctx.waitUntil(recordCountry(env.DB, u.id, request));
  // The link's page showed the line about the terms, above this button's POST
  if (form!.get(AGREED) === "1") await recordAccepted(env.DB, u.id, "sign-in").catch((e) => console.error("terms acceptance not stored", String(e).slice(0, 120)));
  // A waiting list's address that came with the link (waitlist.ts)
  if (takesLink(next)) await keepFromLink(env.DB, token, u.id);
  // A new account in a browser that didn't ask for the link (no way in
  // came with it): said so
  if (!known && !readFirstTouch(request.headers.get("cookie"))?.w) await recordEntry(env.DB, u.id, "email-link-other-browser");
  const out = see(connect ? url.origin + connect : own ? onward : url.origin + ((!known && firstStop(env, next)) || next));
  for (const c of r!.headers.getSetCookie()) out.headers.append("Set-Cookie", c);
  // A connect that didn't wait for this address isn't this account's
  for (const c of await endOthers(request, env, url, email)) out.headers.append("Set-Cookie", c);
  return out;
}
