// The move kit's platform side. The kit is the npm package firmkit-move
// (packages/firmkit-move, published on its own; never imported by the
// worker): the founder's agent installs it in the old Cloudflare Worker's
// repo, wires two lines in and deploys it with wrangler; after the switch
// it removes it again. It has two routes, both behind one token:
//
// - POST /__firmkit/export: one page of one Durable Object's storage (its
//   SQLite tables and the key-value API's keys), in the format of a move
//   between companies (app-runtime.ts MOVE_OPS_JS: the pages go straight
//   into the new object's MOVE_IMPORT_OP phases), or a digest of it (what
//   importAppData's onlyChanged compares). Durable Object storage isn't
//   readable from outside Cloudflare, so the object reads itself: the
//   worker's route forwards to the object (idFromName or idFromString),
//   whose fetch calls firmkitObject first.
// - POST /__firmkit/r2 and /__firmkit/kv (kit 1.2, MOVE_KIT_STORE_MINOR):
//   the worker's own R2 bucket and KV namespace bindings, by binding name:
//   a page of keys (op list), and an R2 object's body streamed with its
//   metadata or up to 100 KV values (op get). Bulk imports read R2 and KV
//   through these (import-jobs.ts): no API token, no API rate limit. Kit
//   1.4 (MOVE_KIT_MANY_MINOR): R2 op getMany, many objects in one streamed
//   answer (app-import-runner.ts); older kits get one object at a time.
// - POST /__firmkit/d1 (kit 1.3, MOVE_KIT_D1_MINOR): one D1 database of the
//   worker through its own binding (a first-primary session), in the
//   export's format, or a digest of it: importAppData from "d1" writes the
//   pages into the app's D1 database (an object of class D1_CLASS).
// - POST /__firmkit/secrets: the worker's own secret values, each PUT
//   server to server to a one-time secret link (uploadSecretLink names:
//   mcp-secret.ts), only to links on Firmkit's own sites (FIRMKIT_ORIGINS
//   there); the answer
//   says saved/missing/the link's error per name, never a value.
//
// The token (FIRMKIT_EXPORT_TOKEN, a wrangler secret there and a company
// secret here) is "fkm1.<expiry, unix seconds>.<company id>.<the old
// worker's host>.<64 hex>":
// refused once expired or when it claims more than MOVE_TOKEN_MAX_DAYS;
// compared in constant time; a wrong or missing token gets 404, as if the
// route weren't there. The company id binds the secrets' handoff: the kit
// sends it with each value (MOVE_COMPANY_HEADER) and a secret link of
// another company refuses it (mcp-secret.ts), so a leaked token can't hand
// the worker's secrets to someone else's links. The host binds the export:
// importAppData sends a token only to the host it was made for (the agent
// knows the old worker's host when it makes the token), so a leaked token
// and its secret here can't be pointed at a collector. FIRMKIT_FREEZE ("1":
// writes, "all": every request) answers 503 to
// the worker's own traffic while the last changes are copied; with "1",
// FIRMKIT_FREEZE_PATHS (path prefixes, commas) are frozen for GET too, for
// an app that writes on GET (kit 1.1).
//
// Kit 1.5 (MOVE_KIT_V15_MINOR): the export route's op "ids" gives the ids
// idFromName makes of names (Cloudflare never tells an object its name, so
// objects listed by id are imported under the names importAppData's names
// resolve to); KV get with maxValue names larger values instead of sending
// them, op "value" streams one (import-jobs' KV steps hold a part at a
// time, never a page of values); full-text tables (fts5) in the export.
//
// Kit 1.6 (MOVE_KIT_EXACT_MINOR): whole numbers of 2^53 and more travel as
// text to a caller that asks (exact: true) and are refused to another;
// earlier kits rounded them, so do-import.ts refuses such numbers from
// those. Rows are read by what they hold, not 500 at once.
//
// Each kit answer and secret value carries its format version
// (MOVE_KIT_VERSION_HEADER); a major version other than MOVE_KIT_MAJOR is
// refused (moveKitVersionError). scripts/do-import-test.ts runs the
// package against the real import, so a change here that the package
// doesn't follow fails CI.
import { REPO } from "../../platform/brand";

/** How the old worker gets the kit, and its wiring (importAppData's steps) */
export const MOVE_KIT_INSTALL = "npm i firmkit-move";
/** The same kit from the repo, without npm (a version not published yet):
 *  one file without imports, copied into the worker */
export const MOVE_KIT_FILE = `https://raw.githubusercontent.com/${REPO}/main/packages/firmkit-move/index.js`;
export const MOVE_KIT_COPY = `without npm: curl -fsSL ${MOVE_KIT_FILE} -o src/firmkit-move.js, or copy packages/firmkit-move/index.js of a checkout of that repo there; then import from "./firmkit-move.js"`;
/** The kit's minor version with the R2 and KV routes */
export const MOVE_KIT_STORE_MINOR = 2;
/** The kit's minor version with the D1 route */
export const MOVE_KIT_D1_MINOR = 3;
export const MOVE_KIT_WIRING = 'import { withFirmkitMove, firmkitObject } from "firmkit-move"; export default withFirmkitMove(<the default export as before>)';
/** The kit's format version header, and the major version read here */
export const MOVE_KIT_VERSION_HEADER = "x-firmkit-move-version";
export const MOVE_KIT_MAJOR = 1;

/** null when this platform reads the kit's format; no header: the kit
 *  served as /move-kit.js before the package, which is format 1. */
