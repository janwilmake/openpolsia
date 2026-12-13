// The two ways in next to the website's (start-flow.ts, startFunnel), and
// the two brands side by side, for the owner (/admin/metrics). Counts only.
//
// - invite: people invited to a company in the period who had no account
//   before it (a handover is an invite too). Brand: the company's.
// - direct: accounts made in the period on the sign-in page their AI opened
//   (signup_source.mcp_client: the connection came before the account),
//   that came by no invite and no Get started. Brand: the host whose MCP
//   address they added ("user".brand).
//
// Someone invited is counted there only, else by Get started, else direct.
import { brandOf, perBrand, type BrandId, type PerBrand } from "./brand";
import { notEvalCompany, notEvalUser } from "./evals";
import { NO_SOURCE, sourceName } from "./signup-source";
import { INVITED, periodOf } from "./start-flow";

const DAY = 86400_000;

export const WAY_STEPS = {
  invite: ["invited", "joined", "ai", "install", "connected", "firstCall", "routine"],
  direct: ["signedIn", "connected", "firstCall", "routine"]
} as const;
export type Way = keyof typeof WAY_STEPS;
export interface WayStep {
  step: string;
  n: number;
  byBrand: PerBrand;
}

interface Reached {
  ai: number;
  install: number;
  connected: number;
  firstCall: number;
  routine: number;
}
// What someone (u.id) did before ?2
const REACHED = `EXISTS (SELECT 1 FROM funnel_event e WHERE e.user_id = u.id AND e.kind = 'start_ai' AND e.first_at < ?2) AS ai,
  EXISTS (SELECT 1 FROM funnel_event e WHERE e.user_id = u.id AND e.kind = 'start_install' AND e.first_at < ?2) AS install,
  EXISTS (SELECT 1 FROM mcp_grant g WHERE g.user_id = u.id AND g.created_at < ?2) AS connected,
  EXISTS (SELECT 1 FROM mcp_grant g JOIN mcp_call c ON c.grant_id = g.id WHERE g.user_id = u.id AND c.at < ?2) AS firstCall,
  EXISTS (SELECT 1 FROM ideas_run r WHERE r.user_id = u.id AND r.asked = 0 AND r.at < ?2) AS routine`;

/** Both ways' steps, each person at the furthest one they reached by the
 *  period's end (a later step counts as the ones before it). */
export async function waysIn(db: D1Database, days = 7, now = Date.now(), leaveOut: string[] = []): Promise<Record<Way, WayStep[]>> {
  const { since, until } = periodOf(days, now);
  const out = new Set(leaveOut);
  const [invites, direct] = await Promise.all([
    db
      .prepare(
        `SELECT i.email, i.accepted_by, u.email AS userEmail, c.brand, i.created_at AS invitedAt, u.createdAt AS userAt, u.id IS NOT NULL AND i.accepted_at < ?3 AS joined, ${REACHED}
           FROM company_invite i LEFT JOIN company c ON c.id = i.company_id LEFT JOIN "user" u ON u.id = i.accepted_by
          WHERE i.created_at >= ?1 AND i.created_at < ?2 AND i.email <> '' AND (i.revoked_at IS NULL OR i.accepted_at IS NOT NULL) AND ${notEvalCompany("i.company_id")}
            AND NOT EXISTS (SELECT 1 FROM "user" o WHERE LOWER(o.email) = i.email AND o.createdAt < i.created_at)
          ORDER BY i.created_at`
      )
      .bind(since, until, Date.parse(until))
      .all<{ email: string; userEmail: string | null; brand: string | null; invitedAt: string; userAt: string | null; joined: number } & Reached>(),
    db
      .prepare(
        `SELECT u.email, u.brand, ${REACHED}
           FROM "user" u JOIN signup_source s ON s.user_id = u.id AND s.mcp_client IS NOT NULL
          WHERE u.createdAt >= ?1 AND u.createdAt < ?2 AND ${notEvalUser("u.id")}
            AND NOT EXISTS (SELECT 1 FROM start_flow f WHERE f.user_id = u.id AND COALESCE(f.method, '') <> '${INVITED}')
            AND NOT EXISTS (SELECT 1 FROM company_invite i WHERE i.accepted_by = u.id)`
      )
      .bind(since, until)
      .all<{ email: string; brand: string | null } & Reached>()
  ]);
  const furthest = (way: Way, r: Partial<Reached> & { joined?: number }) => {
    const steps = WAY_STEPS[way] as readonly string[];
    for (let i = steps.length - 1; i > 0; i--) if (r[steps[i] as keyof Reached]) return i;
    return 0;
  };
  // Each address once: invited twice is one person, at the furthest of both
  const invited = new Map<string, { brand: BrandId; at: number }>();
  for (const r of invites.results ?? []) {
    if (out.has(r.email) || out.has((r.userEmail ?? "").toLowerCase())) continue;
    // (accepted with another address, by someone who already had an account)
    if (r.userAt && r.userAt < r.invitedAt) continue;
    const had = invited.get(r.email);
    invited.set(r.email, { brand: had?.brand ?? brandOf(r.brand).id, at: Math.max(had?.at ?? 0, r.joined ? Math.max(1, furthest("invite", r)) : 0) });
  }
  const alone = (direct.results ?? []).filter((r) => !out.has(r.email.toLowerCase())).map((r) => ({ brand: brandOf(r.brand).id, at: furthest("direct", r) }));
  return { invite: stepsOf(WAY_STEPS.invite, [...invited.values()]), direct: stepsOf(WAY_STEPS.direct, alone) };
}

