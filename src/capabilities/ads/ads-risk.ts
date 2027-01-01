// The fraud rules' records (Firmkit company files: research/ads-legal.md "Fraud rules"): who a
// founder is across accounts, bans, holds, rejected ads, and the founder's
// standing (the tier and its limits, the card limit).
// - A person's keys (ad_person_key): their ID document (country and
//   number, and name with date of birth), card fingerprints and email,
//   hashed with a secret. Accounts that share one are the same person: a ban
//   (ad_ban) or a network's suspension (ad_suspension) follows them.
// - A hold (ad_hold): Tier 0 until a person clears it (admin hold-clear).
// - Strikes (ad_strike): a network rejected an ad.
// The core (ads.ts) stops campaigns; this file only reads and records.
import type { Env } from "../../platform/types";
import { sha256Hex } from "../../platform/encode";
import { sharedAccountFor, type AdsEnv } from "./ad-network";
import { AD_CARD_CAP, AD_CARD_WINDOW_DAYS, AD_OWN_CAP, AD_STRIKES, AD_STRIKE_DAYS, AD_TIERS } from "./ads-const";
import { usdPerUnit } from "./ads-fx";

const DAY_MS = 86_400_000;
const MICROS = 1_000_000;
const nowIso = (now = Date.now()) => new Date(now).toISOString();

type RiskEnv = Pick<Env, "DB"> & Partial<Pick<Env, "BETTER_AUTH_SECRET" | "ADS_PERSON_SECRET">>;
export type KeyKind = "id" | "card" | "email";

/** An email as one person's: lower case, no +tag, Gmail's dots left out. */
export function normEmail(raw: string): string {
  const e = String(raw || "").trim().toLowerCase();
  const at = e.lastIndexOf("@");
  if (at <= 0) return e;
  let local = e.slice(0, at).split("+")[0];
  const domain = e.slice(at + 1);
  if (domain === "gmail.com" || domain === "googlemail.com") local = local.replace(/\./g, "");
  return `${local}@${domain === "googlemail.com" ? "gmail.com" : domain}`;
}

let warned = false;
/** The secret the keys are hashed with: its own (never rotated), else the auth secret; none: no keys kept. */
const personSecret = (env: RiskEnv) => env.ADS_PERSON_SECRET || env.BETTER_AUTH_SECRET || "";
/** A key's hash (the secret keeps short values like document numbers from being guessed). */
export const keyHash = (env: RiskEnv, kind: KeyKind, value: string) => sha256Hex(`ads-person:${kind}:${value}:${personSecret(env)}`);

/** Keep one of a founder's keys (once). An email only once the account verified it (else anyone could link to anyone). */
export async function recordKey(env: RiskEnv, userId: string, kind: KeyKind, value: string | null | undefined, now = Date.now()): Promise<void> {
  const v = String(value || "").trim();
  if (!userId || v.length < 3) return;
  if (personSecret(env).length < 16) {
    // Bans don't follow anyone without it: said once per isolate
    if (!warned) console.error("ads: no ADS_PERSON_SECRET (16+ characters): person keys are not kept, bans follow no one");
    warned = true;
    return;
  }
  if (kind === "email") {
    const u = await env.DB.prepare(`SELECT emailVerified FROM "user" WHERE id = ?`).bind(userId).first<{ emailVerified: number | null }>();
    if (!u?.emailVerified) return;
  }
  await env.DB.prepare(`INSERT OR IGNORE INTO ad_person_key (user_id, kind, key_hash, created_at) VALUES (?, ?, ?, ?)`)
    .bind(userId, kind, await keyHash(env, kind, kind === "email" ? normEmail(v) : v), nowIso(now))
    .run();
}

