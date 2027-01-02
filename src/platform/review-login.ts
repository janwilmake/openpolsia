// The login for app stores' reviewers: a few accounts that sign in with a
// password. OpenAI and Meta ask for a login without codes, emailed links or
// 2-step checks (Meta Muse asks for two test users), and Google asks for a
// code on a new device. Everyone else signs in as before (sign-in.ts).
//
// - Off unless the secret REVIEW_LOGIN is set: "<address> <SHA-256 of the
//   password, hex>", up to REVIEW_LOGINS_MAX of them, separated by ";" or a
//   line break, each with its own password. Only those addresses; a secret
//   with any entry not of that form is off as a whole. A secret can't be
//   read back, so a later reviewer goes in a second one of the same form,
//   REVIEW_LOGIN_2: each is read by itself, so a mistake in one leaves the
//   other's logins on, and an address in both keeps REVIEW_LOGIN's password.
// - Taking a secret away, or a new password, stops new sign-ins only: to
//   end all access, also delete that user's sessions, AI connections (90
//   days otherwise) and passkeys.
// - The password is made at random, never chosen: that is why a plain
//   SHA-256 is enough, and why a limit per IP is. One under
//   REVIEW_PASSWORD_MIN characters never signs in, also when the secret holds
//   its hash (a hash of nothing, from an empty shell variable).
// - No link or button anywhere: the reviewer types the address under Other
//   on the sign-in page, and gets a password field instead of an email.
//   Anyone who types that address sees it; it tells only that a store
//   reviewer's account exists.
// - It is an ordinary account: no admin page (those take only Google's
//   sessions, admin.ts googleSession), no rights over others' companies.
//   Never an address that signs in with Google or Microsoft, as for emailed
//   links. Keep only made-up data in it.
// - It signs in by the emailed link's own way, minted and used here at once:
//   the old session ended, a fresh token, the same terms line.
import { AGREED, CONSENT_HEADERS, reviewPasswordPageHTML } from "../mcp/pages/mcp-consent";
import { emailLinkAuth, signsInWithGoogle, type Auth } from "./auth";
import { reserveDailyLimit } from "./caps";
import { sha256Hex, timingSafeEqual } from "./encode";
import { agreeEnglish } from "./strings";
import { recordAccepted } from "./terms-versions";
import type { Env } from "./types";

/** Tries one IP (IPv6: its /64) has a day, right ones too (a store's
 *  reviewers share an office's); a burst: SIGNIN_RATE */
export const REVIEW_TRIES_PER_IP_DAY = 100;

export const REVIEW_PASSWORD_MIN = 32;

export const REVIEW_LOGINS_MAX = 4;

export type ReviewEnv = Pick<Env, "REVIEW_LOGIN" | "REVIEW_LOGIN_2">;

/** The reviewers' addresses and their passwords' hashes, of both secrets */
export const reviewLogins = (env: ReviewEnv): { email: string; hash: string }[] => [...loginsIn(env.REVIEW_LOGIN), ...loginsIn(env.REVIEW_LOGIN_2)];

/** One secret's; empty: off (also when any entry isn't of that form, an
 *  address comes twice, or there are more than REVIEW_LOGINS_MAX) */
function loginsIn(secret: string | undefined): { email: string; hash: string }[] {
  const parts = (secret ?? "").split(/[;\n]/).map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0 || parts.length > REVIEW_LOGINS_MAX) return [];
  const out: { email: string; hash: string }[] = [];
  for (const p of parts) {
    const m = /^([^\s@]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}) ([a-f0-9]{64})$/i.exec(p);
    if (!m) return [];
    const email = m[1].toLowerCase();
    if (out.some((e) => e.email === email)) return [];
    out.push({ email, hash: m[2].toLowerCase() });
  }
  return out;
}

/** The entry for that address; null: not a reviewer's (or the login is off) */
export const reviewLoginFor = (env: ReviewEnv, email: string): { email: string; hash: string } | null =>
  reviewLogins(env).find((e) => e.email === email) ?? null;

/** Whether the reviewers' login is on at all */
export const reviewLoginOn = (env: ReviewEnv): boolean => reviewLogins(env).length > 0;

export const isReviewAddress = (env: ReviewEnv, email: string): boolean => reviewLoginFor(env, email) !== null;

/** The password field for that address */
export const reviewPage = (action: string, next: string, email: string, error?: string, status = 200): Response =>
  new Response(reviewPasswordPageHTML({ action, next, email, error, agree: agreeEnglish("By signing in") }), { status, headers: CONSENT_HEADERS });

/** Its button. `ipKey`: the asker's IP, hashed (sign-in.ts); `next`: a path
 *  here (safeNext), also an AI app's consent: the reviewer typed the
 *  password in this browser, on the way there. */
export async function reviewSignIn(request: Request, env: Env, url: URL, auth: Auth, form: URLSearchParams, next: string, action: string, ipKey: string): Promise<Response> {
  const email = String(form.get("email") || "").trim().toLowerCase();
  const want = reviewLoginFor(env, email);
  const no = (error: string, status: number) => reviewPage(action, next, email.slice(0, 254), error, status);
  // (a failed read or no binding: refused)
  const burst = await Promise.resolve(env.SIGNIN_RATE?.limit({ key: "review:" + ipKey })).then((r) => r?.success === true, () => false);
  if (!burst || !(await reserveDailyLimit(env.DB, `signin_review_ip:${ipKey}`, REVIEW_TRIES_PER_IP_DAY))) return no("Too many tries. Wait a minute and try again; if it stays, try tomorrow.", 429);
  const password = String(form.get("password") || "").trim();
  const right = timingSafeEqual(await sha256Hex(password), want?.hash ?? "0".repeat(64)) && password.length >= REVIEW_PASSWORD_MIN;
  if (!want || email !== want.email || !right) return no("That password isn't right.", 403);
  if (await signsInWithGoogle(env.DB, email)) return no("This account signs in with Google or Microsoft.", 403);
  let token = "";
  const minted = emailLinkAuth(env, url, (t) => (token = t));
  await minted.api.signInMagicLink({ body: { email }, headers: new Headers() }).catch(() => null);
  const r = token ? await minted.api.magicLinkVerify({ query: { token }, headers: request.headers, returnHeaders: true }).catch(() => null) : null;
  const u = r?.response && "user" in r.response ? r.response.user : null;
  if (!u?.id) return no("Signing in didn't work. Try again.", 503);
  // The session this browser had ends: only the new one
  await auth.api.signOut({ headers: request.headers }).catch(() => null);
  if (form.get(AGREED) === "1") await recordAccepted(env.DB, u.id, "sign-in").catch((e) => console.error("terms acceptance not stored", String(e).slice(0, 120)));
  const out = new Response(null, { status: 303, headers: { Location: url.origin + next, "Cache-Control": "no-store" } });
  for (const c of r!.headers.getSetCookie()) out.headers.append("Set-Cookie", c);
  return out;
}
