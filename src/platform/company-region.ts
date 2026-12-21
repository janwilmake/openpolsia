// Where a company lives (migration 0187, research/eu-region.md): region NULL
// is Cloudflare's default, 'eu' its EU jurisdiction. An EU company's object
// is another object than the default one of the same name
// (ns.jurisdiction("eu").idFromName(id) != ns.idFromName(id)), so every way
// to a company's object goes through companyDo below: never default for an
// EU company, or an empty object would be made and its data split in two.
// check:company-region fails on any other COMPANY_DO.idFromName or .get.
//
// How a call finds the region, in this isolate:
// - the list: every company outside the default (region or
//   region_moving_at set), one query per 30 s whatever the number of
//   companies (a covering scan of a small index), one load at a time;
// - a company not on it: its own row, read once (then known to be default
//   here). A company made a moment ago in the EU (company-place.ts) is not
//   on another isolate's list yet: its row says so.
// The list wins over what one row said: a move (region_moving_at) shows on
// it within 30 s. Can't read the list and no earlier copy, or can't read
// the row: the call fails. Never a guess.

export type CompanyRegion = "eu";
export const COMPANY_REGIONS: readonly CompanyRegion[] = ["eu"];
/** How old the list may be before a call reads it again */
export const REGION_LIST_TTL_MS = 30_000;
/** Companies known here to be in the default region (then cleared) */
const MAX_KNOWN = 50_000;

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
const known = new Set<string>();
/** Rows being read, one read per company at a time */
const reading = new Map<string, Promise<Place | null>>();

/** For tests: forget everything this isolate knows. */
export function resetCompanyRegions(): void {
  list = null;
  listAt = 0;
  loading = null;
  known.clear();
  reading.clear();
}

/** Before migration 0187 there is no column: then no company is elsewhere. */
const noColumn = (e: unknown) => /no such (column|table)|has no column/i.test(String((e as Error)?.message ?? e));

async function loadList(env: RegionEnv): Promise<void> {
  let rows: { id: string; region: string | null; moving: string | null }[];
  try {
    rows =
      (
        await env.DB.prepare(`SELECT id, region, region_moving_at AS moving FROM "company" WHERE region IS NOT NULL OR region_moving_at IS NOT NULL`).all<{
          id: string;
          region: string | null;
          moving: string | null;
        }>()
      ).results ?? [];
  } catch (e) {
    if (!noColumn(e)) throw e;
    rows = [];
  }
  list = new Map(rows.map((r) => [String(r.id), { region: r.region ?? null, moving: r.moving ?? null }]));
  listAt = Date.now();
}

async function freshList(env: RegionEnv): Promise<void> {
  if (list && Date.now() - listAt < REGION_LIST_TTL_MS) return;
  loading ??= loadList(env).finally(() => (loading = null));
  try {
    await loading;
  } catch (e) {
    // An earlier copy: still better than failing every call
    if (!list) throw new Error("company regions can't be read: " + String((e as Error)?.message ?? e).slice(0, 200));
    console.error("company regions: list not read, the one from", new Date(listAt).toISOString(), "used", String(e).slice(0, 200));
  }
}

/** One company's row (a deleted one's in the trash); null: no such company. */
async function readOne(env: RegionEnv, companyId: string): Promise<Place | null> {
  try {
    const r = await env.DB.prepare(
      `SELECT region, region_moving_at AS moving FROM "company" WHERE id = ?1
       UNION ALL SELECT json_extract(company, '$.region'), json_extract(company, '$.region_moving_at') FROM company_trash WHERE company_id = ?1`
    )
      .bind(companyId)
      .first<{ region: string | null; moving: string | null }>();
    return r ? { region: r.region ?? null, moving: r.moving ?? null } : null;
  } catch (e) {
    if (noColumn(e)) return { region: null, moving: null };
    throw new Error("company region can't be read: " + String((e as Error)?.message ?? e).slice(0, 200));
  }
}

function readOnce(env: RegionEnv, companyId: string): Promise<Place | null> {
  let r = reading.get(companyId);
  if (!r) {
    r = readOne(env, companyId).finally(() => reading.delete(companyId));
    reading.set(companyId, r);
  }
  return r;
}

function regionOf(companyId: string, p: Place): CompanyRegion | null {
  if (p.moving) throw new CompanyMovingError(companyId);
  if (p.region === null) return null;
  if ((COMPANY_REGIONS as readonly string[]).includes(p.region)) return p.region as CompanyRegion;
  throw new Error(`company ${companyId}: unknown region ${JSON.stringify(p.region)}`);
}

/** Where a company is: "eu", or null (the default). Throws while it moves,
 *  and when it can't be known. */
export async function companyRegion(env: RegionEnv, companyId: string): Promise<CompanyRegion | null> {
  const ask = !known.has(companyId) && !list?.has(companyId);
  const [, one] = await Promise.all([freshList(env), ask ? readOnce(env, companyId).then((row) => ({ row }), (error: unknown) => ({ error })) : null]);
  const listed = list?.get(companyId);
  if (listed) return regionOf(companyId, listed);
  if (one && "error" in one) throw one.error;
  if (!one?.row) return null;
  const region = regionOf(companyId, one.row);
  if (region === null) {
    if (known.size >= MAX_KNOWN) known.clear();
    known.add(companyId);
  }
  return region;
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
