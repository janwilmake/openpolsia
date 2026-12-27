// The start flow: from "Get started" to a connected AI.
//
//   /sign-in              the sign-in page (sign-in.ts), back to /start
//   /start                where someone is: the next step
//   /start/socials        after joining a company by an invite, once: their
//                         own social accounts (skip it, or connect some)
//   /start/ai             which AI
//   /start/connect/<ai>   its install steps; waits for the connection
//   /start/done           the first message to send
//
// Nothing is asked about a first company here (16 December 2026). There
// are two ways in: the home page (sign in, then the interview by their own
// AI: first-run.ts), and straight from an AI (OAuth: sign in, Allow,
// back to the AI, which asks in the chat: onboarding.ts). The questions'
// old addresses, /start/new and /start/grow, go to /start.
//
// /start goes to the step where someone is, once signed in (signed out: the
// sign-in page first, back to that step); every step has its own address
// that works after signing in, also on another device. A step that is done
// goes to the right one. Out of an app's browser, where Google refuses to
// sign in: carryToBrowser.
//
// Who is in the flow: start_flow (migration 0118), a row for everyone who
// reached /start signed in. They are done when an AI is connected (a live
// mcp_grant).
//
// Someone without a company, a team or an AI (waitlist.ts standing): /start
// is the interview with their own AI (first-run.ts, from 18 Dec 2026; the
// waiting list's block before), the steps after it work as for anyone (the
// interview's connector links to /start/ai). With an open invite: the
// dashboard, which shows it.
//
// Someone who joined a company by an invite (startForMember) gets the same
// steps, and the last page names that company and its first message.
//
// Counted (startFunnel, GET /admin/api/start-funnel; /admin/metrics shows
// the sign-up funnel of signup-funnel.ts): before sign-in, totals per day
// only (start_count); after it, once per person (start_flow, funnel_event,
// mcp_grant, mcp_call: the AI's first call is "asked", the first one that
// makes or changes something, "built"). Bots are left out (humanPage). The
// steps up to the choice of the AI also per kind of browser (start_device,
// migration 0138: a computer, a phone, or the browser inside an app). The
// questions' own count ("choice") ended on 16 December 2026: older rows
// are left out.
import { keyPath, openPath, sealPath } from "./key-path";
import { joinedByLink } from "./invite-accept";
import { late } from "../late";
import type { Auth } from "./auth";
import type { Env } from "./types";
import { DEFAULT_BRAND, brandOf, brandOfHost, perBrand, type Brand, type BrandId, type PerBrand } from "./brand";
import { sha256Hex } from "./encode";
import { classifyAgent } from "../capabilities/analytics/analytics";
import { hasNoCompany } from "./onboarding";
import { recordFunnel } from "./paywall";
import { SOCIALS_START, personalSocials, type PersonalSocials } from "../capabilities/social/account-socials";
import { aiStepOf, type AiStep } from "./founder-step";
import { ipPrefix, linkNext, signInRedirect } from "./sign-in";
import { cappedText } from "./capped-body";
import { reserveDailyLimit } from "./caps";
import { firstTouchCookie, firstTouchHeader, firstTouchOf, readFirstTouch, recordSignupSource, referrerParts, sourceName, sourceOfView, refTag, withFirstTouch, type FirstTouch } from "./signup-source";
import { clientOf } from "../mcp/mcp-chatgpt";
import { FIRST_RUN_PATH } from "./first-run";
import { standing, takesLink, waitlistCookie, waitlistGiven, waitlistUrl } from "./waitlist";
import { notEvalUser } from "./evals";
import { IN_APPS } from "./in-app";
import { whyOfMember } from "./invite-why";
import { ideasStatus, somethingBuilt } from "./ideas/state";
import { turnOnUrl } from "./pages/routines-button";
import { CLIENTS, type ClientGuide } from "./pages/clients";
import { DEFAULT_LANG, browserLang, chosenLang, isLang, landingLangOf, langOf, langSwitch, type Lang } from "./strings";
import { type StartCompany, aiPageHTML, connectPageHTML, donePageHTML, inAppPageHTML, socialsPageHTML, type StartView } from "./pages/start-pages";

export const START_PATH = "/start";
export const START_STATUS_PATH = "/api/start/status";
export const START_INSTALL_PATH = "/api/start/install";
const STEP = /^\/start(?:\/(ai|done|socials)|\/connect\/([a-z0-9-]{1,32}))?$/;
/** The questions' old addresses (until 16 December 2026) */
const OLD_STEP = /^\/start\/(?:new|grow)$/;

/** Out of an app's browser: carryToBrowser */
export const OPEN_PREFIX = "/start/open/";
const OPEN = /^\/start\/open\/([A-Za-z0-9_-]{32})$/;
export const isOpenPath = (p: string): boolean => OPEN.test(p);

/** A /start address an emailed sign-in link may go back to (sign-in.ts) */
export const isStartPath = (p: string): boolean => STEP.test(p) || OPEN.test(p) || OLD_STEP.test(p);

/** A page's script nonce (CSP) */
export const newNonce = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(12)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// ---------- The answer of before: a cookie ----------

const cookieName = (url: URL) => (url.protocol === "https:" ? "__Host-op_start" : "op_start");

/** Until 16 December 2026 the questions' answer waited in this cookie for the
 *  sign-in (7 days). Nothing reads it now; signing out or /start signed in
 *  ends one still there (someone's idea, on a shared computer). From 24
 *  December 2026 none is left: then this can go, with its two callers
 *  (sign-in.ts, worker.ts). */
export const dropStartAnswer = (request: Request, url: URL): string[] => {
  const name = cookieName(url);
  const has = (request.headers.get("cookie") || "").split(";").some((part) => part.split("=")[0].trim() === name);
  return has ? [`${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${url.protocol === "https:" ? "; Secure" : ""}`] : [];
};

// ---------- Where someone is ----------

export interface StartFlow {
  user_id: string;
  started_at: string;
  /** "invite" (INVITED); before 16 December 2026 also the questions'
   *  answer: idea, existing or surprise */
  method: string | null;
  lang: Lang;
  brand: string | null;
  ai: string | null;
  ai_at: string | null;
  /** The company they joined by an invite (before 16 December 2026 also
   *  the one an answer made) */
  company_id: string | null;
}

/** Someone's row, or null (not in the flow, or the table isn't there). */
export async function startFlowOf(db: D1Database, userId: string): Promise<StartFlow | null> {
  const r = await db
    .prepare(`SELECT user_id, started_at, method, lang, brand, ai, ai_at, company_id FROM start_flow WHERE user_id = ?`)
    .bind(userId)
    .first<StartFlow>()
    .catch(() => null);
  return r ? { ...r, lang: isLang(r.lang) ? r.lang : DEFAULT_LANG, ai: guideOf(r.ai) ? r.ai : null } : null;
}

