// "Show revenue publicly" (research/verified-revenue.md): one switch per
// company, on its page, that only its owner turns on (worker.ts POST
// /api/company/<id>/revenue-public): not a member, not an admin, not the AI
// (no tool sets it). Off by default. On: the time, the user and the text
// they saw (D1 revenue_public), in the company's activity, and the numbers
// computed at once in the company's object (company-do.ts revenueRefresh,
// payments/revenue.ts), then daily (the 07:00 cron). Off: the page and the
// JSON go at once (every view checks the row first; pages/revenue-page.ts)
// and the object's numbers are deleted. A new owner (a handover,
// handover.ts) turns it off (off_by 'handover'): handing it back doesn't
// turn it on again.
//
// The object computes once at a time (company-do.ts), keeps its last try
// and failure (STATE_KEY), and after a failure waits an hour; a page view
// never computes: no numbers yet is "not computed yet".
//
// In the second part (late-part.ts): a visit never loads this.
import type { Env } from "./types";
import { brandOf, type Brand } from "./brand";
import { recordAudit } from "./audit";
import { companyDo } from "./company-region";
import { getAccount, platformCall } from "../capabilities/payments/stripe-connect";
import { sharedChargesOf } from "../capabilities/payments/stripe-owner";
import { REVENUE_HANDOVER_SQL } from "./handover";
import { MIN_CUSTOMERS, SETTLE_DAYS, computeRevenue, revenueSigner, signedSnapshot, type RevenueFrozen, type RevenueSnapshot, type RevenueSource } from "../capabilities/payments/revenue";

/** /revenue/<slug>, .json and .svg (pages/revenue-page.ts) */
export const REVENUE_PATH = "/revenue";
export const REVENUE_SWITCH_LABEL = "Show revenue publicly";
/** Where the company's object keeps its snapshot, and its last try */
export const SNAPSHOT_KEY = "revenuePublic";
export const STATE_KEY = "revenuePublicState";
/** The closed months and the month's MRR, as published: never computed again (RevenueFrozen) */
export const FROZEN_KEY = "revenuePublicFrozen";
/** The last run that worked: kept when the switch goes off, so turning it
 *  on again within the hour doesn't read Stripe again */
export const LAST_OK_KEY = "revenuePublicLastOk";
/** The month MRR was last taken in: kept when the switch goes off, so
 *  turning it off and on mid-month doesn't take an exact MRR again */
export const MRR_MONTH_KEY = "revenuePublicMrrMonth";
/** Bumped by every clear (revenueClear): a run that began before it keeps nothing */
export const GEN_KEY = "revenuePublicGen";
/** Turned on within this long of a run that worked: no new run (the daily one comes) */
export const ON_AGAIN_MS = 3600_000;
/** After a failure, no new try for this long (the switch, the daily run) */
export const RETRY_AFTER_FAILURE_MS = 3600_000;
/** Companies refreshed per daily run, the longest untried first */
export const DAILY_REFRESH_MAX = 500;

/** The object's last try: when, and when and why it failed last (null: the last try worked) */
export interface RevenueState {
  triedAt: string | null;
  failedAt: string | null;
  error: string | null;
  computedAt: string | null;
}

export const revenueUrl = (brand: Brand, slug: string) => `https://${brand.siteDomain}${REVENUE_PATH}/${encodeURIComponent(slug)}`;

/** What the owner reads (and agrees to) before it goes on; kept with the switch */
export const revenueConfirmText = (url: string) =>
  `Anyone can then see this company's revenue at ${url}: per month for the last 12 months, split per app, by app name, its MRR and its number of paying customers, read by us from its Stripe account every day. Totals only, rounded; single payments or customers are made hard to work out: amounts rounded to 2 significant figures, counts in bands, a month shown ${SETTLE_DAYS} days after it ends and then not changed (later refunds not shown, unless they pass 10% of it: then a range, revised), the current month as a range, months that closed before it was last turned on as ranges, MRR once a month, and a range wherever fewer than ${MIN_CUSTOMERS} paying customers make up a month, its MRR or an app's part, or one of them more than 20% of it, or two more than 35%. Someone who buys in the same month can still narrow down what others paid. Turn it off here at any time: the page goes at once.`;

/** Before migration 0190 there is none: off everywhere */
const missing = (e: unknown) => /no such table: revenue_public/i.test(String((e as Error)?.message ?? e));

