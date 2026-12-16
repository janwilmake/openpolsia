// The start flow: from "Get started" on the landing page to a connected AI.
//
//   /start                what to do: a new company, or grow mine
//   /start/new, /grow     one line (or "Surprise me")
//   /sign-in              the sign-in page (sign-in.ts), back to /start
//   /start/ai             which AI
//   /start/connect/<ai>   its install steps; waits for the connection
//   /start/done           the first message to send
//
// /start goes to the step where someone is, once signed in (signed out it is
// always the first question, what they typed kept on the next page); every step has its own address
// that works after signing in, also on another device. A step that is too
// early (no answer yet) or done goes to the right one.
//
// The visitor's line is theirs: cleaned and cut by onboardingFromForm,
// escaped on the page, never in an address or a log. Before sign-in it is
// only in their own browser, in START_COOKIE (HttpOnly, SameSite=Lax,
// __Host- on https, 7 days). After sign-in it goes to user.onboarding
// (saveOnboarding: only while they have no company) and the cookie ends. So
// it survives Google, Microsoft and an emailed link opened in the same
// browser; signing out ends it too (dropStartAnswer). Opened in another browser the two questions are asked again: the
// link would have to carry the answer, and then anyone could ask for a link
// to your address with their text as your company's idea. The one way across:
// out of an app's browser, where Google refuses to sign in (carryToBrowser:
// kept 30 minutes on the server, by a code, and asked again with the line
// filled in).
//
// Who is in the flow: start_flow (migration 0118), a row for everyone who
// reached /start signed in. They are done when an AI is connected (a live
// mcp_grant).
//
// While there is a waiting list (waitlist.ts standing) someone without a
// company, a team or an AI has no steps here: signed in, /start is the
// dashboard with the waiting list's block, or with their open invite. What they typed is kept for
// their first company (user.onboarding).
//
// Someone who has a company already: their answer makes the next one at once
// (startCompany, kept in start_flow.company_id), since user.onboarding is for
// a first company only; "Grow my company" with the name, slug or domain of
// one of theirs takes that one. Then: connect an AI if none is, and the last
// page names the company and the message to send.
//
// Counted (startFunnel, /admin/metrics): before sign-in, totals per day
// only (start_count); after it, once per person (start_flow, funnel_event,
// mcp_grant, mcp_call: the AI's first call is "asked", the first one that
// makes or changes something, "built"). Bots are left out (humanPage). The
// steps up to the choice of the AI also per kind of browser (start_device,
// migration 0138: a computer, a phone, or the browser inside an app).
import { late } from "../late";
import type { Auth } from "./auth";
import type { Env } from "./types";
import { DEFAULT_BRAND, brandOf, brandOfHost, perBrand, type Brand, type BrandId, type PerBrand } from "./brand";
import { sha256Hex } from "./encode";
import { classifyAgent } from "../capabilities/analytics/analytics";
import { ONBOARDING_TTL_MS, hasNoCompany, noOpenInvite, onboardingFromForm, parseOnboarding, pendingOnboarding, saveOnboarding, waitingChoice, type Onboarding } from "./onboarding";
import { recordFunnel } from "./paywall";
import { ipPrefix, linkNext, signInRedirect } from "./sign-in";
import { reserveDailyLimit } from "./caps";
import { firstTouchCookie, firstTouchHeader, firstTouchOf, readFirstTouch, recordSignupSource, referrerParts, sourceOfView, withFirstTouch, type FirstTouch } from "./signup-source";
import { clientOf } from "./trial-funnel";
import { WAITLIST_THANKS_PATH, standing, waitlistCookie, waitlistGiven, waitlistUrl } from "./waitlist";
import { notEvalUser } from "./evals";
import { whyOfMember } from "./invite-why";
import { ideasStatus, somethingBuilt } from "./ideas/state";
import { turnOnUrl } from "./pages/routines-button";
import { CLIENTS, type ClientGuide } from "./pages/clients";
import { START_DRAFT, type StartStep, type StartUser } from "./start-hooks";
import { DEFAULT_LANG, browserLang, chosenLang, isLang, landingLangOf, langOf, langSwitch, type Lang } from "./strings";
import { type AnswerError, type StartCompany, aiPageHTML, choosePageHTML, connectPageHTML, donePageHTML, growPageHTML, inAppPageHTML, newPageHTML, type StartView } from "./pages/start-pages";

export const START_PATH = "/start";
export const START_STATUS_PATH = "/api/start/status";
export const START_INSTALL_PATH = "/api/start/install";
const STEP = /^\/start(?:\/(new|grow|ai|done)|\/connect\/([a-z0-9-]{1,32}))?$/;

