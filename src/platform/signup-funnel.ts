// The sign-up funnel (/admin/metrics, GET /admin/api/signup-funnel): the
// flow of 18 December 2026 in one table, landing page to a founder who
// talks to it by voice.
//
//   Page seen → Start → Signed up → Interview opened (Claude, Grok Bot) → AI read it
//     ├ Connect clicked → Connected → First message → Daily ideas on → Always allow proven
//     └ Plan emailed (or pasted)
//
// Before sign-up: totals per day and brand (start_count: views and clicks).
// Page seen: by a person (step 'person', start-flow.ts countPerson; from
// PEOPLE_FROM on). Every page load, scripts too (step 'seen'), is next to it.
// From Signed up on: people, each once. The accounts made on the website in
// the period (not on the sign-in page an AI opened, not by an invite: the
// "home" way of ways-in.ts), by the day of their account, at each step they
// reached by now. The old flow (/start/ai, before 18 December 2026) counts
// too: its "AI chosen" as Interview opened, its Install as Connect clicked.
// The last three steps are founder-step.ts milestones (one source with
// /admin/stuck and the onboarding table). Counts only.
//
// AI read it: the founder's own start.md (/start/<code>.md, first-run.ts)
// fetched, by the AI from its user agent. Sign-ups on the sign-in page an
// AI opened (signup_source.mcp_client) are left out of the steps, and
// counted next to Signed up (signUpBy).
import { brandOf, perBrand, type PerBrand } from "./brand";
import { notEvalUser } from "./evals";
import type { Milestones } from "./founder-step";
import { PEOPLE_FROM, SYSTEMS, SYSTEM_STEP, periodOf, systemOf, type System, type SystemStep } from "./start-flow";

const DAY = 86400_000;

export const SIGNUP_STEPS = ["seen", "start", "signedUp", "interview", "read", "connect", "plan", "connected", "firstCall", "ideasOn", "allow"] as const;
export type SignupStep = (typeof SIGNUP_STEPS)[number];
/** The step each one's share is of: the two branches after the interview are both of Interview opened */
export const SIGNUP_BEFORE: Record<SignupStep, SignupStep | null> = {
  seen: null,
  start: "seen",
  signedUp: "start",
  interview: "signedUp",
  read: "interview",
  connect: "interview",
  plan: "interview",
  connected: "connect",
  firstCall: "connected",
  ideasOn: "firstCall",
  allow: "ideasOn"
};
/** The two branches after the interview */
export const SIGNUP_BRANCHES: readonly SignupStep[] = ["connect", "plan"];

type Counts = Record<SignupStep, number>;

export interface SignupFunnelReport {
  days: number;
  since: string;
  steps: { step: SignupStep; n: number; byBrand: PerBrand }[];
  /** Interview opened per AI: someone who opened both is in both; other: an AI chosen on /start/ai (before 18 Dec) */
  interviewBy: { claude: number; grokBot: number; other: number };
  /** Tapped ChatGPT on the interview page, which can't connect yet (funnel_event ai_missing); only: and opened no other AI */
  chatgpt: { tapped: number; only: number };
  /** AI read it, per AI from the fetch's user agent: someone read by two is in both; other: no AI named (Grok often sends a browser's) */
  readBy: { claude: number; grokBot: number; other: number };
  /** Signed up by way: on the website (the steps' people) or on the sign-in page their AI opened (not in the steps) */
  signUpBy: { start: number; aiSignIn: number };
  /** The plan sent back: by email (plan-mail.ts), or pasted on /start/plan */
  planBy: { emailed: number; pasted: number };
  /** Not people: the /add button clicked signed out, and /add seen */
  connectSignedOut: number;
  addSeen: number;
  /** Every page load with a browser's headers: people and the scripts that look like one */
  loads: number;
  /** The first day people were counted, when that is inside the period (Page seen then misses the days before it) */
  peopleFrom: string | null;
  /** The same steps per system (iPhone, Android ...): page seen, Start and
   *  the sign-in chosen are counts of the visit; from Signed up on the same
   *  people as above, by the first sign-in still kept ("other" also when
   *  there is none). claude, grokBot, otherAi: who opened it, as interviewBy */
  bySystem: SystemRow[];
  /** The first day the visits were counted per system, when that is inside the period */
  systemsFrom: string | null;
  /** Every day of the period, newest first (from Signed up on: by the day of the account) */
  perDay: ({ day: string; connectSignedOut: number; loads: number } & Counts)[];
}

export type SystemRow = { system: System } & Record<"seen" | Exclude<SystemStep, "person"> | "signedUp" | "claude" | "grokBot" | "otherAi" | "connected" | "firstCall", number>;

const zero = (): Counts => Object.fromEntries(SIGNUP_STEPS.map((s) => [s, 0])) as Counts;

/** The last `days` UTC days (today included). milestones: founder-step.ts
 *  founders(), per user. leaveOut: our own addresses (types.ts ourEmails), lowercase. */
