// The onboarding in one table, every way in, and the two brands side by
// side, for the owner (/admin/metrics). Counts only.
//
// Who came in during the period, each by one way, decided by what came
// first:
// - home: an account made on the website (the home page's waiting-list form
//   or its sign-in), by no invite and not from an AI. Brand: the host it was
//   made on ("user".brand).
// - direct: an account made on the sign-in page their AI opened
//   (signup_source.mcp_client: the connection came before the account), by
//   no invite. Brand: as home.
// - invite: people invited to a company in the period who had no account
//   before it (a handover is an invite too). Brand: the company's.
// An account made before an invite stays in the way it came by (Jan builds
// a waiting-list founder's company, then hands it over).
//
// From signed in on, the steps every way shares: the milestones of
// founder-step.ts (one source with /admin/stuck), each counted when it was
// reached before the period's end.
import { brandOf, perBrand, type BrandId, type PerBrand } from "./brand";
import { notEvalCompany, notEvalUser } from "./evals";
import type { Milestone, Milestones } from "./founder-step";
import { NO_SOURCE, TRACKED_SQL, sourceName } from "./signup-source";
import { PEOPLE_FROM, periodOf } from "./start-flow";

const DAY = 86400_000;

export const WAYS = ["home", "direct", "invite"] as const;
export type Way = (typeof WAYS)[number];
/** After "came in", in order; each but signedIn a founder-step milestone */
export const ONBOARDING_STEPS = ["signedIn", "connected", "firstCall", "live", "ideasOn", "payDone", "paid", "social", "posted", "voice"] as const;
export type OnboardingStep = "cameIn" | (typeof ONBOARDING_STEPS)[number];
const MILESTONE_OF: Record<Exclude<(typeof ONBOARDING_STEPS)[number], "signedIn">, Milestone> = {
  connected: "connected",
  firstCall: "used",
  live: "live",
  ideasOn: "ideasOn",
  payDone: "payDone",
  paid: "paid",
  social: "social",
  posted: "posted",
  voice: "voice"
};

export interface OnboardingRow {
  step: OnboardingStep;
  /** People at this step, each once */
  n: number;
  byBrand: PerBrand;
  /** "cameIn" only: per way; they add up to n */
  ways?: Record<Way, number>;
}

export interface Person {
  way: Way;
  brand: BrandId;
  /** Their account; null: invited, not (yet) joined */
  user: string | null;
}

/** Who came in during the last `days` days, each once, by one way.
 *  leaveOut: our own addresses (our-emails.ts), lowercase. */
export async function cameIn(db: D1Database, days = 7, now = Date.now(), leaveOut: string[] = []): Promise<Person[]> {
  const { since, until } = periodOf(days, now);
  const out = new Set(leaveOut);
  const [invites, accounts] = await Promise.all([
    db
      .prepare(
        `SELECT i.email, i.accepted_by, u.email AS userEmail, c.brand, i.created_at AS invitedAt, u.createdAt AS userAt, u.id IS NOT NULL AND i.accepted_at < ?3 AS joined
           FROM company_invite i LEFT JOIN company c ON c.id = i.company_id LEFT JOIN "user" u ON u.id = i.accepted_by
          WHERE i.created_at >= ?1 AND i.created_at < ?2 AND i.email <> '' AND (i.revoked_at IS NULL OR i.accepted_at IS NOT NULL) AND ${notEvalCompany("i.company_id")}
            AND NOT EXISTS (SELECT 1 FROM "user" o WHERE LOWER(o.email) = i.email AND o.createdAt < i.created_at)
          ORDER BY i.created_at`
      )
      .bind(since, until, Date.parse(until))
      .all<{ email: string; accepted_by: string | null; userEmail: string | null; brand: string | null; invitedAt: string; userAt: string | null; joined: number }>(),
    db
      .prepare(
        `SELECT u.id, u.email, u.brand, s.mcp_client IS NOT NULL AS ai
           FROM "user" u LEFT JOIN signup_source s ON s.user_id = u.id
          WHERE u.createdAt >= ?1 AND u.createdAt < ?2 AND ${notEvalUser("u.id")}
            AND NOT EXISTS (SELECT 1 FROM company_invite i WHERE i.accepted_by = u.id AND i.created_at < u.createdAt)`
      )
      .bind(since, until)
      .all<{ id: string; email: string; brand: string | null; ai: number }>()
  ]);
  const accountsMade = (accounts.results ?? []).filter((r) => !out.has(String(r.email).toLowerCase()));
  // An address with an account made in the period by another way: counted there
  const madeBy = new Set(accountsMade.map((r) => String(r.email).toLowerCase()));
  // Each address once: invited twice is one person, joined if by either
  const invited = new Map<string, Person>();
  for (const r of invites.results ?? []) {
    if (out.has(r.email) || out.has((r.userEmail ?? "").toLowerCase()) || madeBy.has(r.email)) continue;
    // (accepted with another address, by someone who already had an account)
    if (r.userAt && r.userAt < r.invitedAt) continue;
    const had = invited.get(r.email);
    invited.set(r.email, { way: "invite", brand: had?.brand ?? brandOf(r.brand).id, user: had?.user ?? (r.joined ? r.accepted_by : null) });
  }
  const made = accountsMade.map((r): Person => ({ way: r.ai ? "direct" : "home", brand: brandOf(r.brand).id, user: r.id }));
  return [...made, ...invited.values()];
}