async function noteFlow(db: D1Database, userId: string, o: { method?: string; ai?: string; companyId?: string; lang: Lang; brand: Brand }): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO start_flow (user_id, started_at, method, lang, brand, ai, ai_at, company_id, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?2)
       ON CONFLICT(user_id) DO UPDATE SET method = COALESCE(excluded.method, method), lang = excluded.lang,
         ai = COALESCE(excluded.ai, ai), ai_at = COALESCE(excluded.ai_at, ai_at), company_id = COALESCE(excluded.company_id, company_id), updated_at = excluded.updated_at`
    )
    .bind(userId, now, o.method ?? null, o.lang, o.brand.id, o.ai ?? null, o.ai ? now : null, o.companyId ?? null)
    .run()
    .catch((e) => console.error("start flow not stored", String(e).slice(0, 120)));
}

/** start_flow.method of someone who came by an invite */
export const INVITED = "invite";

/** The visitor's choice, else the language they had here before (another
 *  device), else their browser's */
const visitorLang = (request: Request, before: string | null | undefined): Lang =>
  chosenLang(request) ?? (isLang(before) ? before : null) ?? browserLang(request.headers.get("accept-language")) ?? DEFAULT_LANG;

export const guideOf = (ref: string | null | undefined): ClientGuide | null => CLIENTS.find((c) => c.ref === ref) ?? null;

interface Grant {
  client_id: string;
  client_name: string | null;
  created_at: string;
}
/** Their connections, the one they used last first (its last call, else
 *  when it was made): with several, /start/done names the AI they use, not
 *  the newest one (mcp_call_grant is on grant_id, at) */
const liveGrants = async (db: D1Database, userId: string): Promise<Grant[]> =>
  (
    await db
      .prepare(
        `SELECT g.client_id, g.client_name, g.created_at FROM mcp_grant g WHERE g.user_id = ? AND g.revoked_at IS NULL
         ORDER BY COALESCE((SELECT MAX(c.at) FROM mcp_call c WHERE c.grant_id = g.id), g.created_at) DESC LIMIT 50`
      )
      .bind(userId)
      .all<Grant>()
  ).results ?? [];

const guideOfGrant = (g: Grant): ClientGuide | null => CLIENTS.find((c) => c.name.toLowerCase() === clientOf(g).toLowerCase()) ?? null;

/** The connection that finishes the step for `ai`: one by that AI, or any
 *  made since it was chosen (apps name themselves as they like). */
function connectionFor(grants: Grant[], ai: string | null, since: string | null): Grant | null {
  if (!ai) return grants[0] ?? null;
  return grants.find((g) => guideOfGrant(g)?.ref === ai || (!!since && g.created_at >= since)) ?? null;
}

// ---------- Counting ----------

/** A person opening a page: a known browser's own navigation. Bots by user
 *  agent, prefetches and anything that isn't a navigation are left out
 *  (every current browser sends Sec-Fetch-Mode; most scripts don't). */
export function humanPage(request: Request): boolean {
  const h = request.headers;
  return request.method === "GET" && h.get("sec-fetch-mode") === "navigate" && !/prefetch|preview/i.test(h.get("sec-purpose") || h.get("purpose") || "") && humanAgent(request);
}
const humanAgent = (request: Request) => classifyAgent(request.headers.get("user-agent") || "").agent === "human";

export const START_DEVICES = ["computer", "phone", "x", "instagram", "facebook", "linkedin", "tiktok", "threads", "snapchat", "app"] as const;
export type StartDevice = (typeof START_DEVICES)[number];
/** X's newer iPhone app says nothing of itself: its links come from t.co */
const FROM_X = /^(?:t\.co|(?:mobile\.)?(?:x|twitter)\.com)$/;
/** Which browser it is: a computer's, a phone's or one inside an app (in-app.ts) */
export const deviceOf = (request: Request): StartDevice => {
  const ua = agentOf(request);
  const app = IN_APPS.find(([, re]) => re.test(ua))?.[0];
  if (app === "app" && [referrerParts(request.headers.get("referer"), "").r, readFirstTouch(request.headers.get("cookie"))?.r].some((h) => h && FROM_X.test(h))) return "x";
  return app ?? (isPhone(request) ? "phone" : "computer");
};
export type InApp = Exclude<StartDevice, "phone" | "computer">;
/** The browser inside an app, or null in a real one (also Safari's and
 *  Chrome's own views that apps open: Google takes those) */
export const inAppOf = (request: Request): InApp | null => {
  const d = deviceOf(request);
  return d === "phone" || d === "computer" ? null : d;
};

/** The steps counted per kind of browser: up to the choice of the AI. in:
 *  the first page of the flow signed in */
export type DeviceStep = "seen" | "start" | "in" | "ai";
export const DEVICE_STEPS: DeviceStep[] = ["seen", "start", "in", "ai"];

/** What the device runs. An iPad's Safari says it is a Mac. */
export const SYSTEMS = ["iphone", "android", "windows", "mac", "other"] as const;
export type System = (typeof SYSTEMS)[number];
/** The system of a user agent (the user agent itself isn't kept); "other":
 *  Linux, ChromeOS, or none sent. (An iPhone's says "like Mac OS X") */
export function systemOf(ua: string | null | undefined): System {
  const s = ua ?? "";
  if (/iPhone|iPad|iPod/i.test(s)) return "iphone";
  if (/Android/i.test(s)) return "android";
  if (/Windows/i.test(s)) return "windows";
  return /Macintosh|Mac OS X/i.test(s) ? "mac" : "other";
}
/** The steps counted per system, in start_device too: step "os:person",
 *  device "iphone" (the kinds of browser keep their own rows) */
export type SystemStep = "person" | "start" | "signin";
export const SYSTEM_STEP = "os:";
async function countSystem(db: D1Database, step: SystemStep, request: Request, brand: Brand): Promise<void> {
  await db
    .prepare(`INSERT INTO start_device (day, step, device, brand, n) VALUES (?, ?, ?, ?, 1) ON CONFLICT(day, step, device, brand) DO UPDATE SET n = n + 1`)
    .bind(new Date().toISOString().slice(0, 10), SYSTEM_STEP + step, systemOf(agentOf(request)), brand.id)
    .run()
    .catch((e) => console.error("start system not counted", String(e).slice(0, 120)));
}

/** One more of a step today, for this kind of browser. Never throws. */
export async function countDevice(db: D1Database, step: DeviceStep, request: Request, brand: Brand): Promise<void> {
  await db
    .prepare(`INSERT INTO start_device (day, step, device, brand, n) VALUES (?, ?, ?, ?, 1) ON CONFLICT(day, step, device, brand) DO UPDATE SET n = n + 1`)
    .bind(new Date().toISOString().slice(0, 10), step, deviceOf(request), brand.id)
    .run()
    .catch((e) => console.error("start device not counted", String(e).slice(0, 120)));
}

/** The detail of a Start or a sign-in for the interview (/start/interview;
 *  a sign-in: "interview-google"). Not in /start's own report (startFunnel,
 *  its kinds of browser included): those people get no start_flow row, so
 *  there they would all seem to stop at the sign-in */
export const FOR_INTERVIEW = "interview";

/** One more of a step today (with request: also per kind of browser, for a
 *  page seen and /start, and per system).
 *  field: what was given in the home page's website field (waitlist.ts).
 *  ref: a first visit by a channel's link (firstVisit).
 *  Never throws. */
export async function countStart(db: D1Database, step: "seen" | "person" | "start" | "signin" | "stuck" | "field" | "ref", o: { detail?: string; brand: Brand; lang?: Lang; request?: Request }): Promise<void> {
  if (o.request && (step === "seen" || (step === "start" && o.detail !== FOR_INTERVIEW))) await countDevice(db, step, o.request, o.brand);
  if (o.request && (step === "person" || step === "start" || step === "signin")) await countSystem(db, step, o.request, o.brand);
  await db
    .prepare(`INSERT INTO start_count (day, step, detail, brand, lang, n) VALUES (?, ?, ?, ?, ?, 1) ON CONFLICT(day, step, detail, brand, lang) DO UPDATE SET n = n + 1`)
    .bind(new Date().toISOString().slice(0, 10), step, o.detail ?? "", o.brand.id, o.lang ?? DEFAULT_LANG)
    .run()
    .catch((e) => console.error("start step not counted", String(e).slice(0, 120)));
}

/** What was given in the home page's website field (waitlist.ts, sign-in.ts):
 *  people only, at most FIELD_PER_DAY times a day. Never throws. */
export async function countField(db: D1Database, request: Request, brand: Brand, lang: Lang, details: string[]): Promise<void> {
  if (!humanAgent(request) || !(await reserveDailyLimit(db, "website_field", FIELD_PER_DAY).catch(() => false))) return;
  for (const detail of details) await countStart(db, "field", { detail, brand, lang });
}
const FIELD_PER_DAY = 5000;

/** A page view: the first-visit cookie (withFirstTouch), and when it is new
 *  and the address has a ?ref= tag (refTag), one more for that tag
 *  today: once per browser per 30 days, at most REFS_PER_DAY a day. The tag
 *  and the site only, nothing of the visitor. */
export function firstVisit(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, res: Response): Response {
  const out = withFirstTouch(request, url, res);
  const ref = out === res ? null : refTag(url);
  if (ref && humanPage(request)) ctx.waitUntil(countRef(env.DB, ref, brandOfHost(url.hostname)));
  return out;
}
async function countRef(db: D1Database, ref: string, brand: Brand): Promise<void> {
  if (!(await reserveDailyLimit(db, "ref_visit", REFS_PER_DAY).catch(() => false))) return console.error("ref visit not counted: the day's limit, or no database");
  await countStart(db, "ref", { detail: ref, brand });
}
const REFS_PER_DAY = 5000;

/** The landing page's language: its address says it, except at the root
 *  (and /mcp), which follows the visitor. Crawlers get English there. */
export function landingLang(request: Request, url: URL): Lang {
  const own = landingLangOf(url.pathname);
  if (own && own !== DEFAULT_LANG) return own;
  return humanAgent(request) ? langOf(request) : DEFAULT_LANG;
}

/** The landing page was opened (not from one of our own pages). Kept: the
 *  kind of site that linked here (Google, GitHub, X …), no address. */
export function countLanding(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, lang: Lang): void {
  if (!humanPage(request)) return;
  const from = request.headers.get("referer");
  if (from && URL.canParse(from) && new URL(from).host === url.host) return;
  ctx.waitUntil(countStart(env.DB, "seen", { detail: sourceOfView(request, url), brand: brandOfHost(url.hostname), lang, request }));
}

/** The landing page seen by a person: its script (pages/join.ts
 *  PERSON_SCRIPT) says so once per page load, at the first mouse move, touch,
 *  scroll or key. "seen" above is every page load with a browser's headers,
 *  and most of those are scripts. Kept as there: the kind of site they came
 *  from, the language and the system; no address, nothing of what they did. */
export const PERSON_PATH = "/api/start/person";
/** The first whole day it counts */
export const PEOPLE_FROM = "2026-12-19";
const PEOPLE_PER_DAY = 20_000;
async function countPerson(request: Request, env: Env, url: URL): Promise<void> {
  if (!humanAgent(request)) return;
  const body = await cappedText(request, 2000).catch(() => null);
  if (body === null) return;
  if (!(await reserveDailyLimit(env.DB, "person_seen", PEOPLE_PER_DAY).catch(() => false))) return console.error("person not counted: the day's limit, or no database");
  const f = new URLSearchParams(body);
  const lang = (f.get("lang") ?? "").toLowerCase();
  await countStart(env.DB, "person", {
    detail: sourceName(referrerParts(f.get("from"), url.hostname).r, f.get("utm_source")),
    brand: brandOfHost(url.hostname),
    lang: isLang(lang) ? lang : DEFAULT_LANG,
    request
  });
}

/** Start pressed on the home page, signed out: its sign-in window opens in
 *  the page (pages/join.ts), so nothing else tells us. Where there is no
 *  window (no script, an app's browser) the link opens /start/interview,
 *  which counts it itself (first-run.ts). */
export const START_PRESSED_PATH = "/api/start/pressed";
const PRESSED_PER_DAY = 5000;
export async function countPressed(db: D1Database, request: Request, brand: Brand): Promise<void> {
  if (!humanAgent(request) || !(await reserveDailyLimit(db, "start_pressed", PRESSED_PER_DAY).catch(() => false))) return;
  await countStart(db, "start", { detail: FOR_INTERVIEW, brand, lang: visitorLang(request, null), request });
}
/** A click on one of our own pages (not a link in an email or on another site) */
export const fromOurPage = (request: Request): boolean => request.headers.get("sec-fetch-site") === "same-origin";

// ---------- The routes ----------

const see = (to: string, cookies: string[] = []) => {
  const res = new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store" } });
  for (const c of cookies) res.headers.append("Set-Cookie", c);
  return res;
};

/** A page of the flow (also an invite link's: invite-link.ts) */
export function startPage(html: string, o: { nonce: string; formTo?: string[]; status?: number; cookie?: string }): Response {
  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `script-src 'nonce-${o.nonce}'`,
    "connect-src 'self'",
    "img-src 'self' data:",
    `form-action ${["'self'", ...(o.formTo ?? [])].join(" ")}`,
    "base-uri 'none'",
    "frame-ancestors 'none'"
  ].join("; ");
  const headers = new Headers({ "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": csp, "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin", "X-Content-Type-Options": "nosniff" });
  if (o.cookie) headers.append("Set-Cookie", o.cookie);
  return new Response(html, { status: o.status ?? 200, headers });
}

const agentOf = (request: Request) => request.headers.get("user-agent") || "";
const isAndroid = (request: Request) => /Android/i.test(agentOf(request));
export const isPhone = (request: Request) => request.headers.get("sec-ch-ua-mobile") === "?1" || /iPhone|iPod|Android.+Mobile|Windows Phone/i.test(request.headers.get("user-agent") || "");

/** /start and its steps, and the two calls its pages make; null for any
 *  other path. POSTs are same-origin only (worker.ts isCrossSiteWrite). */
export async function handleStart(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, auth: Auth): Promise<Response | null> {
  const p = url.pathname;
  const open = p.match(OPEN);
  if (open) return openCarried(request, env, ctx, url, auth, open[1]);
  // The questions' old addresses: /start, which knows where someone is now
  if (OLD_STEP.test(p)) return see(START_PATH);
  if (p === START_PRESSED_PATH) {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    if (fromOurPage(request)) ctx.waitUntil(countPressed(env.DB, request, brandOfHost(url.hostname)));
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }
  if (p === PERSON_PATH) {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    // (the body is read before the answer: after it, the request may be gone)
    if (fromOurPage(request)) await countPerson(request, env, url).catch((e) => console.error("person not counted", String(e).slice(0, 120)));
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }
  const api = p === START_STATUS_PATH || p === START_INSTALL_PATH;
  const m = p.match(STEP);
  if (!m && !api) return null;
  const method = request.method;
  if (method !== "GET" && method !== "HEAD" && method !== "POST") return new Response("Method not allowed", { status: 405 });
  const switched = api ? null : langSwitch(request, url);
  if (switched) return switched;
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  if (api) return startApi(request, env, ctx, url, session?.user.id ?? null);
  const step = m![1] || (m![2] ? "connect" : "");
  const brand = brandOfHost(url.hostname);

  // --- Signed out: the sign-in page, back to this step ---
  if (!session) {
    // "Get started"
    if (!step && humanPage(request)) ctx.waitUntil(countStart(env.DB, "start", { brand, lang: visitorLang(request, null), request }));
    return firstVisit(request, env, ctx, url, signInRedirect(request, p));
  }

  // --- Signed in ---
  const userId = session.user.id;
  let flow = await startFlowOf(env.DB, userId);
  // The first page of the flow signed in (no row yet): by browser
  if (!flow && humanAgent(request)) ctx.waitUntil(countDevice(env.DB, "in", request, brand));
  const lang = visitorLang(request, flow?.lang);
  const drop = dropStartAnswer(request, url);
  // Without a company, a team or an AI (waitlist.ts standing): /start is the
  // interview with their own AI (first-run.ts); its steps stay, for the
  // connector after it. With an open invite: the dashboard shows it
  const stands = (await hasNoCompany(env.DB, userId)) ? await standing(env, userId) : "in";
  if (stands === "invited") return see("/dashboard", drop);
  if (stands === "waiting" && !step) return see(FIRST_RUN_PATH, drop);
  // New here, or another language from the menu (the reminders use it)
  if (!flow || flow.lang !== lang) {
    await noteFlow(env.DB, userId, { lang, brand });
    flow = await startFlowOf(env.DB, userId);
  }
  const form = method === "POST" ? new URLSearchParams((await request.text().catch(() => "")).slice(0, 8000)) : null;
  if (form && step === "ai") {
    const ai = guideOf(form.get("ai"));
    if (!ai || ai.unproven) return see("/start/ai");
    await noteFlow(env.DB, userId, { ai: ai.ref, lang, brand });
    await recordFunnel(env.DB, userId, "start_ai", { feature: ai.ref });
    if (humanAgent(request)) ctx.waitUntil(countDevice(env.DB, "ai", request, brand));
    return see(`/start/connect/${ai.ref}`);
  }
  if (form && step === "socials") {
    // Its one button: Skip, or Continue once something is connected
    const some = (await personalSocials(env, userId).catch(() => [])).some((n) => n.accounts.length);
    await recordFunnel(env.DB, userId, "start_socials", { feature: some ? "continued" : "skipped" });
    return see(await aiStep(env.DB, userId));
  }
  if (form) return see(START_PATH, drop);

  const grants = await liveGrants(env.DB, userId);
  const ai = flow?.ai ?? null;
  // Where they are: connected, else the AI they chose, else the choice of one
  if (!step) return see(connectionFor(grants, ai, flow?.ai_at ?? null) ? "/start/done" : ai ? `/start/connect/${ai}` : "/start/ai", drop);

  const nonce = newNonce();
  const view: StartView = { brand, lang, nonce, phone: isPhone(request), android: isAndroid(request), us: request.cf?.country === "US", inApp: !!inAppOf(request), path: p + (url.searchParams.has("more") ? "?more=1" : "") };
  if (step !== "done") view.joined = await joinedName(env.DB, userId, flow);
  if (step === "ai" || step === "done") view.joinedAs = await justJoined(env.DB, userId, flow, String(session.user.email || ""));
  if (step === "socials") {
    const socials = view.joined ? await socialsToAdd(env, userId, true) : null;
    if (!socials) return see(await aiStep(env.DB, userId));
    if (method === "GET") await recordFunnel(env.DB, userId, "start_socials", { feature: "shown", companyId: flow?.company_id });
    // (its buttons lead on to a network's own sign-in: NETWORK_FORM_ACTION)
    return startPage(socialsPageHTML(view, { company: view.joined!, socials }), { nonce, formTo: ["https:"] });
  }
  if (step === "ai") return startPage(aiPageHTML(view, { more: url.searchParams.has("more") }), { nonce });
  if (step === "connect") {
    const guide = guideOf(m![2]);
    if (!guide || guide.unproven) return see("/start/ai");
    if (connectionFor(grants, guide.ref, guide.ref === ai ? (flow?.ai_at ?? null) : null)) return see("/start/done");
    return startPage(connectPageHTML(view, { guide }), { nonce });
  }
  // done
  const live = connectionFor(grants, ai, flow?.ai_at ?? null) ?? grants[0];
  if (!live) return see(START_PATH);
  const guide = guideOfGrant(live) ?? guideOf(ai);
  const ideas = (await offerIdeasHere(env.DB, userId).catch(() => false)) ? turnOnUrl(brand, lang, guide?.ref ?? null) : null;
  return startPage(donePageHTML(view, { guide, name: clientOf(live), ideas, company: await companyOf(env.DB, userId, flow) }), { nonce });
}

// ---------- Out of an app's browser ----------
//
// Inside X, Instagram, Facebook, LinkedIn, TikTok, Threads or Snapchat
// (inAppOf) Google refuses to sign in. The sign-in page there (sign-in.ts)
// sends a signed-out visitor to /start/open/<code> instead: how to open it
// in the phone's own browser (••• and Open in Safari; Chrome by an intent
// link; Copy link), or a sign-in link by email. "Open in browser" opens the
// address the app shows, so the code is in it, and nothing else is: 32
// random letters (192 bits), kept as their SHA-256 in start_carry
// (migration 0140) with what this browser had: the first visit
// (signup-source.ts), the waiting list's address and where sign-in goes
// after. CARRY_MINUTES, once. (Until 16 December 2026 it carried the
// questions' answer too; a row with one is read without it.)
// In the app's browser the page only shows it. In a real one (a person, not
// a link preview) it is used up: the first visit as this browser's, unless
// it has one; signed in already (the emailed link) as a new account's source
// when it has none.

export const CARRY_MINUTES = 30;
/** Codes one IP (IPv6: its /64) gets an hour */
export const CARRY_PER_IP_HOUR = 300;
/** Each app by name; another app is "this app" */
const APP_NAMES: Record<InApp, string | null> = { x: "X", instagram: "Instagram", facebook: "Facebook", linkedin: "LinkedIn", tiktok: "TikTok", threads: "Threads", snapchat: "Snapchat", app: null };

interface Carried {
  s: FirstTouch | null;
  n: string;
  /** n, when it holds a link's key: sealed with the code (key-path.ts) */
  k?: string;
  /** The address given in the field (waitlist.ts), when next is a page that keeps it (takesLink) */
  w?: string | null;
}

/** The sign-in page for `next` in an app's browser, signed out: where to
 *  send them instead. null: a real browser, or nothing stored. */
export async function carryToBrowser(request: Request, env: Env, url: URL, next: string): Promise<string | null> {
  if (request.method !== "GET" || !inAppOf(request) || !humanAgent(request)) return null;
  if (isOpenPath(next)) return next;
  // An AI app's OAuth in its own WebView: the page for everyone, as before
  if (next.startsWith("/oauth/")) return null;
  // A few hundred an hour per IP (IPv6: its /64); more: the page for everyone
  const ip = await sha256Hex("carry-ip:" + ipPrefix(request.headers.get("cf-connecting-ip") || "unknown"));
  if (!(await reserveDailyLimit(env.DB, `start_carry_ip:${ip.slice(0, 32)}:${new Date().getUTCHours()}`, CARRY_PER_IP_HOUR))) return null;
  const code = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))).replace(/\+/g, "-").replace(/\//g, "_");
  // Where to go after: only where an emailed link may go (a short address; else the dashboard)
  const n = linkNext(next, url.origin);
  const data: Carried = { s: readFirstTouch(request.headers.get("cookie")) ?? firstTouchOf(request, url), ...(keyPath(n) ? { n: START_PATH, k: await sealPath(code, n) } : { n }), w: takesLink(n) ? waitlistGiven(request, url) : null };
  const now = Date.now();
  try {
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM start_carry WHERE expires_at < ?`).bind(now),
      env.DB.prepare(`INSERT INTO start_carry (code_hash, data, expires_at) VALUES (?, ?, ?)`).bind(await sha256Hex(code), JSON.stringify(data), now + CARRY_MINUTES * 60_000)
    ]);
    return OPEN_PREFIX + code;
  } catch (e) {
    console.error("start carry not stored", String(e).slice(0, 120));
    return null;
  }
}

