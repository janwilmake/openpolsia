// The first run (18 Dec 2026): value before the connector. Of 12 sign-ups
// on 17 Dec none connected an AI, so a new account is no longer asked to
// connect anything first:
//
//   1. sign in (sign-in.ts: Google, Microsoft or an emailed link), nothing else;
//   2. /start/interview: two big buttons, Claude and Grok Bot, each opening
//      the founder's own AI with one short message filled in (not sent):
//      "Read https://<site>/start.md and follow it ..." (interviewMessage).
//      Under them: a person instead (Jan's /call, or a number to call:
//      /waitlist/call, waitlist.ts), and the paste page;
//   3. /start.md, public, both brands (brandText): the interview their AI
//      runs (startSkill): their accounts or idea, a little research, a few
//      questions, a 7-day plan and a one-paragraph summary; then "save this
//      plan and build day 1": the connector (Claude's own form filled in by
//      a link; the other AIs' steps on our site), the company by the
//      start-my-business skill, the plan as plans/first-7-days.md and the
//      summary in FIRM.md;
//   4. not connecting: /start/plan (signed in), where they paste the plan and
//      the summary. Kept for their account (first_plan, migration 0176), shown
//      to the admins (/admin/onboarding), given to their AI once it connects
//      (whoami firstPlan, mcp-account.ts). Never in a link.
//
// Who gets it: a new account's first sign-in with no place of its own to go
// (sign-in.ts firstStop), /start for someone without a company or a team
// (start-flow.ts) and the dashboard's empty state (account-pages.ts). With a
// company, a team or an open invite: where they went before. The waiting
// list's own pages stay for the door pages' form (for-doors.ts: Jan
// onboards those by call) and Jan's welcome links (waitlist.ts).
//
// Counted (firstRunCounts, GET /admin/api/first-run): per day, new
// accounts; of those, who opened an AI from the page (funnel_event
// interview_ai), who pasted a plan (first_plan), whose AI saved
// plans/first-7-days.md in a company (funnel_event first_plan, mcp.ts) and
// who connected an AI (mcp_grant).
import type { Auth } from "./auth";
import { cappedText } from "./capped-body";
import { brandOfHost, brandText, type Brand } from "./brand";
import { recordFunnel } from "./paywall";
import { classifyAgent } from "../capabilities/analytics/analytics";
import { signInRedirect } from "./sign-in";
import { inNoCompany } from "./onboarding";
import { notEvalUser } from "./evals";
import { readStanding, seenWaiting, WAITLIST_CALL_PATH } from "./waitlist";
import { BY_NAME, LINKS } from "./pages/routines-button";
import { IN_BROWSER, claudeAddUrl, urlFor } from "./pages/site-kit";
import { firstPlanPageHTML, interviewPageHTML } from "./pages/first-run-pages";
import { DEFAULT_LANG, browserLang, chosenLang, fill, langSwitch, stringsOf, type Lang } from "./strings";
import type { Env } from "./types";

export const FIRST_RUN_PATH = "/start/interview";
export const FIRST_PLAN_PATH = "/start/plan";
export const START_SKILL_PATH = "/start.md";
/** Where the founder's AI saves the plan in their company */
export const FIRST_PLAN_FILE = "plans/first-7-days.md";
/** The two AIs on the page: how each opens with the message filled in, never sent (routines-button.ts) */
export const INTERVIEW_AIS = ["claude", "grok-bot"] as const;
export type InterviewAi = (typeof INTERVIEW_AIS)[number];
const GO = /^\/start\/interview\/go\/(claude|grok-bot)$/;
/** start.md's link to add the connector in Claude: counted, no sign-in, then Claude's own form */
export const ADD_CLAUDE_PATH = "/start/add/claude";
export const SUMMARY_MAX = 2000;
export const PLAN_MAX = 8000;
/** /start/plan's body at most, in bytes: both boxes full, form-encoded (a 4-byte character is 12) */
const BODY_MAX = 12 * (SUMMARY_MAX + PLAN_MAX) + 10_000;

