// Where a company lives (migration 0188, research/eu-region.md): region NULL
// is Cloudflare's default, 'eu' its EU jurisdiction. An EU company's object
// is another object than the default one of the same name
// (ns.jurisdiction("eu").idFromName(id) != ns.idFromName(id)), so every way
// to a company's object goes through companyDo below: never default for an
// EU company, or an empty object would be made and its data split in two.
// check:company-region fails on any other COMPANY_DO.idFromName or .get.
//
// How a call finds the region, in this isolate, without D1 on a visit:
// - the list: every company outside the default (region or
//   region_moving_at set). Read when there is none; older than 30 s: used
//   as it is while a new one is read in the background (waitUntil); older
//   than 60 s: the call waits for the new one. A query gets 3 s; after a
//   failed one, 5 s before the next try (the earlier list meanwhile).
// - a company not on it: its own row, read once (then known here: default,
//   or no such company for 5 s). A company made a moment ago in the EU
//   (company-place.ts) is not on another isolate's list yet: its row says so.
//   After a row read that timed out, or two failed in a row, 5 s before the
//   next (the colo's copy meanwhile).
// - with D1 down in a new isolate: the copy of the list and of the "default"
//   rows that this colo's other isolates read (the Cache API), at most 30 s
//   old, else an error.
// The list wins over what one row said: a move (region_moving_at) shows on
// it within 60 s, unless D1 can't be read (an earlier list is used, then:
// the old object itself refuses a moved company: its hold, region-move.ts). Can't know:
// the call fails. Never a guess.
//
// Why "no row" is never copied and kept here only 5 s: a company made after
// (in the EU) would be sent to the default meanwhile, a second, empty object
// (a split). Its id is new, so a few seconds are safe; an hour wasn't.
// Why a copy counts for 30 s only (its own time: when its query began, not
// when it answered, and not just the Cache API's max-age): a move waits
// REGION_MOVE_WAIT_MS after region_moving_at is set (research/eu-region.md).
// A copy younger than the copy's age was read after that, so it says
// "moving" too, and no copy from before a move or a flip is used once the
// move goes on. Older copies, and ones without a time (the hour-long ones of
// the release before), are not used.

export type CompanyRegion = "eu";
export const COMPANY_REGIONS: readonly CompanyRegion[] = ["eu"];
/** How old the list may be before a new one is read, in the background */
export const REGION_LIST_TTL_MS = 30_000;
/** ... and before a call waits for the new one. A move waits longer than this */
export const REGION_LIST_MAX_AGE_MS = 60_000;
/** One query's time */
export const REGION_QUERY_TIMEOUT_MS = 3_000;
/** After a failed list query, a row query that timed out or two rows that
 *  failed in a row: how long before the next */
export const REGION_RETRY_MS = 5_000;
/** How long "no such company" counts in this isolate (never copied) */
export const REGION_NO_ROW_MS = 5_000;
/** How old a copy of the colo's may be to be used: well within a move's
 *  wait (REGION_LIST_MAX_AGE_MS + REGION_QUERY_TIMEOUT_MS) */
export const REGION_COPY_MAX_AGE_MS = REGION_LIST_TTL_MS;
/** How long a move (region-move.ts) waits after setting region_moving_at before it
 *  copies anything: by then every list an isolate goes by and every copy it
 *  takes was read after it (the oldest either may be, a query's time, and a
 *  margin). The move uses this, not its own number. */
export const REGION_MOVE_WAIT_MS = Math.max(REGION_LIST_MAX_AGE_MS, REGION_COPY_MAX_AGE_MS) + REGION_QUERY_TIMEOUT_MS + 5_000;
/** Companies known here to be in the default region (then cleared) */
const MAX_KNOWN = 50_000;
/** The colo's copy (Cache API): only read when D1 can't be */
const COPY_ORIGIN = "https://company-region.openpolsia.invalid";
const COPY_SECONDS = Math.ceil(REGION_COPY_MAX_AGE_MS / 1000);

export interface RegionEnv {
  DB: D1Database;
}
export type CompanyDoEnv = RegionEnv & { COMPANY_DO: DurableObjectNamespace };

type Place = { region: string | null; moving: string | null };

/** Thrown while a company is moved to another region: nothing reaches its
 *  object until the move is done. */
