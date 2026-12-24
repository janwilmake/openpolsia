// Cloudflare's rate limiting binding (wrangler.json ratelimits) for the
// tests: counts per key and refuses past its limit, as one location does.
// n holds the counts (set one to fill a key's minute; clear() for a new
// minute); fails makes it throw.
import { MINUTE_RATES, PAID_BURST } from "../src/platform/paid-limits";

export function fakeRate(limit: number) {
  const rate = {
    n: new Map<string, number>(),
    fails: false,
    async limit({ key }: { key: string }) {
      if (rate.fails) throw new Error("rate limiter down");
      const c = (rate.n.get(key) ?? 0) + 1;
      rate.n.set(key, c);
      return { success: c <= limit };
    }
  };
  return rate;
}

/** The MINUTE_RATE_* bindings of paid-limits.ts MINUTE_RATES, each with
 *  its own limit (free, then paid) */
export function minuteRates(): Record<string, ReturnType<typeof fakeRate>> {
  return Object.fromEntries(Object.entries(MINUTE_RATES).flatMap(([free, names]) => names.map((name, i) => [name, fakeRate(Number(free) * (i ? PAID_BURST : 1))])));
}
