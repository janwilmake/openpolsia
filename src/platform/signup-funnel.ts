// The sign-up funnel (/admin/metrics, GET /admin/api/signup-funnel): the
// flow of 18 December 2026 in one table, landing page to a founder who
// talks to it by voice.
//
//   Page seen → Start → Signed up → Interview opened (Claude, Grok Bot) → AI read it
//     ├ Connect clicked → Connected → First message → Daily ideas on → Always allow proven
//     └ Plan emailed (or pasted)
//
// Before sign-up: totals per day and brand (start_count: views and clicks).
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
import { periodOf } from "./start-flow";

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
  /** AI read it, per AI from the fetch's user agent: someone read by two is in both; other: no AI named (Grok often sends a browser's) */
  readBy: { claude: number; grokBot: number; other: number };
  /** Signed up by way: on the website (the steps' people) or on the sign-in page their AI opened (not in the steps) */
  signUpBy: { start: number; aiSignIn: number };
  /** The plan sent back: by email (plan-mail.ts), or pasted on /start/plan */
  planBy: { emailed: number; pasted: number };
  /** Not people: the /add button clicked signed out, and /add seen */
  connectSignedOut: number;
  addSeen: number;
  /** Every day of the period, newest first (from Signed up on: by the day of the account) */
  perDay: ({ day: string; connectSignedOut: number } & Counts)[];
}

const zero = (): Counts => Object.fromEntries(SIGNUP_STEPS.map((s) => [s, 0])) as Counts;

/** The last `days` UTC days (today included). milestones: founder-step.ts
 *  founders(), per user. leaveOut: the owner's addresses (adminEmails), lowercase. */
export async function signupFunnel(db: D1Database, milestones: Map<string, Milestones>, days = 7, now = Date.now(), leaveOut: string[] = []): Promise<SignupFunnelReport> {
  const { since, until } = periodOf(days, now);
  const notUs = leaveOut.length ? ` AND LOWER(u.email) NOT IN (${leaveOut.map((_, i) => `?${i + 3}`).join(", ")})` : "";
  const [counts, people, viaAi] = await Promise.all([
    db
      .prepare(`SELECT day, step, detail, brand, SUM(n) AS n FROM start_count WHERE day >= ?1 AND day < ?2 AND step IN ('seen', 'start', 'connector') GROUP BY day, step, detail, brand`)
      .bind(since.slice(0, 10), until.slice(0, 10))
      .all<{ day: string; step: string; detail: string; brand: string | null; n: number }>(),
    db
      .prepare(
        `SELECT u.id, u.brand, substr(u.createdAt, 1, 10) AS day,
                (SELECT group_concat(f.feature, ',') FROM funnel_event f WHERE f.user_id = u.id AND f.kind IN ('interview_ai', 'start_ai') AND f.first_at < ?2) AS ais,
                (SELECT group_concat(f.feature, ',') FROM funnel_event f WHERE f.user_id = u.id AND f.kind = 'start_fetched' AND f.first_at < ?2) AS reads,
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
      .all<{ id: string; brand: string | null; day: string; ais: string | null; reads: string | null; connect: number; plan: string | null; connected: number; called: number }>(),
    // The other way in: the account made on the sign-in page their AI opened (OAuth first), by no invite
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM "user" u JOIN signup_source s ON s.user_id = u.id
          WHERE u.createdAt >= ?1 AND u.createdAt < ?2 AND s.mcp_client IS NOT NULL AND ${notEvalUser("u.id")}
            AND NOT EXISTS (SELECT 1 FROM company_invite i WHERE i.accepted_by = u.id AND i.created_at < u.createdAt)${notUs}`
      )
      .bind(since, until, ...leaveOut)
      .first<{ n: number }>()
  ]);

  const steps = Object.fromEntries(SIGNUP_STEPS.map((s) => [s, perBrand()])) as Record<SignupStep, PerBrand>;
  const perDay = new Map<string, Counts & { connectSignedOut: number }>();
  for (let t = Date.parse(until) - DAY; t >= Date.parse(since); t -= DAY) perDay.set(new Date(t).toISOString().slice(0, 10), { ...zero(), connectSignedOut: 0 });
  const add = (day: string, step: SignupStep, brand: string | null, n = 1) => {
    steps[step][brandOf(brand).id] += n;
    const d = perDay.get(day);
    if (d) d[step] += n;
  };
  let connectSignedOut = 0;
  let addSeen = 0;
  for (const c of counts.results ?? []) {
    const n = Number(c.n) || 0;
    if (c.step === "seen" || c.step === "start") add(c.day, c.step, c.brand, n);
    else if (c.detail === "claude") {
      connectSignedOut += n;
      const d = perDay.get(c.day);
      if (d) d.connectSignedOut += n;
    } else if (c.detail === "page") addSeen += n;
  }
  const interviewBy = { claude: 0, grokBot: 0, other: 0 };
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
    if (ais.includes("claude")) interviewBy.claude++;
    if (ais.includes("grok-bot")) interviewBy.grokBot++;
    if (ais.some((a) => a !== "claude" && a !== "grok-bot")) interviewBy.other++;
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
    readBy,
    signUpBy: { start: sum(steps.signedUp), aiSignIn: Number(viaAi?.n ?? 0) },
    planBy,
    connectSignedOut,
    addSeen,
    perDay: [...perDay].map(([day, c]) => ({ day, ...c }))
  };
}
