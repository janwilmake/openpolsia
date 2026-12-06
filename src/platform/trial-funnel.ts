// The free -> trial -> paid funnel, for the owner (/admin/metrics, GET
// /admin/api/trial-funnel). Counts and times only, no founder is named.
//
// Cohort: founders (no eval users) whose first MCP connection (earliest
// mcp_grant) was in the window, as in source-funnel.ts, per ?ref source
// (the first grant's ref, else "(no ref)") and per client (ChatGPT, else
// the OAuth client's name). Steps, each "reached by now", from
// funnel_event (paywall.ts recordFunnel; migration 0063):
//   connected -> site live -> paywall hit -> trial started -> paid
// and, beside them, the trial link opened (checkout) and trials cancelled
// before a paid invoice. Rates are of the step before; times are medians
// in hours between two steps, for founders who reached both in that order.
// Also, independent of when founders connected: the paywall hits per
// feature in the window (founders, hits, and how many of them started a
// trial afterwards), and the trials started in the window with how they
// ended.
//
// Backfill (backfillTrialFunnel, POST /admin/api/trial-funnel/backfill):
// paid from revenue_event, trials and their ends from Stripe's
// subscriptions (the Company plan's), the first live app from each
// company DO (funnelFacts liveAt). Only earlier first times are written;
// running it twice changes nothing.
import { notEvalUser } from "./evals";
import { isChatGptClient } from "../mcp/mcp-chatgpt";
import { recordFunnel } from "./paywall";
import type { CompanyFacts } from "./source-funnel";

const DAY = 86400_000;
const HOUR = 3600_000;

export const TRIAL_STEPS = ["connected", "siteLive", "paywall", "trialStarted", "paid"] as const;
export type TrialStep = (typeof TRIAL_STEPS)[number];

export interface TrialFunnelCounts {
  connected: number;
  siteLive: number;
  paywall: number;
  checkout: number;
  trialStarted: number;
  paid: number;
  trialCancelled: number;
}

export interface TrialFunnelRow extends TrialFunnelCounts {
  /** Each step's share of the step before (0..1), null without a step before */
  rates: Record<Exclude<TrialStep, "connected">, number | null>;
}

export interface TrialFunnelReport {
  days: number;
  since: string;
  total: TrialFunnelRow;
  /** Median hours between steps (null: nobody reached both) */
  medianHours: {
    connectedToSiteLive: number | null;
    siteLiveToPaywall: number | null;
    paywallToTrial: number | null;
    connectedToTrial: number | null;
    trialToPaid: number | null;
  };
  byRef: ({ ref: string } & TrialFunnelRow)[];
  byClient: ({ client: string } & TrialFunnelRow)[];
  /** Paywall hits in the window, per feature (all founders) */
  paywalls: { feature: string; founders: number; hits: number; trialAfter: number }[];
  /** Trials started in the window (all founders) and how they ended */
  trials: { started: number; paid: number; cancelled: number; open: number; endedUnpaid: number };
}

const zero = (): TrialFunnelCounts => ({ connected: 0, siteLive: 0, paywall: 0, checkout: 0, trialStarted: 0, paid: 0, trialCancelled: 0 });
const ratio = (a: number, b: number) => (b ? Math.round((1000 * a) / b) / 1000 : null);
function withRates(c: TrialFunnelCounts): TrialFunnelRow {
  return {
    ...c,
    rates: { siteLive: ratio(c.siteLive, c.connected), paywall: ratio(c.paywall, c.siteLive), trialStarted: ratio(c.trialStarted, c.paywall), paid: ratio(c.paid, c.trialStarted) }
  };
}

/** The median of a list of numbers, null when empty. */
export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** The client of a founder's first grant: ChatGPT, else its name without a "(...)" suffix. */
export function clientOf(g: { client_id: string; client_name: string | null }): string {
  if (isChatGptClient({ client_id: g.client_id, client_name: g.client_name || "" })) return "ChatGPT";
  return (g.client_name || "").replace(/\s*\(.*\)\s*$/, "").replace(/\s+/g, " ").trim().slice(0, 40) || "(unknown)";
}

interface FounderRow {
  user_id: string;
  at: string;
  ref: string | null;
  client_id: string;
  client_name: string | null;
  live_at: string | null;
  paywall_at: string | null;
  checkout_at: string | null;
  trial_at: string | null;
  paid_at: string | null;
  cancelled_at: string | null;
}