/** How many people reached each step, in all and per brand. */
export function stepsOf(steps: readonly string[], people: { brand: BrandId; at: number }[]): WayStep[] {
  return steps.map((step, i) => {
    const there = people.filter((p) => p.at >= i);
    const byBrand = perBrand();
    for (const p of there) byBrand[p.brand]++;
    return { step, n: there.length, byBrand };
  });
}

// ---------- The brands side by side ----------

export interface BrandReport {
  /** Weeks from Monday (UTC), newest first. views: null before 11 December
   *  2026, when counting started */
  weeks: { week: string; views: PerBrand | null; signups: PerBrand; connected: PerBrand }[];
  /** The last `days` days. views: from the release that counts them on */
  sources: { source: string; views: PerBrand; signups: PerBrand }[];
}

const VIEWS_FROM = "2026-12-11";
const weekSql = (col: string) => `date(${col}, 'weekday 0', '-6 days')`;

/** What each brand brings in. A new account's brand is the host it was made
 *  on; from before there were two, it is OpenPolsia. */
export async function brandReport(db: D1Database, days = 7, now = Date.now(), leaveOut: string[] = [], weeks = 8): Promise<BrandReport> {
  const { since, until } = periodOf(days, now);
  const monday = Math.floor(now / DAY) * DAY - ((new Date(now).getUTCDay() + 6) % 7) * DAY;
  const from = new Date(monday - (weeks - 1) * 7 * DAY).toISOString();
  const notUs = leaveOut.length ? `AND LOWER(u.email) NOT IN (${leaveOut.map((_, i) => `?${i + 2}`).join(", ")})` : "";
  const all = async <T>(sql: string, ...b: unknown[]) => (await db.prepare(sql).bind(...b).all<T>()).results ?? [];
  const [views, people, seen, joined] = await Promise.all([
    all<{ w: string; brand: string; n: number }>(`SELECT ${weekSql("day")} AS w, brand, SUM(n) AS n FROM start_count WHERE day >= ? AND step = 'seen' GROUP BY w, brand`, from.slice(0, 10)),
    all<{ w: string; brand: string | null; n: number; connected: number }>(
      `SELECT ${weekSql("u.createdAt")} AS w, u.brand, COUNT(*) AS n, SUM(EXISTS (SELECT 1 FROM mcp_grant g WHERE g.user_id = u.id)) AS connected
         FROM "user" u WHERE u.createdAt >= ?1 AND ${notEvalUser("u.id")} ${notUs} GROUP BY w, u.brand`,
      from,
      ...leaveOut
    ),
    all<{ detail: string; brand: string; n: number }>(`SELECT detail, brand, SUM(n) AS n FROM start_count WHERE day >= ? AND day < ? AND step = 'seen' AND detail <> '' GROUP BY detail, brand`, since.slice(0, 10), until.slice(0, 10)),
    all<{ brand: string | null; referrer_host: string | null; utm_source: string | null; mcp_client: string | null; tracked: number; invited: number }>(
      `SELECT u.brand, s.referrer_host, s.utm_source, s.mcp_client, s.user_id IS NOT NULL AS tracked, EXISTS (SELECT 1 FROM company_invite i WHERE i.accepted_by = u.id) AS invited
         FROM "user" u LEFT JOIN signup_source s ON s.user_id = u.id WHERE u.createdAt >= ?1 AND ${notEvalUser("u.id")} ${notUs}`,
      since,
      ...leaveOut
    )
  ]);
  const rows = new Map<string, { views: PerBrand; signups: PerBrand }>();
  const row = (s: string) => rows.get(s) ?? rows.set(s, { views: perBrand(), signups: perBrand() }).get(s)!;
  for (const v of seen) row(v.detail).views[brandOf(v.brand).id] += Number(v.n);
  for (const u of joined) {
    const s = sourceName(u.referrer_host, u.utm_source);
    row(u.invited ? "Invite" : !u.tracked ? "Not known" : s === NO_SOURCE && u.mcp_client ? "Straight from their AI" : s).signups[brandOf(u.brand).id]++;
  }
  const sum = (p: PerBrand) => Object.values(p).reduce((a, b) => a + b, 0);
  return {
    weeks: Array.from({ length: weeks }, (_, i) => {
      const start = monday - i * 7 * DAY;
      const week = new Date(start).toISOString().slice(0, 10);
      const of = (list: { w: string; brand: string | null; n: number }[]) => {
        const p = perBrand();
        for (const r of list) if (r.w === week) p[brandOf(r.brand).id] += Number(r.n);
        return p;
      };
      return { week, views: new Date(start + 6 * DAY).toISOString().slice(0, 10) < VIEWS_FROM ? null : of(views), signups: of(people), connected: of(people.map((r) => ({ ...r, n: r.connected }))) };
    }),
    sources: [...rows].map(([source, r]) => ({ source, ...r })).sort((a, b) => sum(b.signups) - sum(a.signups) || sum(b.views) - sum(a.views) || a.source.localeCompare(b.source))
  };
}