export class CompanyMovingError extends Error {
  constructor(companyId: string) {
    super(`This company (${companyId}) is being moved to another region right now. Try again in a minute.`);
    this.name = "CompanyMovingError";
  }
}

let list: Map<string, Place> | null = null;
let listAt = 0;
let loading: Promise<void> | null = null;
let failedAt = 0;
let failure = "";
/** Since when row reads back off (any company: D1 is down for all of
 *  them), and the failures in a row */
let rowFailedAt = 0;
let rowFailure = "";
let rowFails = 0;
/** Companies whose row said default */
const known = new Set<string>();
/** Ids with no row (neither company nor trash), and since when */
const absent = new Map<string, number>();
/** Rows being read, one read per company at a time */
const reading = new Map<string, Promise<Place | null>>();

/** For tests: forget everything this isolate knows. */
export function resetCompanyRegions(): void {
  list = null;
  listAt = 0;
  loading = null;
  failedAt = 0;
  failure = "";
  rowFailedAt = 0;
  rowFailure = "";
  rowFails = 0;
  known.clear();
  absent.clear();
  reading.clear();
}

/** Before migration 0188 there is no column: then no company is elsewhere. */
const noColumn = (e: unknown) => /no such (column|table)|has no column/i.test(String((e as Error)?.message ?? e));
const said = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 200);

const TIMED_OUT = "RegionQueryTimeout";
function inTime<T>(p: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = () => Object.assign(new Error(`${what}: no answer in ${REGION_QUERY_TIMEOUT_MS / 1000} s`), { name: TIMED_OUT });
  return Promise.race([p, new Promise<never>((_, no) => (timer = setTimeout(() => no(late()), REGION_QUERY_TIMEOUT_MS)))]).finally(() => clearTimeout(timer));
}

/** cloudflare:workers' waitUntil, given by entry.ts (this module is also in
 *  bundles without that module: the dashboard's checks) */
let keepAlive: ((p: Promise<unknown>) => void) | undefined;
export function regionWaitUntil(fn: ((p: Promise<unknown>) => void) | undefined): void {
  keepAlive = fn;
}
/** Work that outlives the request (a refresh nobody waits for) */
function background(p: Promise<unknown>): void {
  try {
    keepAlive?.(p);
  } catch {
    // outside a request: it runs on anyway
  }
}

// ---------- The colo's copy (Cache API), for an isolate with D1 down ----------

function colo(): Cache | null {
  try {
    return (globalThis as { caches?: { default?: Cache } }).caches?.default ?? null;
  } catch {
    return null;
  }
}
/** at: when the query that read it began */
function putCopy(path: string, value: { at: number; [k: string]: unknown }): void {
  const c = colo();
  if (!c) return;
  background(c.put(COPY_ORIGIN + path, new Response(JSON.stringify(value), { headers: { "cache-control": `max-age=${COPY_SECONDS}` } })).catch(() => {}));
}
/** A copy younger than REGION_COPY_MAX_AGE_MS, else null */
async function readCopy<T extends { at: number }>(path: string): Promise<T | null> {
  const c = colo();
  if (!c) return null;
  try {
    const r = await c.match(COPY_ORIGIN + path);
    const v = r ? ((await r.json()) as T) : null;
    return v && typeof v === "object" && typeof v.at === "number" && Date.now() - v.at < REGION_COPY_MAX_AGE_MS ? v : null;
  } catch {
    return null;
  }
}

// ---------- The list ----------

async function loadList(env: RegionEnv): Promise<void> {
  const asked = Date.now();
  let rows: { id: string; region: string | null; moving: string | null }[];
  try {
    rows =
      (
        await inTime(
          env.DB.prepare(`SELECT id, region, region_moving_at AS moving FROM "company" WHERE region IS NOT NULL OR region_moving_at IS NOT NULL`).all<{
            id: string;
            region: string | null;
            moving: string | null;
          }>(),
          "company regions"
        )
      ).results ?? [];
  } catch (e) {
    if (!noColumn(e)) {
      failedAt = Date.now();
      failure = said(e);
      console.error("company regions: list not read", list ? `(the one from ${new Date(listAt).toISOString()} used)` : "", failure);
      return;
    }
    rows = [];
  }
  list = new Map(rows.map((r) => [String(r.id), { region: r.region ?? null, moving: r.moving ?? null }]));
  listAt = asked;
  failedAt = 0;
  putCopy("/list", { at: listAt, rows: [...list] });
}