const ev = (kind: string) => `(SELECT MIN(e.first_at) FROM funnel_event e WHERE e.user_id = f.user_id AND e.kind = '${kind}')`;

/** The trial funnel of founders who first connected in the last `days` days. */
export async function trialFunnel(env: { DB: D1Database }, opts: { days?: number; now?: number } = {}): Promise<TrialFunnelReport> {
  const days = opts.days ?? 30;
  const now = opts.now ?? Date.now();
  const since = new Date(now - days * DAY).toISOString();
  const db = env.DB;
  const { results } = await db
    .prepare(
      `WITH f AS (SELECT user_id, MIN(created_at) AS at FROM mcp_grant GROUP BY user_id)
       SELECT f.user_id, f.at, g.ref, g.client_id, g.client_name,
              ${ev("site_live")} AS live_at, ${ev("paywall")} AS paywall_at, ${ev("checkout")} AS checkout_at,
              ${ev("trial_started")} AS trial_at, ${ev("paid")} AS paid_at, ${ev("cancelled")} AS cancelled_at
         FROM f JOIN mcp_grant g ON g.user_id = f.user_id AND g.created_at = f.at
        WHERE f.at >= ? AND ${notEvalUser("f.user_id")}
        ORDER BY f.at, g.id`
    )
    .bind(since)
    .all<FounderRow>();
  const founders = new Map<string, FounderRow>();
  for (const r of results ?? []) if (!founders.has(r.user_id)) founders.set(r.user_id, r);

  const total = zero();
  const byRef = new Map<string, TrialFunnelCounts>();
  const byClient = new Map<string, TrialFunnelCounts>();
  const gaps = { connectedToSiteLive: [] as number[], siteLiveToPaywall: [] as number[], paywallToTrial: [] as number[], connectedToTrial: [] as number[], trialToPaid: [] as number[] };
  const gap = (list: number[], a: string | null, b: string | null) => {
    if (!a || !b) return;
    const h = (Date.parse(b) - Date.parse(a)) / HOUR;
    if (Number.isFinite(h) && h >= 0) list.push(h);
  };
  for (const r of founders.values()) {
    const ref = r.ref ? `?ref=${r.ref}` : "(no ref)";
    const client = clientOf(r);
    if (!byRef.has(ref)) byRef.set(ref, zero());
    if (!byClient.has(client)) byClient.set(client, zero());
    // A trial cancelled: the subscription ended with no paid invoice before it
    const trialCancelled = !!r.trial_at && !!r.cancelled_at && (!r.paid_at || r.paid_at > r.cancelled_at);
    for (const c of [total, byRef.get(ref)!, byClient.get(client)!]) {
      c.connected++;
      if (r.live_at) c.siteLive++;
      if (r.paywall_at) c.paywall++;
      if (r.checkout_at) c.checkout++;
      if (r.trial_at) c.trialStarted++;
      if (r.paid_at) c.paid++;
      if (trialCancelled) c.trialCancelled++;
    }
    gap(gaps.connectedToSiteLive, r.at, r.live_at);
    gap(gaps.siteLiveToPaywall, r.live_at, r.paywall_at);
    gap(gaps.paywallToTrial, r.paywall_at, r.trial_at);
    gap(gaps.connectedToTrial, r.at, r.trial_at);
    gap(gaps.trialToPaid, r.trial_at, r.paid_at);
  }
  const round = (x: number | null) => (x === null ? null : Math.round(x * 10) / 10);

  // Paywall hits in the window per feature, and trials after them (all founders)
  const { results: walls } = await db
    .prepare(
      `SELECT p.feature, COUNT(*) AS founders, SUM(p.hits) AS hits,
              SUM(CASE WHEN EXISTS (SELECT 1 FROM funnel_event t WHERE t.user_id = p.user_id AND t.kind = 'trial_started' AND t.first_at >= p.first_at) THEN 1 ELSE 0 END) AS trial_after
         FROM funnel_event p
        WHERE p.kind = 'paywall' AND p.last_at >= ? AND ${notEvalUser("p.user_id")}
        GROUP BY p.feature ORDER BY founders DESC, p.feature`
    )
    .bind(since)
    .all<{ feature: string; founders: number; hits: number; trial_after: number }>();

  // Trials started in the window and how they ended (all founders)
  const t = await db
    .prepare(
      `SELECT COUNT(*) AS started,
              SUM(CASE WHEN p.first_at IS NOT NULL AND p.first_at >= t.first_at THEN 1 ELSE 0 END) AS paid,
              SUM(CASE WHEN c.first_at IS NOT NULL AND c.first_at >= t.first_at AND (p.first_at IS NULL OR p.first_at > c.first_at) THEN 1 ELSE 0 END) AS cancelled,
              SUM(CASE WHEN (p.first_at IS NULL OR p.first_at < t.first_at) AND (c.first_at IS NULL OR c.first_at < t.first_at) AND b.subscription_status = 'active' THEN 1 ELSE 0 END) AS open
         FROM funnel_event t
         LEFT JOIN funnel_event p ON p.user_id = t.user_id AND p.kind = 'paid' AND p.feature = ''
         LEFT JOIN funnel_event c ON c.user_id = t.user_id AND c.kind = 'cancelled' AND c.feature = ''
         LEFT JOIN user_billing b ON b.user_id = t.user_id
        WHERE t.kind = 'trial_started' AND t.feature = '' AND t.first_at >= ? AND ${notEvalUser("t.user_id")}`
    )
    .bind(since)
    .first<{ started: number | null; paid: number | null; cancelled: number | null; open: number | null }>();
  const started = Number(t?.started) || 0;
  const paid = Number(t?.paid) || 0;
  const cancelled = Number(t?.cancelled) || 0;
  const open = Number(t?.open) || 0;

  const sortRows = <K extends string>(m: Map<string, TrialFunnelCounts>, key: K) =>
    [...m.entries()].map(([k, c]) => ({ [key]: k, ...withRates(c) }) as { [P in K]: string } & TrialFunnelRow).sort((a, b) => b.connected - a.connected || String(a[key]).localeCompare(String(b[key])));
  return {
    days,
    since,
    total: withRates(total),
    medianHours: {
      connectedToSiteLive: round(median(gaps.connectedToSiteLive)),
      siteLiveToPaywall: round(median(gaps.siteLiveToPaywall)),
      paywallToTrial: round(median(gaps.paywallToTrial)),
      connectedToTrial: round(median(gaps.connectedToTrial)),
      trialToPaid: round(median(gaps.trialToPaid))
    },
    byRef: sortRows(byRef, "ref"),
    byClient: sortRows(byClient, "client"),
    paywalls: (walls ?? []).map((w) => ({ feature: w.feature, founders: Number(w.founders) || 0, hits: Number(w.hits) || 0, trialAfter: Number(w.trial_after) || 0 })),
    trials: { started, paid, cancelled, open, endedUnpaid: Math.max(0, started - paid - cancelled - open) }
  };
}

