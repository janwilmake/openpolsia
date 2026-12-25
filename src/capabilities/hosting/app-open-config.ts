// "open" in a worker app's openpolsia.json (or firmkit.json): Open Access
// (research/open-access.md). Callers use the app without signing up: free
// calls per kind of caller and UTC day, then prepaid credit per call. The
// platform counts and charges before the app is reached (app-open-gate.ts),
// so the app can't fake its counts.
//
//   {"open": {"free": {"ip": 5, "email": 10, "google": 50, "microsoft": 50, "firmkit": 100}, "price": 1}}
//
// free: calls per caller a day; a kind not listed gets 0, and "free": 20
// alone is {"ip": 20}. price: cents per call in the company's Stripe
// currency (0 or missing: the free calls only, nothing to buy). maxPrice:
// the most the app's X-Price may set one call to (default: price); that
// much is held from the balance when the call starts, and what the call
// cost is kept, so a balance never goes below zero. paid: paths where free
// calls don't count, for an app that sells something of its own there (a
// block of minutes) while its other calls are free.

/** The kinds of caller, from least to most proven. "key": a key bought
 *  without signing in (it holds credit, no free calls of its own). */
export const OPEN_KINDS = ["ip", "email", "google", "microsoft", "firmkit"] as const;
export type OpenKind = (typeof OPEN_KINDS)[number];
export type CallerKind = OpenKind | "key";

export interface OpenConfig {
  /** Free calls a day per kind (only the kinds that get some) */
  free: Partial<Record<OpenKind, number>>;
  /** Cents per call; 0: free calls only */
  price: number;
  /** The most X-Price may set a call to (cents); missing: price */
  maxPrice?: number;
  /** Paths (exact) that are always a paid call, whatever free calls are left */
  paid?: string[];
}

/** The config for a call to this path: no free calls where it sells */
export const openAt = (c: OpenConfig, path: string): OpenConfig => (c.paid?.includes(path) ? { ...c, free: {} } : c);

/** An app that isn't open to other owners yet ("computer": "owner") sells
 *  nothing: a call there never charges a card or takes credit, also not
 *  before the app itself says no */
export const sellsNothing = (c: OpenConfig): OpenConfig => ({ free: c.free, price: 0 });

/** What a paid call holds from the balance when it starts */
export const maxPriceOf = (c: OpenConfig): number => Math.max(c.price, c.maxPrice ?? c.price);

/** The most a call may cost (cents), by the config or by X-Price */
export const OPEN_MAX_PRICE = 10_000;
/** The most free calls a day per kind */
export const OPEN_MAX_FREE = 1_000_000;

const whole = (v: unknown, max: number) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;

/** "open" checked; worker apps only (they have code to call). */
export function parseOpen(raw: unknown, file: string, worker: boolean): { value?: OpenConfig } | { error: string } {
  const example = `"open": {"free": {"ip": 5, "google": 50}, "price": 1}`;
  if (raw === undefined || raw === null || raw === false) return {};
  if (!worker) return { error: `"open" in ${file} is for worker apps: calls to the app's code are counted and charged. A static site is free to visit already.` };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: `"open" in ${file} is a table like ${example}.` };
  const o = raw as Record<string, unknown>;
  const extra = Object.keys(o).filter((k) => !["free", "price", "maxPrice", "paid"].includes(k));
  if (extra.length) return { error: `"open" in ${file} has only "free", "price", "maxPrice" and "paid", not ${extra.slice(0, 3).join(", ")}. Like ${example}.` };
  const free: OpenConfig["free"] = {};
  if (typeof o.free === "number") {
    if (!whole(o.free, OPEN_MAX_FREE)) return { error: `open.free in ${file} is a whole number of free calls a day (0 to ${OPEN_MAX_FREE}), or a table per kind of caller: ${OPEN_KINDS.join(", ")}.` };
    if (o.free) free.ip = o.free;
  } else if (o.free !== undefined) {
    if (!o.free || typeof o.free !== "object" || Array.isArray(o.free)) return { error: `open.free in ${file} is a table of free calls a day per kind of caller (${OPEN_KINDS.join(", ")}), like ${example}.` };
    for (const [k, n] of Object.entries(o.free as Record<string, unknown>)) {
      if (!(OPEN_KINDS as readonly string[]).includes(k)) return { error: `open.free in ${file}: "${k.slice(0, 30)}" isn't a kind of caller; the kinds are ${OPEN_KINDS.join(", ")}.` };
      if (!whole(n, OPEN_MAX_FREE)) return { error: `open.free.${k} in ${file} is a whole number of free calls a day, 0 to ${OPEN_MAX_FREE}.` };
      if (n) free[k as OpenKind] = n as number;
    }
  }
  const price = o.price ?? 0;
  if (!whole(price, OPEN_MAX_PRICE)) return { error: `open.price in ${file} is the price of one call in cents of the company's Stripe currency: a whole number from 0 to ${OPEN_MAX_PRICE}.` };
  if (!price && !Object.keys(free).length) return { error: `"open" in ${file} gives no free calls and no price, so every call would be refused. Add "free" or "price", like ${example}.` };
  let paid: { paid?: string[] } = {};
  if (o.paid !== undefined) {
    if (!price) return { error: `open.paid in ${file} needs a price: with free calls only nothing is charged.` };
    if (!Array.isArray(o.paid) || !o.paid.length || o.paid.length > 20 || o.paid.some((p) => typeof p !== "string" || !/^\/[A-Za-z0-9._~/-]{0,199}$/.test(p) || p.startsWith(OPEN_PREFIX)))
      return { error: `open.paid in ${file} is a list of 1 to 20 exact paths that are always a paid call, like ["/orders"].` };
    paid = { paid: [...new Set(o.paid as string[])] };
  }
  if (o.maxPrice !== undefined) {
    if (!price) return { error: `open.maxPrice in ${file} needs a price: with free calls only nothing is charged.` };
    if (!whole(o.maxPrice, OPEN_MAX_PRICE) || (o.maxPrice as number) < (price as number))
      return { error: `open.maxPrice in ${file} is the most the app's X-Price may set one call to: a whole number of cents from the price (${price}) to ${OPEN_MAX_PRICE}.` };
    if (o.maxPrice !== price) return { value: { free, price: price as number, maxPrice: o.maxPrice as number, ...paid } };
  }
  return { value: { free, price: price as number, ...paid } };
}

/** Free calls a day for this kind of caller. */
export const freeOf = (c: OpenConfig, kind: CallerKind): number => (kind === "key" ? 0 : Number(c.free[kind]) || 0);

/** The platform's pages on an app with "open" (app-open-pages.ts): the
 *  prefix, the key page (also the broker's return address) and the buy page */
export const OPEN_PREFIX = "/.firmkit/";
export const OPEN_KEY_PATH = "/.firmkit/key";
export const OPEN_BUY_PATH = "/.firmkit/buy";