/** On for this company now: set, and by its owner now */
export async function revenueSwitch(db: D1Database, companyId: string): Promise<{ on: boolean; onAt: string | null }> {
  try {
    const r = await db
      .prepare(`SELECT r.on_at FROM revenue_public r JOIN "company" c ON c.id = r.company_id WHERE r.company_id = ? AND r.on_at IS NOT NULL AND r.on_by = c.user_id`)
      .bind(companyId)
      .first<{ on_at: string }>();
    return { on: !!r, onAt: r?.on_at ?? null };
  } catch (e) {
    if (missing(e)) return { on: false, onAt: null };
    throw e;
  }
}

/** The company a public URL names, when its revenue is shown */
export async function shownCompany(db: D1Database, slug: string): Promise<{ id: string; slug: string; name: string; brand: Brand; onAt: string } | null> {
  try {
    const r = await db
      .prepare(`SELECT c.id, c.slug, c.name, c.brand, r.on_at FROM "company" c JOIN revenue_public r ON r.company_id = c.id WHERE c.slug = ? AND r.on_at IS NOT NULL AND r.on_by = c.user_id`)
      .bind(slug)
      .first<{ id: string; slug: string; name: string | null; brand: string | null; on_at: string }>();
    return r ? { id: r.id, slug: r.slug, name: r.name || r.slug, brand: brandOf(r.brand), onAt: r.on_at } : null;
  } catch (e) {
    if (missing(e)) return null;
    throw e;
  }
}

/** The owner's click (worker.ts checked it is the owner, signed in, same
 *  origin): on with the text they saw, or off. The object's numbers are the
 *  caller's to compute or delete (companyDo revenueRefresh / revenueClear). */
export async function setRevenuePublic(db: D1Database, companyId: string, on: boolean, who: { userId: string; label?: string | null }, agreed: string, now = new Date().toISOString()): Promise<{ on: boolean } | { error: string }> {
  try {
    if (on)
      await db
        .prepare(
          `INSERT INTO revenue_public (company_id, on_at, on_by, agreed) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(company_id) DO UPDATE SET on_at = excluded.on_at, on_by = excluded.on_by, agreed = excluded.agreed, off_at = NULL, off_by = NULL`
        )
        .bind(companyId, now, who.userId, agreed)
        .run();
    else await db.prepare(`UPDATE revenue_public SET on_at = NULL, off_at = ?2, off_by = ?3 WHERE company_id = ?1 AND on_at IS NOT NULL`).bind(companyId, now, who.userId).run();
  } catch (e) {
    if (missing(e)) return { error: "This setting isn't available yet. Try again later." };
    throw e;
  }
  await recordAudit(db, { companyId, kind: "user", actorId: who.userId, label: who.label ?? null, via: "page", signedIn: "website", action: "company.revenuePublic", detail: on ? "on" : "off" });
  return { on };
}

/** Its live account, and its own payments on the founder's account it sold through */
async function sourcesOf(env: Env, companyId: string, nowMs: number): Promise<RevenueSource[]> {
  const own = await getAccount(env.DB, companyId, "live");
  return [...(own ? [{ account: own.account_id, its: null }] : []), ...(await sharedChargesOf(env.DB, companyId, nowMs / 1000 + 1))];
}

type Storage = { get(key: string): Promise<unknown>; put(key: string, value: unknown): Promise<void>; delete(key: string): Promise<boolean> };

/** What the owner reads when it failed: ours as is, Stripe's shortened */
function failureText(e: unknown): string {
  const m = String((e as Error)?.message || e).replace(/\s+/g, " ").trim();
  const t = (/^(More than|The Stripe account)/.test(m) ? m : `Stripe couldn't be read: ${m || "no answer"}`).slice(0, 200);
  return /[.!?]$/.test(t) ? t : t + ".";
}

/** In the company's object (company-do.ts revenueRefresh, one at a time):
 *  the numbers read from Stripe now, kept in its storage (its region) while
 *  the switch is on. Off (also when it went off while reading): nothing
 *  kept. Within an hour of a failure: not tried (wait). */
export function refreshRevenue(env: Env, companyId: string, storage: Storage, nowMs = Date.now(), why: "on" | "daily" = "daily"): Promise<Refreshed> {
  // One at a time per company (its object is in one isolate): a second ask gets the running one's answer
  let run = running.get(companyId);
  if (!run) {
    run = computeAndKeep(env, companyId, storage, nowMs, why).finally(() => running.delete(companyId));
    running.set(companyId, run);
  }
  return run;
}
type Refreshed = { ok: true; computedAt: string } | { off: true } | { error: string; wait?: true } | { skipped: true; lastOk: string };
const running = new Map<string, Promise<Refreshed>>();