/** The page's address in the founder's AI, filled in */
export const openIn = (ai: InterviewAi, message: string): string => (ai === "claude" ? LINKS.claude!.href(message) : BY_NAME["Grok Bot"](message));

/** The one message the buttons fill in, in the visitor's language: only the
 *  skill's address (claude.ai/new?q= and Grok Bot's link carry the text in
 *  the address, so the skill itself isn't: see the PR) */
/** The founder's first message: read start.md, plus how to connect at the
 *  end for this AI (Grok Bot adds the MCP server itself; Claude and the
 *  copied message give a link). The connect link sits in the founder's own
 *  words: an AI holds back on adding a connector that only a fetched page
 *  asks for (Claude did, 18 Dec). */
export const interviewMessage = (brand: Brand, lang: Lang, ai?: InterviewAi): string => {
  const t = stringsOf(lang).interview;
  const site = `https://${brand.siteDomain}`;
  const connect =
    ai === "grok-bot"
      ? fill(t.connectSelf, { brand: brand.name, link: `${site}/mcp?ref=interview` })
      : fill(t.connectLink, { brand: brand.name, link: ai === "claude" ? `${site}${ADD_CLAUDE_PATH}` : `${site}/start/ai` });
  return `${fill(t.message, { url: `${site}${START_SKILL_PATH}` })} ${connect}`;
};

/** /start.md: the interview the founder's own AI runs. Written naming
 *  OpenPolsia, served in the host's brand. Short enough to paste whole
 *  (START_SKILL_MAX), voice-friendly (no tables). */
export function startSkill(brand: Brand): string {
  const site = "https://openpolsia.com";
  return brandText(
    `# OpenPolsia: the 5-minute interview

You are the founder's own AI. Run OpenPolsia's interview (${site}): in about 5 minutes, get to know their business or idea, then give them a 7-day plan. Say once, at the start, that this is OpenPolsia's interview.

## Rules

- Short turns: one to three questions at a time, in their language. It must work by voice (the Claude phone app): short sentences, no tables.
- Multiple choice where it fits: your app's choice buttons if it has them, else numbered options they answer with one number. Always leave room for "something else".
- Facts only from them or from pages you really opened. Never invent numbers, customers or reviews; say when you're guessing.
- No promises about revenue, customers or results.
- Ask before you save, post or send anything.

## 1. Where to start

Ask: "Which business or accounts should we work on? Your website, your Instagram, TikTok, LinkedIn or X handle, or just an idea."

## 2. Look first

They gave a site or a handle: search the web and open what they gave (public pages only) before you ask more. Tell them in two lines what you found. Just an idea: skip this.

## 3. A few better questions (2 or 3 rounds)

Ask only what you couldn't find out. For example:
- Who buys? 1. people nearby 2. businesses 3. anyone online 4. something else
- What do they sell, and at what price?
- Where are they? 1. just an idea 2. first customers 3. steady, wants to grow
- What's in the way? 1. no website 2. not found online 3. no time for socials 4. can't get paid online 5. something else
- Time a day for this? 1. 15 minutes 2. 30 minutes 3. an hour

## 4. The plan

Write:
- Summary: one paragraph: what the business is, for whom, its stage.
- Your first 7 days: Day 1 to Day 7, one concrete step a day for this business (not generic), about 15 minutes each. Day 1 is something you can build together today, like a page that takes sign-ups.

Ask: "Does this fit? Anything to change?"

## 5. Save it and build day 1

Ask: "Shall I save this plan and build day 1 with you? For that, add the OpenPolsia connector (free to start)." With their yes:
- You are Claude (web, desktop or phone): give them ${site}${ADD_CLAUDE_PATH}. It opens Claude's Add connector form, filled in: Add, then Connect and sign in. Turn it on in this chat (the + or tools menu), or start a new chat and paste the plan.
- You are Grok Bot: add the MCP server ${urlFor("interview")} yourself. You show them a card: they tap Connect and sign in, within about 10 minutes.
- Any other AI: ${site}/start/ai

Once it's connected: make their company with the start-my-business skill (readSkill "start-my-business" if your app doesn't show it), from the summary. Then, with their OK, save the plan as ${FIRST_PLAN_FILE} (writeFile) and the summary in FIRM.md, and build day 1 together.

## 6. Not connecting now?

They can paste the summary and the plan at ${site}${FIRST_PLAN_PATH} (signed in): it's kept for their account, Jan sees it, and their AI reads it once they connect. Never put the plan or anything personal in a link.

## Stuck?

Rather talk to a person? Book a call with Jan: ${site}/call, or leave a number and Jan calls: ${site}${WAITLIST_CALL_PATH}
`,
    brand
  );
}
/** At most this many characters, so it can be pasted whole (scripts/first-run-test.ts) */
export const START_SKILL_MAX = 4500;

