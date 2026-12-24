// What a company's apps cost OpenPolsia on Cloudflare, per calendar month
// (UTC), and the monthly budget that stops them.
//
// Where each number comes from:
// - requests, cpu_ms: visits the edge served (app-edge.ts, in its batches)
//   and the ones the company DO served itself (apps.ts serve), and stateless
//   crons. The CPU of app code is Cloudflare's own measure: every stateless
//   sandbox has a tail (AppTail, app-tail.ts) that gets each invocation's
//   trace with its real cpuTime (waiting costs none) and charges it within
//   seconds; checked on Cloudflare, prototypes/tail-check/RESULTS.md.
//   OpenPolsia's own part of a visit counts EDGE_CPU_MS. Only where there is
//   no tail (tests) a run is timed to the end of its body and charged at
//   most CPU_CHARGE_MAX_MS. Durable Objects aren't billed for CPU.
// - do_requests, do_ms: every call into an app's AppHost (app-host.ts):
//   requests, RPC, alarms; and the time an object is busy with at least one
//   of them (Cloudflare bills Durable Object duration "while active",
//   shared by the requests in it at once). WebSocket messages
//   (ws_messages, billed 20:1 as requests) and the time their handlers run
//   are counted in the object (the wrapper, app-runtime.ts). Hibernated
//   sockets cost nothing while idle; while a socket accepted without
//   hibernation (ws.accept()) is open, the object counts as busy.
// - rows_read, rows_written: the cursors of the object's SQL (rowsRead,
//   rowsWritten) and the key-value API's writes, summed in the wrapper and
//   sent with each answer.
// - storage_byte_ms, r2_byte_ms: the size of the company's objects (their
//   size reports), of the company's own database (the company DO: its
//   documents and their history, the trash, email, apps' versions and
//   logs, analytics, sign-ups; app "", taken with each mirror) and of its
//   files in R2 (the company's file index, also app ""), integrated over time:
//   billed per byte and millisecond, shown per MB-day (Jan, 9 Dec 2026:
//   "all storage should be billed per mb per day, using the wallet"). No
//   fixed storage limit for paid companies; the budget stop applies
//   (files.ts, apps.ts objectsFull). Git repos (Cloudflare Artifacts)
//   aren't metered: Artifacts reports no size.
// - emails: each email Resend sent for an app (app-mail.ts, in the company
//   DO), $1 per 1,000.
// - fetches, r2_class_a, r2_class_b: counted where they happen, outside
//   the company DO (the fetch gateway, env.FILES), and sent to the company
//   DO in batches within seconds (UsageBuffer).
// - ai_neurons: env.AI of apps (app-ai.ts), Workers AI's own unit: the
//   neurons Workers AI reports for each call, and the cost AI Gateway logs
//   for each call of another maker's model (plus Unified Billing's 5%).
// - browser_ms: env.BROWSER of apps and the agent's screenshotPage
//   (app-browser.ts), Browser Rendering's own measure of each render
//   (X-Browser-Ms-Used).
// - meet_minutes, meet_recording_minutes, meet_transcript_minutes,
//   meet_transcribed_minutes, meet_transcribed_other_minutes,
//   meet_caption_minutes: calls in apps (env.MEET, meet-events.ts), from
//   RealtimeKit's signed webhooks: each person's minutes when they leave,
//   a recording's minutes when it is uploaded.
// - places_micros: apps' calls to Google Places (app-places-api.ts), each
//   at Google's list price for its SKU + 10%, in micro-dollars: held before
//   the call like AI's (usage_hold), settled when Google answered.
//
// Kept in the company DO (usage_month: month, app, metric; usage_day: the
// same per UTC day for the company as a whole), which also decides the
// budget, and mirrored to D1 (company_usage) for reporting. Cloudflare's
// account-level free allowances are OpenPolsia's: nothing is subtracted
// per company.
//
// Trust: rows read and written, WebSocket messages and their time, and
// database sizes are counted inside the app's own sandbox (the wrapper),
// so app code that patches the runtime could report less. An AppHost can't
// measure its object's database itself (its own databaseSize leaves out
// its facet's: checked on Cloudflare, prototypes/facet-check/RESULTS.md);
// what OpenPolsia measures outside the sandbox (visits, CPU, object
// requests and busy time, fetches, file operations and sizes) can't be
// faked by an app. The cross-check is reconciliation (usage-reconcile.ts):
// once a day Cloudflare's own numbers for every AppHost (GraphQL Analytics:
// requests, active time, rows read and written, WebSocket messages) are
// stored here per complete day (usage_cloud). With RECONCILE_ENFORCE the
// budget counts whichever is higher: OpenPolsia's count, or the month with
// Cloudflare's numbers in place of ours for the days Cloudflare has
// complete; until then Cloudflare's numbers are only recorded and shown.

import { fileIndex } from "../capabilities/files/file-index";
import type { AppEnv, CapturedLog, Tier } from "../capabilities/hosting/app-serve";
import { pricingV3BillingStart } from "./pricing";
import { companyDo } from "./company-region";

/** Every metric, with what it means for the founder (dashboard, AI). */
export const USAGE_METRICS = {
  requests: "Visits to your apps",
  cpu_ms: "Computing time (CPU, ms)",
  do_requests: "Requests to app databases",
  ws_messages: "Live connection (WebSocket) messages",
  do_ms: "Time app databases were busy (ms)",
  rows_read: "Database rows read",
  rows_written: "Database rows written",
  storage_byte_ms: "Database storage",
  fetches: "Requests your apps sent out",
  r2_byte_ms: "File storage",
  r2_class_a: "File writes and listings",
  r2_class_b: "File reads",
  ai_neurons: "AI (Workers AI neurons)",
  browser_ms: "Screenshots and PDFs (browser ms)",
  emails: "Emails your apps sent",
  meet_minutes: "Call minutes (per person)",
  meet_recording_minutes: "Call recording minutes",
  meet_transcript_minutes: "Call transcription (minutes per person)",
  meet_transcribed_minutes: "Call transcription (recorded minutes)",
  meet_transcribed_other_minutes: "Call transcription, other languages (recorded minutes)",
  meet_caption_minutes: "Live captions in calls (minutes per person)",
  places_micros: "Google Places"
} as const;
export type UsageMetric = keyof typeof USAGE_METRICS;
export const METRIC_NAMES = Object.keys(USAGE_METRICS) as UsageMetric[];
export type UsageAmounts = Partial<Record<UsageMetric, number>>;

const GB = 1e9;
/** A month for storage pro rata: 30 days. */
export const MONTH_MS = 30 * 86400_000;
/** One MB held for one day, in byte-ms (storage is shown per MB-day). */
export const MB_DAY_BYTE_MS = 1e6 * 86400_000;
/** Storage metrics (byte-ms) */
export const STORAGE_METRICS: ReadonlySet<string> = new Set(["storage_byte_ms", "r2_byte_ms"]);
/** A storage amount (byte-ms) as MB-days. */
export const mbDays = (byteMs: number): number => (Number(byteMs) || 0) / MB_DAY_BYTE_MS;
/** company_usage's metric (app "") that says the month's budget has
 *  stopped the company's apps (1) or not (0): written to D1 as soon as it
 *  changes, so the edge (files.ts) refuses to grow the company's files
 *  while it is set. Not a usage metric. */
export const BUDGET_STOPPED_METRIC = "budget_stopped";
/** company_usage's metric (app "") that says the company's storage can't
 *  grow this month (1): what it holds, kept to the month's end, plus
 *  STORAGE_GUARD_BYTES more, would cost more than its budget can still pay
 *  (the included amount, then the wallet). Written like
 *  BUDGET_STOPPED_METRIC; files.ts and the apps' objects stop growing. */
export const STORAGE_FULL_METRIC = "storage_full";
/** The guard's margin: the largest single write (a 100 MB file), priced
 *  as SQLite (the dearer storage), kept to the month's end. */
export const STORAGE_GUARD_BYTES = 100 * 1024 * 1024;
/** The "app" of the company's own storage (its files, its database). */
export const COMPANY_STORAGE_APP = "";
/** How the company's own usage (app "") is named where apps are listed. */
export const COMPANY_USAGE_LABEL = "the company (its files, documents, email and other data)";
export const usageAppLabel = (app: string): string => (app === COMPANY_STORAGE_APP ? COMPANY_USAGE_LABEL : app);

/** When the company's own database (the company DO: documents, email,
 *  data) is billed as storage: STORAGE_BILLING_FROM (an ISO time, UTC),
 *  from the first month that starts at or after it, like the mark-up
 *  (founders get the pricing notice first). Unset or empty: never (its size
 *  is shown, not charged). Apps' databases and files were billed already. */
export function storageBillingStart(env: { STORAGE_BILLING_FROM?: string }): number {
  const raw = String(env.STORAGE_BILLING_FROM || "").trim();
  const t = raw ? Date.parse(raw) : NaN;
  if (!Number.isFinite(t)) return Infinity;
  return t === monthStart(t) ? t : nextMonthStart(t);
}
/** Durable Objects are billed at 128 MB each. */
const DO_GB = 0.125;

/** CPU counted for a request that runs no app code at the edge (a file, a
 *  request passed on to an AppHost), and for an outgoing fetch through the
 *  gateway. An estimate: Workers can't read their own CPU time. */
export const EDGE_CPU_MS = 1;
export const FETCH_CPU_MS = 1;
/** Without a tail (AppTail) only: a run of app code is charged its wall
 *  time as CPU (to the end of its response body), at most this much per
 *  request (wall time is mostly waiting, which costs no CPU). With the
 *  tail, its real CPU is charged instead. */