/** A code's row while it lasts; take: used up (one statement, so two
 *  browsers never both get it) */
async function carriedBy(db: D1Database, code: string, take: boolean): Promise<Carried | null> {
  const row = await db
    .prepare(take ? `DELETE FROM start_carry WHERE code_hash = ? AND expires_at > ? RETURNING data` : `SELECT data FROM start_carry WHERE code_hash = ? AND expires_at > ?`)
    .bind(await sha256Hex(code), Date.now())
    .first<{ data: string }>()
    .catch(() => null);
  if (!row) return null;
  try {
    const o = JSON.parse(row.data) as { s?: FirstTouch | null; n?: unknown; k?: unknown; w?: unknown };
    return { s: o.s ? readFirstTouch(firstTouchHeader(o.s)) : null, n: (o.k ? await openPath(code, o.k) : null) ?? (typeof o.n === "string" ? o.n : START_PATH), w: waitlistUrl(o.w) };
  } catch {
    return null;
  }
}

/** /start/open/<code> */
async function openCarried(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, auth: Auth, code: string): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  const switched = langSwitch(request, url);
  if (switched) return switched;
  const app = inAppOf(request);
  if (app) {
    const carry = await carriedBy(env.DB, code, false);
    const nonce = newNonce();
    const view: StartView = { brand: brandOfHost(url.hostname), lang: visitorLang(request, null), nonce, phone: isPhone(request), android: isAndroid(request), inApp: true, path: url.pathname };
    // Gone (used, or too old): this page still, without what it carried
    const here = carry ? url.pathname : START_PATH;
    return startPage(inAppPageHTML(view, { app: APP_NAMES[app], link: url.origin + here, next: here, error: url.searchParams.has("e") }), { nonce });
  }
  // A link preview or a HEAD uses nothing up
  if (request.method !== "GET" || !humanAgent(request)) return see(START_PATH);
  const carry = await carriedBy(env.DB, code, true);
  // Used already (say, opened twice): on from /start
  if (!carry) return see(START_PATH);
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  const set: string[] = [];
  // The waiting list's address, checked again; saved after sign-in only
  // where it fills an empty list (waitlist.ts)
  if (carry.w) set.push(waitlistCookie(url, carry.w, true));
  const own = readFirstTouch(request.headers.get("cookie"));
  // (a code someone else made never replaces a first visit this browser had)
  if (carry.s && !own?.t) set.push(firstTouchCookie(carry.s, url));
  if (session && carry.s) ctx.waitUntil(sourceOfNewAccount(env.DB, session.user.id, carry.s));
  // Signed in: only where an emailed link may go (sign-in.ts linkNext)
  return see(session ? linkNext(carry.n, url.origin) : `/sign-in?next=${encodeURIComponent(carry.n)}`, set);
}