async function computeAndKeep(env: Env, companyId: string, storage: Storage, nowMs: number, why: "on" | "daily"): Promise<Refreshed> {
  if (!(await revenueSwitch(env.DB, companyId)).on) return { off: true };
  const co = await env.DB.prepare(`SELECT slug, brand FROM "company" WHERE id = ?`).bind(companyId).first<{ slug: string; brand: string | null }>();
  if (!co) return { off: true };
  // Turned on again within the hour of a run that worked: the daily run reads it
  const lastOk = (await storage.get(LAST_OK_KEY)) as string | undefined;
  if (why === "on" && lastOk && nowMs - Date.parse(lastOk) < ON_AGAIN_MS) return { skipped: true, lastOk };
  const gen = ((await storage.get(GEN_KEY)) as number | undefined) ?? 0;
  const was = ((await storage.get(STATE_KEY)) as RevenueState | undefined) ?? { triedAt: null, failedAt: null, error: null, computedAt: null };
  if (was.failedAt && nowMs - Date.parse(was.failedAt) < RETRY_AFTER_FAILURE_MS) return { error: was.error || "failed", wait: true };
  const now = new Date(nowMs).toISOString();
  await storage.put(STATE_KEY, { ...was, triedAt: now });
  let snap: RevenueSnapshot;
  let statement: Awaited<ReturnType<typeof computeRevenue>>["statement"];
  let frozen: RevenueFrozen | null;
  try {
    const brand = brandOf(co.brand);
    const sources = await sourcesOf(env, companyId, nowMs);
    const frozenBefore = ((await storage.get(FROZEN_KEY)) as RevenueFrozen | undefined) ?? null;
    // Shown before (a run worked) but nothing frozen now: the switch went on
    // again (or a new owner); months that closed before now only as ranges
    const mrrMonth = ((await storage.get(MRR_MONTH_KEY)) as string | undefined) ?? null;
    const out = await computeRevenue({ slug: co.slug, sources, nowMs, frozen: frozenBefore, since: !frozenBefore && lastOk ? nowMs : 0, mrrMonth, get: (path, params, account) => platformCall(env, "live", "GET", path, params, account ? { account } : {}) });
    statement = out.statement;
    frozen = out.frozen;
    snap = await signedSnapshot(statement, { page: revenueUrl(brand, co.slug), operator: brand.siteDomain }, await revenueSigner(env, brand.siteDomain));
  } catch (e) {
    const error = failureText(e);
    console.error("revenue snapshot failed", companyId, error);
    // Cleared meanwhile (off): no failure kept for numbers no longer shown
    if ((((await storage.get(GEN_KEY)) as number | undefined) ?? 0) !== gen) return { off: true };
    await storage.put(STATE_KEY, { ...was, triedAt: now, failedAt: now, error });
    return { error };
  }
  // Turned off meanwhile: keep nothing
  if (!(await revenueSwitch(env.DB, companyId)).on) {
    await clearRevenueStorage(storage);
    return { off: true };
  }
  // Cleared since this run began (off, a handover): keep nothing. Checked
  // right before writing, nothing that waits on D1 in between
  if ((((await storage.get(GEN_KEY)) as number | undefined) ?? 0) !== gen) return { off: true };
  // Closed months and the month's MRR: frozen from now on
  if (frozen) await storage.put(FROZEN_KEY, frozen);
  if (frozen?.mrr) await storage.put(MRR_MONTH_KEY, frozen.mrr.month);
  else await storage.delete(FROZEN_KEY);
  await storage.put(SNAPSHOT_KEY, snap);
  await storage.put(LAST_OK_KEY, now);
  await storage.put(STATE_KEY, { triedAt: now, failedAt: null, error: null, computedAt: snap.statement.computedAt });
  await env.DB.prepare(`UPDATE revenue_public SET snapshot_at = ? WHERE company_id = ?`).bind(snap.statement.computedAt, companyId).run();
  return { ok: true, computedAt: snap.statement.computedAt };
}

/** In the company's object (company-do.ts revenueClear): its numbers, the
 *  frozen months and the last try's state go, so the owner's card never
 *  speaks of numbers the page doesn't show. LAST_OK_KEY (ON_AGAIN_MS) and
 *  MRR_MONTH_KEY stay. */