/** Out of an app's browser: carryToBrowser */
export const OPEN_PREFIX = "/start/open/";
const OPEN = /^\/start\/open\/([A-Za-z0-9_-]{32})$/;
export const isOpenPath = (p: string): boolean => OPEN.test(p);

/** A /start address an emailed sign-in link may go back to (sign-in.ts) */
export const isStartPath = (p: string): boolean => STEP.test(p) || OPEN.test(p);

// ---------- The answer before sign-in: a cookie ----------

const cookieName = (url: URL) => (url.protocol === "https:" ? "__Host-op_start" : "op_start");
const COOKIE_MAX = 3800;
/** How long "Jan builds it for me" waits for the sign-in. Later it is asked
 *  again: on a shared computer the next person never chose it. (An emailed
 *  link works 15 minutes: sign-in.ts) */
const BUILD_CHOICE_MS = 30 * 60_000;

const enc = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const dec = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));

/** The visitor's cookie: null without one, else their answer (null: none
 *  yet, or too old). It comes from the browser: read back as one of ours.
 *  carried: brought from an app's browser (carryToBrowser), shown on its
 *  page but acted on only once they send it again. */
export function readStartCookie(request: Request, url: URL): { answer: Onboarding | null; build?: boolean; carried?: true } | null {
  const name = cookieName(url);
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0 || part.slice(0, i).trim() !== name) continue;
    const raw = part.slice(i + 1).trim();
    if (!raw || raw.length > COOKIE_MAX) return { answer: null };
    try {
      const text = dec(raw);
      const o = parseOnboarding(text);
      const { build, carried } = JSON.parse(text) as { build?: unknown; carried?: unknown };
      return { ...(typeof build === "boolean" ? { build } : {}), ...(carried === true ? { carried } : {}), answer: o && Date.now() - Date.parse(o.at) < ONBOARDING_TTL_MS ? o : null };
    } catch {
      return { answer: null };
    }
  }
  return null;
}