/** A list to go by. Throws only when there is none at all. */
async function listReady(env: RegionEnv): Promise<void> {
  const now = Date.now();
  if (list && now - listAt < REGION_LIST_TTL_MS) return;
  if (!loading && now - failedAt >= REGION_RETRY_MS) {
    loading = loadList(env).finally(() => (loading = null));
    background(loading);
  }
  // Young enough: this call goes on with it
  if (list && now - listAt < REGION_LIST_MAX_AGE_MS) return;
  if (loading) await loading;
  if (list) return;
  // A new isolate and D1 down: the colo's copy
  const copy = await readCopy<{ at: number; rows: [string, Place][] }>("/list");
  if (copy && !list) {
    list = new Map(copy.rows);
    listAt = copy.at;
  }
  if (!list) throw new Error("company regions can't be read: " + (failure || "no list"));
}

// ---------- One company's row ----------

/** One company's row (a deleted one's in the trash); null: no such company.
 *  D1 down (now, or backing off): the colo's copy of a "default" row, else
 *  an error. */
async function readOne(env: RegionEnv, companyId: string, direct = false): Promise<Place | null> {
  const path = "/c/" + encodeURIComponent(companyId);
  const fromCopy = async (why: string) => {
    if ((await readCopy<{ at: number; place: string }>(path))?.place === "default") return { region: null, moving: null };
    throw new Error("company region can't be read: " + why);
  };
  // direct: a new company's object asks (ObjectRegionCheck): D1 itself, not
  // refused for another read that failed a moment ago
  if (!direct && Date.now() - rowFailedAt < REGION_RETRY_MS) return fromCopy(rowFailure);
  const asked = Date.now();
  try {
    const r = await inTime(
      env.DB.prepare(
        `SELECT region, region_moving_at AS moving FROM "company" WHERE id = ?1
         UNION ALL SELECT json_extract(company, '$.region'), json_extract(company, '$.region_moving_at') FROM company_trash WHERE company_id = ?1`
      )
        .bind(companyId)
        .first<{ region: string | null; moving: string | null }>(),
      "company region"
    );
    rowFails = 0;
    const row = r ? { region: r.region ?? null, moving: r.moving ?? null } : null;
    // Only "default": no row is never copied (see the top)
    if (row && row.region === null && !row.moving) putCopy(path, { at: asked, place: "default" });
    return row;
  } catch (e) {
    if (noColumn(e)) return { region: null, moving: null };
    rowFailure = said(e);
    // One passing error isn't D1 down: back off after a timeout or a second
    if ((e as Error)?.name === TIMED_OUT || ++rowFails >= 2) {
      rowFailedAt = Date.now();
      rowFails = 0;
    }
    // D1 down: what this colo's other isolates read of it
    return fromCopy(rowFailure);
  }
}

function readOnce(env: RegionEnv, companyId: string, direct = false): Promise<Place | null> {
  const key = (direct ? "!" : "") + companyId;
  let r = reading.get(key);
  if (!r) {
    r = readOne(env, companyId, direct).finally(() => reading.delete(key));
    reading.set(key, r);
  }
  return r;
}

function regionOf(companyId: string, p: Place): CompanyRegion | null {
  if (p.moving) throw new CompanyMovingError(companyId);
  if (p.region === null) return null;
  if ((COMPANY_REGIONS as readonly string[]).includes(p.region)) return p.region as CompanyRegion;
  throw new Error(`company ${companyId}: unknown region ${JSON.stringify(p.region)}`);
}

/** What is known of a company: its region, or "none" (no row anywhere).
 *  Throws while it moves, and when it can't be known. */
