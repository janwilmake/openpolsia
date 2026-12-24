// Auto-charge (pricing v3, Firmkit company files: research/pricing-v3.md): with a saved card and
// auto-recharge on, the founder's agent buys without a checkout link (a
// domain on the saved card, a phone number from the wallet, which
// recharges the card off-session). Every guardrail is here, in one place:
//
// - Two limits per account, on the wallet row (migration 0094):
//   purchase_limit_cents (one purchase; default AGENT_SPEND.purchaseCents)
//   and month_limit_cents (the monthly spending limit: all spend this
//   calendar month, UTC, the agent's purchases included; default
//   AGENT_SPEND.monthCents). setWalletCap proposes a new value:
//   lower (or the same) is at once; higher is a confirm link the founder
//   opens signed in and clicks (wallet-tools.ts). Nothing an agent sends
//   raises either.
// - reservePurchase claims a purchase against both limits in one
//   conditional INSERT (two purchases at once can't both pass the month's
//   limit); above a limit, or without auto-charge ready, the caller gives
//   the founder the purchase page (a confirm link) instead.
// - A card the bank refuses off-session (3D Secure, declined) never blocks:
//   the purchase falls back to Stripe's page and the answer says so.
// - Every charged purchase sends one receipt email (claimed once), from
//   the brand's sender.
import { brandOf } from "../../platform/brand";
import { sendPlatformEmail } from "../email/mail";
import { AUTO_CHARGE_READY_SQL, LIFECYCLE, WALLET_SPEND_SQL } from "../../platform/pricing";
import type { Env } from "../../platform/types";

export const AGENT_SPEND = {
  /** One purchase the agent makes on its own (cents) */
  purchaseCents: 5000,
  /** The monthly spending limit (cents): everything, the agent's purchases included */
  monthCents: LIFECYCLE.monthLimitUsd * 100,
  /** The most either limit may be raised to (cents) */
  maxCents: 100000
} as const;

const nowIso = (now = Date.now()) => new Date(now).toISOString();
const monthStartIso = (now = Date.now()) => {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
};
export const usdText = (cents: number) => `$${(Math.round(cents) / 100).toFixed(2)}`;

/** SQL: user ?u's limits (cents), with the defaults. */
const PURCHASE_LIMIT = (u: string) => `COALESCE((SELECT purchase_limit_cents FROM wallet WHERE user_id = ${u}), ${AGENT_SPEND.purchaseCents})`;
export const MONTH_LIMIT = (u: string) => `COALESCE((SELECT month_limit_cents FROM wallet WHERE user_id = ${u}), ${AGENT_SPEND.monthCents})`;
/** SQL: what user ?u spent this month, from ?m (ISO) on (cents): the
 *  wallet's spend (usage, phone: pricing.ts WALLET_SPEND_SQL) and what the
 *  agent bought on the card or has under way. One limit for all of it:
 *  the monthly spending limit (billing-cycle.ts uses the same). */
export const SPENT = (u: string, m: string) =>
  `(CAST((${WALLET_SPEND_SQL(u, m, SPENT_TO)} + 9999) / 10000 AS INTEGER) + (SELECT COALESCE(SUM(cents), 0) FROM agent_purchase WHERE ${CARD_SPEND_WHERE(u, m)}))`;
/** SPENT's end of the wallet's month: none (a row booked later counts too) */
export const SPENT_TO = "'9999'";
/** SQL: agent_purchase's rows of user ?u from ?m (ISO) on that SPENT counts:
 *  paid by card, or under way. The billing chart lists them (daily-costs.ts). */
export const CARD_SPEND_WHERE = (u: string, m: string) => `user_id = ${u} AND created_at >= ${m} AND (status = 'pending' OR (status = 'charged' AND paid_with = 'card'))`;
/** SPENT in JS: the wallet's micro-dollars to cents as SQLite does it (up,
 *  integer division toward zero), plus the card's cents. */
export const spentCentsOf = (walletMicros: number, cardCents: number) => Math.trunc((Math.round(walletMicros) + 9999) / 10000) + Math.round(cardCents);

export interface SpendLimits {
  purchaseCents: number;
  monthCents: number;
  spentCents: number;
}

/** The founder's limits and this month's agent purchases. */
export async function spendLimits(db: D1Database, userId: string, now = Date.now()): Promise<SpendLimits> {
  const r = await db
    .prepare(`SELECT ${PURCHASE_LIMIT("?1")} AS p, ${MONTH_LIMIT("?1")} AS m, ${SPENT("?1", "?2")} AS s`)
    .bind(userId, monthStartIso(now))
    .first<{ p: number; m: number; s: number }>()
    .catch(() => null);
  return { purchaseCents: Number(r?.p ?? AGENT_SPEND.purchaseCents), monthCents: Number(r?.m ?? AGENT_SPEND.monthCents), spentCents: Number(r?.s ?? 0) };
}