export async function signupFunnel(db: D1Database, milestones: Map<string, Milestones>, days = 7, now = Date.now(), leaveOut: string[] = []): Promise<SignupFunnelReport> {
  const { since, until } = periodOf(days, now);
  const notUs = leaveOut.length ? ` AND LOWER(u.email) NOT IN (${leaveOut.map((_, i) => `?${i + 3}`).join(", ")})` : "";
  const [counts, people, viaAi, bySystem, agents] = await Promise.all([
    db
      .prepare(`SELECT day, step, detail, brand, SUM(n) AS n FROM start_count WHERE day >= ?1 AND day < ?2 AND step IN ('seen', 'person', 'start', 'connector') GROUP BY day, step, detail, brand`)
      .bind(since.slice(0, 10), until.slice(0, 10))
      .all<{ day: string; step: string; detail: string; brand: string | null; n: number }>(),
    db
      .prepare(
        `SELECT u.id, u.brand, substr(u.createdAt, 1, 10) AS day,
                (SELECT group_concat(f.feature, ',') FROM funnel_event f WHERE f.user_id = u.id AND f.kind IN ('interview_ai', 'start_ai') AND f.first_at < ?2) AS ais,
                (SELECT group_concat(f.feature, ',') FROM funnel_event f WHERE f.user_id = u.id AND f.kind = 'start_fetched' AND f.first_at < ?2) AS reads,
                EXISTS (SELECT 1 FROM funnel_event f WHERE f.user_id = u.id AND f.kind = 'ai_missing' AND f.feature = 'chatgpt' AND f.first_at < ?2) AS chatgpt,
                EXISTS (SELECT 1 FROM funnel_event f WHERE f.user_id = u.id AND f.kind IN ('interview_connect', 'start_install') AND f.first_at < ?2)
                  OR EXISTS (SELECT 1 FROM mcp_grant g WHERE g.user_id = u.id AND g.ref = 'interview' AND g.created_at < ?2) AS connect,
                (SELECT CASE WHEN p.source IN ('email', 'email-unverified') THEN 'email' ELSE 'paste' END FROM first_plan p WHERE p.user_id = u.id AND p.created_at < ?2) AS plan,
                EXISTS (SELECT 1 FROM mcp_grant g WHERE g.user_id = u.id AND g.created_at < ?2) AS connected,
                EXISTS (SELECT 1 FROM mcp_grant g JOIN mcp_call c ON c.grant_id = g.id WHERE g.user_id = u.id AND c.at < ?2) AS called
           FROM "user" u LEFT JOIN signup_source s ON s.user_id = u.id
          WHERE u.createdAt >= ?1 AND u.createdAt < ?2 AND s.mcp_client IS NULL AND ${notEvalUser("u.id")}
            AND NOT EXISTS (SELECT 1 FROM company_invite i WHERE i.accepted_by = u.id AND i.created_at < u.createdAt)${notUs}`
      )
      .bind(since, until, ...leaveOut)
      .all<{ id: string; brand: string | null; day: string; ais: string | null; reads: string | null; chatgpt: number; connect: number; plan: string | null; connected: number; called: number }>(),
    // The other way in: the account made on the sign-in page their AI opened (OAuth first), by no invite
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM "user" u JOIN signup_source s ON s.user_id = u.id
          WHERE u.createdAt >= ?1 AND u.createdAt < ?2 AND s.mcp_client IS NOT NULL AND ${notEvalUser("u.id")}
            AND NOT EXISTS (SELECT 1 FROM company_invite i WHERE i.accepted_by = u.id AND i.created_at < u.createdAt)${notUs}`
      )
      .bind(since, until, ...leaveOut)
      .first<{ n: number }>(),
    db
      .prepare(`SELECT day, step, device, SUM(n) AS n FROM start_device WHERE day >= ?1 AND day < ?2 AND step LIKE '${SYSTEM_STEP}%' GROUP BY day, step, device`)
      .bind(since.slice(0, 10), until.slice(0, 10))
      .all<{ day: string; step: string; device: string; n: number }>()
      .catch(() => ({ results: [] })),
    // (MIN: the user agent of that same row, SQLite's rule for a bare column)
    db
      .prepare(`SELECT s."userId" AS id, MIN(s."createdAt") AS at, s."userAgent" AS ua FROM "session" s JOIN "user" u ON u.id = s."userId" WHERE u."createdAt" >= ?1 AND u."createdAt" < ?2 GROUP BY s."userId"`)
      .bind(since, until)
      .all<{ id: string; ua: string | null }>()
      .catch((e) => (console.error("systems of sign-ups not read", String(e).slice(0, 120)), { results: [] }))
  ]);
  const systems = new Map<System, SystemRow>(SYSTEMS.map((system) => [system, { system, seen: 0, start: 0, signin: 0, signedUp: 0, claude: 0, grokBot: 0, otherAi: 0, connected: 0, firstCall: 0 }]));
  let firstDay = "";
  for (const c of bySystem.results ?? []) {
    const row = systems.get(c.device as System);
    const step = c.step.slice(SYSTEM_STEP.length);
    if (!row || (step !== "person" && step !== "start" && step !== "signin")) continue;
    row[step === "person" ? "seen" : step] += Number(c.n) || 0;
    if (!firstDay || c.day < firstDay) firstDay = c.day;
  }
  const systemById = new Map((agents.results ?? []).map((a) => [a.id, systemOf(a.ua)]));

  const steps = Object.fromEntries(SIGNUP_STEPS.map((s) => [s, perBrand()])) as Record<SignupStep, PerBrand>;
  const perDay = new Map<string, Counts & { connectSignedOut: number; loads: number }>();
  for (let t = Date.parse(until) - DAY; t >= Date.parse(since); t -= DAY) perDay.set(new Date(t).toISOString().slice(0, 10), { ...zero(), connectSignedOut: 0, loads: 0 });
  const add = (day: string, step: SignupStep, brand: string | null, n = 1) => {
    steps[step][brandOf(brand).id] += n;
    const d = perDay.get(day);
    if (d) d[step] += n;
  };
  let connectSignedOut = 0;
  let addSeen = 0;
  let loads = 0;
  for (const c of counts.results ?? []) {
    const n = Number(c.n) || 0;
    if (c.step === "person") add(c.day, "seen", c.brand, n);
    else if (c.step === "start") add(c.day, "start", c.brand, n);
    else if (c.step === "seen") {
      loads += n;
      const d = perDay.get(c.day);
      if (d) d.loads += n;
    }
    else if (c.detail === "claude") {
      connectSignedOut += n;
      const d = perDay.get(c.day);
      if (d) d.connectSignedOut += n;
    } else if (c.detail === "page") addSeen += n;
  }
  const interviewBy = { claude: 0, grokBot: 0, other: 0 };
  const chatgpt = { tapped: 0, only: 0 };
  const readBy = { claude: 0, grokBot: 0, other: 0 };
  const planBy = { emailed: 0, pasted: 0 };
  const reached = (m: Milestones | undefined, k: keyof Milestones) => !!m?.[k] && m[k]! < until;
  for (const p of people.results ?? []) {
    const m = milestones.get(p.id);
    const ais = (p.ais ?? "").split(",").filter((a) => a !== "");
    const reads = (p.reads ?? "").split(",").filter((a) => a !== "");
    const is: Record<Exclude<SignupStep, "seen" | "start">, boolean> = {
      signedUp: true,
      interview: !!p.ais,
      // (a step of Interview opened: a fetch by a copied message alone isn't in it)
      read: !!p.ais && reads.length > 0,
      connect: !!p.connect,
      plan: !!p.plan,
      connected: !!p.connected || reached(m, "connected"),
      firstCall: !!p.called || reached(m, "used"),
      ideasOn: reached(m, "ideasOn"),
      // Proven: 3 calls of one connection within 10 s, one a change (founder-step.ts); "they said so" alone isn't
      allow: reached(m, "allowSeen")
    };
    for (const [step, yes] of Object.entries(is)) if (yes) add(p.day, step as SignupStep, p.brand);
    const row = systems.get(systemById.get(p.id) ?? "other")!;
    for (const step of ["signedUp", "connected", "firstCall"] as const) if (is[step]) row[step]++;
    if (p.chatgpt) chatgpt.tapped++, (chatgpt.only += p.ais ? 0 : 1);
    if (ais.includes("claude")) interviewBy.claude++, row.claude++;
    if (ais.includes("grok-bot")) interviewBy.grokBot++, row.grokBot++;
    if (ais.some((a) => a !== "claude" && a !== "grok-bot")) interviewBy.other++, row.otherAi++;
    if (p.ais && reads.includes("claude")) readBy.claude++;
    if (p.ais && reads.includes("grok-bot")) readBy.grokBot++;
    if (p.ais && reads.includes("other")) readBy.other++;
    if (p.plan === "email") planBy.emailed++;
    else if (p.plan) planBy.pasted++;
  }
  const sum = (b: PerBrand) => Object.values(b).reduce((a, x) => a + x, 0);
  return {
    days,
    since,
    steps: SIGNUP_STEPS.map((step) => ({ step, n: sum(steps[step]), byBrand: steps[step] })),
    interviewBy,
    chatgpt,
    readBy,
    signUpBy: { start: sum(steps.signedUp), aiSignIn: Number(viaAi?.n ?? 0) },
    planBy,
    connectSignedOut,
    addSeen,
    loads,
    peopleFrom: PEOPLE_FROM > since.slice(0, 10) ? PEOPLE_FROM : null,
    bySystem: [...systems.values()],
    systemsFrom: firstDay > since.slice(0, 10) ? firstDay : null,
    perDay: [...perDay].map(([day, c]) => ({ day, ...c }))
  };
}
