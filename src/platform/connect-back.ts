// A connect that is waiting for its sign-in: someone in Claude (or another
// AI app) pressed Connect, and /oauth/authorize (mcp-oauth.ts) sent them to
// sign in first. Google and Microsoft bring them back by themselves (next).
// When the way there breaks (an emailed link, one that ran out, a sign-in
// elsewhere on the site, Google cancelled or finished too late), this
// browser's cookie still knows the connect, and the sign-in ends at the
// Allow page all the same.
//
// What it must never do, and what stops it:
// - Allow anything: the cookie only says where to go. The Allow page is made
//   there, for who is signed in then, and its button is a person's click.
// - Bring someone to a connect they didn't start. The cookie is this host's
//   alone (__Host-), so only the browser that was at /oauth/authorize has it:
//   a link someone else asked for goes to the dashboard, as before. An
//   emailed link resumes only for the address that was typed in this browser
//   (whose); one that signs in any other address ends the connect
//   (endOthers), so a link into another account never meets this one's AI
//   app. And the Allow page says whose account it is for.
// - Be planted by a link to /oauth/authorize. Opening one keeps the connect
//   only of an app whose codes can't reach a stranger: one proven to be what
//   it says (mcp-clients.ts appOf), or one at this computer's own address
//   (mcp-oauth.ts safeBack); and only a page the visitor went to, never an
//   image or a frame. Any other app's is kept once a button of the sign-in
//   page was pressed on the way to it.
// - Go anywhere else: only the request's own fields are kept, the path is
//   ours, and the request is checked again, on this host, before it is used.
// - Come back again and again: the Allow page ends it, whatever is pressed
//   there, and so does signing out; else CONNECT_BACK_SECONDS.
// The newest connect counts; one with its own tab still open goes on there.
import { authRequestOk } from "../mcp/mcp-oauth";
import { b64url } from "./encode";
import { hmac } from "./hmac";
import { hostCookie, readHostCookie } from "./key-path";
import type { Env } from "./types";

const COOKIE = "op_connect";
const AUTHORIZE = "/oauth/authorize";
/** An authorization request has no end of its own here, and the app's is
 *  minutes. Half an hour: an emailed link that ran out, and a second one */
export const CONNECT_BACK_SECONDS = 30 * 60;
/** What a browser keeps of one cookie is 4096 bytes; a longer request isn't kept */
const MAX = 3800;
/** What checkAuthRequest (mcp-oauth.ts) reads */
const FIELDS = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "resource"];

/** On the way to an AI app's Allow page */
export const isConnect = (next: string): boolean => next.split("?")[0] === AUTHORIZE;

const whose = async (env: Pick<Env, "BETTER_AUTH_SECRET">, email: string) => b64url(await hmac(env.BETTER_AUTH_SECRET, "connect-back:" + email)).slice(0, 22);

/** The path of the authorization request in `from`, only its own fields */
export function connectPath(from: URLSearchParams): string {
  const kept = new URLSearchParams();
  for (const k of FIELDS) for (const v of from.getAll(k)) kept.append(k, v);
  return `${AUTHORIZE}?${kept}`;
}

/** The cookie in its two parts: whose (or ""), and the request */
function waiting(request: Request): { who: string; asked: URLSearchParams } | null {
  const value = readHostCookie(request, COOKIE);
  const dot = value?.indexOf(".") ?? -1;
  return value && dot >= 0 ? { who: value.slice(0, dot), asked: new URLSearchParams(value.slice(dot + 1)) } : null;
}

/** The same app asks (its state and challenge are new at each Connect) */
const sameApp = (a: URLSearchParams, b: URLSearchParams) => ["client_id", "redirect_uri", "resource"].every((k) => a.get(k) === b.get(k));

/** The cookie that keeps the connect `path` (isConnect). email: the address a
 *  sign-in link was just asked for, the only one whose link resumes it.
 *  Without one, the address typed before for the same app stays (the page
 *  opened again, Google tried and cancelled, Connect pressed again) */
export async function keepConnect(request: Request, env: Pick<Env, "BETTER_AUTH_SECRET">, url: URL, path: string, email?: string): Promise<string> {
  const asked = new URLSearchParams(connectPath(new URL(path, url.origin).searchParams).split("?")[1]);
  const before = waiting(request);
  const value = `${email ? await whose(env, email) : before && sameApp(before.asked, asked) ? before.who : ""}.${asked}`;
  // (too long: none, and not an older one in its place)
  return value.length > MAX ? hostCookie(url, COOKIE, "", 0) : hostCookie(url, COOKIE, value, CONNECT_BACK_SECONDS);
}

export const hasConnect = (request: Request): boolean => !!readHostCookie(request, COOKIE);

/** The cookie's end, when there is one */
export const endConnect = (request: Request, url: URL): string[] => (hasConnect(request) ? [hostCookie(url, COOKIE, "", 0)] : []);

/** An emailed link signed in this address: a connect that wasn't waiting for it ends */
export const endOthers = async (request: Request, env: Pick<Env, "BETTER_AUTH_SECRET">, url: URL, email: string): Promise<string[]> =>
  waiting(request)?.who === (await whose(env, email)) ? [] : endConnect(request, url);

/** The path of the connect that waits in this browser, still a valid request
 *  on this host; else null. linkFor: an emailed link signs in this address */
export async function openConnect(request: Request, env: Env, url: URL, linkFor?: string): Promise<string | null> {
  const w = waiting(request);
  if (!w || (linkFor !== undefined && w.who !== (await whose(env, linkFor)))) return null;
  return (await authRequestOk(request, env, url, w.asked).catch(() => false)) ? `${AUTHORIZE}?${w.asked}` : null;
}