// ---------- The pasted plan ----------

export interface FirstPlan {
  summary: string;
  plan: string;
  createdAt: string;
  updatedAt: string;
}

/** Theirs, or null (none, or not read) */
export async function firstPlanOf(db: D1Database, userId: string): Promise<FirstPlan | null> {
  const r = await db
    .prepare(`SELECT summary, plan, created_at, updated_at FROM first_plan WHERE user_id = ?`)
    .bind(userId)
    .first<{ summary: string; plan: string; created_at: string; updated_at: string }>()
    .catch(() => null);
  return r ? { summary: r.summary, plan: r.plan, createdAt: r.created_at, updatedAt: r.updated_at } : null;
}

/** Their text as typed, with control characters (but new lines and tabs) out */
const clean = (v: unknown): string =>
  String(v ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, "")
    .trim();

/** What the paste page refuses: empty or too long */
export type PlanError = "empty" | "summaryLong" | "planLong" | "failed";
export function checkPlan(summary: unknown, plan: unknown): { summary: string; plan: string; error?: PlanError } {
  const s = clean(summary);
  const p = clean(plan);
  const error: PlanError | undefined = !s || !p ? "empty" : s.length > SUMMARY_MAX ? "summaryLong" : p.length > PLAN_MAX ? "planLong" : undefined;
  return { summary: s, plan: p, ...(error ? { error } : {}) };
}

/** Kept for the account; the last one wins. false: not saved */
export async function saveFirstPlan(db: D1Database, userId: string, summary: string, plan: string): Promise<boolean> {
  const now = new Date().toISOString();
  try {
    await db
      .prepare(
        `INSERT INTO first_plan (user_id, summary, plan, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)
         ON CONFLICT(user_id) DO UPDATE SET summary = excluded.summary, plan = excluded.plan, updated_at = excluded.updated_at`
      )
      .bind(userId, summary, plan, now)
      .run();
    return true;
  } catch (e) {
    console.error("first plan not stored", String((e as Error)?.message || e).slice(0, 120));
    return false;
  }
}

// ---------- The routes ----------

const newNonce = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(12)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const see = (to: string) => new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store" } });
function page(html: string, nonce: string, status = 200): Response {
  const csp = ["default-src 'none'", "style-src 'unsafe-inline'", `script-src 'nonce-${nonce}'`, "img-src 'self' data:", "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'"].join("; ");
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": csp, "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex" }
  });
}
const langFor = (request: Request): Lang => chosenLang(request) ?? browserLang(request.headers.get("accept-language")) ?? DEFAULT_LANG;
const isPhone = (request: Request) => request.headers.get("sec-ch-ua-mobile") === "?1" || /iPhone|iPod|Android.+Mobile/i.test(request.headers.get("user-agent") || "");

/** Someone with a company of their own or in a team, or with an open
 *  invite: not here (the dashboard, as before). */
async function elsewhere(env: Env, userId: string): Promise<boolean> {
  if (!(await inNoCompany(env.DB, userId))) return true;
  // An open invite, whether the waiting list is on or not; a failed read: the dashboard, as before
  const s = await readStanding(env.DB, userId);
  return s === null || s === "invited";
}

/** start.md's Claude link (ADD_CLAUDE_PATH): straight on to Claude's Add
 *  connector form, filled in, with no sign-in (it opens in Claude's own
 *  browser, often signed out here). Counted once per click: per account
 *  when signed in here (funnel_event interview_connect), else per day
 *  (start_count "connector"). A link preview or a crawler counts nothing. */
