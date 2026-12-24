// Payments Stripe took less than our fee on, or nothing. The fee is Stripe's
// Platform pricing rule (fee.ts), and Stripe's docs leave room for payments
// it doesn't cover (docs.stripe.com/connect/platform-pricing-tools: for
// Custom and Express account types, none but cards). Stripe makes the fee a
// moment after the payment, so a payment whose fee no event told is read
// from Stripe an hour later (the 15-minute cron): the fee it has, or 0, is
// what the dashboard shows from then on instead of an estimate. The owner
// gets an email about live ones: each payment once, a few emails a day.
import { reserveDailyLimit } from "../../platform/caps";
import { alertOwner } from "../../platform/owner-alert";
import type { Env } from "../../platform/types";
import { feeCurrencyKnown, feeDueSql, flatStartOf } from "./fee";
import { moneyText } from "./money";
import { feeIdOf, getAccount, platformCall, StripeApiError, type StripeMode } from "./stripe-connect";
import { sharedChargesOf } from "./stripe-owner";

const WAIT_MS = 60 * 60_000;
const LOOK_BACK_MS = 14 * 86400_000;
const READS_PER_RUN = 20;
const ALERTS_PER_DAY = 3;

/** Our fee on a charge as Stripe has it (0: none); null when the charge
 *  isn't on an account of the company's now, or the fee is in another
 *  currency than the charge (it can't be compared, or kept with it). */
async function feeAtStripe(env: Env, companyId: string, mode: StripeMode, chargeId: string): Promise<number | null> {
  const own = (await getAccount(env.DB, companyId, mode))?.account_id;
  const shared = mode === "live" ? (await sharedChargesOf(env.DB, companyId, Date.now() / 1000)).map((s) => s.account) : [];
  for (const account of [...(own ? [own] : []), ...shared]) {
    let ch: any;
    try {
      ch = await platformCall(env, mode, "GET", `/v1/charges/${chargeId}`, undefined, { account });
    } catch (e) {
      if (e instanceof StripeApiError && (e.status === 404 || e.status === 403)) continue;
      throw e;
    }
    if (ch?.id !== chargeId) continue;
    const feeId = feeIdOf(ch);
    if (!feeId) return Number.isInteger(ch.application_fee_amount) ? ch.application_fee_amount : 0;
    const fee = await platformCall(env, mode, "GET", `/v1/application_fees/${feeId}`);
    return Number.isInteger(fee?.amount) && String(fee.currency).toLowerCase() === String(ch.currency).toLowerCase() ? fee.amount : null;
  }
  return null;
}

/** The 15-minute cron. How many payments the owner was told about now. */
export async function missingFees(env: Env, nowMs = Date.now()): Promise<number> {
  const from = flatStartOf(env);
  if (!Number.isFinite(from) || from * 1000 > nowMs) return 0;
  const since = new Date(Math.max(from * 1000, nowMs - LOOK_BACK_MS)).toISOString();
  const waited = new Date(nowMs - WAIT_MS).toISOString();
  // (updated_at too: a payment that settled days after it was made was only paid then)
  const { results: unknown } = await env.DB.prepare(
    "SELECT charge_id, company_id, mode FROM stripe_charge WHERE created_at >= ? AND created_at < ? AND updated_at < ? AND captured > 0 AND fee IS NULL ORDER BY mode, updated_at LIMIT ?"
  )
    .bind(since, waited, waited, READS_PER_RUN)
    .all<{ charge_id: string; company_id: string; mode: StripeMode }>();
  for (const c of unknown) {
    const fee = await feeAtStripe(env, c.company_id, c.mode, c.charge_id).catch((e) => {
      console.log("stripe fee not read", c.charge_id, String((e as Error)?.message || e).slice(0, 160));
      return null;
    });
    // Not known: later again, after the others
    await env.DB.prepare("UPDATE stripe_charge SET fee = COALESCE(fee, ?), updated_at = ? WHERE charge_id = ?").bind(fee, new Date(nowMs).toISOString(), c.charge_id).run();
  }
  if (!env.ADMIN_EMAILS || !env.RESEND_API_KEY) return 0;
  const due = feeDueSql();
  const { results: short } = await env.DB.prepare(
    `SELECT s.charge_id, s.company_id, s.currency, s.captured, s.fee, ${due} AS due FROM stripe_charge s LEFT JOIN "company" c ON c.id = s.company_id
     WHERE s.mode = 'live' AND s.created_at >= ? AND s.captured > 0 AND s.fee IS NOT NULL AND s.fee < ${due} - 1 AND COALESCE(c.fee_bps, 1) > 0
       AND NOT EXISTS (SELECT 1 FROM alert_log a WHERE a.kind = 'fee_short:' || s.charge_id)
     ORDER BY s.created_at LIMIT 50`
  )
    .bind(since)
    .all<{ charge_id: string; company_id: string; currency: string; captured: number; fee: number; due: number }>();
  // Another currency may have a minimum we don't know: only a fee of nothing is sure
  const rows = short.filter((r) => r.fee === 0 || feeCurrencyKnown(r.currency));
  if (!rows.length || !(await reserveDailyLimit(env.DB, "fee_short_alert", ALERTS_PER_DAY))) return 0;
  console.error("stripe took less than the fee", rows.map((r) => r.charge_id).join(" ").slice(0, 1000));
  const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const sent = await alertOwner(
    env,
    null,
    `Stripe took ${rows.every((r) => r.fee === 0) ? "no fee" : "less than the fee"} on ${rows.length} payment${rows.length === 1 ? "" : "s"}`,
    `<p>Live payments where Stripe's Platform pricing rule took less than our fee. Stripe's own costs on them are ours. Check the rule, and which payment method it was.</p><ul>${rows
      .map((r) => `<li>company ${esc(r.company_id)} · ${esc(r.charge_id)} · ${esc(moneyText(r.captured, r.currency))} · fee ${esc(moneyText(r.fee, r.currency))}, not ${esc(moneyText(r.due, r.currency))}</li>`)
      .join("")}</ul>`
  );
  // Told only once the email went out: else the next run tries again (within the day's emails)
  if (!sent) return 0;
  for (const r of rows) await env.DB.prepare("INSERT INTO alert_log (kind, last_sent) VALUES (?, ?) ON CONFLICT(kind) DO NOTHING").bind(`fee_short:${r.charge_id}`, new Date(nowMs).toISOString()).run();
  return rows.length;
}