function startCookie(url: URL, answer: Onboarding | null, maxAge = ONBOARDING_TTL_MS / 1000, build?: boolean, carried?: true): string {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${cookieName(url)}=${maxAge ? enc(JSON.stringify({ ...answer, build, carried })) : ""}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`;
}

/** Someone signs out, or another account takes over: an answer still in this
 *  browser was typed before that, so it isn't the next person's. */
export const dropStartAnswer = (request: Request, url: URL): string[] => (readStartCookie(request, url) ? [startCookie(url, null, 0)] : []);

// ---------- Where someone is ----------

export interface StartFlow {
  user_id: string;
  started_at: string;
  method: string | null;
  lang: Lang;
  brand: string | null;
  ai: string | null;
  ai_at: string | null;
  /** The company of their last answer, when they already had one */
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

/** Someone connects an AI (mcp-oauth.ts): are they asked first what they
 *  want to do? Only who owns no company, is in none, has no open invite to
 *  their own verified address, and didn't say it yet, here or when they
 *  connected before. Null: not asked, also when the database fails (it is
 *  never in the way of connecting). Else the language to ask it in. */
export async function asksFirstCompany(db: D1Database, userId: string, request: Request): Promise<{ lang: Lang } | null> {
  try {
    const r = await db
      .prepare(
        `SELECT u.onboarding, f.lang FROM "user" u LEFT JOIN start_flow f ON f.user_id = u.id
          WHERE u.id = ?1 AND COALESCE(f.method, ?3) = ?3
            AND NOT EXISTS (SELECT 1 FROM "company" WHERE user_id = ?1)
            AND NOT EXISTS (SELECT 1 FROM company_member WHERE user_id = ?1)
            AND ${noOpenInvite("?2")}`
      )
      .bind(userId, Date.now(), INVITED)
      .first<{ onboarding: string | null; lang: string | null }>();
    return r && !waitingChoice(r.onboarding) ? { lang: visitorLang(request, r.lang) } : null;
  } catch (e) {
    console.error("first company not asked", String(e).slice(0, 120));
    return null;
  }
}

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

/** The browser inside an app, by what it says of itself (current user
 *  agents; Threads is Instagram's code, so it goes first). The counts
 *  (countDevice) and the way out of them (carryToBrowser): Google refuses
 *  its sign-in in these (disallowed_useragent), by the same signs, Android's
 *  "; wv)" and an iPhone's browser without "Safari/". */
const APPS: [device: StartDevice, ua: RegExp][] = [
  ["threads", /\bBarcelona\b/],
  ["instagram", /\bInstagram\b/],
  ["facebook", /\bFBA[NV]\/|\bFB_IAB\b|\bFBIOS\b|\[FB/],
  ["x", /Twitter for i(?:Phone|Pad)|TwitterAndroid|\bTwitter\/\d/],
  ["linkedin", /\bLinkedInApp\b/],
  ["tiktok", /musical_ly|BytedanceWebview|\bTikTok\b|\btrill_/],
  ["snapchat", /\bSnapchat\b/],
  // Any other app: Android's WebView says "; wv)", an iPhone's says no Safari
  ["app", /; wv\)|\bMicroMessenger\b|\bLine\/|\bPinterest\b|^(?=.*\b(?:iPhone|iPad|iPod)\b)(?!.*\bSafari\/).*\bMobile\//]
];
export const START_DEVICES = ["computer", "phone", "x", "instagram", "facebook", "linkedin", "tiktok", "threads", "snapchat", "app"] as const;
export type StartDevice = (typeof START_DEVICES)[number];
/** X's newer iPhone app says nothing of itself: its links come from t.co */
const FROM_X = /^(?:t\.co|(?:mobile\.)?(?:x|twitter)\.com)$/;
export const deviceOf = (request: Request): StartDevice => {
  const ua = agentOf(request);
  const app = APPS.find(([, re]) => re.test(ua))?.[0];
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
export type DeviceStep = "seen" | "start" | "choice" | "in" | "ai";
export const DEVICE_STEPS: DeviceStep[] = ["seen", "start", "choice", "in", "ai"];

/** One more of a step today, for this kind of browser. Never throws. */
export async function countDevice(db: D1Database, step: DeviceStep, request: Request, brand: Brand): Promise<void> {
  await db
    .prepare(`INSERT INTO start_device (day, step, device, brand, n) VALUES (?, ?, ?, ?, 1) ON CONFLICT(day, step, device, brand) DO UPDATE SET n = n + 1`)
    .bind(new Date().toISOString().slice(0, 10), step, deviceOf(request), brand.id)
    .run()
    .catch((e) => console.error("start device not counted", String(e).slice(0, 120)));
}

/** One more of a step today (with request: also per kind of browser).
 *  Never throws. */
export async function countStart(db: D1Database, step: "seen" | "start" | "choice" | "signin" | "stuck", o: { detail?: string; brand: Brand; lang?: Lang; request?: Request }): Promise<void> {
  if (o.request && step !== "signin" && step !== "stuck") await countDevice(db, step, o.request, o.brand);
  await db
    .prepare(`INSERT INTO start_count (day, step, detail, brand, lang, n) VALUES (?, ?, ?, ?, ?, 1) ON CONFLICT(day, step, detail, brand, lang) DO UPDATE SET n = n + 1`)
    .bind(new Date().toISOString().slice(0, 10), step, o.detail ?? "", o.brand.id, o.lang ?? DEFAULT_LANG)
    .run()
    .catch((e) => console.error("start step not counted", String(e).slice(0, 120)));
}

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

// ---------- The routes ----------

const see = (to: string, cookies: string[] = []) => {
  const res = new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store" } });
  for (const c of cookies) res.headers.append("Set-Cookie", c);
  return res;
};

function page(html: string, o: { nonce: string; frameSrc?: string[]; status?: number; cookie?: string }): Response {
  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `script-src 'nonce-${o.nonce}'`,
    "connect-src 'self'",
    "img-src 'self' data:",
    ...(o.frameSrc?.length ? [`frame-src ${o.frameSrc.join(" ")}`] : []),
    "form-action 'self'",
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
  let flow = session ? await startFlowOf(env.DB, session.user.id) : null;
  // The first page of the flow signed in (no row yet): by browser
  if (session && !flow && humanAgent(request)) ctx.waitUntil(countDevice(env.DB, "in", request, brand));
  const lang = visitorLang(request, flow?.lang);
  const nonce = enc(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(12))));
  const cookie = readStartCookie(request, url);
  // Who builds it (start-hooks.ts): on the two pages with a line
  const offer = step === "new" || step === "grow" ? ((await START_DRAFT?.offer?.(env, { lang, brand, userId: session?.user.id }).catch(() => null)) ?? null) : null;
  const view: StartView = { brand, lang, nonce, phone: isPhone(request), android: isAndroid(request), us: request.cf?.country === "US", inApp: !!inAppOf(request), path: p + (url.searchParams.has("more") ? "?more=1" : ""), agree: (offer && START_DRAFT?.agree({ lang, brand })) || "", offer };
  const form = method === "POST" ? new URLSearchParams((await request.text().catch(() => "")).slice(0, 8000)) : null;

  // The answer, from either of the two pages with a line
  const given = form && (step === "new" || step === "grow") ? answerOf(form, step) : null;
  const build = form?.get("build") === "1";
  const askAgain = (error: AnswerError, text: string, grow = step === "grow") => page(grow ? growPageHTML(view, text, error) : newPageHTML(view, text, error), { nonce, status: error === "many" ? 429 : 400, cookie: error === "many" && cookie ? startCookie(url, null, 0) : undefined });
  const ask = (answer: Onboarding | null, setCookie?: string) => {
    const text = answer?.text ?? "";
    const html = step === "new" ? newPageHTML(view, answer?.method === "idea" ? text : "") : step === "grow" ? growPageHTML(view, answer?.method === "existing" ? text : "") : choosePageHTML(view);
    return page(html, { nonce, cookie: setCookie });
  };

  // Nobody chose (no button sent), or the offer went while they were choosing
  if (given && "answer" in given && ((build && !offer) || (offer && !form!.has("build") && !form!.has("onboarding")))) {
    if (build) {
      const gone = await START_DRAFT?.gone(env, { lang, brand, userId: session?.user.id });
      // A second click: Jan has it already
      if (!gone) return see("/start/ai", [startCookie(url, null, 0)]);
      view.gone = gone;
    }
    return ask(given.answer);
  }

  // Chosen too long ago to bring someone into a company on it: their line
  // and the two buttons again
  const old = !given && cookie?.build && cookie.answer && !(Date.now() - Date.parse(cookie.answer.at) < BUILD_CHOICE_MS) ? cookie.answer : null;
  const askWho = old && `${START_PATH}/${old.method === "existing" ? "grow" : "new"}`;

  // --- Signed out ---
  if (!session) {
    if (step === "ai" || step === "connect" || step === "done") return signInRedirect(request, p);
    if (form) {
      if (!given) return see(START_PATH);
      if ("error" in given) return askAgain(given.error, given.text);
      if (!cookie?.answer && humanAgent(request)) ctx.waitUntil(countStart(env.DB, "choice", { detail: given.answer.method, brand, lang, request }));
      return see(`/sign-in?next=${START_PATH}`, [startCookie(url, given.answer, undefined, build)]);
    }
    // A browser's first time here: "Get started"
    if (!cookie && humanPage(request)) ctx.waitUntil(countStart(env.DB, "start", { brand, lang, request }));
    return withFirstTouch(request, url, ask(cookie?.answer ?? null, cookie ? undefined : startCookie(url, null)));
  }

  // --- Signed in ---
  const user: StartUser = { id: session.user.id, email: String(session.user.email || ""), name: String(session.user.name || "") };
  const drop = cookie ? [startCookie(url, null, 0)] : [];
  const noCompany = await hasNoCompany(env.DB, user.id);
  const waits = noCompany && (await standing(env, user.id)) !== "in";
  // (one carried from an app's browser waits for its button: carryToBrowser)
  const carried = given && "answer" in given ? given.answer : cookie?.carried ? null : (cookie?.answer ?? null);
  if (given && "error" in given && !waits) return askAgain(given.error, given.text);
  if (askWho && noCompany && !waits) return step === "new" || step === "grow" ? ask(old) : see(askWho);
  if (carried && noCompany) {
    if (given && !(await pendingOnboarding(env.DB, user.id))) ctx.waitUntil(countStart(env.DB, "choice", { detail: carried.method, brand, lang, request }));
    await saveOnboarding(env.DB, user.id, carried);
    // A line left in this browser from before they accepted an invite doesn't undo it
    const joined = flow?.method === INVITED && flow.company_id ? ((await whyOfMember(env.DB, flow.company_id, user.id))?.joinedAt ?? 0) : 0;
    await noteFlow(env.DB, user.id, { method: Date.parse(carried.at) < joined ? undefined : carried.method, lang, brand });
    const made = await START_DRAFT?.start(env, ctx, user, carried, { lang, brand, build: (given ? build : cookie?.build) ?? false }).catch((e) => void console.error("start draft failed", String(e).slice(0, 120)));
    // Theirs now: /start goes on with it
    if (made) await noteFlow(env.DB, user.id, { method: carried.method, companyId: made, lang, brand });
    else if (waits) return see("/dashboard", drop);
    return see(step === "new" || step === "grow" ? START_PATH : p, drop);
  }
  if (waits) return see("/dashboard", drop);
  // They have one already: this answer's is made now. A line left in this
  // browser a while ago isn't (they came to start again): it is asked, filled in
  if (carried && !noCompany && (given || (!step && Date.now() - Date.parse(carried.at) < CARRIED_MS))) {
    // Never one that was meant for Jan (only a first company, start-build.ts)
    if (given ? build : cookie?.build) {
      const gone = await START_DRAFT?.gone(env, { lang, brand, userId: user.id });
      if (!gone) return see("/start/ai", drop);
      const own = { ...view, offer: null, agree: "", gone };
      return page(carried.method === "existing" ? growPageHTML(own, carried.text ?? "") : newPageHTML(own, carried.text ?? ""), { nonce, cookie: drop[0] });
    }
    const c = await startCompany(env, user, carried, brand);
    if (!c) return askAgain("many", carried.text ?? "", carried.method === "existing");
    if (given) ctx.waitUntil(countStart(env.DB, "choice", { detail: carried.method, brand, lang, request }));
    await noteFlow(env.DB, user.id, { method: carried.method, companyId: c, lang, brand });
    return see((await liveGrants(env.DB, user.id)).length ? "/start/done" : "/start/ai", drop);
  }
  // New here, or another language from the menu (the reminders use it)
  if (!flow || flow.lang !== lang) {
    await noteFlow(env.DB, user.id, { lang, brand });
    flow = await startFlowOf(env.DB, user.id);
  }
  if (form && step === "ai") {
    const ai = guideOf(form.get("ai"));
    if (!ai || ai.unproven) return see("/start/ai");
    await noteFlow(env.DB, user.id, { ai: ai.ref, lang, brand });
    await recordFunnel(env.DB, user.id, "start_ai", { feature: ai.ref });
    if (humanAgent(request)) ctx.waitUntil(countDevice(env.DB, "ai", request, brand));
    return see(`/start/connect/${ai.ref}`);
  }
  if (form) return see(START_PATH, drop);

  const answer = await pendingOnboarding(env.DB, user.id);
  // Connecting an AI asks no question of someone who only works in others' companies
  const answered = !noCompany || !!answer || ((step === "ai" || step === "connect" || step === "done") && (await inATeam(env.DB, user.id)));
  const grants = await liveGrants(env.DB, user.id);
  const ai = flow?.ai ?? null;
  if (!step) {
    // Nothing to go on with: the first question. With a company, that is
    // also so once an AI is connected ("Get started" again: another one)
    if (!answered || (!noCompany && (grants.length || !(ai || flow?.company_id)))) return ask(null);
    if (connectionFor(grants, ai, flow?.ai_at ?? null)) return see("/start/done", drop);
    return see(ai ? `/start/connect/${ai}` : "/start/ai", drop);
  }
  if (step === "new" || step === "grow") return ask(answer ?? cookie?.answer ?? null);
  if (!answered) return see(START_PATH, drop);

  if (step !== "done") view.joined = await joinedName(env.DB, user.id, flow);
  const panel = async (s: StartStep) => (await START_DRAFT?.panel(env, user.id, { lang, brand, nonce, step: s }).catch(() => null)) ?? null;
  if (step === "ai") {
    const draft = await panel("ai");
    return page(aiPageHTML(view, { more: url.searchParams.has("more"), draft: draft?.html }), { nonce, frameSrc: draft?.frameSrc });
  }
  if (step === "connect") {
    const guide = guideOf(m![2]);
    if (!guide || guide.unproven) return see("/start/ai");
    if (connectionFor(grants, guide.ref, guide.ref === ai ? (flow?.ai_at ?? null) : null)) return see("/start/done");
    const draft = await panel("connect");
    return page(connectPageHTML(view, { guide, draft: draft?.html }), { nonce, frameSrc: draft?.frameSrc });
  }
  // done
  const live = connectionFor(grants, ai, flow?.ai_at ?? null) ?? grants[0];
  if (!live) return see(START_PATH);
  const draft = await panel("done");
  const message = (await START_DRAFT?.firstMessage(env, user.id, { lang, brand }).catch(() => null)) ?? null;
  const plan = (await START_DRAFT?.plan?.(env, user.id, { lang, brand }).catch(() => null)) ?? null;
  const grow = (answer?.method ?? flow?.method) === "existing";
  const guide = guideOfGrant(live) ?? guideOf(ai);
  const ideas = (await offerIdeasHere(env.DB, user.id).catch(() => false)) ? turnOnUrl(brand, lang, guide?.ref ?? null) : null;
  return page(donePageHTML(view, { guide, name: clientOf(live), grow, message, plan, ideas, draft: draft?.html, company: message ? null : await companyOf(env.DB, user.id, flow) }), { nonce, frameSrc: draft?.frameSrc });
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
// (migration 0140) with what this browser had: the answer, the first visit
// (signup-source.ts) and where sign-in goes after. CARRY_MINUTES, once.
// In the app's browser the page only shows it. In a real one (a person, not
// a link preview) it is used up: the answer back in the start cookie,
// marked carried (on its page, acted on only when they send it again, so a
// link someone else made never gives you their idea), and the first visit
// as this browser's, unless it has one; signed in already (the
// emailed link) as a new account's source when it has none.

export const CARRY_MINUTES = 30;
/** Codes one IP (IPv6: its /64) gets an hour */
export const CARRY_PER_IP_HOUR = 300;
/** Each app by name; another app is "this app" */
const APP_NAMES: Record<InApp, string | null> = { x: "X", instagram: "Instagram", facebook: "Facebook", linkedin: "LinkedIn", tiktok: "TikTok", threads: "Threads", snapchat: "Snapchat", app: null };

interface Carried {
  a: Onboarding | null;
  s: FirstTouch | null;
  n: string;
  /** The waiting list's address (waitlist.ts), when next is its thank-you page */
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
  const data: Carried = { a: isStartPath(next) ? (readStartCookie(request, url)?.answer ?? null) : null, s: readFirstTouch(request.headers.get("cookie")) ?? firstTouchOf(request, url), n, w: n === WAITLIST_THANKS_PATH ? waitlistGiven(request, url) : null };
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
    const o = JSON.parse(row.data) as { a?: unknown; s?: FirstTouch | null; n?: unknown; w?: unknown };
    return { a: parseOnboarding(JSON.stringify(o.a ?? null)), s: o.s ? readFirstTouch(firstTouchHeader(o.s)) : null, n: typeof o.n === "string" ? o.n : START_PATH, w: waitlistUrl(o.w) };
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
    const nonce = enc(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(12))));
    const view: StartView = { brand: brandOfHost(url.hostname), lang: visitorLang(request, null), nonce, phone: isPhone(request), android: isAndroid(request), inApp: true, path: url.pathname, agree: "" };
    // Gone (used, or too old): this page still, without what it carried
    const here = carry ? url.pathname : START_PATH;
    return page(inAppPageHTML(view, { app: APP_NAMES[app], link: url.origin + here, next: here, idea: !!carry?.a, error: url.searchParams.has("e") }), { nonce });
  }
  // A link preview or a HEAD uses nothing up
  if (request.method !== "GET" || !humanAgent(request)) return see(START_PATH);
  const carry = await carriedBy(env.DB, code, true);
  const cookie = readStartCookie(request, url);
  const answerPage = (a: Onboarding) => `${START_PATH}/${a.method === "existing" ? "grow" : "new"}`;
  // Used already (say, opened twice): on with what this browser has
  if (!carry) return see(cookie?.answer ? answerPage(cookie.answer) : START_PATH);
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  const set: string[] = [];
  if (carry.a) set.push(startCookie(url, carry.a, undefined, undefined, true));
  // The waiting list's address, checked again; saved after sign-in only
  // where it fills an empty list (waitlist.ts)
  if (carry.w) set.push(waitlistCookie(url, carry.w, true));
  const own = readFirstTouch(request.headers.get("cookie"));
  // (a code someone else made never replaces a first visit this browser had)
  if (carry.s && !own?.t) set.push(firstTouchCookie(carry.s, url));
  if (session && carry.s) ctx.waitUntil(sourceOfNewAccount(env.DB, session.user.id, carry.s));
  // Signed in: only where an emailed link may go (sign-in.ts linkNext)
  return see(carry.a ? answerPage(carry.a) : session ? linkNext(carry.n, url.origin) : `/sign-in?next=${encodeURIComponent(carry.n)}`, set);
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

/** The answer in a form of /start/new or /start/grow (also asked when
 *  someone connects an AI first: mcp-oauth.ts). */
export function answerOf(form: URLSearchParams, step: "new" | "grow"): { answer: Onboarding } | { error: "empty" | "long"; text: string } {
  const method = step === "grow" ? "existing" : form.get("onboarding") === "surprise" ? "surprise" : "idea";
  // "Surprise me" has no line: what was typed for an idea is left out
  const r = onboardingFromForm(new URLSearchParams({ onboarding: method, onboarding_text: method === "surprise" ? "" : form.get("onboarding_text") || "" }));
  if ("error" in r) return { error: "long", text: r.input.text };
  return r.onboarding ? { answer: r.onboarding } : { error: "empty", text: "" };
}

/** An answer from before sign-in is acted on this long (an emailed link
 *  works 15 minutes) */
const CARRIED_MS = 3600_000;

/** The company of an answer by someone who has one already: one of theirs
 *  they named, the one this line made today, else a new one. null: too many
 *  made today (the same limit as createCompany's). Its id comes from the
 *  answer and the minute, so a double click makes one; never from the line
 *  alone: a deleted company's id isn't used again. */
async function startCompany(env: Env, user: StartUser, a: Onboarding, brand: Brand): Promise<string | null> {
  const method = a.method === "idea" ? "describe" : a.method;
  if (a.method === "existing") {
    const own = await ownCompanyNamed(env.DB, user.id, a.text ?? "");
    if (own) return own;
  }
  if (a.text) {
    const same = await env.DB.prepare(`SELECT id FROM "company" WHERE user_id = ? AND method = ? AND source_input = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1`)
      .bind(user.id, method, a.text, new Date(Date.now() - 86400_000).toISOString())
      .first<string>("id");
    if (same) return same;
  }
  const h = await sha256Hex(`start:${user.id}:${a.method}:${a.at.slice(0, 16)}:${a.text ?? ""}`);
  const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  const made = async () => !!(await env.DB.prepare(`SELECT 1 AS x FROM "company" WHERE id = ? AND user_id = ?`).bind(id, user.id).first());
  if (await made()) return id;
  // Asked on use: almost everything that asks for sign-in imports this file,
  // and companies.ts imports most of the platform (an import cycle)
  const { createCompanyRecord, mayMakeCompany } = await late();
  if (!(await mayMakeCompany(env.DB, user.id))) return null;
  try {
    await createCompanyRecord(env, user, method, a.text, brand.id === DEFAULT_BRAND.id ? undefined : brand.id, { id });
  } catch (e) {
    // The other click of a double click made it
    if (!(await made())) throw e;
  }
  return id;
}

/** Names we gave (newCompanyName): they say nothing about which one */
const GIVEN_NAME = /^(?:my company|my business|website company|surprise co\b.*)$/i;

/** The company of theirs that their line names: its domain or its address
 *  with us, its slug, or its name (a name of one word only when the line is
 *  it, or starts with it and a comma or the like: "Shop" isn't meant by "a
 *  coffee shop in Utrecht"). The longest match wins. */
async function ownCompanyNamed(db: D1Database, userId: string, text: string): Promise<string | null> {
  const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const line = plain(text);
  const words = text.toLowerCase().split(/[\s,;()<>"']+/);
  const typed = words.map((w) => w.replace(/^https?:\/\//, "").replace(/[/?#:].*$/, "").replace(/^www\./, "").replace(/\.+$/, "")).filter((w) => w.includes("."));
  const start = plain(text.split(/[,;:(\n]|\s[-–—]\s|\.\s/)[0]);
  const { results } = await db
    .prepare(
      `SELECT c.id, c.name, c.slug, (SELECT group_concat(d.hostname, ' ') FROM custom_domain d WHERE d.company_id = c.id AND d.added_by IS NULL) AS hosts
         FROM "company" c WHERE c.user_id = ? ORDER BY c.created_at DESC LIMIT 200`
    )
    .bind(userId)
    .all<{ id: string; name: string; slug: string | null; hosts: string | null }>();
  let best: { id: string; n: number } | null = null;
  for (const c of results ?? []) {
    const slug = (c.slug ?? "").toLowerCase();
    const name = plain(c.name);
    const n = Math.max(
      ...(c.hosts ?? "").split(" ").map((h) => (h && typed.includes(h.replace(/^www\./, "")) ? 1000 : 0)),
      slug && (typed.some((h) => h.split(".")[0] === slug) || (slug.includes("-") && words.includes(slug))) ? 900 : 0,
      name && !GIVEN_NAME.test(c.name) && (start === name || (name.includes(" ") && ` ${line} `.includes(` ${name} `))) ? name.length : 0
    );
    if (n > (best?.n ?? 0)) best = { id: c.id, n };
  }
  return best?.id ?? null;
}

/** The last answer's company, while it is still theirs */
async function companyOf(db: D1Database, userId: string, flow: StartFlow | null): Promise<StartCompany | null> {
  if (!flow?.company_id) return null;
  const invited = flow.method === INVITED;
  const c = await db.prepare(`SELECT id, name, slug, created_at FROM "company" WHERE id = ? AND user_id = ?`).bind(flow.company_id, userId).first<{ id: string; name: string; slug: string; created_at: string }>();
  if (!c) {
    // One they joined, while they are in it, until they answer for their own
    if (!invited) return null;
    const t = await db
      .prepare(`SELECT c.id, c.name, c.slug FROM "company" c JOIN company_member m ON m.company_id = c.id AND m.user_id = ?2 WHERE c.id = ?1`)
      .bind(flow.company_id, userId)
      .first<{ id: string; name: string; slug: string }>()
      .catch(() => null);
    return t && { ...t, made: false, how: "join", ...(await whyOfMember(db, t.id, userId).then((w) => ({ task: w?.task ?? null, by: w?.by ?? null }))) };
  }
  // Grow: one they had, unless it was made just now
  // (or one they joined and own by now)
  const grow = flow.method === "existing" || invited;
  return { id: c.id, name: c.name, slug: c.slug, made: !grow || (!invited && Date.now() - Date.parse(c.created_at) < CARRIED_MS), how: grow ? "grow" : flow.method === "surprise" ? "surprise" : "idea" };
}

/** Someone joined a company by an invite (mcp-members.ts): the same steps
 *  from here, which AI, connect it, then the first message for that
 *  company. Where they go on: the last step when an AI is connected. */
export async function startForMember(env: Env, request: Request, userId: string, companyId: string, brand: Brand): Promise<string> {
  const lang = chosenLang(request) ?? browserLang(request.headers.get("accept-language")) ?? DEFAULT_LANG;
  await noteFlow(env.DB, userId, { method: INVITED, companyId, lang, brand });
  return stepsFor(env.DB, userId);
}

const stepsFor = async (db: D1Database, userId: string) => ((await liveGrants(db, userId).catch(() => [])).length ? "/start/done" : "/start/ai");

/** The same steps later, from the pay page of the company they were invited to */
export async function memberSteps(db: D1Database, userId: string, companyId: string): Promise<string | null> {
  const flow = await startFlowOf(db, userId);
  return flow?.method === INVITED && flow.company_id === companyId ? stepsFor(db, userId) : null;
}

/** In someone else's company (members.ts) */
async function inATeam(db: D1Database, userId: string): Promise<boolean> {
  return !!(await db.prepare(`SELECT 1 AS x FROM company_member WHERE user_id = ? LIMIT 1`).bind(userId).first().catch(() => null));
}

/** The company someone just joined, for the line above the choice of the AI */
async function joinedName(db: D1Database, userId: string, flow: StartFlow | null): Promise<string | null> {
  if (flow?.method !== INVITED) return null;
  const c = await companyOf(db, userId, flow);
  return c?.how === "join" ? c.name : null;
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

// ---------- The numbers (/admin/metrics, GET /admin/api/start-funnel) ----------

export const START_STEPS = ["seen", "start", "choice", "signin", "signedUp", "ai", "install", "connected", "firstCall", "built"] as const;
export type StartStepName = (typeof START_STEPS)[number];
type Counts = Record<StartStepName, number>;
/** The funnel itself, in order (startFunnel().funnel) */
export const FUNNEL_STEPS = ["start", "choice", "signedIn", "ai", "install", "connected", "firstCall", "routine"] as const;
export type FunnelStepName = (typeof FUNNEL_STEPS)[number];
/** "Built something": a company made or changed, or a deploy */
export const BUILT_TOOLS = ["createCompany", "updateCompany", "deployApp", "promoteApp", "commitFolder", "writeFile", "editFile", "bashWrite", "uploadFiles"];

export interface StartFunnelReport {
  days: number;
  since: string;
  /** Get started to the daily routine. The first two are browsers; from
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
  /** What was chosen, and how people signed in */
  details: { step: string; detail: string; n: number }[];
  /** The steps up to the choice of the AI per kind of browser (counted
   *  since migration 0138), most seen first */
  byDevice: ({ device: StartDevice } & Record<DeviceStep, number>)[];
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
 *  leaveOut: the owner's addresses (adminEmails), lowercase. */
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
  const browsers = { start: perBrand(), choice: perBrand() };
  for (const c of counts) {
    if (!START_STEPS.includes(c.step)) continue;
    add(c.day, c.step, Number(c.n));
    if (c.step === "start" || c.step === "choice") browsers[c.step][brandOf(c.brand).id] += Number(c.n);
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
    const row = devices.get(d.device) ?? devices.set(d.device, { seen: 0, start: 0, choice: 0, in: 0, ai: 0 }).get(d.device)!;
    row[d.step] += Number(d.n);
  }
  const people = [...reached.values()];
  return {
    days,
    since,
    funnel: FUNNEL_STEPS.map((step, i) => {
      if (step === "start" || step === "choice") return { step, n: total[step], byBrand: browsers[step] };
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