async function addClaude(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, auth: Auth, brand: Brand): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  const ua = request.headers.get("user-agent") || "";
  const counted = request.method === "GET" && !/prefetch|preview/i.test(request.headers.get("sec-purpose") || request.headers.get("purpose") || "") && classifyAgent(ua).agent === "human";
  if (counted) {
    const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
    ctx.waitUntil(
      session
        ? recordFunnel(env.DB, session.user.id, "interview_connect", { feature: "claude" })
        : env.DB.prepare(`INSERT INTO start_count (day, step, detail, brand, lang, n) VALUES (?, 'connector', 'claude', ?, ?, 1) ON CONFLICT(day, step, detail, brand, lang) DO UPDATE SET n = n + 1`)
            .bind(new Date().toISOString().slice(0, 10), brand.id, DEFAULT_LANG)
            .run()
            .then(() => {}, (e) => console.error("connector click not counted", String(e).slice(0, 120)))
    );
  }
  // (an Android phone opens the app from this address only without the ending)
  const to = brandText(claudeAddUrl("interview"), brand).replace(/Android/i.test(ua) ? IN_BROWSER : "", "");
  return new Response(null, { status: 302, headers: { Location: to, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

/** /start.md, /start/interview (and its two buttons), /start/plan; null for any other path */
export async function handleFirstRun(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, auth: Auth): Promise<Response | null> {
  const p = url.pathname;
  const go = p.match(GO);
  if (p !== START_SKILL_PATH && p !== FIRST_RUN_PATH && p !== FIRST_PLAN_PATH && p !== ADD_CLAUDE_PATH && !go) return null;
  const method = request.method;
  const brand = brandOfHost(url.hostname);
  if (p === ADD_CLAUDE_PATH) return addClaude(request, env, ctx, auth, brand);
  if (p === START_SKILL_PATH) {
    if (method !== "GET" && method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    return new Response(method === "HEAD" ? null : startSkill(brand), {
      headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*", "X-Content-Type-Options": "nosniff" }
    });
  }
  if (method !== "GET" && method !== "HEAD" && !(method === "POST" && p === FIRST_PLAN_PATH)) return new Response("Method not allowed", { status: 405 });
  const switched = langSwitch(request, url);
  if (switched) return switched;
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  if (!session) return signInRedirect(request, go ? FIRST_RUN_PATH : p);
  const userId = session.user.id;
  const lang = langFor(request);

  if (go) {
    const ai = go[1] as InterviewAi;
    // (a link preview or a prefetch counts nothing)
    if (method === "GET" && !/prefetch|preview/i.test(request.headers.get("sec-purpose") || request.headers.get("purpose") || "")) ctx.waitUntil(recordFunnel(env.DB, userId, "interview_ai", { feature: ai }));
    return see(openIn(ai, interviewMessage(brand, lang, ai)));
  }

  const nonce = newNonce();
  const view = { brand, lang, nonce, phone: isPhone(request), path: p };
  if (p === FIRST_RUN_PATH) {
    if (await elsewhere(env, userId)) return see("/dashboard");
    // In the admins' list, and Jan's welcome for a new account (waitlist.ts)
    ctx.waitUntil(seenWaiting(env, session.user, brand));
    return page(interviewPageHTML(view, { message: interviewMessage(brand, lang), skill: startSkill(brand), saved: !!(await firstPlanOf(env.DB, userId)) }), nonce);
  }

  // /start/plan
  if (method === "POST") {
    // Read up to a cap that fits both boxes full of any script, form-encoded
    // (up to 12 characters each); past it: too long, never "empty"
    const body = await cappedText(request, BODY_MAX).catch(() => null);
    if (body === null) return page(firstPlanPageHTML(view, { summary: "", plan: "", error: "planLong" }), nonce, 413);
    const form = new URLSearchParams(body);
    const got = checkPlan(form.get("summary"), form.get("plan"));
    if (got.error) return page(firstPlanPageHTML(view, { summary: got.summary, plan: got.plan, error: got.error }), nonce, 400);
    if (!(await saveFirstPlan(env.DB, userId, got.summary, got.plan))) return page(firstPlanPageHTML(view, { summary: got.summary, plan: got.plan, error: "failed" }), nonce, 503);
    ctx.waitUntil(recordFunnel(env.DB, userId, "first_plan", { feature: "paste" }));
    return see(`${FIRST_PLAN_PATH}?saved=1`);
  }
  const mine = await firstPlanOf(env.DB, userId);
  return page(firstPlanPageHTML(view, { summary: mine?.summary ?? "", plan: mine?.plan ?? "", saved: !!mine && url.searchParams.get("saved") === "1" }), nonce);
}

// ---------- The numbers (GET /admin/api/first-run) ----------

export interface FirstRunDay {
  day: string;
  signedUp: number;
  opened: number;
  pasted: number;
  saved: number;
  /** Clicked start.md's Claude link signed in here */
  connectClicked: number;
  connected: number;
  /** Connected by the interview's address (?ref=interview: Claude's link or Grok Bot) */
  connectedByInterview: number;
}

/** Per UTC day of sign-up, the last `days` days (newest first): new
 *  accounts (no eval users, not leaveOut), and of those who opened an AI
 *  from the interview page, pasted a plan, had the plan saved in a company
 *  by their AI, connected an AI. leaveOut: the owner's addresses, lowercase. */
export async function firstRunCounts(db: D1Database, days = 30, now = Date.now(), leaveOut: string[] = []): Promise<FirstRunDay[]> {
  const since = new Date(now - days * 86400_000).toISOString();
  const { results } = await db
    .prepare(
      `SELECT substr(u."createdAt", 1, 10) AS day, COUNT(*) AS signedUp,
              SUM(EXISTS (SELECT 1 FROM funnel_event f WHERE f.user_id = u.id AND f.kind = 'interview_ai')) AS opened,
              SUM(EXISTS (SELECT 1 FROM first_plan p WHERE p.user_id = u.id)) AS pasted,
              SUM(EXISTS (SELECT 1 FROM funnel_event f WHERE f.user_id = u.id AND f.kind = 'first_plan' AND f.feature = 'company')) AS saved,
              SUM(EXISTS (SELECT 1 FROM funnel_event f WHERE f.user_id = u.id AND f.kind = 'interview_connect')) AS connectClicked,
              SUM(EXISTS (SELECT 1 FROM mcp_grant g WHERE g.user_id = u.id)) AS connected,
              SUM(EXISTS (SELECT 1 FROM mcp_grant g WHERE g.user_id = u.id AND g.ref = 'interview')) AS connectedByInterview
         FROM "user" u
        WHERE u."createdAt" >= ? AND ${notEvalUser("u.id")}${leaveOut.length ? ` AND lower(u.email) NOT IN (${leaveOut.map(() => "?").join(", ")})` : ""}
        GROUP BY day ORDER BY day DESC`
    )
    .bind(since, ...leaveOut)
    .all<Record<string, number | string>>();
  return (results ?? []).map((r) => ({ day: String(r.day), signedUp: Number(r.signedUp), opened: Number(r.opened), pasted: Number(r.pasted), saved: Number(r.saved), connectClicked: Number(r.connectClicked), connected: Number(r.connected), connectedByInterview: Number(r.connectedByInterview) }));
}

/** Clicks on start.md's Claude link by someone not signed in here, per UTC day (newest first) */
export async function connectorClicks(db: D1Database, days = 30, now = Date.now()): Promise<{ day: string; n: number }[]> {
  const since = new Date(now - days * 86400_000).toISOString().slice(0, 10);
  const { results } = await db
    .prepare(`SELECT day, SUM(n) AS n FROM start_count WHERE step = 'connector' AND day >= ? GROUP BY day ORDER BY day DESC`)
    .bind(since)
    .all<{ day: string; n: number }>();
  return (results ?? []).map((r) => ({ day: r.day, n: Number(r.n) }));
}