/** The founder and every account that shares a key with them. */
export async function linkedUsers(db: D1Database, userId: string): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT DISTINCT b.user_id FROM ad_person_key a JOIN ad_person_key b ON b.kind = a.kind AND b.key_hash = a.key_hash WHERE a.user_id = ? LIMIT 50`)
    .bind(userId)
    .all<{ user_id: string }>();
  return [...new Set([userId, ...(results ?? []).map((r) => r.user_id)])];
}

const inList = (ids: string[]) => ids.map(() => "?").join(", ");

/** Why the founder (or the same person under another account) is banned from ads, or null. */
export async function bannedReason(db: D1Database, userId: string): Promise<string | null> {
  const ids = await linkedUsers(db, userId);
  const r = await db.prepare(`SELECT reason, user_id FROM ad_ban WHERE lifted_at IS NULL AND user_id IN (${inList(ids)}) ORDER BY id LIMIT 1`).bind(...ids).first<{ reason: string; user_id: string }>();
  return r ? (r.user_id === userId ? r.reason : `the same person as a banned account (${r.reason})`) : null;
}

/** Ban a person from ads (every account that shares a key with them). */
export async function banPerson(db: D1Database, userId: string, reason: string, actor: string, now = Date.now()): Promise<void> {
  const open = await db.prepare(`SELECT 1 AS x FROM ad_ban WHERE user_id = ? AND lifted_at IS NULL`).bind(userId).first();
  if (open) return;
  await db.prepare(`INSERT INTO ad_ban (user_id, reason, actor, created_at) VALUES (?, ?, ?, ?)`).bind(userId, reason.slice(0, 300), actor.slice(0, 100), nowIso(now)).run();
}

/** Tier 0 until a person clears it (a hold already open keeps its first reason). */
export async function placeHold(db: D1Database, userId: string, reason: string, now = Date.now()): Promise<boolean> {
  const r = await db
    .prepare(
      `INSERT INTO ad_hold (user_id, reason, created_at) VALUES (?1, ?2, ?3)
       ON CONFLICT(user_id) DO UPDATE SET reason = ?2, created_at = ?3, cleared_at = NULL, cleared_by = NULL WHERE ad_hold.cleared_at IS NOT NULL`
    )
    .bind(userId, reason.slice(0, 300), nowIso(now))
    .run();
  return !!r.meta?.changes;
}

export async function holdOf(db: D1Database, userId: string): Promise<{ reason: string; created_at: string } | null> {
  return db.prepare(`SELECT reason, created_at FROM ad_hold WHERE user_id = ? AND cleared_at IS NULL`).bind(userId).first<{ reason: string; created_at: string }>();
}

/** A network rejected a campaign's ad: one strike (once per campaign). True when it is new. */
export async function recordStrike(db: D1Database, s: { userId: string; companyId: string; campaignId: string; network: string; detail?: string }, now = Date.now()): Promise<boolean> {
  const r = await db
    .prepare(`INSERT OR IGNORE INTO ad_strike (user_id, company_id, campaign_id, network, kind, detail, created_at) VALUES (?, ?, ?, ?, 'rejected', ?, ?)`)
    .bind(s.userId, s.companyId, s.campaignId, s.network, (s.detail || "").slice(0, 300) || null, nowIso(now))
    .run();
  return !!r.meta?.changes;
}

export async function strikesSince(db: D1Database, userId: string, days: number, now = Date.now()): Promise<number> {
  const r = await db.prepare(`SELECT COUNT(*) AS n FROM ad_strike WHERE user_id = ? AND kind = 'rejected' AND created_at > ?`).bind(userId, nowIso(now - days * DAY_MS)).first<{ n: number }>();
  return Number(r?.n) || 0;
}

export interface Standing {
  tier: 0 | 1 | 2 | 3;
  /** Why Tier 0 */
  why: string | null;
  /** Per company, all its running campaigns' daily budgets together (USD) */
  dailyUsd: number;
  /** Per founder, reserved and not used yet (USD) */
  openUsd: number;
  /** What ads may use of the founder's balance per AD_CARD_WINDOW_DAYS (USD) */
  cardCapUsd: number;
  dailyEur: number;
  openEur: number;
  cardCapEur: number;
  daysVerified: number;
  settledUsd: number;
  /** What the next tier needs */
  next: string | null;
}

/** Euros in dollars at the ECB's rate; without one, 0 (the callers pick the safe side). */
async function eurUsd(): Promise<number> {
  return usdPerUnit("EUR").catch(() => 0);
}

/** The founder's tier and limits now. */
export async function founderStanding(env: RiskEnv, userId: string, now = Date.now()): Promise<Standing> {
  const db = env.DB;
  const [banned, hold, kyc, disputes, strikes, rows, rate] = await Promise.all([
    bannedReason(db, userId),
    holdOf(db, userId),
    db.prepare(`SELECT status, verified_at FROM ad_kyc WHERE user_id = ?`).bind(userId).first<{ status: string; verified_at: string | null }>(),
    // (payments for their balance, which pays for the ads)
    db.prepare(`SELECT COUNT(*) AS n FROM wallet_ledger WHERE user_id = ? AND kind = 'dispute'`).bind(userId).first<{ n: number }>(),
    strikesSince(db, userId, 30, now),
    db
      .prepare(`SELECT status, spent_micros, charged_micros, fee_bps, invoiced_micros FROM ad_campaign WHERE user_id = ? AND funding = 'balance' AND launched_at IS NOT NULL`)
      .bind(userId)
      .all<{ status: string; spent_micros: number; charged_micros: number; fee_bps: number; invoiced_micros: number }>(),
    eurUsd()
  ]);
  // Network spend that is final: closed campaigns' (never past what was charged), the rest's closed months
  const settled = (rows.results ?? []).reduce(
    (s, r) => s + (r.status === "closed" ? Math.min(r.spent_micros, Math.floor((r.charged_micros * 10_000) / (10_000 + r.fee_bps))) : r.invoiced_micros),
    0
  );
  // Without a rate: limits at 1 dollar a euro (lower), settled spend at 1.5 (fewer euros): never a tier too high
  const settledEur = settled / MICROS / (rate || 1.5);
  const days = kyc?.verified_at ? Math.floor((now - Date.parse(kyc.verified_at)) / DAY_MS) : 0;
  const clean = !(Number(disputes?.n) > 0) && strikes === 0;
  const why = banned
    ? `Ads aren't possible for this account: ${banned}.`
    : hold
      ? `The ads of this account are paused for a person's review (${hold.reason}); we email the founder when it is done.`
      : kyc?.status !== "verified"
        ? "The founder verifies who they are first (once): adBalance verify gives the link."
        : null;
  let tier: Standing["tier"] = why ? 0 : 1;
  if (!why && clean) for (const t of AD_TIERS) if (t.tier > 1 && days >= t.days && settledEur >= t.settledEur) tier = t.tier as Standing["tier"];
  const t = AD_TIERS[tier];
  let card: (typeof AD_CARD_CAP)[number] = AD_CARD_CAP[0];
  if (!(Number(disputes?.n) > 0)) for (const c of AD_CARD_CAP) if (days >= c.days && settledEur >= c.settledEur) card = c;
  const up = tier >= 1 && tier < 3 ? AD_TIERS[tier + 1] : null;
  const usd = (eur: number) => Math.floor(eur * (rate || 1) * 100) / 100;
  return {
    tier,
    why,
    dailyEur: t.dailyEur,
    openEur: t.openEur,
    cardCapEur: banned ? 0 : card.eur,
    dailyUsd: usd(t.dailyEur),
    openUsd: usd(t.openEur),
    cardCapUsd: banned ? 0 : usd(card.eur),
    daysVerified: days,
    settledUsd: Math.round((settled / MICROS) * 100) / 100,
    next: up ? `Tier ${up.tier} (€${up.dailyEur} a day per company, €${up.openEur} open): ${up.days} days after the ID check and €${up.settledEur} of settled network spend, with no dispute and no rejected ad in the last 30 days.` : null
  };
}