export async function clearRevenueStorage(storage: Storage): Promise<void> {
  // First the generation: a run still reading Stripe sees it and keeps nothing
  await storage.put(GEN_KEY, (((await storage.get(GEN_KEY)) as number | undefined) ?? 0) + 1);
  for (const key of [SNAPSHOT_KEY, FROZEN_KEY, STATE_KEY]) await storage.delete(key);
}

/** The object's numbers deleted (the switch went off) */
export async function clearRevenue(env: Env, companyId: string): Promise<void> {
  await (companyDo(env, companyId) as unknown as { revenueClear(): Promise<void> }).revenueClear();
  await env.DB.prepare(`UPDATE revenue_public SET snapshot_at = NULL WHERE company_id = ?`).bind(companyId).run();
}

/** Computed now in the company's object (the switch just went on, and daily) */
export const refreshInObject = (env: Env, companyId: string, why: "on" | "daily" = "daily") =>
  (companyDo(env, companyId) as unknown as { revenueRefresh(id: string, why: string): Promise<Awaited<ReturnType<typeof refreshRevenue>>> }).revenueRefresh(companyId, why);

/** The owner's card line while it is on: the last numbers' time, or why there are none */
export function revenueStatusLine(st: RevenueState | null): string {
  const t = (iso: string) => iso.slice(0, 16).replace("T", " ") + " UTC";
  if (st?.failedAt && st.error) return `Couldn't be computed at ${t(st.failedAt)}: ${st.error} It is tried again within a day.${st.computedAt ? ` The page shows the numbers of ${t(st.computedAt)}.` : ""}`;
  if (st?.computedAt) return `Updated ${t(st.computedAt)}.`;
  return "Not computed yet: the numbers are read from Stripe within a day.";
}

/** The object's last try, for the owner's card (null: none, or not read) */
export const revenueStateOf = (env: Env, companyId: string): Promise<RevenueState | null> =>
  (companyDo(env, companyId) as unknown as { revenueState(): Promise<RevenueState | null> }).revenueState().catch(() => null);



/** The daily run (worker.ts, 07:00 UTC): every company that shows it gets
 *  fresh numbers, the longest untried first (so none waits behind 500
 *  others for more than a few days); one that no longer does (off, a new
 *  owner: then off for good) has its numbers deleted. One at a time: a few
 *  Stripe calls each. */
export async function refreshPublicRevenue(env: Env, nowMs = Date.now()): Promise<{ refreshed: number; cleared: number; failed: number }> {
  const out = { refreshed: 0, cleared: 0, failed: 0 };
  let rows: { company_id: string; shown: number; gone: number; moved: number }[];
  try {
    rows =
      (
        await env.DB.prepare(
          `SELECT r.company_id, (r.on_at IS NOT NULL AND r.on_by = c.user_id) AS shown, c.id IS NULL AS gone, (r.on_at IS NOT NULL AND r.on_by != c.user_id) AS moved
             FROM revenue_public r LEFT JOIN "company" c ON c.id = r.company_id
            WHERE r.on_at IS NOT NULL OR r.snapshot_at IS NOT NULL ORDER BY r.tried_at IS NOT NULL, r.tried_at, r.company_id LIMIT ?`
        )
          .bind(DAILY_REFRESH_MAX)
          .all<{ company_id: string; shown: number; gone: number; moved: number }>()
      ).results || [];
  } catch (e) {
    if (missing(e)) return out;
    throw e;
  }
  const now = new Date(nowMs).toISOString();
  for (const r of rows) {
    try {
      // A deleted company: its object went with it; the row goes too
      if (r.gone) {
        await env.DB.prepare(`DELETE FROM revenue_public WHERE company_id = ?`).bind(r.company_id).run();
        continue;
      }
      await env.DB.prepare(`UPDATE revenue_public SET tried_at = ? WHERE company_id = ?`).bind(now, r.company_id).run();
      if (r.shown) {
        const res = await refreshInObject(env, r.company_id);
        if ("error" in res) out.failed++;
        else if ("ok" in res) out.refreshed++;
      } else {
        // Another owner than who turned it on (a handover the batch missed): off for good
        if (r.moved) await env.DB.prepare(REVENUE_HANDOVER_SQL).bind(null, r.company_id, now).run();
        await clearRevenue(env, r.company_id);
        out.cleared++;
      }
    } catch (e) {
      out.failed++;
      console.error("revenue daily refresh failed", r.company_id, String((e as Error)?.message || e).slice(0, 160));
    }
  }
  return out;
}
