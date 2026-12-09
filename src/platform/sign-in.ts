// Sign-in for founders and their teams: /sign-in offers Google, Microsoft
// (when its secrets are set: auth.ts) and a link emailed to an address the
// visitor types. Every founder page that needs a session sends a signed-out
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
// Asking for a link: SIGNIN_RATE (a rate limiting binding, 5 a minute) per
// IP and per address, then daily caps in D1 per IP and per address; the
// page answers the same whether the address has an account or not.
import { EMAIL_LINK_MINUTES, EMAIL_LINK_TOKEN, authBaseURL, emailLinkAddress, emailLinkAuth, googleSignInRedirect, microsoftOn, microsoftSignInRedirect, providerWords, signsInWithGoogle, type Auth } from "./auth";
import { reserveDailyLimit } from "./caps";
import { sha256Hex } from "./encode";
import { recordCountry } from "./founder-country";
import { withFirstTouch } from "./signup-source";
import type { Env } from "./types";
import { sendPlatformEmail as sendMail } from "../capabilities/email/mail";
import { CONSENT_HEADERS, signInPageHTML, teamPageHTML } from "../mcp/pages/mcp-consent";

export const SIGN_IN_PATH = "/sign-in";
export const SIGN_IN_LINK_PATH = "/sign-in/link";
/** Sign-in links (or "use Google" emails) one address gets a day from the sign-in page */
export const SIGN_IN_EMAILS_PER_ADDRESS_DAY = 5;
/** ... and one IP asks for a day, over all addresses */
export const SIGN_IN_EMAILS_PER_IP_DAY = 20;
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
    if (u.origin !== origin || u.pathname === SIGN_IN_PATH || u.pathname.startsWith(SIGN_IN_PATH + "/") || u.pathname.startsWith("/sign-out")) return HOME;
    return u.pathname + u.search;
  } catch {
    return HOME;
  }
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
const see = (to: string) => new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store" } });

/** /sign-in and /sign-in/link (GET and POST; the POSTs same-origin only,
 *  worker.ts), or null for any other path. */
export async function handleSignIn(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, auth: Auth): Promise<Response | null> {
  const p = url.pathname;
  if (p !== SIGN_IN_PATH && p !== SIGN_IN_LINK_PATH) return null;
  const m = request.method;
  if (m !== "GET" && m !== "HEAD" && m !== "POST") return pageOf("Not here", "Open the link in your browser.", 405);
  const form = m === "POST" ? await readForm(request) : null;
  const next = safeNext(form ? form.get("next") : url.searchParams.get("next"), url.origin);
  const again = { label: "Sign in", action: SIGN_IN_PATH, fields: { next } };
  if (p === SIGN_IN_LINK_PATH) return emailLinkPage(request, env, ctx, url, auth, form, next, again);

  // --- The page ---
  if (m !== "POST") {
    const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
    if (session && url.searchParams.get("switch") !== "1") return see(url.origin + next);
    // Microsoft came back without a sign-in (microsoftUserInfo: no verified email)
    const error = url.searchParams.get("failed") === "microsoft" ? "Microsoft didn't confirm an email address for that account. Use Google or an email link." : undefined;
    const html = signInPageHTML({ action: SIGN_IN_PATH, next, microsoft: microsoftOn(env), error, signedInAs: session ? String(session.user.email || "") : undefined });
    return withFirstTouch(request, url, new Response(html, { status: 200, headers: CONSENT_HEADERS }));
  }

  // --- Its buttons ---
  const via = String(form?.get("via") || "");
  if (via === "google") return (await googleSignInRedirect(auth, request, next).catch(() => null)) || pageOf("Can't sign in", "Google sign-in isn't available right now.", 503, { button: again });
  if (via === "microsoft") {
    const failed = `${SIGN_IN_PATH}?next=${encodeURIComponent(next)}&failed=microsoft`;
    return (await microsoftSignInRedirect(auth, env, request, next, { errorCallbackURL: failed }).catch(() => null)) || pageOf("Can't sign in", "Microsoft sign-in isn't available right now.", 503, { button: again });
  }
  if (via === "email") {
    const email = String(form?.get("email") || "").trim().toLowerCase();
    if (!EMAIL.test(email)) return new Response(signInPageHTML({ action: SIGN_IN_PATH, next, microsoft: microsoftOn(env), error: "That isn't an email address.", email: email.slice(0, 254) }), { status: 400, headers: CONSENT_HEADERS });
    return sendSignInEmail(request, env, url, email, next);
  }
  return see(`${SIGN_IN_PATH}?next=${encodeURIComponent(next)}`);
}

