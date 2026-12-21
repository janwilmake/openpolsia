// "Show revenue publicly" (research/verified-revenue.md): one switch per
// company, on its page, that only its owner turns on (worker.ts POST
// /api/company/<id>/revenue-public): not a member, not an admin, not the AI
// (no tool sets it). Off by default. On: the time, the user and the text
// they saw (D1 revenue_public), in the company's activity, and the numbers
// computed at once in the company's object (company-do.ts revenueRefresh,
// payments/revenue.ts), then daily (the 07:00 cron). Off: the page and the
// JSON go at once (every view checks the row first; pages/revenue-page.ts)
// and the object's numbers are deleted. A new owner (a handover) starts
// with it off.
//
// In the second part (late-part.ts): a visit never loads this.
import type { Env } from "./types";
import { brandOf, type Brand } from "./brand";
import { recordAudit } from "./audit";
import { companyDo } from "./company-region";
import { getAccount, platformCall } from "../capabilities/payments/stripe-connect";
import { sharedChargesOf } from "../capabilities/payments/stripe-owner";
import { computeRevenue, revenueSigner, signedSnapshot, type RevenueSnapshot, type RevenueSource } from "../capabilities/payments/revenue";

/** /revenue/<slug>, .json and .svg (pages/revenue-page.ts) */
export const REVENUE_PATH = "/revenue";
export const REVENUE_SWITCH_LABEL = "Show revenue publicly";
/** Where the company's object keeps its snapshot */
export const SNAPSHOT_KEY = "revenuePublic";
/** Companies refreshed per daily run */
export const DAILY_REFRESH_MAX = 500;

export const revenueUrl = (brand: Brand, slug: string) => `https://${brand.siteDomain}${REVENUE_PATH}/${encodeURIComponent(slug)}`;

/** What the owner reads (and agrees to) before it goes on; kept with the switch */
export const revenueConfirmText = (url: string) =>
  `Anyone can then see this company's revenue at ${url}: per month for the last 12 months, its MRR and its number of paying customers, read by us from its Stripe account and updated daily. Totals only, never single payments or customers; a month with fewer than 5 paying customers shows a range. Turn it off here at any time: the page goes at once.`;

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
  await recordAudit(db, { companyId, kind: "user", actorId: who.userId, label: who.label ?? null, via: "page", action: "company.revenuePublic", detail: on ? "on" : "off" });
  return { on };
}

/** Its live account, and its own payments on the founder's account it sold through */
async function sourcesOf(env: Env, companyId: string, nowMs: number): Promise<RevenueSource[]> {
  const own = await getAccount(env.DB, companyId, "live");
  return [...(own ? [{ account: own.account_id, its: null }] : []), ...(await sharedChargesOf(env.DB, companyId, nowMs / 1000 + 1))];
}

/** In the company's object (company-do.ts revenueRefresh): the numbers read
 *  from Stripe now, kept in its storage (its region) while the switch is
 *  on. Off (also when it went off while reading): nothing kept. */
export async function refreshRevenue(
  env: Env,
  companyId: string,
  storage: { put(key: string, value: unknown): Promise<void>; delete(key: string): Promise<boolean> },
  nowMs = Date.now()
): Promise<{ ok: true; computedAt: string } | { off: true } | { error: string }> {
  if (!(await revenueSwitch(env.DB, companyId)).on) return { off: true };
  const co = await env.DB.prepare(`SELECT slug, brand FROM "company" WHERE id = ?`).bind(companyId).first<{ slug: string; brand: string | null }>();
  if (!co) return { off: true };
  let snap: RevenueSnapshot;
  try {
    const sources = await sourcesOf(env, companyId, nowMs);
    const statement = await computeRevenue({ slug: co.slug, sources, nowMs, get: (path, params, account) => platformCall(env, "live", "GET", path, params, account ? { account } : {}) });
    snap = await signedSnapshot(statement, await revenueSigner(env, brandOf(co.brand).siteDomain));
  } catch (e) {
    const error = String((e as Error)?.message || e).slice(0, 200);
    console.error("revenue snapshot failed", companyId, error);
    return { error };
  }
  // Turned off meanwhile: keep nothing
  if (!(await revenueSwitch(env.DB, companyId)).on) {
    await storage.delete(SNAPSHOT_KEY);
    return { off: true };
  }
  await storage.put(SNAPSHOT_KEY, snap);
  await env.DB.prepare(`UPDATE revenue_public SET snapshot_at = ? WHERE company_id = ?`).bind(snap.statement.computedAt, companyId).run();
  return { ok: true, computedAt: snap.statement.computedAt };
}

/** The object's numbers deleted (the switch went off) */
export async function clearRevenue(env: Env, companyId: string): Promise<void> {
  await (companyDo(env, companyId) as unknown as { revenueClear(): Promise<void> }).revenueClear();
  await env.DB.prepare(`UPDATE revenue_public SET snapshot_at = NULL WHERE company_id = ?`).bind(companyId).run();
}

/** Computed now in the company's object (the switch just went on, and daily) */
export const refreshInObject = (env: Env, companyId: string) =>
  (companyDo(env, companyId) as unknown as { revenueRefresh(id: string): Promise<Awaited<ReturnType<typeof refreshRevenue>>> }).revenueRefresh(companyId);

/** The daily run (worker.ts, 07:00 UTC): every company that shows it gets
 *  fresh numbers; one that no longer does (off, a new owner) has its
 *  numbers deleted. One at a time: a few Stripe calls each. */
export async function refreshPublicRevenue(env: Env): Promise<{ refreshed: number; cleared: number; failed: number }> {
  const out = { refreshed: 0, cleared: 0, failed: 0 };
  let rows: { company_id: string; shown: number; gone: number }[];
  try {
    rows =
      (
        await env.DB.prepare(
          `SELECT r.company_id, (r.on_at IS NOT NULL AND r.on_by = c.user_id) AS shown, c.id IS NULL AS gone FROM revenue_public r LEFT JOIN "company" c ON c.id = r.company_id
           WHERE r.on_at IS NOT NULL OR r.snapshot_at IS NOT NULL ORDER BY r.company_id LIMIT ?`
        )
          .bind(DAILY_REFRESH_MAX)
          .all<{ company_id: string; shown: number; gone: number }>()
      ).results || [];
  } catch (e) {
    if (missing(e)) return out;
    throw e;
  }
  for (const r of rows) {
    try {
      // A deleted company: its object went with it; the row goes too
      if (r.gone) await env.DB.prepare(`DELETE FROM revenue_public WHERE company_id = ?`).bind(r.company_id).run();
      else if (r.shown) {
        const res = await refreshInObject(env, r.company_id);
        if ("error" in res) out.failed++;
        else if ("ok" in res) out.refreshed++;
      } else {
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