/** Signed in already when the code was used (an emailed link opened in this
 *  browser; also a waiting list's emailed link, waitlist.ts): the first visit
 *  it carried is the account's, if the account is new and has none
 *  (recordSignupSource keeps one that is there) */
export async function sourceOfNewAccount(db: D1Database, userId: string, t: FirstTouch): Promise<void> {
  const u = await db.prepare(`SELECT "createdAt" AS at FROM "user" WHERE id = ?`).bind(userId).first<{ at: string }>().catch(() => null);
  if (u && Date.now() - Date.parse(u.at) < 2 * CARRY_MINUTES * 60_000) await recordSignupSource(db, userId, firstTouchHeader(t));
}

/** Connecting an AI with something built already: the daily ideas have
 *  something to say, unless they are on or were stopped (ideas/state.ts) */
async function offerIdeasHere(db: D1Database, userId: string): Promise<boolean> {
  const { state } = await ideasStatus(db, userId);
  return state === "never" && (await somethingBuilt(db, userId));
}

/** The company they joined by an invite, while they are in it (also once
 *  it was handed over to them: then it is theirs to grow) */
async function companyOf(db: D1Database, userId: string, flow: StartFlow | null): Promise<StartCompany | null> {
  if (flow?.method !== INVITED || !flow.company_id) return null;
  const c = await db
    .prepare(`SELECT c.id, c.name, c.slug, c.user_id = ?2 AS own FROM "company" c WHERE c.id = ?1 AND (c.user_id = ?2 OR EXISTS (SELECT 1 FROM company_member m WHERE m.company_id = c.id AND m.user_id = ?2))`)
    .bind(flow.company_id, userId)
    .first<{ id: string; name: string; slug: string; own: number }>()
    .catch(() => null);
  if (!c) return null;
  if (c.own) return { id: c.id, name: c.name, slug: c.slug, how: "grow" };
  const why = await whyOfMember(db, c.id, userId);
  return { id: c.id, name: c.name, slug: c.slug, how: "join", task: why?.task ?? null, by: why?.by ?? null };
}