async function readForm(request: Request): Promise<URLSearchParams> {
  const body = await request.text().catch(() => "");
  return new URLSearchParams(body.length <= 8000 ? body : "");
}

/** "Email me a link": the rate limits, then one email to that address: a
 *  sign-in link, or (its account signs in with Google or Microsoft) which
 *  to use. The page says the same either way. */
async function sendSignInEmail(request: Request, env: Env, url: URL, email: string, next: string): Promise<Response> {
  const sentPage = () => pageOf("Check your email", `We emailed ${email} how to sign in. A link works ${EMAIL_LINK_MINUTES} minutes, once.`);
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const ipKey = (await sha256Hex("signin-ip:" + ip)).slice(0, 32);
  const toKey = (await sha256Hex("signin-to:" + email)).slice(0, 32);
  // A burst, per IP first (it doesn't use up the address's), then per address
  const burst = async (key: string) => !env.SIGNIN_RATE || (await env.SIGNIN_RATE.limit({ key }).catch(() => ({ success: true }))).success;
  if (!(await burst("ip:" + ipKey)) || !(await burst("to:" + toKey))) return pageOf("Too many tries", "Wait a minute, then try again.", 429);
  // A day (D1; both keys hashed: no address or IP stored)
  const day = (await reserveDailyLimit(env.DB, `signin_link_ip:${ipKey}`, SIGN_IN_EMAILS_PER_IP_DAY)) && (await reserveDailyLimit(env.DB, `signin_link_to:${toKey}`, SIGN_IN_EMAILS_PER_ADDRESS_DAY));
  if (!day) return pageOf("Too many emails", "Use the newest email, or try again tomorrow.", 429);

  // The links on the brand's own site (authBaseURL: a fixed host, never the request's)
  const { baseURL: base, brand } = authBaseURL(env, url);
  const providers = await providerWords(env.DB, email);
  let text: string[];
  if (providers) {
    text = [`${email} signs in with ${providers} here, not with an emailed link. Choose ${providers} on the sign-in page:`, `${base}${SIGN_IN_PATH}?next=${encodeURIComponent(next)}`];
  } else {
    let minted = "";
    await emailLinkAuth(env, url, (t) => (minted = t))
      .api.signInMagicLink({ body: { email }, headers: new Headers() })
      .catch((e: unknown) => console.log("sign-in link not made", String((e as Error)?.message || e).slice(0, 120)));
    if (!minted) return pageOf("Not sent", "The email didn't go out. Try again in a minute.", 503);
    text = [`Sign in as ${email}:`, `${base}${SIGN_IN_LINK_PATH}?token=${minted}&next=${encodeURIComponent(next)}`, "", `The link works ${EMAIL_LINK_MINUTES} minutes, once.`];
  }
  const sent = await sendMail(env.RESEND_API_KEY, {
    to: email,
    subject: "Sign in to OpenPolsia",
    text: ["Hi,", "", ...text, "", "Didn't ask for it? Ignore this email.", "", "OpenPolsia"].join("\n"),
    brand
  }).catch(() => false);
  if (!sent) return pageOf("Not sent", "The email didn't go out. Try again in a minute.", 503);
  return sentPage();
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
  again: { label: string; action: string; fields: Record<string, string> }
): Promise<Response> {
  const token = String((form ? form.get("token") : url.searchParams.get("token")) || "");
  const expired = () => pageOf("Link expired", `This sign-in link was used or is too old. Links work ${EMAIL_LINK_MINUTES} minutes, once.`, 410, { button: again });
  if (!EMAIL_LINK_TOKEN.test(token)) return expired();
  const email = await emailLinkAddress(env.DB, token);
  if (!email) return expired();
  // Never into an account that signs in with Google or Microsoft (checked before it is used up)
  if (await signsInWithGoogle(env.DB, email)) {
    const words = (await providerWords(env.DB, email)) || "Google";
    return pageOf(`Use ${words}`, `${email} signs in with ${words} here.`, 403, { button: again });
  }
  const now = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  const current = now ? String(now.user.email || "").toLowerCase() : "";
  if (request.method !== "POST") {
    // Signed in as that address already: on, the link left unused
    if (current === email) return see(url.origin + next);
    const other = now ? ` You're signed in as ${now.user.email}: this signs you out.` : "";
    return pageOf("Sign in?", `As ${email}.${other}`, 200, { button: { label: "Sign in", action: SIGN_IN_LINK_PATH, fields: { token, next } } });
  }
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
  const out = see(url.origin + next);
  for (const c of r!.headers.getSetCookie()) out.headers.append("Set-Cookie", c);
  return out;
}