export type LimitKind = "purchase" | "month";
const COLUMN: Record<LimitKind, string> = { purchase: "purchase_limit_cents", month: "month_limit_cents" };

/** Auto-recharge's monthly maximum without a setting (wallet.ts WALLET.autoMonthMax) */
const AUTO_MONTH_MAX_DEFAULT_CENTS = 10_000;

/** Set a limit (cents). Only for a lower value from a tool, or the
 *  founder's own click (the confirm link, /billing: `founder`): this
 *  doesn't check who asks. The monthly limit also bounds auto-recharge's
 *  month (one monthly number for the founder): a tool's value only ever
 *  lowers that maximum, the founder's sets it. */
export async function setSpendLimit(db: D1Database, userId: string, kind: LimitKind, cents: number, now = Date.now(), founder = false): Promise<void> {
  const c = Math.max(0, Math.min(AGENT_SPEND.maxCents, Math.round(cents)));
  const autoMax = kind !== "month" ? "" : founder ? ", auto_month_max_cents = ?1" : `, auto_month_max_cents = MIN(COALESCE(auto_month_max_cents, ${AUTO_MONTH_MAX_DEFAULT_CENTS}), ?1)`;
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO wallet (user_id, created_at, updated_at) VALUES (?1, ?2, ?2)`).bind(userId, nowIso(now)),
    db.prepare(`UPDATE wallet SET ${COLUMN[kind]} = ?1${autoMax}, updated_at = ?2 WHERE user_id = ?3`).bind(c, nowIso(now), userId)
  ]);
}

export type Reserve =
  | { ok: true; id: string }
  | { ok: false; reason: "not_ready" | "purchase_limit" | "month_limit" | "duplicate"; text: string; limits: SpendLimits };

/** The start of a purchase_limit refusal, with its price (confirm-in-chat.ts
 *  reads it from a tool's answer; text below) */
export const OVER_PURCHASE_LIMIT = /^\$(\d+\.\d\d) is above the founder's limit for one purchase/;

/**
 * Claim a purchase the agent makes on its own, against both limits and
 * auto-charge ready, in one conditional INSERT. ref is the purchase's own
 * id (a repeat of it is "duplicate"). On ok the caller charges, then
 * settles it (settlePurchase) and the receipt goes (sendReceipt).
 * yes: the founder said yes in the chat to this very purchase
 * (confirm-in-chat.ts): instead of their limit for one purchase, the most
 * that limit can be. The month's limit counts as always.
 */
export async function reservePurchase(
  db: D1Database,
  o: { userId: string; companyId: string | null; kind: "domain" | "phone_number"; ref: string; what: string; cents: number; now?: number; yes?: boolean }
): Promise<Reserve> {
  const now = o.now ?? Date.now();
  const id = `ap_${crypto.randomUUID()}`;
  const cents = Math.max(0, Math.round(o.cents));
  const out = await db
    .prepare(
      `INSERT INTO agent_purchase (id, user_id, company_id, kind, ref, what, cents, status, created_at, updated_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8, ?8
        WHERE ${AUTO_CHARGE_READY_SQL("?2")}
          AND NOT EXISTS (SELECT 1 FROM wallet WHERE user_id = ?2 AND recharge_failed_at IS NOT NULL)
          AND ?7 <= ${o.yes ? AGENT_SPEND.maxCents : PURCHASE_LIMIT("?2")}
          AND ${SPENT("?2", "?9")} + ?7 <= ${MONTH_LIMIT("?2")}
       ON CONFLICT(ref) DO NOTHING`
    )
    .bind(id, o.userId, o.companyId, o.kind, o.ref.slice(0, 200), o.what.slice(0, 200), cents, nowIso(now), monthStartIso(now))
    .run();
  if (out.meta.changes) return { ok: true, id };
  const limits = await spendLimits(db, o.userId, now);
  const dup = await db.prepare(`SELECT 1 AS x FROM agent_purchase WHERE ref = ?`).bind(o.ref.slice(0, 200)).first().catch(() => null);
  if (dup) return { ok: false, reason: "duplicate", text: "This purchase was started already.", limits };
  const ready = await db.prepare(`SELECT ${AUTO_CHARGE_READY_SQL("?1")} AS r`).bind(o.userId).first<{ r: number }>();
  const failed = await db.prepare(`SELECT recharge_failed_at AS f FROM wallet WHERE user_id = ?`).bind(o.userId).first<{ f: string | null }>().catch(() => null);
  if (failed?.f) return { ok: false, reason: "not_ready", text: "The founder's last auto-recharge failed: nothing is bought on the card until it is paid (their billing page has the payment link).", limits };
  if (ready?.r !== 1) return { ok: false, reason: "not_ready", text: "No saved card with auto-recharge on: the founder pays on the page instead (or adds a card once: walletSettings topUp with saveCard: true, then walletSettings autoRecharge on).", limits };
  const most = o.yes ? AGENT_SPEND.maxCents : limits.purchaseCents;
  if (cents > most) {
    return { ok: false, reason: "purchase_limit", text: `${usdText(cents)} is above the founder's limit for one purchase by their AI (${usdText(most)}): the founder confirms it on the page instead.`, limits };
  }
  return {
    ok: false,
    reason: "month_limit",
    text: `This would pass the founder's monthly spending limit (${usdText(limits.spentCents)} of ${usdText(limits.monthCents)} spent this month): the founder confirms it on the page instead.`,
    limits
  };
}