/** Someone joined a company by an invite (mcp-members.ts): the same steps
 *  from here, which AI, connect it, then the first message for that
 *  company. Where they go on: the last step when an AI is connected. byLink
 *  (invite-link.ts, a friend on a phone): straight to their AI, without the
 *  socials first (they stay on /account). */
export async function startForMember(env: Env, request: Request, userId: string, companyId: string, brand: Brand, o: { byLink?: boolean } = {}): Promise<string> {
  const lang = chosenLang(request) ?? browserLang(request.headers.get("accept-language")) ?? DEFAULT_LANG;
  await noteFlow(env.DB, userId, { method: INVITED, companyId, lang, brand });
  return o.byLink ? aiStep(env.DB, userId) : stepsFor(env, userId);
}

/** Their own social accounts first, once (socialsToAdd), then their AI */
const stepsFor = async (env: Env, userId: string) => ((await socialsToAdd(env, userId)) ? SOCIALS_START : aiStep(env.DB, userId));

/** The networks for the step after an invite, or null: not for them. Only
 *  once: not after it was shown or their AI offered it (socialsInChat), not
 *  with an account connected already, not with no network to connect. here:
 *  they are on it, so until they skip it or go on. */
async function socialsToAdd(env: Env, userId: string, here = false): Promise<PersonalSocials | null> {
  try {
    const had = ((await env.DB.prepare(`SELECT feature FROM funnel_event WHERE user_id = ? AND kind = 'start_socials'`).bind(userId).all<{ feature: string }>()).results ?? []).map((r) => r.feature);
    if (here ? had.some((f) => f !== "shown" && f !== "connected") : had.length) return null;
    const socials = await personalSocials(env, userId);
    return socials.some((n) => n.connectable) && (had.includes("shown") || !socials.some((n) => n.accounts.length)) ? socials : null;
  } catch (e) {
    console.error("socials step not read", String(e).slice(0, 120));
    return null;
  }
}

