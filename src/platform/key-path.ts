// A path that holds a link's key (/invite/<token>, /transfer/<token>) while
// its visitor signs in. The key is stored only as a hash, so it must not
// reach a database on the way either:
// - Google and Microsoft: Better Auth stores where to go after in its
//   "verification" table. It gets BACK_PATH; the path itself waits in this
//   browser's cookie (auth.ts googleSignInRedirect, microsoftSignInRedirect);
// - out of an app's browser: start_carry (start-flow.ts) has it sealed with
//   the code of the visitor's own link, of which it keeps only a hash.
import { b64url, fromB64url, sha256 } from "./encode";

/** Back from the sign-in: on to the path in the cookie (mcp-members.ts handleInviteLink) */
export const BACK_PATH = "/invite/back";
/** As long as Better Auth's own state of a sign-in, and a bit */
const BACK_SECONDS = 15 * 60;
const KEY_PATH = /^\/(?:invite\/opiv|transfer\/opxf)_[A-Za-z0-9_-]{43}$/;

/** The path without its query, when it holds a key */
export const keyPath = (next: string): string | null => {
  const p = next.split("?")[0];
  return KEY_PATH.test(p) ? p : null;
};

/** One of our own cookies: this host only, no script reads it */
export const hostCookie = (url: URL, name: string, value: string, seconds: number): string => {
  const https = url.protocol === "https:";
  return `${https ? "__Host-" : ""}${name}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Lax${https ? "; Secure" : ""}`;
};
export const readHostCookie = (request: Request, name: string): string | null => {
  const full = `${new URL(request.url).protocol === "https:" ? "__Host-" : ""}${name}=`;
  // (only the spaces and tabs a cookie header has: trim() would also take a Unicode space off another cookie's name, and make it ours)
  const part = (request.headers.get("cookie") || "").split(";").map((x) => x.replace(/^[ \t]+|[ \t]+$/g, "")).find((x) => x.startsWith(full));
  return part ? part.slice(full.length) : null;
};

const COOKIE = "op_back";
export const backCookie = (url: URL, path: string | null): string => hostCookie(url, COOKIE, path ?? "", path ? BACK_SECONDS : 0);
/** The path that waits in this browser, or null */
export const waitingPath = (request: Request): string | null => keyPath(readHostCookie(request, COOKIE) ?? "");

const sealKey = async (code: string) => crypto.subtle.importKey("raw", await sha256("carry-seal:" + code), "AES-GCM", false, ["encrypt", "decrypt"]);
export async function sealPath(code: string, path: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return `${b64url(iv)}.${b64url(new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await sealKey(code), new TextEncoder().encode(path))))}`;
}
export async function openPath(code: string, sealed: unknown): Promise<string | null> {
  try {
    const [iv, ct] = String(sealed).split(".");
    return keyPath(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64url(iv) }, await sealKey(code), fromB64url(ct))));
  } catch {
    return null;
  }
}
