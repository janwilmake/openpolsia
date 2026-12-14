// How fast an app's live home page is on a phone: Google's PageSpeed
// Insights API v5 (free with our key, env.GOOGLE_MAPS_KEY), run in the
// background after promoteApp, at most once a day per app
// (CompanyApps.pageSpeedLater). Only the latest compact result is kept per
// app (app_pagespeed, the company DO); testApp, promoteApp and getAnalytics
// show it. Behind late(): the first part only stores and reads it.
// Field data (real Chrome visitors, CrUX) when Google has it, else the
// lab test's numbers.

export const PAGESPEED_API = "https://www.googleapis.com/pagespeedonline/v5/runPagespeed";

export interface PageSpeedResult {
  url: string;
  measured: string;
  strategy: "mobile";
  /** Lighthouse's performance score, 0 to 100 */
  score: number | null;
  /** Where LCP, CLS and INP come from */
  data: "real visitors (Chrome UX Report, last 28 days)" | "real visitors of the whole site (Chrome UX Report)" | "lab test (one load)";
  lcp: string | null;
  cls: string | null;
  inp: string | null;
  /** The top 3 opportunities, in plain words */
  fixFirst: string[];
}

type Obj = Record<string, any>;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** Google's thresholds (web.dev/vitals): good, needs work, poor */
const verdict = (v: number, good: number, poor: number) => (v <= good ? "good" : v <= poor ? "needs work" : "poor");
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s (${verdict(ms, 2500, 4000)})`;
const plain = (s: string) => s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/`/g, "").replace(/\s+/g, " ").trim().slice(0, 120);

/** A compact result from PageSpeed Insights' answer, or null (no Lighthouse result). */
export function parsePageSpeed(json: unknown, url: string, measured: string): PageSpeedResult | null {
  const o = json as Obj;
  const lh = o?.lighthouseResult;
  if (!lh || typeof lh !== "object") return null;
  const audits: Obj = lh.audits && typeof lh.audits === "object" ? lh.audits : {};
  const score = num(lh.categories?.performance?.score);
  const field: Obj | undefined = o.loadingExperience?.metrics;
  const f = (k: string) => num(field?.[k]?.percentile);
  const lab = (k: string) => num(audits[k]?.numericValue);
  const fromField = f("LARGEST_CONTENTFUL_PAINT_MS") !== null || f("INTERACTION_TO_NEXT_PAINT") !== null;
  let lcp: number | null, cls: number | null, inp: string | null;
  if (fromField) {
    lcp = f("LARGEST_CONTENTFUL_PAINT_MS");
    // CrUX gives CLS times 100
    const c = f("CUMULATIVE_LAYOUT_SHIFT_SCORE");
    cls = c === null ? null : c / 100;
    const i = f("INTERACTION_TO_NEXT_PAINT");
    inp = i === null ? null : `${Math.round(i)} ms (${verdict(i, 200, 500)})`;
  } else {
    lcp = lab("largest-contentful-paint");
    cls = lab("cumulative-layout-shift");
    // A lab test has no interactions: its stand-in is the blocking time
    const tbt = lab("total-blocking-time");
    inp = tbt === null ? null : `no real visitors yet; blocking time in the test ${Math.round(tbt)} ms (${verdict(tbt, 200, 600)})`;
  }
  const savings = (a: Obj) => num(a.details?.overallSavingsMs) ?? Object.values((a.metricSavings || {}) as Obj).reduce((n: number, v) => n + (num(v) || 0), 0);
  const fixFirst = Object.values(audits)
    .filter((a: Obj) => a && typeof a.title === "string" && typeof a.score === "number" && a.score < 0.9 && (a.details?.type === "opportunity" || savings(a) > 0))
    .sort((a: Obj, b: Obj) => savings(b) - savings(a))
    .slice(0, 3)
    .map((a: Obj) => {
      const ms = savings(a);
      return plain(a.title) + (ms >= 100 ? ` (about ${(ms / 1000).toFixed(1)} s faster)` : "");
    });
  return {
    url,
    measured,
    strategy: "mobile",
    score: score === null ? null : Math.round(score * 100),
    data: fromField ? (o.loadingExperience?.origin_fallback ? "real visitors of the whole site (Chrome UX Report)" : "real visitors (Chrome UX Report, last 28 days)") : "lab test (one load)",
    lcp: lcp === null ? null : secs(lcp),
    cls: cls === null ? null : `${cls.toFixed(2)} (${verdict(cls, 0.1, 0.25)})`,
    inp,
    fixFirst
  };
}

/** One run for a page, on a phone. Null when it failed (logged with its
 *  status only). */
export async function runPageSpeed(key: string, url: string, doFetch: typeof fetch, now = Date.now()): Promise<PageSpeedResult | null> {
  const api = `${PAGESPEED_API}?url=${encodeURIComponent(url)}&strategy=mobile&category=performance`;
  let res: Response | null = null;
  try {
    // The key in a header, never in the address
    res = await doFetch(api, { headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(120_000) });
  } catch {
    res = null;
  }
  if (!res || !res.ok) {
    res?.body?.cancel().catch(() => {});
    console.error(JSON.stringify({ pagespeed_failed: res?.status ?? "no answer" }));
    return null;
  }
  const json = await res.json().catch(() => null);
  return parsePageSpeed(json, url, new Date(now).toISOString());
}