/** An invite accepted in their AI's chat (confirm-in-chat.ts): no page, so
 *  the AI offers it, once: the onboarding's step to connect a social, as
 *  nextStep. Null: not for them. */
export async function socialsInChat(env: Env, userId: string, origin: string): Promise<AiStep | null> {
  const socials = await socialsToAdd(env, userId);
  const step = socials && aiStepOf("social", { origin });
  if (!step) return null;
  await recordFunnel(env.DB, userId, "start_socials", { feature: "chat" });
  return { ...step, next: "Connect your own social accounts, so the company you joined can post from them too.", yes: `connect my own social accounts. First ask me which one (${socials.filter((n) => n.connectable).map((n) => n.label).join(", ")}), then connect that network with personal true; one at a time.` };
}

const aiStep = async (db: D1Database, userId: string) => ((await liveGrants(db, userId).catch(() => [])).length ? "/start/done" : "/start/ai");

/** The same steps later, from the pay page of the company they were invited to */
export async function memberSteps(env: Env, userId: string, companyId: string): Promise<string | null> {
  const flow = await startFlowOf(env.DB, userId);
  return flow?.method === INVITED && flow.company_id === companyId ? stepsFor(env, userId) : null;
}

/** The company someone just joined, for the line above the choice of the AI */
async function joinedName(db: D1Database, userId: string, flow: StartFlow | null): Promise<string | null> {
  if (flow?.method !== INVITED) return null;
  const c = await companyOf(db, userId, flow);
  return c?.how === "join" ? c.name : null;
}

/** Who came in by a link today, as which account, and the way out again (a
 *  wrong account picked at the sign-in; team-page.ts leave) */
const JUST_MS = 86400_000;
async function justJoined(db: D1Database, userId: string, flow: StartFlow | null, email: string): Promise<StartView["joinedAs"]> {
  const c = await companyOf(db, userId, flow);
  if (c?.how !== "join") return null;
  const by = await joinedByLink(db, c.id, userId);
  return by && Date.now() - by.at < JUST_MS ? { email, companyId: c.id, company: c.name, open: by.open } : null;
}

/** What the install page asks and says, for the signed-in user only. */
async function startApi(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, userId: string | null): Promise<Response> {
  const noStore = { "Cache-Control": "no-store" };
  if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401, headers: noStore });
  if (url.pathname === START_INSTALL_PATH) {
    if (request.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405, headers: noStore });
    const ai = guideOf((await request.text().catch(() => "")).slice(0, 40));
    if (ai) ctx.waitUntil(recordFunnel(env.DB, userId, "start_install", { feature: ai.ref }));
    return new Response(null, { status: 204, headers: noStore });
  }
  const ai = guideOf(url.searchParams.get("ai"))?.ref ?? null;
  const flow = await startFlowOf(env.DB, userId);
  const connected = !!connectionFor(await liveGrants(env.DB, userId), ai, ai === flow?.ai ? (flow?.ai_at ?? null) : null);
  return Response.json({ connected }, { headers: noStore });
}