/** The steps of who came in during the period, each at the ones they
 *  reached by its end. milestones: founder-step.ts founders(), per user. */
export async function onboarding(db: D1Database, milestones: Map<string, Milestones>, days = 7, now = Date.now(), leaveOut: string[] = []): Promise<OnboardingRow[]> {
  const { until } = periodOf(days, now);
  const people = await cameIn(db, days, now, leaveOut);
  return onboardingRows(people, milestones, until);
}

/** The rows from the people (pure: the checks use it) */
export function onboardingRows(people: Person[], milestones: Map<string, Milestones>, until: string): OnboardingRow[] {
  const row = (step: OnboardingStep, there: Person[]): OnboardingRow => {
    const byBrand = perBrand();
    for (const p of there) byBrand[p.brand]++;
    return { step, n: there.length, byBrand };
  };
  const ways = Object.fromEntries(WAYS.map((w) => [w, people.filter((p) => p.way === w).length])) as Record<Way, number>;
  return [
    { ...row("cameIn", people), ways },
    ...ONBOARDING_STEPS.map((step) =>
      row(
        step,
        people.filter((p) => {
          if (!p.user) return false;
          if (step === "signedIn") return true;
          const at = milestones.get(p.user)?.[MILESTONE_OF[step]];
          return !!at && at < until;
        })
      )
    )
  ];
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
/** A page view: by a person; before that was known, every page load */
const VIEW = `step = CASE WHEN day >= '${PEOPLE_FROM}' THEN 'person' ELSE 'seen' END`;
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
    all<{ w: string; brand: string; n: number }>(`SELECT ${weekSql("day")} AS w, brand, SUM(n) AS n FROM start_count WHERE day >= ? AND ${VIEW} GROUP BY w, brand`, from.slice(0, 10)),
    all<{ w: string; brand: string | null; n: number; connected: number }>(
      `SELECT ${weekSql("u.createdAt")} AS w, u.brand, COUNT(*) AS n, SUM(EXISTS (SELECT 1 FROM mcp_grant g WHERE g.user_id = u.id)) AS connected
         FROM "user" u WHERE u.createdAt >= ?1 AND ${notEvalUser("u.id")} ${notUs} GROUP BY w, u.brand`,
      from,
      ...leaveOut
    ),
    all<{ detail: string; brand: string; n: number }>(`SELECT detail, brand, SUM(n) AS n FROM start_count WHERE day >= ? AND day < ? AND ${VIEW} AND detail <> '' GROUP BY detail, brand`, since.slice(0, 10), until.slice(0, 10)),
    all<{ brand: string | null; referrer_host: string | null; utm_source: string | null; mcp_client: string | null; tracked: number; invited: number }>(
      `SELECT u.brand, s.referrer_host, s.utm_source, s.mcp_client, ${TRACKED_SQL("s")} AS tracked, EXISTS (SELECT 1 FROM company_invite i WHERE i.accepted_by = u.id AND i.created_at < u.createdAt) AS invited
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