export const CPU_CHARGE_MAX_MS = 50;

/** Our mark-up on calls (env.MEET, RealtimeKit), in basis points: 1000 =
 *  10% (Jan, 7 Dec 2026: every third-party service resold through the
 *  platform carries a default 10%, as our share on Stripe payments). On
 *  every meet_* metric; apps' other usage stays at Cloudflare's list
 *  prices. Change it here only. */
export const MEET_MARKUP_BPS = 1000;

/** RealtimeKit's list prices per minute (USD), before the mark-up
 *  (https://developers.cloudflare.com/realtime/realtimekit/platform/pricing/):
 *  a participant minute $0.002 (audio and video); a recording minute
 *  $0.010; live captions run Nova-3 over WebSocket ($0.0092 per audio
 *  minute): $0.01. Transcription is ours (meet-transcribe.ts):
 *  - meet_transcript_minutes, recordings that started before the notice's
 *    date (pricing.ts pricingV3BillingStart): $0.001 per recorded minute
 *    and person, what RealtimeKit charged for it;
 *  - from that date on, what the model that wrote it costs us per recorded
 *    minute, however many people: meet_transcribed_minutes $0.0052
 *    (Nova-3), meet_transcribed_other_minutes $0.00051 (Whisper, for the
 *    languages Nova-3 doesn't know)
 *    (https://developers.cloudflare.com/workers-ai/platform/pricing/). */
export const MEET_LIST_PRICES = { meet_minutes: 0.002, meet_recording_minutes: 0.01, meet_transcript_minutes: 0.001, meet_transcribed_minutes: 0.0052, meet_transcribed_other_minutes: 0.00051, meet_caption_minutes: 0.01 } as const;

/** A call price with the mark-up (USD per unit), in hundredths of a cent:
 *  what we charge is what the pages and the notice say. */
const meetPrice = (usd: number): number => Math.round(usd * (10_000 + MEET_MARKUP_BPS)) / 10_000;

/** A meet_* price as text, like "$0.0022" (deployApp, appUsage). */
export const meetPriceText = (m: keyof typeof MEET_LIST_PRICES): string => `$${USAGE_PRICES[m]}`;

/**
 * Cloudflare's list prices (USD), per unit of each metric. Sources:
 * - Workers (requests $0.30/M, CPU $0.02/M ms): https://developers.cloudflare.com/workers/platform/pricing/
 * - Durable Objects (requests $0.15/M, WebSocket messages 20:1, duration
 *   $12.50/M GB-s at 128 MB, SQLite rows read $0.001/M, written $1.00/M,
 *   stored $0.20/GB-month): https://developers.cloudflare.com/durable-objects/platform/pricing/
 * - R2 (storage $0.015/GB-month, Class A $4.50/M, Class B $0.36/M):
 *   https://developers.cloudflare.com/r2/pricing/
 * - Workers AI ($0.011 per 1,000 neurons): https://developers.cloudflare.com/workers-ai/platform/pricing/
 * - Browser Rendering ($0.09 per browser hour; quick actions pay no
 *   concurrency): https://developers.cloudflare.com/browser-rendering/pricing/
 */
export const USAGE_PRICES: Record<UsageMetric, number> = {
  requests: 0.3 / 1e6,
  cpu_ms: 0.02 / 1e6,
  do_requests: 0.15 / 1e6,
  ws_messages: 0.15 / 1e6 / 20,
  do_ms: ((12.5 / 1e6) * DO_GB) / 1000,
  rows_read: 0.001 / 1e6,
  rows_written: 1.0 / 1e6,
  storage_byte_ms: 0.2 / GB / MONTH_MS,
  // No fee per subrequest: the gateway's CPU
  fetches: FETCH_CPU_MS * (0.02 / 1e6),
  r2_byte_ms: 0.015 / GB / MONTH_MS,
  r2_class_a: 4.5 / 1e6,
  r2_class_b: 0.36 / 1e6,
  ai_neurons: 0.011 / 1000,
  browser_ms: 0.09 / 3_600_000,
  // Email from apps (app-mail.ts): Resend's price over the plan is $0.90
  // per 1,000
  emails: 1 / 1000,
  // Calls (meet.ts): RealtimeKit's list prices + MEET_MARKUP_BPS
  meet_minutes: meetPrice(MEET_LIST_PRICES.meet_minutes),
  meet_recording_minutes: meetPrice(MEET_LIST_PRICES.meet_recording_minutes),
  meet_transcript_minutes: meetPrice(MEET_LIST_PRICES.meet_transcript_minutes),
  meet_transcribed_minutes: meetPrice(MEET_LIST_PRICES.meet_transcribed_minutes),
  meet_transcribed_other_minutes: meetPrice(MEET_LIST_PRICES.meet_transcribed_other_minutes),
  meet_caption_minutes: meetPrice(MEET_LIST_PRICES.meet_caption_minutes),
  // Google Places (app-places-api.ts PLACES_PRICES): counted in micro-dollars,
  // Google's list price + its mark-up already in
  places_micros: 1e-6
};

/** Our mark-up on apps' usage above the included amount, in basis points:
 *  1000 = cost + 10% (Jan, 7 Dec 2026: every resold service carries 10%,
 *  like our share on Stripe payments). Only from USAGE_MARKUP_FROM on
 *  (usageMarkupStart: existing customers get the pricing email first);
 *  before, and while it is unset, usage above the included amount is at
 *  cost, as always. Not on the meet_* metrics: their prices carry
 *  MEET_MARKUP_BPS already. Phone (phone.ts PHONE_MARKUP_BPS) and ads are
 *  billed outside these metrics. Change it here only. */
export const USAGE_MARKUP_BPS = 1000;

/** Metrics whose price already holds a mark-up of its own (no second one). */
const OWN_MARKUP: ReadonlySet<string> = new Set([...Object.keys(MEET_LIST_PRICES), "places_micros"]);

/** When the usage mark-up starts (ms): the first month that starts at or
 *  after USAGE_MARKUP_FROM (an ISO time, UTC). Usage is counted per month,
 *  so a time inside a month starts it with the next month: never before
 *  the time the founders were told. Unset, empty or not a time: never
 *  (Infinity), and prices stay at cost. Set it before that month starts:
 *  a month that started already would be marked up as a whole.
 *  Calls are exempt in proportion to the month's whole cost (markupOf):
 *  the included amount isn't tied to any metric. */
export function usageMarkupStart(env: { USAGE_MARKUP_FROM?: string; PRICING_V3_BILLING_FROM?: string }): number {
  const first = (v: string | undefined) => {
    const raw = String(v || "").trim();
    const t = raw ? Date.parse(raw) : NaN;
    if (!Number.isFinite(t)) return Infinity;
    return t === monthStart(t) ? t : nextMonthStart(t);
  };
  // Pricing v3's billing part (pricing.ts) starts the mark-up too: whichever is first
  const v3 = pricingV3BillingStart(env);
  return Math.min(first(env.USAGE_MARKUP_FROM), Number.isFinite(v3) ? first(new Date(v3).toISOString()) : Infinity);
}

/** The usage mark-up has started (the texts that state usage prices say so
 *  from then on). */
export const usageMarkupOn = (env: { USAGE_MARKUP_FROM?: string; PRICING_V3_BILLING_FROM?: string }, nowMs = Date.now()): boolean => usageMarkupStart(env) <= nowMs;

/** A month ("2027-01") whose usage carries the mark-up, by its start. */
export const monthMarkedUp = (month: string, from: number): boolean => Date.parse(`${month}-01T00:00:00Z`) >= from;

/** The mark-up on a month's cost (USD, rounded to the micro-dollar, the
 *  wallet's unit): USAGE_MARKUP_BPS of the part above the included amount,
 *  in proportion to the metrics without a mark-up of their own (calls carry
 *  theirs in their price). 0 when `on` is false or the cost is within the
 *  included amount. */
export function markupOf(cost: { total: number; byMetric: Record<string, number> }, included: number, on: boolean): number {
  if (!on || !(cost.total > 0)) return 0;
  const over = cost.total - Math.max(0, Number(included) || 0);
  if (!(over > 0)) return 0;
  let own = 0;
  for (const [k, v] of Object.entries(cost.byMetric)) if (!OWN_MARKUP.has(k)) own += v;
  return Math.round(((over * Math.min(1, own / cost.total) * USAGE_MARKUP_BPS) / 10_000) * 1e6) / 1e6;
}

/** What a company may use each month (USD) when it isn't on the account's
 *  free allowance (allowanceMode: every company that passes the card gate,
 *  and from PRICING_V3_BILLING_FROM on every company), and when the owner
 *  hears about it (warnAt: of that amount). `paid` counts only while the
 *  account's facts disagree for a moment. Above it the founder's wallet pays
 *  (wallet.ts), up to the
 *  company's wallet cap, while reconciliation runs (raiseAllowed). Founders
 *  don't set the included amount (no field, no tool); the admin API can
 *  lower it (to `min`) and, for a paid company, raise it above the default
 *  (up to `raised`, a gift) only once reconciliation with Cloudflare's
 *  numbers runs (RECONCILE_OK, see raiseAllowed). */
export const USAGE_CAPS = { free: 1, paid: 10, min: 1, raised: 500, warnAt: 0.8 } as const;
/** The wallet's part of a company's month, as the company DO last saw it
 *  (wallet.ts CompanyWallet): what the budget may add above the included
 *  amount. */