// ---------- The numbers (GET /admin/api/start-funnel) ----------

export const START_STEPS = ["seen", "start", "signin", "signedUp", "ai", "install", "connected", "firstCall", "built"] as const;
export type StartStepName = (typeof START_STEPS)[number];
type Counts = Record<StartStepName, number>;
/** The funnel itself, in order (startFunnel().funnel) */
export const FUNNEL_STEPS = ["start", "signedIn", "ai", "install", "connected", "firstCall", "routine"] as const;
export type FunnelStepName = (typeof FUNNEL_STEPS)[number];
/** "Built something": a company made or changed, or a deploy */
export const BUILT_TOOLS = ["createCompany", "updateCompany", "deployApp", "promoteApp", "commitFolder", "writeFile", "editFile", "bashWrite", "uploadFiles"];

export interface StartFunnelReport {
  days: number;
  since: string;
  /** Get started to the daily routine. The first is browsers; from
   *  signedIn on, people who came in through /start in the period (not the
   *  invited), each at the furthest step they reached: a later step counts
   *  as the ones before it, also when its click wasn't seen */
  funnel: { step: FunnelStepName; n: number; byBrand: PerBrand }[];
  total: Counts;
  /** Newest day first */
  perDay: ({ day: string } & Counts)[];
  /** From the choice of the AI on, per AI */
  byAi: { ai: string; chosen: number; install: number; connected: number; firstCall: number; built: number }[];
  /** Landing page seen, and new accounts, per language */
  langs: { lang: string; seen: number; signedUp: number }[];
  /** How people signed in */
  details: { step: string; detail: string; n: number }[];
  /** The steps up to the choice of the AI per kind of browser (counted
   *  since migration 0138), most seen first */
  byDevice: ({ device: StartDevice } & Record<DeviceStep, number>)[];
  /** Who joined a company by an invite in the period, and who of them got to
   *  an AI (chose or connected one); the same for who saw /start/socials
   *  first (since 19 December 2026), and what they did there */
  invited: { joined: number; ai: number; socials: { shown: number; connected: number; skipped: number; continued: number; ai: number } };
}

/** The last `days` whole UTC days, the one of `now` included: two periods in
 *  a row share none. */
export function periodOf(days: number, now: number): { since: string; until: string } {
  const end = (Math.floor(now / 86400_000) + 1) * 86400_000;
  return { since: new Date(end - days * 86400_000).toISOString(), until: new Date(end).toISOString() };
}

/** The steps of the last `days` days (UTC days, the one of `now` included, so
 *  two periods in a row share none). Before sign-in: totals. From sign-up
 *  on: people (no eval users) who came through /start, each once per step,
 *  on the day they first reached it. The tool calls go back 30 days.
 *  leaveOut: our own addresses (our-emails.ts), lowercase. */