async function placeOf(env: RegionEnv, companyId: string, direct = false): Promise<CompanyRegion | null | "none"> {
  const gone = absent.get(companyId);
  const goneYet = gone !== undefined && Date.now() - gone < REGION_NO_ROW_MS;
  if (gone !== undefined && !goneYet) absent.delete(companyId);
  const ask = !known.has(companyId) && !goneYet && !list?.has(companyId);
  const [listError, one] = await Promise.all([
    listReady(env).then(
      () => null,
      (e: unknown) => e
    ),
    ask ? readOnce(env, companyId, direct).then((row) => ({ row }), (error: unknown) => ({ error })) : null
  ]);
  const listed = list?.get(companyId);
  if (listed) return regionOf(companyId, listed);
  // Its row says more than no list: a company read now, or known here
  if (one && "error" in one) throw listError ?? one.error;
  if (one) {
    if (!one.row) {
      absent.set(companyId, Date.now());
      return "none";
    }
    const region = regionOf(companyId, one.row);
    if (region === null) {
      if (known.size >= MAX_KNOWN) known.clear();
      known.add(companyId);
    }
    return region;
  }
  if (known.has(companyId)) return null;
  if (goneYet) return "none";
  throw listError ?? new Error(`company ${companyId}: region not known`);
}

/** Where a company is: "eu", or null (the default; also a company with no
 *  row). Throws while it moves, and when it can't be known. */
export async function companyRegion(env: RegionEnv, companyId: string): Promise<CompanyRegion | null> {
  const p = await placeOf(env, companyId);
  return p === "none" ? null : p;
}

/** Is there a row of this company (or of it in the trash)? For cleanups
 *  after it is deleted: no row, no object to ask (it would make an empty
 *  one). */
export async function companyHasRow(env: RegionEnv, companyId: string): Promise<boolean> {
  return (await placeOf(env, companyId)) !== "none";
}

/** The namespace of a region: ns.jurisdiction("eu") for the EU. */
export function inRegion(ns: DurableObjectNamespace, region: CompanyRegion | null | undefined): DurableObjectNamespace {
  return region === "eu" ? ns.jurisdiction("eu") : ns;
}

const euCapable = new WeakMap<object, boolean>();
/** Can this namespace hold EU objects? Cloudflare's can. A test's fake
 *  without jurisdiction() can't, nor workerd on this machine (wrangler dev:
 *  "Jurisdiction restrictions are not implemented"): there the namespace is
 *  used as it is, and no company is made in the EU. */
export function canBeEu(ns: DurableObjectNamespace | undefined): boolean {
  if (!ns || typeof (ns as { jurisdiction?: unknown }).jurisdiction !== "function") return false;
  let can = euCapable.get(ns);
  if (can === undefined) {
    try {
      ns.jurisdiction("eu");
      can = true;
    } catch (e) {
      // Only workerd's own refusal: anything else is no reason to guess
      if (!/not implemented/i.test(String((e as Error)?.message ?? e))) throw e;
      can = false;
    }
    euCapable.set(ns, can);
  }
  return can;
}

/** The id of a company's object, in its region. */
export async function companyDoId(env: CompanyDoEnv, companyId: string): Promise<DurableObjectId> {
  const ns = env.COMPANY_DO;
  if (!canBeEu(ns)) return ns.idFromName(companyId);
  return inRegion(ns, await companyRegion(env, companyId)).idFromName(companyId);
}

/** A company's object. The callers are synchronous, the region isn't: the
 *  stub is a stand-in whose every method (fetch and each RPC method) finds
 *  the real stub first (once) and then calls it. So no promise pipelining
 *  (stub.a().b()): await each call. Not a thenable (then is undefined). */
export function companyDo(env: CompanyDoEnv, companyId: string): DurableObjectStub {
  const ns = env.COMPANY_DO;
  if (!canBeEu(ns)) return ns.get(ns.idFromName(companyId));
  let real: DurableObjectStub | null = null;
  const stub = async () => (real ??= ns.get(await companyDoId(env, companyId)));
  return new Proxy(Object.create(null), {
    get(_, prop) {
      if (typeof prop !== "string" || prop === "then" || prop === "toJSON") return undefined;
      return async (...args: unknown[]) => {
        const s = (await stub()) as unknown as Record<string, (...a: unknown[]) => unknown>;
        return s[prop](...args);
      };
    }
  }) as DurableObjectStub;
}

/** A company's object in one region, as it is: only for the region move
 *  (region-move.ts, operator only), which reaches the old copy and the new
 *  one while the row says the company moves (companyDo refuses then). Every
 *  other caller goes through companyDo. */