export interface WalletLimit {
  /** USD the wallet granted this company this month so far (held) */
  held: number;
  /** The company's monthly wallet cap (USD) */
  cap: number;
  /** Wallet spending is on: reconciliation runs (raiseAllowed). Off, the
   *  apps stop at the included amount. */
  allowed: boolean;
  /** The available credit went below zero (a refund, a dispute): no more
   *  wallet spending, also of what is held, until a top-up */
  frozen: boolean;
  /** The last try to draw found no money (a try that couldn't reach D1
   *  says nothing: CompanyWallet.unsure) */
  empty: boolean;
}

/** Why the apps stopped: the included amount with no wallet behind it (the
 *  free plan), wallet spending paused (reconciliation doesn't run), the
 *  wallet empty, the company's wallet cap reached, or the wallet couldn't
 *  be charged: our fault, the admins are told (apps.ts usageStatus). */
export type BudgetStop = "included" | "paused" | "empty" | "cap" | "unchecked";

/** The metrics Cloudflare measures per AppHost (usage-reconcile.ts): its
 *  numbers replace ours for the days it has complete. */
export const RECONCILED_METRICS = ["do_requests", "do_ms", "rows_read", "rows_written", "ws_messages"] as const satisfies readonly UsageMetric[];
export type ReconciledMetric = (typeof RECONCILED_METRICS)[number];

/** Raising a budget above the default is allowed while reconciliation
 *  ran this recently (it runs daily; a broken run for 3 days puts raised
 *  budgets back to the default). */
export const RECONCILE_FRESH_MS = 3 * 86400_000;

/** Whether a company's budget may be raised above the default: a
 *  paid company, RECONCILE_OK "true" (the platform owner turns it on after
 *  watching the drift for a few days) and a successful reconciliation (all
 *  companies told: ok = 1 in usage_reconcile_run, D1) in the last 3 days. */
export function raiseAllowed(env: { RECONCILE_OK?: string }, tier: Tier, reconciledAt: number, now = Date.now()): boolean {
  return tier === "paid" && env.RECONCILE_OK === "true" && reconciledAt > 0 && now - reconciledAt < RECONCILE_FRESH_MS;
}

/** A day whose cost by Cloudflare's numbers is more than this over ours is
 *  not counted: one wrong answer (a unit that changed, a page counted twice)
 *  must not stop the apps or empty a wallet. The day stays in usage_drift
 *  and is flagged on /admin/metrics. The largest real gap so far was $3.44
 *  in a day (one company, 9 December 2026). */
export const CLOUD_HOLD_USD = 10;

/** Cloudflare's day (RECONCILED_METRICS) is too far over ours to count. */
export function cloudDayHeld(ours: UsageAmounts, cloud: Partial<Record<string, number>> | undefined): boolean {
  const withCloud: UsageAmounts = { ...ours };
  for (const k of RECONCILED_METRICS) {
    const v = Number(cloud?.[k]);
    withCloud[k] = Number.isFinite(v) && v > 0 ? v : 0;
  }
  return usageCost(withCloud).total - usageCost(ours).total > CLOUD_HOLD_USD;
}

/** Whether Cloudflare's numbers count toward the budget stop
 *  (RECONCILE_ENFORCE "true"). Until then they are only recorded and shown
 *  (/admin/metrics): the budget counts OpenPolsia's own numbers. */
export function cloudEnforced(env: { RECONCILE_ENFORCE?: string }): boolean {
  return env.RECONCILE_ENFORCE === "true";
}

/** When the last successful reconciliation finished (ms; 0: none).
 *  Partial runs (ok = 2) and failed ones don't count. null: D1 couldn't be
 *  asked (the caller keeps what it knew: a brief D1 error must not drop
 *  raised budgets). */
export async function lastReconciledAt(db: D1Database | undefined): Promise<number | null> {
  if (!db) return 0;
  try {
    const row = await db.prepare("SELECT MAX(finished_at) AS at FROM usage_reconcile_run WHERE ok = 1").first<{ at: string | null }>();
    return (row?.at && Date.parse(row.at)) || 0;
  } catch (e) {
    console.error("usage: last reconciliation not read", String(e).slice(0, 200));
    return null;
  }
}

