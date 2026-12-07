// An ad account in another currency than the wallet's (USD): our Meta ad
// account is in EUR. Budgets go to the network in its currency and its
// spend comes back in it; both are converted at the European Central
// Bank's reference rate of the day (no margin on the rate: our fee is the
// margin). Kept 6 hours per isolate; without a rate nothing is converted
// and the caller fails (a launch waits, the cron tries again).
const ECB_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";
const KEEP_MS = 6 * 3600_000;
let cache: { at: number; perEur: Record<string, number> } | null = null;

/** Units of each currency per euro (EUR itself 1). */
async function ratesPerEur(now = Date.now()): Promise<Record<string, number>> {
  if (cache && now - cache.at < KEEP_MS) return cache.perEur;
  const res = await fetch(ECB_URL, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`exchange rates: ECB answered ${res.status}`);
  const xml = await res.text();
  const perEur: Record<string, number> = { EUR: 1 };
  for (const m of xml.matchAll(/currency=['"]([A-Z]{3})['"]\s+rate=['"]([0-9.]+)['"]/g)) perEur[m[1]] = Number(m[2]);
  if (!(perEur.USD > 0)) throw new Error("exchange rates: no USD rate from the ECB");
  cache = { at: now, perEur };
  return perEur;
}

/** US dollars per one unit of `currency` (1 for USD). */
export async function usdPerUnit(currency: string): Promise<number> {
  const c = String(currency || "USD").toUpperCase();
  if (c === "USD") return 1;
  const r = await ratesPerEur();
  if (!(r[c] > 0)) throw new Error(`exchange rates: no rate for ${c}`);
  return r.USD / r[c];
}

/** For the checks: a fixed rate table instead of the ECB. */
export function setRatesForTests(perEur: Record<string, number> | null): void {
  cache = perEur ? { at: Date.now() + 365 * 86400_000, perEur: { EUR: 1, ...perEur } } : null;
}