/** What the founder's campaigns took from their balance in the window, less what went back (cents, USD): a card may have paid it. */
export const CARD_USED_SQL = (user: string, cut: string) =>
  `(SELECT COALESCE(SUM(amount_cents - refunded_cents), 0) FROM ad_topup WHERE user_id = ${user} AND status = 'paid' AND paid_at > ${cut})`;

export async function cardUsedCents(db: D1Database, userId: string, now: number, days: number): Promise<number> {
  const r = await db.prepare(`SELECT ${CARD_USED_SQL("?1", "?2")} AS n`).bind(userId, nowIso(now - days * DAY_MS)).first<{ n: number }>();
  return Number(r?.n) || 0;
}

/** What campaigns paid before these days can still spend (rounded up): in a
 *  short window the limit would otherwise let an older campaign's rest and a
 *  new one run in the same days. */
export async function olderOpenCents(db: D1Database, userId: string, now: number, days: number): Promise<number> {
  const r = await db
    .prepare(
      `SELECT COALESCE(SUM(MAX(c.reserved_micros - c.charged_micros, 0)), 0) AS n FROM ad_campaign c JOIN ad_topup t ON t.id = 'wallet:' || c.id
        WHERE t.user_id = ?1 AND t.status = 'paid' AND t.paid_at <= ?2 AND c.status != 'closed'`
    )
    .bind(userId, nowIso(now - days * DAY_MS))
    .first<{ n: number }>();
  return Math.ceil((Number(r?.n) || 0) / 10_000);
}

/** What a company's ads may use of its owner's balance, per how many days:
 *  by the founder's history, or our own company's fixed ceiling (banned: 0 for both). */
export function balanceLimit(env: AdsEnv, companyId: string, s: Standing): { usd: number; days: number; text: string; why: string } {
  if (!sharedAccountFor(env, companyId)) return { usd: s.cardCapUsd, days: AD_CARD_WINDOW_DAYS, text: `€${s.cardCapEur} (about $${s.cardCapUsd.toFixed(2)}) per ${AD_CARD_WINDOW_DAYS} days`, why: "a card payment can be taken back that long" };
  const usd = s.cardCapUsd > 0 ? AD_OWN_CAP.usd : 0;
  return { usd, days: AD_OWN_CAP.days, text: `$${usd} per ${AD_OWN_CAP.days} days`, why: "our own company's fixed limit, the fee included" };
}

/** For the founder's AI: the tier, its limits (limit: balanceLimit's) and the next one. */
export function standingView(s: Standing, limit: { text: string; why: string }) {
  return {
    tier: s.tier,
    ...(s.why ? { why: s.why } : {}),
    perCompanyPerDay: `€${s.dailyEur} (about $${s.dailyUsd}): all of a company's running campaigns' daily budgets together`,
    openPerFounder: `€${s.openEur} (about $${s.openUsd}): reserved for campaigns and not used yet, across the founder's companies`,
    fromTheBalance: `${limit.text}: what ads may use of the founder's balance (${limit.why})`,
    ...(s.next ? { next: s.next } : {}),
    stops: `${AD_STRIKES} rejected ads in ${AD_STRIKE_DAYS} days, a dispute or fraud warning, or a network's suspension stop every campaign of the founder until a person reviews it`
  };
}