/** The calendar month (UTC) of a time: "2026-12". */
export function monthOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}
/** The UTC day of a time: "2026-12-01". */
export function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
/** When the next UTC day starts (ms). */
export function nextDayStart(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}
/** When a month starts and the next one does (ms, UTC). */
export function monthStart(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}
export function nextMonthStart(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

/** USD per metric for these amounts, and the total. */
export function usageCost(m: UsageAmounts): { total: number; byMetric: Record<string, number> } {
  const byMetric: Record<string, number> = {};
  let total = 0;
  for (const k of METRIC_NAMES) {
    const usd = (Number(m[k]) || 0) * USAGE_PRICES[k];
    if (usd > 0) {
      byMetric[k] = usd;
      total += usd;
    }
  }
  return { total, byMetric };
}

/** Amounts as sent by the edge, an AppHost or a sandbox: known metrics,
 *  finite, not negative, capped (a bad report can't add much). */
export function cleanAmounts(raw: unknown, allowed: UsageMetric[] = METRIC_NAMES): UsageAmounts {
  const out: UsageAmounts = {};
  if (!raw || typeof raw !== "object") return out;
  for (const k of allowed) {
    const v = Number((raw as Record<string, unknown>)[k]);
    if (Number.isFinite(v) && v > 0) out[k] = Math.min(v, 1e12);
  }
  return out;
}

export function usd(n: number): string {
  return n >= 100 ? `$${n.toFixed(0)}` : n >= 0.01 || n === 0 ? `$${n.toFixed(2)}` : "less than $0.01";
}

export interface UsageStatus {
  month: string;
  /** USD this month so far: the higher of ourCost and cloudCost, plus the
   *  mark-up above the included amount (markup; what the budget counts) */
  cost: number;
  /** The mark-up in `cost` (USD; 0 before USAGE_MARKUP_FROM) */
  markup: number;
  /** USD by OpenPolsia's own count */
  ourCost: number;
  /** USD with Cloudflare's numbers for the days it has complete (null:
   *  none yet this month), and the last such day */
  cloudCost: number | null;
  cloudThrough: string | null;
  /** The limit now (USD): the included amount plus what the wallet
   *  granted this month (held, at most the company's wallet cap) */
  cap: number;
  /** The included amount (USD) and whether the admin set it */
  included: number;
  capSet: boolean;
  capMax: number;
  /** cost / cap */
  ratio: number;
  /** 80% of the included amount used */
  warn: boolean;
  reached: boolean;
  /** Why it is reached (null while it isn't) */
  stop: BudgetStop | null;
  /** D1 couldn't be asked, so nothing was decided: "reached" is what it
   *  was before (or the ceiling on that, stop "unchecked"), no warning
   *  (apps.ts usageStatus) */
  unsure?: true;
  /** Used this month and charged to nobody (USD): under a plan that ended
   *  (wallet.ts skip). In the cap, next to the included amount */
  free?: number;
  /** The included amount is this company's part of the account's free
   *  allowance (allowanceMode), not an amount of its own */
  allowance?: true;
  /** Someone in the team pays, not the owner (payer-of.ts): their limit and
   *  wallet (cap, wallet.cap, wallet.limit) aren't shown to the team */
  othersPay?: true;
  /** The wallet's part (paid companies; null on the free plan): used this
   *  month, what it adds now (limit: held, at most the cap), the company's
   *  cap, and whether more can be drawn */
  wallet: { used: number; limit: number; held: number; cap: number; allowed: boolean; frozen: boolean; empty: boolean; drawable: boolean } | null;
  /** When the month (and the budget) starts again, ISO */
  resetsAt: string;
  metrics: { metric: UsageMetric; label: string; amount: number; usd: number }[];
  apps: { app: string; usd: number }[];
  /** The metric that costs most, in words */
  topDriver: string | null;
}

export const USAGE_TABLES_SQL = `CREATE TABLE IF NOT EXISTS usage_month (month TEXT NOT NULL, app TEXT NOT NULL, metric TEXT NOT NULL, amount REAL NOT NULL DEFAULT 0, PRIMARY KEY (month, app, metric));
CREATE TABLE IF NOT EXISTS usage_report (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS usage_storage (kind TEXT NOT NULL, app TEXT NOT NULL, bytes REAL NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (kind, app));
CREATE TABLE IF NOT EXISTS usage_setting (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS usage_alert (month TEXT NOT NULL, kind TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (month, kind));
CREATE TABLE IF NOT EXISTS usage_day (day TEXT PRIMARY KEY, m TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS usage_cloud (day TEXT NOT NULL, metric TEXT NOT NULL, amount REAL NOT NULL DEFAULT 0, PRIMARY KEY (day, metric));
CREATE TABLE IF NOT EXISTS usage_hold (id TEXT PRIMARY KEY, app TEXT NOT NULL, neurons REAL NOT NULL, at INTEGER NOT NULL, metric TEXT NOT NULL DEFAULT 'ai_neurons');`;

/** An AI call still held after this never reported back (its worker died):
 *  it counts as its most. Above the longest stream (app-ai-wire.ts
 *  STREAM_LIMITS.totalMs, 15 minutes). */
export const AI_HOLD_MS = 20 * 60_000;

/** Report ids are remembered this long (a retried report is counted once). */
const REPORT_KEEP_MS = 86400_000;
/** Days kept in usage_day and usage_cloud (and in D1's company_usage_day) */
export const DAYS_KEEP_MS = 70 * 86400_000;

/** Amounts of one day (usage_day, usage_cloud). */
export interface DayAmounts {
  day: string;
  m: UsageAmounts;
}

/** A company DO's answer to reconciliation (CompanyApps.usageCloud): the
 *  first day it counted per day (that day is partial), its own amounts of
 *  the days asked, and the budget as it is now. */
export interface CloudAnswer {
  since: string;
  ours: DayAmounts[];
  status: { cost: number; ourCost: number; cloudCost: number | null; cap: number; reached: boolean };
}

/** Ids of reports that may come again (sendReport's tries end well before)
 *  are kept this long at least, and twice that at most: in two groups, the
 *  older one goes when the newer is this old, or full. Full is at 800
 *  reports a second; twice that many ids are 1.7 MB at most in their one
 *  row (SQLite in a Durable Object takes 2 MB). */
const SENT_KEEP_MS = 30_000;
export const SENT_IDS_MAX = 25_000;
const SENT_ID = /^[\w-]{1,32}$/;

/** Stored data's amounts are written at most this often (integrate) */
const STORAGE_WRITE_MS = 3600_000;

/** Amounts not written yet, per month, app and metric, and per day. */
class Held {
  readonly months = new Map<string, { month: string; app: string; metric: UsageMetric; v: number }>();
  readonly days = new Map<string, UsageAmounts>();
  add(at: number, app: string, metric: UsageMetric, v: number) {
    const month = monthOf(at);
    const key = `${month}|${app}|${metric}`;
    const h = this.months.get(key);
    if (h) h.v += v;
    else this.months.set(key, { month, app, metric, v });
    const day = dayOf(at);
    const d = this.days.get(day) || {};
    d[metric] = (d[metric] || 0) + v;
    this.days.set(day, d);
  }
}

/** One company's usage in its DO's SQLite. */
export class CompanyUsage {
  private ready = false;
  private daySince = "";
  /** When the usage mark-up starts (ms, usageMarkupStart; Infinity: never),
   *  set by CompanyApps from USAGE_MARKUP_FROM */
  markupFrom = Infinity;
  /** Pricing v3 (pricing.ts): the included amount is what this company drew
   *  of the account's free allowance this month (allowanceDrawn), not
   *  USAGE_CAPS. Set by CompanyApps. */
  allowanceMode = false;
  /** atomic: its writes all or nothing (the DO's transactionSync) */
  constructor(private sql: any, private atomic: (write: () => void) => void = (write) => write()) {}

  /** What this company drew of the account's allowance in `month` (USD). */
  allowanceDrawn(month: string): number {
    return Number(this.setting(`allowance:${month}`)) || 0;
  }
  /** Add a draw of the allowance (USD); a month's other keys go. */
  addAllowance(month: string, usd: number) {
    this.ensure();
    this.sql.exec("DELETE FROM usage_setting WHERE k LIKE 'allowance:%' AND k != ?", `allowance:${month}`);
    this.setSetting(`allowance:${month}`, String(Math.round((this.allowanceDrawn(month) + usd) * 1e6) / 1e6));
  }
  /** The account's allowance was found used up in `month` (no more draws then). */
  allowanceEmpty(month: string): boolean {
    return this.setting("allowance_empty") === month;
  }
  noteAllowanceEmpty(month: string) {
    this.setSetting("allowance_empty", month);
  }
  /** Someone else pays from here on (wallet.ts settle): their allowance is
   *  asked, and the month's budget emails may go out again (to them). */
  startedOver(month: string) {
    this.setSetting("allowance_empty", "");
    this.sql.exec("DELETE FROM usage_alert WHERE month = ? AND (kind = 'warn' OR kind LIKE 'reached%')", month);
  }
  /** The included amount for this company without the allowance (USD) */
  defaultOf(tier: Tier): number {
    return tier === "paid" ? USAGE_CAPS.paid : USAGE_CAPS.free;
  }

  ensure() {
    if (this.ready) return;
    // usage_day was briefly (day, metric, amount) during development; the
    // layout is (day, m JSON): an older table is made again (it only feeds
    // the comparison with Cloudflare; day_since and Cloudflare's days start
    // over with it, or they would be compared with nothing)
    const dayCols = ([...this.sql.exec("PRAGMA table_info(usage_day)")] as { name: string }[]).map((c) => c.name);
    if (dayCols.length && !dayCols.includes("m")) {
      this.sql.exec("DROP TABLE usage_day");
      this.sql.exec("DROP TABLE IF EXISTS usage_cloud");
      this.sql.exec("DELETE FROM usage_setting WHERE k = 'day_since'");
    }
    this.sql.exec(USAGE_TABLES_SQL);
    // A hold's metric (AI's neurons, Google Places' micro-dollars): added later
    const holdCols = ([...this.sql.exec("PRAGMA table_info(usage_hold)")] as { name: string }[]).map((c) => c.name);
    if (holdCols.length && !holdCols.includes("metric")) this.sql.exec("ALTER TABLE usage_hold ADD COLUMN metric TEXT NOT NULL DEFAULT 'ai_neurons'");
    this.ready = true;
    // Once: budgets founders lowered on the dashboard (PR #77) are cleared,
    // since founders no longer have a field to raise them again; from now
    // on only the admin API sets one
    if (!this.setting("cap_v2")) {
      this.sql.exec("DELETE FROM usage_setting WHERE k IN ('cap_usd', 'cap_forced')");
      this.setSetting("cap_v2", "1");
    }
  }

  // AI and Google Places calls running now (CompanyApps.aiHold,
  // placesHold): each held at the most it can cost (`neurons`: the amount
  // of its metric), then counted at what it used

  addHold(id: string, app: string, neurons: number, now = Date.now(), metric: "ai_neurons" | "places_micros" = "ai_neurons") {
    this.ensure();
    this.sql.exec("INSERT OR IGNORE INTO usage_hold (id, app, neurons, at, metric) VALUES (?, ?, ?, ?, ?)", id, app, neurons, now, metric);
  }

  /** What the calls running now may still cost (USD): at their metrics'
   *  prices, so without the usage mark-up, except Google Places', whose
   *  price holds its own. `markable`: only the holds the usage mark-up still
   *  applies to (not Places'). */
  heldUsd(markable = false): number {
    this.ensure();
    const rows = [...this.sql.exec("SELECT metric, SUM(neurons) AS n FROM usage_hold GROUP BY metric")] as { metric: string; n: number | null }[];
    return rows.reduce((t, r) => (markable && OWN_MARKUP.has(r.metric) ? t : t + (Number(r.n) || 0) * (USAGE_PRICES[r.metric as UsageMetric] ?? USAGE_PRICES.ai_neurons)), 0);
  }

  /** A call is over: counted once, however often it is told. Synchronous,
   *  so the hold goes and its use comes in one write. */
  settleHold(id: string, neurons: number, now = Date.now()): boolean {
    this.ensure();
    const r = [...this.sql.exec("DELETE FROM usage_hold WHERE id = ? RETURNING app, metric", id)][0] as { app: string; metric: string } | undefined;
    if (r && neurons > 0) this.add(r.app, { [r.metric === "places_micros" ? "places_micros" : "ai_neurons"]: neurons }, now);
    return !!r;
  }

  /** Calls that never reported back, counted at their most. */
  expireHolds(now = Date.now()): number {
    this.ensure();
    const old = [...this.sql.exec("SELECT id, neurons, at FROM usage_hold WHERE at < ?", now - AI_HOLD_MS)] as { id: string; neurons: number; at: number }[];
    for (const h of old) this.settleHold(h.id, Number(h.neurons), Number(h.at));
    return old.length;
  }

  /** A report with this id was counted already. */
  isSeen(id: unknown): boolean {
    if (typeof id !== "string" || !id || id.length > 100) return false;
    this.ensure();
    return [...this.sql.exec("SELECT 1 FROM usage_report WHERE id = ?", id)].length > 0;
  }

  /** Remember a report's id: in the same synchronous step as its amounts
   *  are added (both are written together, or neither). */
  markSeen(id: unknown, now = Date.now()) {
    if (typeof id !== "string" || !id || id.length > 100) return;
    this.ensure();
    this.sql.exec("INSERT OR IGNORE INTO usage_report (id, at) VALUES (?, ?)", id, now);
    if (Math.random() < 0.01) this.sql.exec("DELETE FROM usage_report WHERE at < ?", now - REPORT_KEEP_MS);
  }

  /** The budget's stop: whether it is reached now (as last seen) and how
   *  many times it was reached so far (each new stop closes the objects'
   *  sockets again, also within one month). */
  stopState(): { month: string; reached: boolean; stops: number } {
    this.ensure();
    const v = (k: string) => (([...this.sql.exec("SELECT v FROM usage_setting WHERE k = ?", k)][0] as { v: string } | undefined)?.v || "");
    return { month: v("reached_month"), reached: v("reached") === "1", stops: Number(v("stops")) || 0 };
  }

  /** Note whether the budget is reached now; true when this is a new stop
   *  (it wasn't reached before), counted. */
  noteReached(month: string, reached: boolean): boolean {
    const s = this.stopState();
    const was = s.reached && s.month === month;
    if (was === reached && s.month === month) return false;
    const set = (k: string, v: string) => this.sql.exec("INSERT INTO usage_setting (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
    set("reached_month", month);
    set("reached", reached ? "1" : "0");
    if (reached && !was) {
      set("stops", String(s.stops + 1));
      return true;
    }
    return false;
  }

  /** Add amounts to this month (app "" for the company as a whole), and to
   *  the company's day (one row per day: one write however many metrics). */
  add(app: string, m: UsageAmounts, now = Date.now()) {
    this.ensure();
    const month = monthOf(now);
    const day: UsageAmounts = {};
    for (const k of METRIC_NAMES) {
      const v = Number(m[k]) || 0;
      if (!(v > 0)) continue;
      this.addMonth(month, app, k, v);
      day[k] = v;
    }
    this.addDay(dayOf(now), day);
  }

  /** Amounts of reports that wait in memory (writeHeld writes them
   *  together, write-pace.ts), and of stored data up to the last look
   *  (integrate): counted by every read here, as if they were written. */
  private held = new Held();
  private accrued = new Map<string, Held>();
  /** What the held amounts cost (USD, list prices) */
  heldCost = 0;

  /** As add, but in memory until writeHeld. */
  hold(app: string, m: UsageAmounts, now = Date.now()) {
    for (const k of METRIC_NAMES) {
      const v = Number(m[k]) || 0;
      if (v > 0) this.held.add(now, app, k, v);
    }
    this.heldCost += usageCost(m).total;
  }

  /** Reports counted a short while ago (sendReport may send one again):
   *  their ids, read once per instance */
  private sent: { old: Set<string>; now: Set<string>; since: number } | null = null;
  private sentChanged = false;
  private sentIds() {
    return (this.sent ??= { old: new Set(this.setting("sent_reports").split(" ").filter(Boolean)), now: new Set(), since: Date.now() });
  }
  wasSent(id: unknown): boolean {
    return typeof id === "string" && (this.sentIds().now.has(id) || this.sentIds().old.has(id));
  }
  /** Remember it: in the same synchronous step as its amounts (hold), and
   *  written with them, so a restart forgets both or neither. */
  noteSent(id: unknown, now = Date.now()) {
    if (typeof id !== "string" || !SENT_ID.test(id)) return;
    const s = this.sentIds();
    if (s.now.size >= SENT_IDS_MAX || now - s.since >= SENT_KEEP_MS || now < s.since) this.sent = { old: s.now, now: new Set(), since: now };
    this.sentIds().now.add(id);
    this.sentChanged = true;
  }

  /** Amounts wait to be written. */
  get waits(): boolean {
    return this.held.months.size > 0;
  }

  /** Write what hold kept: a row per app and metric, the day's, and the
   *  ids of their reports. All of it or, when a write fails (it throws),
   *  nothing: then it all still waits. */
  writeHeld() {
    if (!this.waits && !this.sentChanged) return;
    this.allOrNothing(() => {
      for (const h of this.held.months.values()) this.addMonth(h.month, h.app, h.metric, h.v);
      for (const [day, m] of this.held.days) this.addDay(day, m);
      if (this.sentChanged) this.setSetting("sent_reports", [...this.sentIds().old, ...this.sentIds().now].join(" "));
    });
    this.dropHeld();
  }
  dropHeld() {
    this.held = new Held();
    this.heldCost = 0;
    this.sentChanged = false;
  }

  /** An AppHost's report: its amounts and its id, all or nothing. */
  addOnce(id: string, amounts: { app: string; m: UsageAmounts; when: number }[]) {
    this.allOrNothing(() => {
      for (const u of amounts) this.add(u.app, u.m, u.when);
      this.markSeen(id);
    });
  }

  private allOrNothing(write: () => void) {
    this.ensure();
    try {
      this.atomic(write);
    } catch (e) {
      // noteDaySince's row may be undone too
      this.daySince = "";
      throw e;
    }
  }

  private addMonth(month: string, app: string, metric: UsageMetric, v: number) {
    this.sql.exec(
      "INSERT INTO usage_month (month, app, metric, amount) VALUES (?, ?, ?, ?) ON CONFLICT(month, app, metric) DO UPDATE SET amount = amount + excluded.amount",
      month,
      app,
      metric,
      v
    );
  }

  /** Amounts into the company's day (usage_day: the day's metrics as JSON). */
  private addDay(day: string, m: UsageAmounts) {
    if (!Object.keys(m).length) return;
    const have = this.storedDay(day);
    for (const [k, v] of Object.entries(m)) have[k as UsageMetric] = (have[k as UsageMetric] || 0) + Number(v);
    this.sql.exec("INSERT INTO usage_day (day, m) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET m = excluded.m", day, JSON.stringify(have));
    this.noteDaySince(day);
  }

  /** A day's amounts, with what isn't written yet. */
  private dayRow(day: string): UsageAmounts {
    const out = this.storedDay(day);
    for (const h of [this.held, ...this.accrued.values()]) for (const [k, v] of Object.entries(h.days.get(day) || {})) out[k as UsageMetric] = (out[k as UsageMetric] || 0) + Number(v);
    return out;
  }

  private storedDay(day: string): UsageAmounts {
    const row = [...this.sql.exec("SELECT m FROM usage_day WHERE day = ?", day)][0] as { m: string } | undefined;
    if (!row) return {};
    try {
      const out: UsageAmounts = {};
      for (const [k, v] of Object.entries(JSON.parse(row.m) || {})) if (k in USAGE_METRICS && Number(v) > 0) out[k as UsageMetric] = Number(v);
      return out;
    } catch {
      return {};
    }
  }

  /** The first day counted per day (that day itself is partial: days are
   *  compared with Cloudflare's only after it). */
  private noteDaySince(day: string) {
    if (this.daySince) return;
    this.sql.exec("INSERT INTO usage_setting (k, v) VALUES ('day_since', ?) ON CONFLICT(k) DO NOTHING", day);
    this.daySince = this.setting("day_since") || day;
    if (Math.random() < 0.01) {
      const old = dayOf(Date.parse(day + "T00:00:00Z") - DAYS_KEEP_MS);
      this.sql.exec("DELETE FROM usage_day WHERE day < ?", old);
      this.sql.exec("DELETE FROM usage_cloud WHERE day < ?", old);
    }
  }

  private setting(k: string): string {
    this.ensure();
    return (([...this.sql.exec("SELECT v FROM usage_setting WHERE k = ?", k)][0] as { v: string } | undefined)?.v || "");
  }
  private setSetting(k: string, v: string) {
    this.ensure();
    this.sql.exec("INSERT INTO usage_setting (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
  }
  /** A value of the storage guard's (apps.ts guardStorage), kept with the
   *  usage settings ("storage:" keys). */
  storageValue(k: string): string {
    return this.setting("storage:" + k);
  }
  setStorageValue(k: string, v: string) {
    this.setSetting("storage:" + k, v);
  }
  /** A value of the wallet's (wallet.ts CompanyWallet), kept with the
   *  usage settings ("wallet:" keys). */
  walletValue(k: string): string {
    return this.setting("wallet:" + k);
  }
  setWalletValue(k: string, v: string | null) {
    if (v === null) {
      this.ensure();
      this.sql.exec("DELETE FROM usage_setting WHERE k = ?", "wallet:" + k);
    } else this.setSetting("wallet:" + k, v);
  }

  /** What D1 last said about the owner's account ("tier", "included",
   *  "allowance"; apps.ts), kept so a failed read after a restart goes on
   *  with it. "" when never read. */
  knownValue(k: string): string {
    return this.setting("known:" + k);
  }
  noteKnown(k: string, v: string) {
    if (this.knownValue(k) !== v) this.setSetting("known:" + k, v);
  }

  /** The last successful reconciliation this company DO read from D1
   *  (ms), kept so a D1 error right after a restart doesn't drop a raised
   *  budget. */
  seenReconciled(): number {
    return Number(this.setting("reconciled_seen")) || 0;
  }
  noteSeenReconciled(at: number) {
    this.setSetting("reconciled_seen", String(Math.max(0, Math.round(at))));
  }

  /** The first day counted per day ("" before any). */
  daySinceDay(): string {
    return this.daySince || this.setting("day_since");
  }

  /** OpenPolsia's amounts of these days (the company as a whole). */
  days(days: string[]): DayAmounts[] {
    this.ensure();
    return days.map((day) => ({ day, m: this.dayRow(day) }));
  }

  /** Cloudflare's amounts (RECONCILED_METRICS) of complete days, from
   *  reconciliation: they replace what was stored for those days. Days not
   *  after day_since are left out (no full day of ours to compare), and
   *  months whose Cloudflare numbers the admin set aside (ignoreCloud). */
  noteCloud(days: DayAmounts[]): number {
    this.ensure();
    const since = this.daySinceDay();
    let n = 0;
    for (const d of days) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d.day) || !since || d.day <= since || this.cloudIgnored(d.day.slice(0, 7))) continue;
      if (cloudDayHeld(this.dayRow(d.day), d.m)) {
        console.error(`usage: Cloudflare's numbers for ${d.day} held (more than $${CLOUD_HOLD_USD} over our count)`);
        continue;
      }
      // Every metric, zeros too: the day counts as reconciled
      for (const k of RECONCILED_METRICS) {
        const v = Number(d.m?.[k]);
        this.sql.exec(
          "INSERT INTO usage_cloud (day, metric, amount) VALUES (?, ?, ?) ON CONFLICT(day, metric) DO UPDATE SET amount = excluded.amount",
          d.day,
          k,
          Number.isFinite(v) && v > 0 ? Math.min(v, 1e15) : 0
        );
      }
      n++;
    }
    return n;
  }

  /** The admin's override: a month's Cloudflare numbers set aside (deleted
   *  and not taken again) or taken again. */
  ignoreCloud(month: string, ignore = true) {
    this.ensure();
    if (!/^\d{4}-\d{2}$/.test(month)) return;
    if (ignore) {
      this.sql.exec("DELETE FROM usage_cloud WHERE day >= ? AND day < ?", `${month}-01`, `${month}-99`);
      this.setSetting(`cloud_ignored:${month}`, "1");
    } else this.sql.exec("DELETE FROM usage_setting WHERE k = ?", `cloud_ignored:${month}`);
  }
  cloudIgnored(month: string): boolean {
    return this.setting(`cloud_ignored:${month}`) === "1";
  }

  /** The month with Cloudflare's numbers in place of ours for the days it
   *  has complete (RECONCILED_METRICS; everything else as we counted it),
   *  or null when it has none of this month yet. */
  cloudOf(month: string, total: UsageAmounts): { amounts: UsageAmounts; through: string } | null {
    this.ensure();
    const range = [`${month}-01`, `${month}-99`];
    const days = ([...this.sql.exec("SELECT DISTINCT day FROM usage_cloud WHERE day >= ? AND day < ? ORDER BY day", ...range)] as { day: string }[]).map((r) => r.day);
    if (!days.length) return null;
    const cloud: Record<string, number> = {};
    for (const r of [...this.sql.exec("SELECT metric, SUM(amount) AS n FROM usage_cloud WHERE day >= ? AND day < ? GROUP BY metric", ...range)] as { metric: string; n: number }[]) {
      cloud[r.metric] = Number(r.n) || 0;
    }
    const ours: Record<string, number> = {};
    for (const day of days) for (const [k, v] of Object.entries(this.dayRow(day))) ours[k] = (ours[k] || 0) + Number(v);
    const amounts: UsageAmounts = { ...total };
    for (const k of RECONCILED_METRICS) amounts[k] = Math.max(0, (Number(total[k]) || 0) - (ours[k] || 0)) + (cloud[k] || 0);
    return { amounts, through: days[days.length - 1] };
  }

  /** A month per UTC day as the budget counts it (costOf, status): our
   *  count of each day (usage_day), and, when the month as a whole counts
   *  Cloudflare's numbers (`enforce` and cloudOf higher than ours), its
   *  numbers in place of ours for the days it has complete. USD at list
   *  prices (usageCost), so the days add up to the month's cost before the
   *  mark-up: markupOf works on the month above the included amount, not on
   *  a day. Storage is integrated up to `now` first. */
  dayCosts(month: string, enforce = false, now = Date.now()): { day: string; usd: number; byMetric: Record<string, number> }[] {
    this.integrate(now);
    const range = [`${month}-01`, `${month}-99`];
    const days = new Set(([...this.sql.exec("SELECT day FROM usage_day WHERE day >= ? AND day < ?", ...range)] as { day: string }[]).map((r) => r.day));
    for (const h of [this.held, ...this.accrued.values()]) for (const d of h.days.keys()) if (d >= range[0] && d < range[1]) days.add(d);
    let cloud: Map<string, Record<string, number>> | null = null;
    if (enforce) {
      const total: UsageAmounts = {};
      for (const r of this.rows(month)) total[r.metric] = (total[r.metric] || 0) + Number(r.amount);
      const c = this.cloudOf(month, total);
      if (c && usageCost(c.amounts).total > usageCost(total).total) {
        cloud = new Map();
        for (const r of [...this.sql.exec("SELECT day, metric, amount FROM usage_cloud WHERE day >= ? AND day < ?", ...range)] as { day: string; metric: string; amount: number }[]) {
          const d = cloud.get(r.day) || {};
          d[r.metric] = Number(r.amount) || 0;
          cloud.set(r.day, d);
        }
        // A day Cloudflare has and we counted nothing on: cloudOf counts it, so a bar too
        for (const d of cloud.keys()) days.add(d);
      }
    }
    return [...days].sort().map((day) => {
      const m = this.dayRow(day);
      const c = cloud?.get(day);
      if (c) for (const k of RECONCILED_METRICS) m[k] = c[k] || 0;
      const cost = usageCost(m);
      return { day, usd: cost.total, byMetric: cost.byMetric };
    });
  }

  /** What mirrorUsage last wrote to company_usage_day: day -> cost (USD),
   *  so a day that didn't change isn't written again. */
  daysMirrored(): Record<string, number> {
    try {
      const v = JSON.parse(this.setting("days_mirrored") || "{}");
      return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  }
  noteDaysMirrored(days: Record<string, number>) {
    this.setSetting("days_mirrored", JSON.stringify(days));
  }

  /** Set an amount (metrics counted in D1, read back). */
  set(month: string, app: string, metric: UsageMetric, amount: number) {
    this.ensure();
    this.sql.exec(
      "INSERT INTO usage_month (month, app, metric, amount) VALUES (?, ?, ?, ?) ON CONFLICT(month, app, metric) DO UPDATE SET amount = excluded.amount",
      month,
      app,
      metric,
      Math.max(0, Number(amount) || 0)
    );
  }

  /** A new size of stored data ("sqlite": an app's objects, "r2": files):
   *  the time since the last one is added at the old size first. */
  noteStorage(kind: "sqlite" | "r2", app: string, bytes: number, now = Date.now()) {
    this.ensure();
    this.integrate(now, kind, app);
    this.sql.exec(
      "INSERT INTO usage_storage (kind, app, bytes, at) VALUES (?, ?, ?, ?) ON CONFLICT(kind, app) DO UPDATE SET bytes = excluded.bytes, at = excluded.at",
      kind,
      app,
      Math.max(0, Number(bytes) || 0),
      now
    );
  }

  /** The size last noted for this app (and kind), in bytes (0: none). */
  storageBytes(kind: "sqlite" | "r2", app: string): number {
    this.ensure();
    const r = [...this.sql.exec("SELECT bytes FROM usage_storage WHERE kind = ? AND app = ?", kind, app)][0] as { bytes: number } | undefined;
    return Number(r?.bytes) || 0;
  }

  /** What all the storage held now costs per ms (USD, list prices). */
  storageRate(): number {
    this.ensure();
    let rate = 0;
    for (const r of [...this.sql.exec("SELECT kind, SUM(bytes) AS n FROM usage_storage GROUP BY kind")] as { kind: string; n: number }[]) {
      rate += (Number(r.n) || 0) * USAGE_PRICES[r.kind === "r2" ? "r2_byte_ms" : "storage_byte_ms"];
    }
    return rate;
  }

  /** Whether a size was noted for this app (and kind) at all. */
  hasStorage(kind: "sqlite" | "r2", app: string): boolean {
    this.ensure();
    return [...this.sql.exec("SELECT 1 FROM usage_storage WHERE kind = ? AND app = ?", kind, app)].length > 0;
  }

  /** Storage up to now: each size times the time it was held, split at
   *  day starts (byte-ms per month and day). Looked at every second while
   *  apps are visited, so only written when the size changes (noteStorage)
   *  or after STORAGE_WRITE_MS: until then in memory, worked out again from
   *  the row's time at every look, so a restart loses nothing. */
  integrate(now = Date.now(), kind?: string, app?: string) {
    this.ensure();
    const rows = (kind ? [...this.sql.exec("SELECT * FROM usage_storage WHERE kind = ? AND app = ?", kind, app)] : [...this.sql.exec("SELECT * FROM usage_storage")]) as {
      kind: string;
      app: string;
      bytes: number;
      at: number;
    }[];
    for (const r of rows) {
      let from = Number(r.at);
      const key = `${r.kind}|${r.app}`;
      this.accrued.delete(key);
      if (!(now > from)) continue;
      const write = !!kind || now - from >= STORAGE_WRITE_MS;
      const waits = new Held();
      const metric: UsageMetric = r.kind === "r2" ? "r2_byte_ms" : "storage_byte_ms";
      while (from < now) {
        const until = Math.min(now, nextDayStart(from));
        const v = Number(r.bytes) * (until - from);
        if (v > 0 && !write) waits.add(from, r.app, metric, v);
        else if (v > 0) {
          this.addMonth(monthOf(from), r.app, metric, v);
          this.addDay(dayOf(from), { [metric]: v });
        }
        from = until;
      }
      if (write) this.sql.exec("UPDATE usage_storage SET at = ? WHERE kind = ? AND app = ?", now, r.kind, r.app);
      else if (waits.months.size) this.accrued.set(key, waits);
    }
  }

  /** Storage counts again from now: the time before isn't counted. */
  skipStorage(now: number) {
    this.ensure();
    this.accrued.clear();
    this.sql.exec("UPDATE usage_storage SET at = ?", now);
  }

  /** Every amount of a month. */
  rows(month: string): { app: string; metric: UsageMetric; amount: number }[] {
    this.ensure();
    const rows = ([...this.sql.exec("SELECT app, metric, amount FROM usage_month WHERE month = ?", month)] as any[]).filter((r) => r.metric in USAGE_METRICS);
    // With what isn't written yet
    for (const held of [this.held, ...this.accrued.values()]) {
      for (const h of held.months.values()) {
        if (h.month !== month) continue;
        const row = rows.find((r) => r.app === h.app && r.metric === h.metric);
        if (row) row.amount += h.v;
        else rows.push({ app: h.app, metric: h.metric, amount: h.v });
      }
    }
    return rows;
  }

  /** The budget the owner set (USD), or null. */
  capSetting(): number | null {
    this.ensure();
    const row = [...this.sql.exec("SELECT v FROM usage_setting WHERE k = 'cap_usd'")][0] as { v: string } | undefined;
    const v = Number(row?.v);
    return row && Number.isFinite(v) && v > 0 ? v : null;
  }

  /** The most the budget may be set to: the default, or USAGE_CAPS.raised
   *  for a paid company once raising is allowed (reconciliation runs and
   *  RECONCILE_OK: CompanyApps.raiseAllowed). */
  static capMax(tier: Tier, raise = false): number {
    return tier === "paid" ? (raise ? USAGE_CAPS.raised : USAGE_CAPS.paid) : USAGE_CAPS.free;
  }

  /** The budget: the one set (admin API), else the default, never above
   *  capMax (a raised budget falls back to the default while raising isn't
   *  allowed), unless the admin forced it. */
  capOf(tier: Tier, raise = false): number {
    const max = this.capForced() ? USAGE_CAPS.raised : CompanyUsage.capMax(tier, raise);
    return Math.min(this.capSetting() ?? this.defaultOf(tier), max);
  }

  /** The admin set the budget regardless of the gate (force). */
  capForced(): boolean {
    return this.setting("cap_forced") === "1";
  }

  /** Set the budget (USD, whole cents; the admin API): from
   *  USAGE_CAPS.min to capMax; with `force` up to USAGE_CAPS.raised
   *  whatever the gate says (an override, e.g. after a wrong stop). */
  setCap(value: unknown, tier: Tier = "paid", raise = false, force = false): { cap: number } | { error: string } {
    const v = Math.round(Number(value) * 100) / 100;
    const max = force ? USAGE_CAPS.raised : CompanyUsage.capMax(tier, raise);
    if (!Number.isFinite(v) || v < USAGE_CAPS.min || v > max) {
      return {
        error: max > this.defaultOf(tier)
          ? `The budget can be between $${USAGE_CAPS.min} and $${max} a month.`
          : `Until raising is allowed (RECONCILE_OK and a recent reconciliation) the budget can only be lowered: between $${USAGE_CAPS.min} and $${max} a month.`
      };
    }
    this.ensure();
    this.setSetting("cap_usd", String(v));
    if (force) this.setSetting("cap_forced", "1");
    else this.sql.exec("DELETE FROM usage_setting WHERE k = 'cap_forced'");
    return { cap: v };
  }

  /** Claim a once-a-month alert (true the first time this month). */
  claimAlert(month: string, kind: string): boolean {
    this.ensure();
    return [...this.sql.exec("INSERT INTO usage_alert (month, kind, at) VALUES (?, ?, ?) ON CONFLICT(month, kind) DO NOTHING RETURNING kind", month, kind, new Date().toISOString())].length > 0;
  }

  /** A month's cost (USD) as the budget counts it: with `enforce`
   *  (RECONCILE_ENFORCE) the higher of OpenPolsia's count and the month with
   *  Cloudflare's numbers for the days it has complete (cloudOf); without,
   *  ours. With `included` (the month's included amount), plus the mark-up
   *  above it (markupOf) for a month from markupFrom on. Storage is
   *  integrated up to `now` first. */
  costOf(month: string, enforce = false, now = Date.now(), included?: number): number {
    this.integrate(now);
    const total: UsageAmounts = {};
    for (const r of this.rows(month)) total[r.metric] = (total[r.metric] || 0) + Number(r.amount);
    const ours = usageCost(total);
    const cloud = this.cloudOf(month, total);
    const cloudCost = cloud ? usageCost(cloud.amounts) : null;
    const cost = enforce && cloudCost !== null && cloudCost.total > ours.total ? cloudCost : ours;
    return cost.total + (included === undefined ? 0 : markupOf(cost, included, monthMarkedUp(month, this.markupFrom)));
  }

  /** This month: cost, budget, the metrics and apps that cost most. With
   *  `enforce` (RECONCILE_ENFORCE) the cost is the higher of OpenPolsia's
   *  count and the month with Cloudflare's numbers for the days it has
   *  complete (cloudOf); without, ours (Cloudflare's is only reported).
   *  The limit is the included amount, plus for a paid company what the
   *  wallet granted this month (`wallet`, wallet.ts): the included amount
   *  is spent first, then the wallet. `free` (USD): what was used that
   *  nobody is charged for (wallet.ts skip), on top of both. */
  status(tier: Tier, now = Date.now(), raise = false, enforce = false, wallet: WalletLimit | null = null, free = 0): UsageStatus {
    this.integrate(now);
    const month = monthOf(now);
    const total: UsageAmounts = {};
    const perApp = new Map<string, number>();
    for (const r of this.rows(month)) {
      total[r.metric] = (total[r.metric] || 0) + Number(r.amount);
      const c = (Number(r.amount) || 0) * USAGE_PRICES[r.metric];
      // (app "": the company's own storage, COMPANY_USAGE_LABEL)
      perApp.set(r.app, (perApp.get(r.app) || 0) + c);
    }
    const ours = usageCost(total);
    const cloud = this.cloudOf(month, total);
    const cloudCost = cloud ? usageCost(cloud.amounts) : null;
    // What the budget counts: the higher of the two (and its metrics)
    const useCloud = enforce && !!cloudCost && cloudCost.total > ours.total;
    const amounts = useCloud ? cloud!.amounts : total;
    const cost = useCloud ? cloudCost! : ours;
    // Pricing v3: what this company drew of the account's allowance
    const included = this.allowanceMode ? this.allowanceDrawn(month) : this.capOf(tier, raise);
    // Above the included amount, from USAGE_MARKUP_FROM on: cost + 10%
    // (paid companies: a free one stops at its included amount, no wallet)
    const marked = markupOf(cost, included, tier === "paid" && monthMarkedUp(month, this.markupFrom));
    // ... but not on what nobody is charged for (`free` has its share in it)
    const gross = cost.total + marked - included;
    const off = free > 0 && gross > 0 ? (marked * Math.min(free, gross)) / gross : 0;
    free -= off;
    const markup = marked - off;
    const billed = cost.total + markup;
    // The wallet (paid companies): what it granted, never above the cap;
    // frozen (balance below zero), only what was used already
    const w = tier === "paid" && wallet ? wallet : null;
    const over = Math.max(0, billed - included - free);
    const usable = w && w.allowed ? Math.max(0, Math.min(w.held, w.cap)) : 0;
    const limit = w && w.frozen ? Math.min(usable, over) : usable;
    const cap = included + free + limit;
    const metrics = METRIC_NAMES.filter((k) => (amounts[k] || 0) > 0)
      .map((k) => ({ metric: k, label: USAGE_METRICS[k], amount: amounts[k] || 0, usd: cost.byMetric[k] || 0 }))
      .sort((a, b) => b.usd - a.usd);
    // A limit of 0 (pricing v3: nothing drawn yet) stops only once something was used
    // (what nobody is charged for is in neither)
    const charged = free > 0 ? (billed - free < 1e-6 ? 0 : billed - free) : billed;
    const ratio = included + limit > 0 ? charged / (included + limit) : charged > 0 ? 1 : 0;
    const reached = ratio >= 1;
    const stop: BudgetStop | null = !reached
      ? null
      : !w
        ? "included"
        : !w.allowed
          ? "paused"
          : !w.frozen && (w.cap <= 0 || w.held >= w.cap)
            ? "cap"
            : "empty";
    return {
      month,
      cost: billed,
      markup,
      ourCost: ours.total,
      cloudCost: cloudCost ? cloudCost.total : null,
      cloudThrough: cloud ? cloud.through : null,
      cap,
      included,
      ...(free > 0 ? { free } : {}),
      ...(this.allowanceMode ? { allowance: true as const } : {}),
      capSet: this.capSetting() !== null,
      capMax: CompanyUsage.capMax(tier, raise),
      ratio,
      // Pricing v3: the warning is the account's allowance used up (the wallet pays from here)
      warn: this.allowanceMode ? this.allowanceEmpty(month) : billed >= USAGE_CAPS.warnAt * included,
      reached,
      stop,
      wallet: w
        ? {
            // What the wallet pays as it is booked: the use above the
            // included amount, within the hold (a cap lowered later
            // doesn't erase what was used before)
            used: Math.min(over, Math.max(0, w.held)),
            limit,
            held: w.held,
            cap: w.cap,
            allowed: w.allowed,
            frozen: w.frozen,
            empty: w.empty,
            drawable: w.allowed && !w.frozen && !w.empty && w.held < w.cap
          }
        : null,
      resetsAt: new Date(nextMonthStart(now)).toISOString(),
      metrics,
      apps: [...perApp.entries()].map(([app, c]) => ({ app, usd: c })).sort((a, b) => b.usd - a.usd),
      topDriver: metrics[0] && metrics[0].usd > 0 ? metrics[0].label : null
    };
  }
}

/** The page a visitor gets while the company's monthly budget is reached:
 *  503 (temporary: search engines come back), with when it ends. */
export function budgetReachedPage(resetsAt?: string): Response {
  const when = resetsAt ? new Date(resetsAt).toUTCString().replace(/ \d\d:\d\d:\d\d GMT$/, "") : "the start of next month";
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Paused for this month</title></head>` +
    `<body style="font-family:system-ui,sans-serif;max-width:560px;margin:15vh auto;padding:0 16px;color:#222"><h1 style="font-size:22px">Paused for this month</h1>` +
    `<p style="color:#555">This app used its monthly budget. It comes back on ${when}.</p></body></html>`;
  return new Response(html, { status: 503, headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store", "Retry-After": "3600", "x-openpolsia-budget": "reached" } });
}

// ---------- Counted outside the company DO (D1) ----------

/** The company DO as UsageBuffer reaches it (CompanyDO.appEdgeReport). */
export interface UsageSink {
  appEdgeReport(report: {
    requests: number;
    logs: { app: string; env: AppEnv; lines: CapturedLog[] }[];
    errors: never[];
    hits: never[];
    usage: { app: string; env: "production"; m: Record<string, number> }[];
    files?: number;
    retryId?: string;
  }): Promise<{ budget?: string } | unknown>;
}

/** Metrics counted in a worker isolate (the fetch gateway, env.FILES),
 *  sent to each company's DO as a report after flushMs, or at flushAt
 *  items: the budget hears of them within seconds. */
export class UsageBuffer {
  private amounts = new Map<string, Map<string, Record<string, number>>>();
  /** Changes of the size of a company's files (bytes, + or -) since the
   *  last flush: the company DO bills storage from the new size at once,
   *  not only from its next mirror (mirrorUsage makes it exact again). */
  private files = new Map<string, number>();
  private items = 0;
  private timer: Promise<void> | null = null;
  constructor(private o: { flushMs?: number; flushAt?: number; retryMs?: readonly number[] } = {}) {}

  add(sink: (companyId: string) => UsageSink | null, companyId: string, app: string, metric: UsageMetric, n: number, waitUntil?: (p: Promise<unknown>) => void) {
    if (!companyId || !(n > 0)) return;
    let byApp = this.amounts.get(companyId);
    if (!byApp) this.amounts.set(companyId, (byApp = new Map()));
    let m = byApp.get(app);
    if (!m) byApp.set(app, (m = {}));
    m[metric] = (m[metric] || 0) + n;
    this.queued(sink, waitUntil);
  }

  /** The company's files grew or shrank by `delta` bytes (files.ts). */
  addFiles(sink: (companyId: string) => UsageSink | null, companyId: string, delta: number, waitUntil?: (p: Promise<unknown>) => void) {
    if (!companyId || !Number.isFinite(delta) || delta === 0) return;
    this.files.set(companyId, (this.files.get(companyId) || 0) + delta);
    this.queued(sink, waitUntil);
  }

  private queued(sink: (companyId: string) => UsageSink | null, waitUntil?: (p: Promise<unknown>) => void) {
    this.items++;
    if (this.items >= (this.o.flushAt ?? 100)) {
      waitUntil?.(this.flush(sink));
      return;
    }
    if (!this.timer) {
      this.timer = new Promise<void>((r) => setTimeout(r, this.o.flushMs ?? 2_000)).then(() => {
        this.timer = null;
        return this.flush(sink);
      });
      waitUntil?.(this.timer);
    }
  }

  async flush(sink: (companyId: string) => UsageSink | null): Promise<void> {
    const all = [...this.amounts.entries()];
    const files = new Map(this.files);
    for (const id of files.keys()) if (!this.amounts.has(id)) all.push([id, new Map()]);
    this.amounts.clear();
    this.files.clear();
    this.items = 0;
    await Promise.all(
      all.map(async ([companyId, byApp]) => {
        try {
          if (!sink(companyId)) return;
          const delta = files.get(companyId);
          const report = {
            requests: 0,
            logs: [],
            errors: [],
            hits: [],
            usage: [...byApp.entries()].map(([app, m]) => ({ app, env: "production" as const, m })),
            ...(delta ? { files: delta } : {})
          };
          await sendReport(() => sink(companyId)!, report, this.o.retryMs);
        } catch (e) {
          console.error("usage: report lost", companyId, String(e).slice(0, 200));
        }
      })
    );
  }
}

/** Waits before another try of a report that failed */
export const RETRY_MS: readonly number[] = [1_000, 5_000];

/** A report to the company DO: tried again when it failed (the object
 *  restarted, the network), with an id, so one that did arrive isn't
 *  counted twice (CompanyUsage.wasSent); `to` gives a new stub each time
 *  (one that threw may stay broken). Not when the object is overloaded: more
 *  calls make that worse. Throws after the last try. */
export async function sendReport<R extends object, A>(to: () => { appEdgeReport(report: R & { retryId?: string }): Promise<A> }, report: R, waits: readonly number[] = RETRY_MS): Promise<A> {
  const r = { ...report, retryId: reportId() };
  for (let i = 0; ; i++) {
    try {
      return await to().appEdgeReport(r);
    } catch (e) {
      if (i >= waits.length || (e as { overloaded?: boolean })?.overloaded || /Durable Object is overloaded/i.test(String(e))) throw e;
      await new Promise((done) => setTimeout(done, waits[i]));
    }
  }
}
/** 16 hex digits: short, as many are kept at once (SENT_IDS_MAX) */
export const reportId = () => crypto.randomUUID().replace(/-/g, "").slice(-16);

/** UsageBuffer's way to a company's DO from a worker or a DO. */
export function companySink(env: { COMPANY_DO?: DurableObjectNamespace; DB: D1Database }): (companyId: string) => UsageSink | null {
  return (companyId) => (env.COMPANY_DO ? (companyDo({ DB: env.DB, COMPANY_DO: env.COMPANY_DO }, companyId) as unknown as UsageSink) : null);
}

/** This isolate's buffer (apps.ts AppGateway, app-files.ts). */
export const usageBuffer = new UsageBuffer();

/**
 * The company DO's numbers to D1 (company_usage), written as they are (a
 * repeat writes the same value), and the size of the company's files
 * (its file index, file-index.ts). This month, and the last one in the first two
 * days of a month (its last minutes). cost_usd is OpenPolsia's count,
 * cloud_usd the month with Cloudflare's numbers for its complete days (once
 * reconciliation has any), cap_usd the included amount; `extra` this
 * month's counted_usd (what the budget counts) and wallet_usd (the wallet's
 * part), from the company DO. And the days of those months
 * (company_usage_day, mirrorDays): the billing page's chart.
 */
export async function mirrorUsage(
  db: D1Database,
  companyId: string,
  usage: CompanyUsage,
  tier: Tier,
  now = Date.now(),
  raise = false,
  extra: Record<string, number> = {},
  companies?: DurableObjectNamespace,
  enforce = false
): Promise<void> {
  // (the index of its files: in the company's object, file-index.ts)
  const files = await fileIndex({ DB: db, COMPANY_DO: companies }, companyId)
    .total()
    .catch(() => null);
  if (files !== null) usage.noteStorage("r2", "", files, now);
  usage.integrate(now);
  const months = [monthOf(now)];
  if (now - monthStart(now) < 2 * 86400_000) months.push(monthOf(monthStart(now) - 1));
  const at = new Date(now).toISOString();
  for (const month of months) {
    const rows = usage.rows(month);
    const total: UsageAmounts = {};
    for (const r of usage.rows(month)) total[r.metric] = (total[r.metric] || 0) + r.amount;
    const stmts = rows.map((r) =>
      db
        .prepare(
          `INSERT INTO company_usage (company_id, month, app, metric, amount, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
           ON CONFLICT(company_id, month, app, metric) DO UPDATE SET amount = excluded.amount, updated_at = excluded.updated_at`
        )
        .bind(companyId, month, r.app, r.metric, r.amount, at)
    );
    // The month's cost and budget, for reports across companies
    const cloud = usage.cloudOf(month, total);
    for (const [metric, amount] of [
      ["cost_usd", usageCost(total).total],
      ["cap_usd", usage.allowanceMode ? usage.allowanceDrawn(month) : usage.capOf(tier, raise)],
      ...(cloud ? [["cloud_usd", usageCost(cloud.amounts).total] as const] : []),
      // This month only: what the budget counts and the wallet's part
      // (wallet.ts reads them for the wallet tool)
      ...(month === monthOf(now) ? Object.entries(extra).filter(([, v]) => Number.isFinite(v)) : [])
    ] as const) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO company_usage (company_id, month, app, metric, amount, updated_at) VALUES (?1, ?2, '', ?3, ?4, ?5)
             ON CONFLICT(company_id, month, app, metric) DO UPDATE SET amount = excluded.amount, updated_at = excluded.updated_at`
          )
          .bind(companyId, month, metric, amount, at)
      );
    }
    if (stmts.length) await db.batch(stmts);
  }
  // The days: on their own, so a failure here never holds up the month's
  // numbers (the budget, the wallet), and tried again at the next mirror
  await mirrorDays(db, companyId, usage, months, enforce, now).catch((e) => console.error("usage: days not mirrored", String(e).slice(0, 200)));
}