export async function startFunnel(db: D1Database, days = 30, now = Date.now(), leaveOut: string[] = []): Promise<StartFunnelReport> {
  const { since, until } = periodOf(days, now);
  const all = async <T>(sql: string, ...b: unknown[]) => (await db.prepare(sql).bind(...b).all<T>()).results ?? [];
  const out = new Set(leaveOut.length ? (await all<{ id: string }>(`SELECT id FROM "user" WHERE LOWER(email) IN (${leaveOut.map(() => "?").join(", ")})`, ...leaveOut)).map((u) => u.id) : []);
  const reached = new Map<string, { at: number; brand: BrandId }>();
  const reach = (user: string, step: FunnelStepName) => {
    const r = reached.get(user);
    if (r) r.at = Math.max(r.at, FUNNEL_STEPS.indexOf(step));
  };
  for (const f of await all<{ user_id: string; brand: string | null }>(`SELECT user_id, brand FROM start_flow WHERE started_at >= ?1 AND started_at < ?2 AND COALESCE(method, '') <> '${INVITED}' AND ${notEvalUser("user_id")}`, since, until))
    if (!out.has(f.user_id)) reached.set(f.user_id, { at: FUNNEL_STEPS.indexOf("signedIn"), brand: brandOf(f.brand).id });
  const perDay = new Map<string, Counts>();
  const zero = () => Object.fromEntries(START_STEPS.map((s) => [s, 0])) as Counts;
  const total = zero();
  const add = (day: string, step: StartStepName, n = 1) => {
    if (!perDay.has(day)) perDay.set(day, zero());
    perDay.get(day)![step] += n;
    total[step] += n;
  };
  const counts = await all<{ day: string; step: StartStepName; detail: string; brand: string; n: number }>(`SELECT day, step, detail, brand, SUM(n) AS n FROM start_count WHERE day >= ? AND day < ? GROUP BY day, step, detail, brand`, since.slice(0, 10), until.slice(0, 10));
  const details = new Map<string, number>();
  const browsers = { start: perBrand() };
  for (const c of counts) {
    if (!START_STEPS.includes(c.step) || (c.step !== "seen" && c.detail.startsWith(FOR_INTERVIEW))) continue;
    add(c.day, c.step, Number(c.n));
    if (c.step === "start") browsers.start[brandOf(c.brand).id] += Number(c.n);
    // (where views come from: ways-in.ts, brandReport)
    if (c.detail && c.step !== "seen") details.set(`${c.step}\n${c.detail}`, (details.get(`${c.step}\n${c.detail}`) ?? 0) + Number(c.n));
  }
  const langs = new Map<string, { seen: number; signedUp: number }>();
  const langRow = (l: string) => langs.get(l) ?? langs.set(l, { seen: 0, signedUp: 0 }).get(l)!;
  for (const r of await all<{ lang: string; n: number }>(`SELECT lang, SUM(n) AS n FROM start_count WHERE day >= ? AND day < ? AND step = 'seen' GROUP BY lang`, since.slice(0, 10), until.slice(0, 10))) langRow(r.lang).seen = Number(r.n);
  // New accounts: made within the hour before they reached /start
  for (const r of await all<{ user_id: string; day: string; lang: string }>(
    `SELECT f.user_id, substr(f.started_at, 1, 10) AS day, f.lang FROM start_flow f JOIN "user" u ON u.id = f.user_id
      WHERE f.started_at >= ?1 AND f.started_at < ?2 AND COALESCE(f.method, '') <> '${INVITED}' AND julianday(f.started_at) - julianday(u.createdAt) < 1.0 / 24 AND ${notEvalUser("f.user_id")}`,
    since,
    until
  )) {
    if (out.has(r.user_id)) continue;
    add(r.day, "signedUp");
    langRow(r.lang).signedUp++;
  }
  const byAi = new Map<string, Record<"chosen" | "install" | "connected" | "firstCall" | "built", Set<string>>>();
  const aiRow = (ai: string) => byAi.get(ai) ?? byAi.set(ai, { chosen: new Set(), install: new Set(), connected: new Set(), firstCall: new Set(), built: new Set() }).get(ai)!;
  const once = new Set<string>();
  const first = (day: string, step: StartStepName, user: string) => {
    if (once.has(step + user)) return;
    once.add(step + user);
    add(day, step);
  };
  for (const e of await all<{ user_id: string; kind: string; feature: string; first_at: string }>(
    `SELECT user_id, kind, feature, first_at FROM funnel_event WHERE kind IN ('start_ai', 'start_install') AND first_at >= ?1 AND first_at < ?2 AND ${notEvalUser("user_id")} ORDER BY first_at`,
    since,
    until
  )) {
    if (out.has(e.user_id)) continue;
    reach(e.user_id, e.kind === "start_ai" ? "ai" : "install");
    const name = guideOf(e.feature)?.name ?? e.feature;
    aiRow(name)[e.kind === "start_ai" ? "chosen" : "install"].add(e.user_id);
    first(e.first_at.slice(0, 10), e.kind === "start_ai" ? "ai" : "install", e.user_id);
  }
  for (const g of await all<Grant & { user_id: string; call_at: string | null; built_at: string | null }>(
    `SELECT g.user_id, g.client_id, g.client_name, g.created_at, (SELECT MIN(c.at) FROM mcp_call c WHERE c.grant_id = g.id AND c.at < ?2) AS call_at,
            (SELECT MIN(c.at) FROM mcp_call c WHERE c.grant_id = g.id AND c.at < ?2 AND c.ok = 1 AND c.tool IN (${BUILT_TOOLS.map((t) => `'${t}'`).join(", ")})) AS built_at
       FROM mcp_grant g JOIN start_flow f ON f.user_id = g.user_id AND g.created_at >= f.started_at
      WHERE g.created_at >= ?1 AND g.created_at < ?2 AND ${notEvalUser("g.user_id")} ORDER BY g.created_at`,
    since,
    until
  )) {
    if (out.has(g.user_id)) continue;
    reach(g.user_id, g.call_at ? "firstCall" : "connected");
    const row = aiRow(guideOfGrant(g)?.name ?? clientOf(g));
    row.connected.add(g.user_id);
    first(g.created_at.slice(0, 10), "connected", g.user_id);
    if (!g.call_at) continue;
    row.firstCall.add(g.user_id);
    first(g.call_at.slice(0, 10), "firstCall", g.user_id);
    if (!g.built_at) continue;
    row.built.add(g.user_id);
    first(g.built_at.slice(0, 10), "built", g.user_id);
  }
  // The routine's first run by itself: nothing tells us before that that it was made
  for (const r of await all<{ user_id: string }>(`SELECT DISTINCT r.user_id FROM ideas_run r JOIN start_flow f ON f.user_id = r.user_id WHERE f.started_at >= ?1 AND r.at < ?2 AND r.asked = 0`, since, until).catch(() => [])) reach(r.user_id, "routine");
  const devices = new Map<StartDevice, Record<DeviceStep, number>>();
  for (const d of await all<{ step: DeviceStep; device: StartDevice; n: number }>(`SELECT step, device, SUM(n) AS n FROM start_device WHERE day >= ? AND day < ? GROUP BY step, device`, since.slice(0, 10), until.slice(0, 10)).catch(() => [])) {
    if (!DEVICE_STEPS.includes(d.step) || !START_DEVICES.includes(d.device)) continue;
    const row = devices.get(d.device) ?? devices.set(d.device, { seen: 0, start: 0, in: 0, ai: 0 }).get(d.device)!;
    row[d.step] += Number(d.n);
  }
  const people = [...reached.values()];
  const came = (
    await all<{ user_id: string; ai: number; did: string | null }>(
      `SELECT f.user_id, (EXISTS (SELECT 1 FROM funnel_event e WHERE e.user_id = f.user_id AND e.kind = 'start_ai') OR EXISTS (SELECT 1 FROM mcp_grant g WHERE g.user_id = f.user_id)) AS ai,
              (SELECT group_concat(e.feature, ',') FROM funnel_event e WHERE e.user_id = f.user_id AND e.kind = 'start_socials') AS did
         FROM start_flow f WHERE f.started_at >= ?1 AND f.started_at < ?2 AND f.method = '${INVITED}' AND ${notEvalUser("f.user_id")}`,
      since,
      until
    )
  )
    .filter((r) => !out.has(r.user_id))
    .map((r) => ({ ai: !!r.ai, did: (r.did ?? "").split(",") }));
  const saw = came.filter((r) => r.did.includes("shown"));
  const did = (what: string) => saw.filter((r) => r.did.includes(what)).length;
  return {
    invited: { joined: came.length, ai: came.filter((r) => r.ai).length, socials: { shown: saw.length, connected: did("connected"), skipped: did("skipped"), continued: did("continued"), ai: saw.filter((r) => r.ai).length } },
    days,
    since,
    funnel: FUNNEL_STEPS.map((step, i) => {
      if (step === "start") return { step, n: total.start, byBrand: browsers.start };
      const byBrand = perBrand();
      for (const p of people) if (p.at >= i) byBrand[p.brand]++;
      return { step, n: people.filter((p) => p.at >= i).length, byBrand };
    }),
    total,
    perDay: [...perDay].map(([day, c]) => ({ day, ...c })).sort((a, b) => b.day.localeCompare(a.day)),
    byAi: [...byAi].map(([ai, s]) => ({ ai, chosen: s.chosen.size, install: s.install.size, connected: s.connected.size, firstCall: s.firstCall.size, built: s.built.size })).sort((a, b) => b.chosen - a.chosen || b.connected - a.connected || a.ai.localeCompare(b.ai)),
    langs: [...langs].map(([lang, c]) => ({ lang, ...c })).sort((a, b) => b.seen - a.seen || a.lang.localeCompare(b.lang)),
    details: [...details].map(([k, n]) => ({ step: k.split("\n")[0], detail: k.split("\n")[1], n })).sort((a, b) => a.step.localeCompare(b.step) || b.n - a.n),
    byDevice: [...devices].map(([device, c]) => ({ device, ...c })).sort((a, b) => b.seen - a.seen || b.start - a.start || START_DEVICES.indexOf(a.device) - START_DEVICES.indexOf(b.device))
  };
}