export function companyDoIn(env: { COMPANY_DO: DurableObjectNamespace }, companyId: string, region: CompanyRegion | null): DurableObjectStub {
  const ns = region ? inRegion(env.COMPANY_DO, region) : env.COMPANY_DO;
  return ns.get(ns.idFromName(companyId));
}

/** The region move's keys in a company object's own storage (KV): never
 *  copied to the new object, and kept in the old one after it moved. */
export const REGION_MOVE_PREFIX = "regionMove:";
/** The move's state in the old object (region-move-object.ts). While it
 *  says "frozen" or "moved", the object refuses every call but the move's
 *  own (CompanyDO.regionGate): it is the old copy. "draining": it works,
 *  but starts no cron runs or import pages. */
export const REGION_MOVE_STATE = REGION_MOVE_PREFIX + "state";
export interface RegionMoveHold {
  state: "draining" | "frozen" | "moved";
  to: CompanyRegion;
  moveId: string;
}

/** Why the old copy of a moving or moved company refuses a call. */
export function movedAwayError(companyId: string, hold: RegionMoveHold): Error {
  return hold.state === "moved"
    ? new Error(`This is the old copy of a company (${companyId}) that moved to the ${hold.to} region: refused. Try again: the next call reaches the new one.`)
    : new CompanyMovingError(companyId);
}

/** The company object's check of itself (CompanyDO.regionGate, before every
 *  way in: each RPC method, fetch, alarm; regionMismatch below) until it is
 *  done: done once the row agrees. A mismatch throws, on every call (each
 *  checks again). Throws while the company moves. Not known now (no id, the
 *  row unreadable or backing off, no row yet):
 *  - an object that ran /init (its companyId stored): the call goes on, and
 *    the next one 5 s later checks again;
 *  - one that never did and holds no tables (a stray, made by a wrong get):
 *    refused, every call, until the row says it is in the right region. Its
 *    row is read from D1 itself (within the query's time), past the row
 *    back-off: a new company's object (its row written before its first
 *    get, company-place.ts) isn't refused for another read's timeout.
 *  An object with tables but no stored id holds data: it goes on, as one
 *  that ran /init. */
export class ObjectRegionCheck {
  done = false;
  private unknownAt = -Infinity;
  constructor(private objectRegion: CompanyRegion | null) {}
  /** stored: the companyId the object stored at /init; name: its id's name
   *  (empty in some runtimes: then a stray is refused); hasTables: its
   *  SQLite holds tables (data) */
  async check(env: RegionEnv, stored: string | null | undefined, name?: string | null, hasTables = false): Promise<void> {
    const initialised = !!stored || hasTables;
    if (this.done || (initialised && Date.now() - this.unknownAt < REGION_RETRY_MS)) return;
    const companyId = stored || name;
    const wrong = companyId ? await regionMismatch(env, companyId, this.objectRegion, !initialised) : undefined;
    if (wrong === undefined) {
      if (!initialised) throw new Error(`This company object (${companyId || "no name"}) never ran /init and its region can't be checked now: refused, so no data is split between regions (company-region.ts). Try again in a minute.`);
      this.unknownAt = Date.now();
    } else if (wrong === null) this.done = true;
    else {
      console.error(wrong);
      throw new Error(wrong);
    }
  }
}

/** The company's own object, on its first start: is it where the company's
 *  row says (its id's jurisdiction)? An object in the wrong one would make
 *  its apps' objects there too, so it refuses, loudly. Null: it is;
 *  undefined: can't say now (the row unreadable, or no row), asked again at
 *  the next start; a string: the error to refuse with. Throws while the
 *  company moves. */
export async function regionMismatch(env: RegionEnv, companyId: string, objectRegion: CompanyRegion | null, direct = false): Promise<string | null | undefined> {
  let row: CompanyRegion | null | "none";
  try {
    row = await placeOf(env, companyId, direct);
  } catch (e) {
    if (e instanceof CompanyMovingError) throw e;
    return undefined;
  }
  if (row === "none") return undefined;
  if (row === objectRegion) return null;
  return `This company's object (${companyId}) is in the ${objectRegion ?? "default"} region, but the company is in the ${row ?? "default"} one: refused, so no data is split between them (company-region.ts).`;
}