/** Rounded for D1 and for the change check (a nano-dollar) */
const nano = (n: number) => Math.round(n * 1e9) / 1e9;

/**
 * The company's days of these months to D1 (company_usage_day: the cost
 * of each UTC day as the budget counts it, CompanyUsage.dayCosts, and its
 * items, USD per metric, at list prices before the mark-up), for the
 * billing page's chart: one row per day, only the days whose cost changed
 * since the last mirror (usually today alone), in batches of 50.
 */
export async function mirrorDays(db: D1Database, companyId: string, usage: CompanyUsage, months: string[], enforce = false, now = Date.now()): Promise<number> {
  const had = usage.daysMirrored();
  const keep: Record<string, number> = {};
  const at = new Date(now).toISOString();
  const stmts: D1PreparedStatement[] = [];
  for (const month of months) {
    for (const d of usage.dayCosts(month, enforce, now)) {
      const cost = nano(d.usd);
      keep[d.day] = cost;
      if (had[d.day] === cost) continue;
      const items: Record<string, number> = {};
      for (const [k, v] of Object.entries(d.byMetric)) if (nano(v) > 0) items[k] = nano(v);
      stmts.push(
        db
          .prepare(
            `INSERT INTO company_usage_day (company_id, day, cost_usd, items, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(company_id, day) DO UPDATE SET cost_usd = excluded.cost_usd, items = excluded.items, updated_at = excluded.updated_at`
          )
          .bind(companyId, d.day, cost, JSON.stringify(items), at)
      );
    }
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  // (a batch that failed threw: nothing noted, all of it again next time)
  usage.noteDaysMirrored(keep);
  return stmts.length;
}

/** Days past DAYS_KEEP_MS out of company_usage_day (the daily cron). */
export async function pruneUsageDays(db: D1Database, now = Date.now()): Promise<void> {
  await db.prepare("DELETE FROM company_usage_day WHERE day < ?").bind(dayOf(now - DAYS_KEEP_MS)).run();
}
