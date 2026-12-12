// Which state-changing admin requests are let through (admin.ts), before any
// authentication. Company websites are on *.openpolsia.app (hosts.ts),
// another site than the admin, so SameSite cookies already keep the
// session out of their requests; these checks are the second line (and
// cover any other subdomain of openpolsia.com, which is same-site). A
// write (POST, PUT, PATCH, DELETE) under /admin must:
// - come from the admin's own origin (https://openpolsia.com, the
//   configured BETTER_AUTH_URL, or the local dev server), or
// - carry no Origin header and an admin bearer token (scripts/opadmin.sh:
//   curl sends no Origin). The two device-login steps that come before the
//   token are the exception: they give nothing without a passkey approval;
// - and send a JSON body (Content-Type application/json), except the first
//   device-login step, which has no body. A form can't send that type
//   across origins without a preflight.
// No imports, so the checks can run it without the Workers runtime.

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
/** Device login: the steps before the client has a token */
const LOGIN_PATHS = new Set(["/admin/api/device/start", "/admin/api/device/token"]);
/** Writes without a body */
const NO_BODY_PATHS = new Set(["/admin/api/device/start"]);
const ADMIN_BEARER = /^Bearer\s+opa_[A-Za-z0-9_-]+$/;

/** Origins the admin pages run on. */
export function adminOrigins(env: { BETTER_AUTH_URL?: string }, url: URL): string[] {
  const list = ["https://openpolsia.com"];
  try {
    if (env.BETTER_AUTH_URL) list.push(new URL(env.BETTER_AUTH_URL).origin);
  } catch {}
  // wrangler dev: the server's own origin on this machine
  if (/^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname)) list.push(url.origin);
  return list;
}

/** Where an admin page opened on another of our sites (firmkit.ai) goes: the
 *  passkeys and the unlock cookie belong to openpolsia.com, so it can't be
 *  unlocked there. A fixed host, by way of the access page (it signs in, asks
 *  the passkey and goes on to the page). null: the page stays here (the
 *  admin's own origin, the admin API, anything but GET and HEAD). */
export function adminPageElsewhere(method: string, url: URL, env: { BETTER_AUTH_URL?: string }): string | null {
  if (method !== "GET" && method !== "HEAD") return null;
  if (url.pathname !== "/admin" && !url.pathname.startsWith("/admin/")) return null;
  if (url.pathname.startsWith("/admin/api/")) return null;
  const origins = adminOrigins(env, url);
  if (origins.includes(url.origin)) return null;
  const to = url.pathname === "/admin/access" ? url.pathname + url.search : `/admin/access?next=${encodeURIComponent(url.pathname + url.search)}`;
  return origins[0] + to;
}

/** Why this admin request is refused, or null when it may go on. */
export function adminWriteRefusal(request: Request, url: URL, env: { BETTER_AUTH_URL?: string }): { status: number; error: string } | null {
  if (!WRITE_METHODS.has(request.method.toUpperCase())) return null;
  const origin = request.headers.get("origin");
  if (origin !== null) {
    if (!adminOrigins(env, url).includes(origin)) return { status: 403, error: "Cross-site request blocked" };
  } else if (!ADMIN_BEARER.test(request.headers.get("authorization") || "") && !LOGIN_PATHS.has(url.pathname)) {
    return { status: 403, error: "Cross-site request blocked" };
  }
  if (!NO_BODY_PATHS.has(url.pathname)) {
    const type = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (type !== "application/json") return { status: 415, error: "Content-Type must be application/json" };
  }
  return null;
}