// ---------- Backfill ----------

/** A Company plan subscription as the backfill needs it (Stripe's fields). */
export interface StripeSubscriptionLite {
  id: string;
  customer: string;
  status: string;
  created: number;
  trial_start: number | null;
  trial_end: number | null;
  canceled_at: number | null;
  ended_at: number | null;
}

export interface BackfillReport {
  paid: number;
  subscriptions: number;
  trialsStarted: number;
  cancelled: number;
  trialEnds: number;
  siteLive: number;
  companiesRead: number;
  companiesUnread: number;
  /** More companies to read: run it again with after = next */
  next: string | null;
}

/** Fill funnel_event from what is already stored (revenue_event), Stripe's
 *  subscriptions and the company DOs. subscriptions: the Company plan's
 *  subscriptions (null: Stripe not read); liveAt: a company's first live
 *  version (the default asks its DO). The DOs are read maxCompanies at a
 *  time, oldest company first: after (the answer's next) goes on from the
 *  last one read, so companies that never went live aren't read again. */
export async function backfillTrialFunnel(
  env: { DB: D1Database; COMPANY_DO?: DurableObjectNamespace },
  o: { subscriptions: StripeSubscriptionLite[] | null; liveAt?: (companyId: string) => Promise<string | null>; maxCompanies?: number; now?: number; after?: string | null }
): Promise<BackfillReport> {
  const db = env.DB;
  const out: BackfillReport = { paid: 0, subscriptions: 0, trialsStarted: 0, cancelled: 0, trialEnds: 0, siteLive: 0, companiesRead: 0, companiesUnread: 0, next: null };
  const iso = (s: number) => new Date(s * 1000).toISOString();

  // Paid: the first paid subscription invoice per founder
  const { results: paid } = await db
    .prepare(`SELECT user_id, MIN(created_at) AS at FROM revenue_event WHERE kind = 'subscription' AND amount_usd > 0 AND user_id IS NOT NULL GROUP BY user_id`)
    .all<{ user_id: string; at: string }>();
  for (const p of paid ?? []) {
    await recordFunnel(db, p.user_id, "paid", { at: p.at, backfill: true });
    out.paid++;
  }

  // Trials and their ends: Stripe's subscriptions, by customer
  if (o.subscriptions) {
    const { results: owners } = await db
      .prepare(`SELECT user_id, stripe_customer_id, stripe_subscription_id FROM user_billing WHERE stripe_customer_id IS NOT NULL`)
      .all<{ user_id: string; stripe_customer_id: string; stripe_subscription_id: string | null }>();
    const byCustomer = new Map((owners ?? []).map((r) => [r.stripe_customer_id, r]));
    const now = (o.now ?? Date.now()) / 1000;
    for (const s of o.subscriptions) {
      const owner = byCustomer.get(s.customer);
      if (!owner) continue;
      out.subscriptions++;
      if (s.trial_start) {
        await recordFunnel(db, owner.user_id, "trial_started", { at: iso(s.trial_start), backfill: true });
        out.trialsStarted++;
      }
      const ended = s.ended_at || (s.status === "canceled" ? s.canceled_at : null);
      if (ended) {
        await recordFunnel(db, owner.user_id, "cancelled", { at: iso(ended), backfill: true });
        out.cancelled++;
      }
      if (s.status === "trialing" && s.trial_end && s.trial_end > now && owner.stripe_subscription_id === s.id) {
        try {
          await db.prepare(`UPDATE user_billing SET trial_ends_at = ? WHERE user_id = ?`).bind(iso(s.trial_end), owner.user_id).run();
          out.trialEnds++;
        } catch (e) {
          console.error("trial end not stored", String(e).slice(0, 160));
        }
      }
    }
  }

  // The first live app: founders without one yet, from their companies' DOs
  const liveAt =
    o.liveAt ??
    (async (id: string) => {
      const ns = env.COMPANY_DO!;
      const f = (await (ns.get(ns.idFromName(id)) as unknown as { funnelFacts(): Promise<CompanyFacts> }).funnelFacts()) as CompanyFacts;
      return f.liveAt || null;
    });
  const max = o.maxCompanies ?? 300;
  const cut = o.after ? o.after.indexOf("|") : -1;
  const afterAt = cut > 0 ? o.after!.slice(0, cut) : null;
  const afterId = cut > 0 ? o.after!.slice(cut + 1) : "";
  const { results: companies } = await db
    .prepare(
      `SELECT c.id, c.user_id, COALESCE(c.created_at, '') AS created_at FROM "company" c
        WHERE NOT EXISTS (SELECT 1 FROM funnel_event e WHERE e.user_id = c.user_id AND e.kind = 'site_live') AND ${notEvalUser("c.user_id")}
          AND (?1 IS NULL OR COALESCE(c.created_at, '') > ?1 OR (COALESCE(c.created_at, '') = ?1 AND c.id > ?2))
        ORDER BY COALESCE(c.created_at, ''), c.id LIMIT ?3`
    )
    .bind(afterAt, afterId, max + 1)
    .all<{ id: string; user_id: string; created_at: string }>();
  const list = companies ?? [];
  const todo = list.slice(0, max);
  if (list.length > max) out.next = `${todo[todo.length - 1].created_at}|${todo[todo.length - 1].id}`;
  for (const c of todo) {
    try {
      const at = await liveAt(c.id);
      out.companiesRead++;
      if (at) {
        await recordFunnel(db, c.user_id, "site_live", { at, companyId: c.id, backfill: true });
        out.siteLive++;
      }
    } catch (e) {
      out.companiesUnread++;
      console.error("funnel backfill: company not read", String(e).slice(0, 160));
    }
  }
  return out;
}