export function moveKitVersionError(version: string | null): string | null {
  if (version === null) return null;
  const m = /^(\d{1,6})\.\d{1,6}\.\d{1,6}$/.exec(version.trim());
  if (m && Number(m[1]) === MOVE_KIT_MAJOR) return null;
  return `the old worker runs firmkit-move ${JSON.stringify(version.slice(0, 40))}, a kit format this platform doesn't read (it reads ${MOVE_KIT_MAJOR}.x): install firmkit-move@${MOVE_KIT_MAJOR} there (npm i firmkit-move@${MOVE_KIT_MAJOR}), deploy it, and try again.`;
}
/** null when the kit has the R2 and KV routes (1.2 or later of this major). */
export function moveKitStoreError(version: string | null): string | null {
  const m = version === null ? null : /^(\d{1,6})\.(\d{1,6})\.\d{1,6}$/.exec(version.trim());
  if (m && Number(m[1]) === MOVE_KIT_MAJOR && Number(m[2]) >= MOVE_KIT_STORE_MINOR) return null;
  return `the old worker runs firmkit-move ${version === null ? "without a version" : JSON.stringify(version.slice(0, 40))}: R2 buckets and KV namespaces need ${MOVE_KIT_MAJOR}.${MOVE_KIT_STORE_MINOR} or later there (${MOVE_KIT_INSTALL}@latest, or ${MOVE_KIT_COPY}), deployed, then call again.`;
}
/** Names to ids (export op "ids"), KV values streamed (kv op "value",
 *  get with maxValue) and full-text tables from this minor on */
export const MOVE_KIT_V15_MINOR = 5;
/** Whether a kit of this version has those */
export function moveKitIs15(version: string | null | undefined): boolean {
  const m = typeof version === "string" ? /^(\d{1,6})\.(\d{1,6})\.\d{1,6}$/.exec(version.trim()) : null;
  return !!m && Number(m[1]) === MOVE_KIT_MAJOR && Number(m[2]) >= MOVE_KIT_V15_MINOR;
}
/** Large whole numbers exact, and rows read by their size, from this minor on */
export const MOVE_KIT_EXACT_MINOR = 6;
/** R2 getMany (many objects in one answer) from this minor on */
export const MOVE_KIT_MANY_MINOR = 4;
/** Whether a kit of this version answers R2 getMany */
export function moveKitHasMany(version: string | null | undefined): boolean {
  const m = typeof version === "string" ? /^(\d{1,6})\.(\d{1,6})\.\d{1,6}$/.exec(version.trim()) : null;
  return !!m && Number(m[1]) === MOVE_KIT_MAJOR && Number(m[2]) >= MOVE_KIT_MANY_MINOR;
}
/** A getMany answered by a kit before 1.4 (its version): while the old
 *  worker's new kit is still rolling out, its listing may come from the
 *  new one and the getMany after it from the old. One get each instead. */
export class KitWithoutMany extends Error {
  constructor(readonly version: string | null) {
    super(`The old worker's kit (${version === null ? "without a version" : version.slice(0, 40)}) has no getMany: one object per request.`);
  }
}
/** The export token's format: kit version, expiry (unix seconds), the
 *  company's id, the old worker's host (lower case), 32 random bytes */
export const MOVE_TOKEN = /^fkm1\.(\d{10})\.([A-Za-z0-9_-]{1,64})\.([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)\.[0-9a-f]{64}$/;
/** The header with which the kit says whose token sent a secret value */
export const MOVE_COMPANY_HEADER = "x-firmkit-company";
export const MOVE_TOKEN_MAX_DAYS = 7;
/** The secret the kit reads there and importAppData reads here */
export const MOVE_TOKEN_SECRET = "FIRMKIT_EXPORT_TOKEN";

/** The token's own check (here: before it is sent anywhere): `host`, the
 *  host it is about to be sent to, must be the one it was made for. */
export function moveTokenError(token: string, companyId: string, host?: string, now = Date.now()): string | null {
  const m = MOVE_TOKEN.exec(token);
  if (!m) return `isn't a move kit token ("fkm1.<expiry>.<company id>.<the old worker's host>.<64 hex>", made with the command importAppData's steps give): only such a token is sent to an old worker`;
  if (m[2] !== companyId) return "is a move token of another company: make one for this company (importAppData's steps)";
  if (host !== undefined && m[3] !== host.toLowerCase().replace(/\.$/, "")) return `is made for ${m[3]}, and goes there only: exportUrl is that host, or make a token for ${host.slice(0, 100)} (importAppData's steps) and set it there and here`;
  const exp = Number(m[1]) * 1000;
  if (exp <= now) return "expired: make a new one (importAppData's steps) and set it on both sides";
  if (exp > now + MOVE_TOKEN_MAX_DAYS * 86400_000) return `claims more than ${MOVE_TOKEN_MAX_DAYS} days: the kit refuses it`;
  return null;
}

/** The shell command that makes a token for a company and an old
 *  worker's host (into a 0600 file); without a host, OLD_HOST is a
 *  placeholder the agent fills in. */
export function moveTokenCommand(companyId: string, host?: string): string {
  const h = host && /^[a-z0-9.-]{1,253}$/.test(host) ? host : "OLD_HOST";
  return `umask 077; printf 'fkm1.%s.${companyId}.%s.%s' "$(( $(date +%s) + 172800 ))" '${h}' "$(openssl rand -hex 32)" > ~/.firmkit-move-token`;
}