/** The outcome of a reserved purchase. fallback/failed free its part of the month's limit. */
export async function settleAgentPurchase(db: D1Database, id: string, status: "charged" | "fallback" | "failed" | "refunded", o: { paidWith?: "card" | "wallet"; reason?: string; now?: number } = {}): Promise<void> {
  await db
    .prepare(`UPDATE agent_purchase SET status = ?, paid_with = COALESCE(?, paid_with), reason = COALESCE(?, reason), updated_at = ? WHERE id = ?`)
    .bind(status, o.paidWith ?? null, o.reason ? o.reason.slice(0, 200) : null, nowIso(o.now), id)
    .run();
}

/** The receipt for a charged purchase, once (claimed on the row), from
 *  the owner's brand. True when it was sent now. */
export async function sendReceipt(env: Pick<Env, "DB" | "RESEND_API_KEY">, id: string, o: { card?: string | null; companyName?: string; now?: number; vatCents?: number } = {}): Promise<boolean> {
  const claimed = await env.DB.prepare(`UPDATE agent_purchase SET receipt_at = ? WHERE id = ? AND status = 'charged' AND receipt_at IS NULL RETURNING user_id, what, cents, paid_with, created_at`)
    .bind(nowIso(o.now), id)
    .first<{ user_id: string; what: string; cents: number; paid_with: string | null; created_at: string }>();
  if (!claimed || !env.RESEND_API_KEY) return false;
  const u = await env.DB.prepare(`SELECT email, brand FROM "user" WHERE id = ?`).bind(claimed.user_id).first<{ email: string | null; brand: string | null }>();
  // No daily email cap: receipts are bounded by the purchases themselves
  // (the founder's limits), and a receipt for money is never dropped
  if (!u?.email) return false;
  const limits = await spendLimits(env.DB, claimed.user_id, o.now);
  const how = claimed.paid_with === "wallet" ? "from your usage wallet (it recharges your saved card when it runs low)" : `on your saved card${o.card ? ` (${o.card})` : ""}`;
  const sent = await sendPlatformEmail(
    env.RESEND_API_KEY,
    {
      to: u.email,
      subject: `Receipt: ${claimed.what}, ${usdText(claimed.cents + (o.vatCents || 0))}`,
      text: [
        "Hi,",
        "",
        `Your AI bought ${claimed.what}${o.companyName ? ` for ${o.companyName}` : ""}: ${o.vatCents ? `${usdText(claimed.cents)} + ${usdText(o.vatCents)} VAT = ${usdText(claimed.cents + o.vatCents)}` : usdText(claimed.cents)}, paid ${how}.`,
        ...(o.vatCents ? ["Your limits count the price without VAT."] : []),
        "",
        `This month you spent ${usdText(limits.spentCents)} of your ${usdText(limits.monthCents)} monthly limit. One purchase by your AI may be at most ${usdText(limits.purchaseCents)}; above that, you confirm it yourself.`,
        "To change the limits, ask your AI (walletSettings limits) and confirm the link it gives you. Not you? Reply to this email.",
        "",
        "OpenPolsia"
      ].join("\n"),
      brand: brandOf(u.brand)
    },
    `agent-receipt-${id}`
  ).catch(() => false);
  // Not sent: the claim goes back, so the next settle (the webhook) tries again
  if (!sent) await env.DB.prepare(`UPDATE agent_purchase SET receipt_at = NULL WHERE id = ?`).bind(id).run().catch(() => null);
  return !!sent;
}
