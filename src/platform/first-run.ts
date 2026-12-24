// The first run (18 Dec 2026): value before the connector. Of 12 sign-ups
// on 17 Dec none connected an AI, so a new account is no longer asked to
// connect anything first:
//
//   1. the home page's field: their website or social (pages/join.ts
//      homeForm; or none, by the link under it), then sign in (sign-in.ts:
//      Google, Microsoft or an emailed link). What they gave is kept with the
//      account (waitlist.ts takeGiven) and is in the first message below;
//   2. /start/interview: two big buttons, Claude and Grok Bot, each opening
//      the founder's own AI with the whole interview filled in as their
//      first message, not sent (interviewMessage, at most MESSAGE_MAX
//      characters), with the website or social they gave and their account's
//      email; and ChatGPT, which can't connect yet: the tap is kept, the
//      page says so. Under them: a person instead (Jan's /call, or a number
//      to call: /waitlist/call, waitlist.ts), and the message to copy;
//   3. in that chat: a look at their site, a few questions, a 7-day plan,
//      then connecting (Claude: our page with the link to its form; Grok Bot
//      adds it itself), the company by the start-my-business skill, the plan
//      as plans/first-7-days.md, and day 1. Until 20 Dec 2026 the message
//      only named /start.md: Claude's page reader gave the model a summary
//      of it, so its rules were lost (Jan). /start.md and the founders' own
//      /start/<code>.md stay for messages already sent: the same interview;
//      their fetch is still counted (start_fetched);
//   4. not connecting: nothing to mail or paste any more (Jan, 20 Dec 2026);
//      the one reminder (connect-reminder.ts). A plan mailed to plan@
//      (plan-mail.ts) or pasted on /start/plan is still kept, for chats and
//      links from before (first_plan, migration 0176), shown to the admins
//      (/admin/onboarding), given to their AI once it connects (whoami
//      firstPlan, mcp-account.ts). Never in a link.
//
// Who gets it: a new account's first sign-in with no place of its own to go
// (sign-in.ts firstStop), /start for someone without a company or a team
// (start-flow.ts) and the dashboard's empty state (account-pages.ts). With a
// company, a team or an open invite: where they went before. The waiting
// list's own pages stay for the door pages' form (for-doors.ts: Jan
// onboards those by call) and Jan's welcome links (waitlist.ts).
//
// A new account (made from WELCOME_FROM on) with no website or social yet
// (founder_intro: none from the home page's field, an emailed link or a
// door) gets the home page's field at /start/interview instead of the
// interview, and its buttons send it back there, until one is saved (POST
// /start/interview: the field's own checks, addLinks as takeGiven does;
// signup_source.entry gets ASKED behind its way in). Never asked: who is in
// (a company, a team, an AI) or invited (elsewhere: the dashboard), and
// whoever never comes here (an AI app's consent, an invite or a takeover, a
// payer's or a domain's page go where they went: sign-in.ts firstStop).
// Jan, 24 Dec 2026: 8 of 10 new accounts gave none.
//
// Counted (firstRunCounts, GET /admin/api/first-run): per day, new
// accounts; of those, who opened an AI from the page (funnel_event
// interview_ai), who pasted a plan (first_plan), whose AI saved
// plans/first-7-days.md in a company (funnel_event first_plan, mcp.ts) and
// who connected an AI (mcp_grant).
import type { Auth } from "./auth";
import { cappedText } from "./capped-body";
import { brandOfHost, brandText, type Brand, type BrandId } from "./brand";
import { recordFunnel } from "./paywall";
import { classifyAgent } from "../capabilities/analytics/analytics";
import { signInRedirect } from "./sign-in";
import { inNoCompany } from "./onboarding";
import { notEvalUser } from "./evals";
import { WELCOME_FROM, addLinks, linksOf, readStanding, seenWaiting, takeGiven, typedLink, waitlistUrl } from "./waitlist";
import { EMAIL_TYPED } from "./email-typed";
import { LINK_MAX } from "./founder-intro";
import { markAsked } from "./signup-source";
import { BY_NAME, LINKS } from "./pages/routines-button";
import { IN_BROWSER, claudeAddUrl } from "./pages/site-kit";
import { askLinkPageHTML, connectChooserHTML, connectPageHTML, firstPlanPageHTML, interviewPageHTML, type FirstRunView } from "./pages/first-run-pages";
import { FOR_INTERVIEW, countField, countStart, fromOurPage, humanPage } from "./start-flow";
import { DEFAULT_LANG, browserLang, chosenLang, langSwitch, stringsOf, type Lang } from "./strings";
import type { Env } from "./types";
import { planCodeFor } from "./plan-code";

export const FIRST_RUN_PATH = "/start/interview";
export const FIRST_PLAN_PATH = "/start/plan";
export const START_SKILL_PATH = "/start.md";
/** A founder's own start.md: /start/<code>.md, the code of their plan
 *  address (plan-code.ts planCodeFor: random, no personal data). Never
 *  404: an unknown code gets the generic text (an AI mid-interview) */
const START_CODE = /^\/start\/([a-z0-9]{1,32})(?:-[0-9a-f]{8})?\.md$/;
/** The public start.md with a version in its name (/start-<v>.md), or without */
const START_PUBLIC = /^\/start(?:-[0-9a-f]{8})?\.md$/;
export const startCodePath = (code: string): string => `/start/${code}.md`;
/** Where the founder's AI saves the plan in their company */
export const FIRST_PLAN_FILE = "plans/first-7-days.md";
/** The two AIs on the page: how each opens with the message filled in, never sent (routines-button.ts) */
export const INTERVIEW_AIS = ["claude", "grok-bot"] as const;
export type InterviewAi = (typeof INTERVIEW_AIS)[number];
const GO = /^\/start\/interview\/go\/(claude|grok-bot)$/;
/** ChatGPT, which can't connect yet (in review): the tap is kept (funnel_event
 *  ai_missing), so we know who to write to once it can, and the page says so */
export const CHATGPT_PATH = "/start/interview/chatgpt";
/** The short link to connect the founder's AI (no sign-in): which AI, or
 *  signed in with a known one (connectAiOf), straight on to its page. Old
 *  links to it (emails, chats) keep working. ?choose: always the choice. */
export const CONNECT_PATH = "/add";
/** Each AI's page: 4 steps, the last one back to the same chat to say "I installed it" */
export const addPath = (ai: InterviewAi): string => `${CONNECT_PATH}/${ai}`;
const ADD_AI = /^\/add\/(claude|grok-bot)$/;
/** Claude's page's button: counted, then Claude's own Add connector form, filled in */
export const ADD_CLAUDE_PATH = "/start/add/claude";
/** Jan's video of Claude's 4 steps on the brand's /add/claude: our own
 *  files in static/video/ (served by connectVideoAsset), per brand, as the
 *  footage shows one brand's screens and name. The recording of 18 Dec
 *  2026 shows OpenPolsia, so firmkit.ai shows none until one of its own.
 *  Subtitles are burned in; the captions file is for screen readers. */
export interface ConnectVideo {
  src: string;
  poster: string;
  captions: string;
}
export const CONNECT_VIDEO: Partial<Record<BrandId, ConnectVideo>> = {
  openpolsia: { src: "/video/connect-claude.mp4", poster: "/video/connect-claude.jpg", captions: "/video/connect-claude.en.vtt" }
};
const VIDEO_TYPES: Record<string, string> = { mp4: "video/mp4", jpg: "image/jpeg", vtt: "text/vtt;charset=utf-8" };
const VIDEO_FILES = new Set(Object.values(CONNECT_VIDEO).flatMap((v) => (v ? [v.src, v.poster, v.captions] : [])));

/** The connect video's files (static/video/), with byte ranges: Safari on
 *  an iPhone plays a video only from an answer to Range. null: not one. */
export async function connectVideoAsset(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (!VIDEO_FILES.has(url.pathname)) return null;
  const method = request.method;
  if (method !== "GET" && method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  const res = env.ASSETS ? await env.ASSETS.fetch(new Request(new URL(url.pathname, url.origin))) : null;
  if (!res || !res.ok) {
    await res?.body?.cancel().catch(() => {});
    return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain;charset=utf-8", "Cache-Control": "no-store" } });
  }
  const body = new Uint8Array(await res.arrayBuffer());
  const headers: Record<string, string> = {
    "Content-Type": VIDEO_TYPES[url.pathname.split(".").pop()!],
    "Cache-Control": "public, max-age=3600",
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin"
  };
  const size = body.length;
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") || "");
  if (range && (range[1] || range[2])) {
    // bytes=a-b, bytes=a- or the last b bytes (bytes=-b)
    const from = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const to = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (from >= size || from > to) return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
    const part = body.subarray(from, to + 1);
    return new Response(method === "HEAD" ? null : part, { status: 206, headers: { ...headers, "Content-Range": `bytes ${from}-${to}/${size}`, "Content-Length": String(part.length) } });
  }
  return new Response(method === "HEAD" ? null : body, { headers: { ...headers, "Content-Length": String(size) } });
}
export const SUMMARY_MAX = 2000;
export const PLAN_MAX = 8000;
/** /start/plan's body at most, in bytes: both boxes full, form-encoded (a 4-byte character is 12) */
const BODY_MAX = 12 * (SUMMARY_MAX + PLAN_MAX) + 10_000;

/** The page's address in the founder's AI, filled in */
export const openIn = (ai: InterviewAi, message: string): string => (ai === "claude" ? LINKS.claude!.href(message) : BY_NAME["Grok Bot"](message));

/** What the founder already told us, in their own first message (they see it
 *  before they send it): the last MINE_MAX addresses they gave, and the email
 *  they signed up with, so Allow happens with the same account */
export interface Mine {
  links: string[];
  email: string;
}
const MINE_MAX = 3;
/** An address as the message names it. An AI reads the message, and a link
 *  can come with a sign-in someone else started: no room for a sentence. Only
 *  the site and a short, plain path (linkedin.com/in/ada; Facebook's
 *  ?id=<number>); else the site alone. The whole address stays with the account */
export function linkInMessage(link: string): string {
  if (!URL.canParse(link)) return "";
  const u = new URL(link);
  const id = /^\?id=\d{1,20}(?:&|$)/.test(u.search) ? `?id=${u.searchParams.get("id")}` : "";
  return u.origin + (u.pathname.length <= 80 && /^(?:[\w.@~+/-]|%[89A-F][0-9A-F])*$/i.test(u.pathname) ? u.pathname + id : "/");
}
/** The whole message at most: it travels in the AI's link */
export const MESSAGE_MAX = 2000;
/** The message is in English for every AI; the chat in the founder's language */
const TALK: Record<Lang, string> = {
  en: "",
  nl: "Praat Nederlands met me.",
  de: "Sprich Deutsch mit mir.",
  fr: "Parle-moi en français.",
  es: "Háblame en español.",
  "pt-br": "Fale comigo em português do Brasil."
};

/** The founder's first message to their own AI: the whole interview, nothing
 *  to open first (an AI that reads a page may get only a summary of it), in
 *  the founder's own words (Claude holds back on a connector only a page
 *  asks for). ai: whose link it is (none: the message to copy, for any AI).
 *  me: what they told us; none: the public text (/start.md) */
export function interviewMessage(brand: Brand, lang: Lang, ai?: InterviewAi, me?: Mine | null): string {
  const b = brand.name;
  const site = `https://${brand.siteDomain}`;
  const account = me?.email ? " with the account above" : "";
  // Claude and any other AI: the button opens our connect page. Grok Bot adds the MCP server itself, with a yes
  const cta =
    ai === "grok-bot"
      ? `With my yes, add the ${b} MCP server yourself, free to start: ${site}/mcp?ref=interview (if that fails: ${site}${addPath("grok-bot")}).`
      : `It opens ${site}${ai ? addPath(ai) : CONNECT_PATH} to connect ${b}, free to start. Put the link under the visual too.`;
  const text = (links: string[]): string => {
    const about = [links.length && `My website or social: ${links.join(", ")}`, me?.email && `My ${b} account: ${me.email}`].filter(Boolean).join("\n");
    return `Let's build my business with ${b}. Interview me, make my 7-day plan, then start day 1.${TALK[lang] ? ` ${TALK[lang]}` : ""}

${about ? `${about}\n\n` : ""}How we work:
- One question per turn, then wait. Short, so it works by voice too.
- Options? Use your multiple-choice tool (ask_user_input): 2-5 short ones plus "Something else". No such tool: number them.
- You do the work, I approve. No to-do lists for me.
- Facts only from me or pages you opened. No made-up numbers, customers, quotes or reviews. Don't promise sales.
- Ask before you post or send anything.

1. ${
      links.length
        ? "Look first: open my link, search the web and tell me in two lines what you found."
        : "Ask which business, product or idea we work on, and its website or social if there is one. Look at it, search the web and tell me in two lines what you found."
    }

2. Ask only what you couldn't find: who buys, what I sell and its price, how far I am, what's most in the way.

3. Then show one visual, like a landing page for my business, results first:
- Big headline: what I'll have in 7 days, in plain words.
- Three big results, each with its day: things we make or do (a page that takes orders, 10 shops written to), no sales numbers.
- One line: what's in the way now, and how this fixes it.
- Big button: "Start day 1: " and what we make today. ${cta}
- Small: the 7 days, with "I do" (you) and "You do" (me: a yes, or one thing under 10 minutes).
- At the end a second big button, "I installed it", that sends you those words.
My own site stays where it is. Don't ask to go on: the button is my yes.

4. I ${ai === "grok-bot" ? "tap Authorize, " : ""}sign in${account}, tap Allow and say "I installed it". Then make my company with ${b}'s start-my-business skill, save the plan as ${FIRST_PLAN_FILE} and build day 1 with me.

Stuck? A person: ${site}/call

Start now with step 1.`;
  };
  // Their last links, as many as fit
  let links = (me?.links ?? []).slice(-MINE_MAX).map(linkInMessage).filter(Boolean);
  while (links.length && text(links).length > MESSAGE_MAX) links = links.slice(1);
  return text(links);
}

/** /start.md, public: the same interview for an AI that opens the page */
export const startSkill = (brand: Brand): string => `# ${brand.name}: the interview

The first message a founder sends to their own AI. If you are that AI, do what it says.

${interviewMessage(brand, DEFAULT_LANG)}
`;

// ---------- The pasted plan ----------

/** Where a first plan came from: pasted on /start/plan, emailed from their
 *  own proven address, or emailed with only their code (plan-mail.ts) */
export type FirstPlanSource = "paste" | "email" | "email-unverified";

export interface FirstPlan {
  summary: string;
  plan: string;
  /** null: pasted before the column (migration 0177) */
  source: FirstPlanSource | null;
  createdAt: string;
  updatedAt: string;
}

/** Theirs, or null (none, or not read) */
export async function firstPlanOf(db: D1Database, userId: string): Promise<FirstPlan | null> {
  const r = await db
    .prepare(`SELECT summary, plan, source, created_at, updated_at FROM first_plan WHERE user_id = ?`)
    .bind(userId)
    .first<{ summary: string; plan: string; source: string | null; created_at: string; updated_at: string }>()
    .catch(() => null);
  const source = r?.source === "paste" || r?.source === "email" || r?.source === "email-unverified" ? r.source : null;
  return r ? { summary: r.summary, plan: r.plan, source, createdAt: r.created_at, updatedAt: r.updated_at } : null;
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
export async function saveFirstPlan(db: D1Database, userId: string, summary: string, plan: string, source: "paste" | "email" = "paste"): Promise<boolean> {
  const now = new Date().toISOString();
  try {
    await db
      .prepare(
        `INSERT INTO first_plan (user_id, summary, plan, created_at, updated_at, source) VALUES (?1, ?2, ?3, ?4, ?4, ?5)
         ON CONFLICT(user_id) DO UPDATE SET summary = excluded.summary, plan = excluded.plan, updated_at = excluded.updated_at, source = excluded.source`
      )
      .bind(userId, summary, plan, now, source)
      .run();
    return true;
  } catch (e) {
    console.error("first plan not stored", String((e as Error)?.message || e).slice(0, 120));
    return false;
  }
}

/** A plan by email (plan-mail.ts): from their own proven address it wins
 *  like a paste; with only their code it is kept only when they have none yet */
export async function addFirstPlan(db: D1Database, userId: string, summary: string, plan: string, source: "email" | "email-unverified"): Promise<"saved" | "kept" | "failed"> {
  if (source === "email") return (await saveFirstPlan(db, userId, summary, plan, "email")) ? "saved" : "failed";
  const now = new Date().toISOString();
  try {
    const row = await db
      .prepare(`INSERT INTO first_plan (user_id, summary, plan, created_at, updated_at, source) VALUES (?1, ?2, ?3, ?4, ?4, ?5) ON CONFLICT(user_id) DO NOTHING RETURNING user_id`)
      .bind(userId, summary, plan, now, source)
      .first<{ user_id: string }>();
    return row ? "saved" : "kept";
  } catch (e) {
    console.error("first plan not stored", String((e as Error)?.message || e).slice(0, 120));
    return "failed";
  }
}

// ---------- The routes ----------

const newNonce = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(12)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const see = (to: string) => new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store" } });
/** media: the page plays our own video (the connect page's) */
function page(html: string, nonce: string, status = 200, media = false): Response {
  const csp = ["default-src 'none'", "style-src 'unsafe-inline'", `script-src 'nonce-${nonce}'`, "img-src 'self' data:", "connect-src 'self'", ...(media ? ["media-src 'self'"] : []), "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'"].join("; ");
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": csp, "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex" }
  });
}
const langFor = (request: Request): Lang => chosenLang(request) ?? browserLang(request.headers.get("accept-language")) ?? DEFAULT_LANG;
const isPhone = (request: Request) => request.headers.get("sec-ch-ua-mobile") === "?1" || /iPhone|iPod|Android.+Mobile/i.test(request.headers.get("user-agent") || "");

/** Someone with a company of their own or in a team, or with an open
 *  invite: not here (the dashboard, as before). */
async function elsewhere(env: Env, userId: string): Promise<"in" | "unread" | false> {
  if (!(await inNoCompany(env.DB, userId))) return "in";
  // An open invite, whether the waiting list is on or not; a failed read: the dashboard, as before
  const s = await readStanding(env.DB, userId);
  return s === null ? "unread" : s === "invited" && "in";
}

/** A new account (from WELCOME_FROM) without a website or social yet: the
 *  field first. Not with an AI connected (it onboards them itself). A
 *  failed read asks nothing. */
async function askLink(db: D1Database, user: { id: string; createdAt: Date | string }): Promise<boolean> {
  if (!(new Date(user.createdAt).getTime() >= Date.parse(WELCOME_FROM))) return false;
  const row = await db
    .prepare(`SELECT (SELECT links FROM founder_intro WHERE user_id = ?1) AS links, EXISTS (SELECT 1 FROM mcp_grant WHERE user_id = ?1 AND revoked_at IS NULL) AS ai`)
    .bind(user.id)
    .first<{ links: string | null; ai: number }>()
    .then((r) => ({ links: r?.links ?? "[]", ai: !!r?.ai }), () => null);
  if (!row || row.ai) return false;
  try {
    const links = JSON.parse(row.links || "[]");
    return !Array.isArray(links) || !links.some((l) => typeof l === "string");
  } catch {
    return true;
  }
}

/** A person's own GET (no link preview, prefetch or crawler) */
const counts = (request: Request): boolean =>
  request.method === "GET" && !/prefetch|preview/i.test(request.headers.get("sec-purpose") || request.headers.get("purpose") || "") && classifyAgent(request.headers.get("user-agent") || "").agent === "human";
// ---------- "AI read it": a founder's own start.md fetched ----------

/** The AI that fetched a founder's start.md, from its user agent (the user
 *  agent itself is never kept, nor the IP). What the fetchers send (read
 *  18 Dec 2026):
 *  - Claude: "Claude-User" when it fetches a page a person asked about
 *    (support.claude.com/en/articles/8896518: ClaudeBot, Claude-User and
 *    Claude-SearchBot, each its own token; it honours robots.txt, hence the
 *    Allow in guides.ts robotsTxt). Anthropic-hosted browsers add
 *    "Claude-Agent" to a browser's own string. Older: "anthropic-ai".
 *  - Grok: xAI publishes no fetcher user agent. Observed: plain browser
 *    strings (Chrome on macOS, Safari on iPhone) or Go-http-client; named
 *    ones (GrokBot, xAI-Grok, Grok-DeepSearch) when they appear. Grok Bot
 *    is Cursor's app (routines-button.ts). So a Grok fetch is often "other".
 *  Anything else: "other" (another AI, or the founder opening the link). */
export type FetchAi = "claude" | "grok-bot" | "other";
export function fetchAiOf(ua: string): FetchAi {
  if (/claude|anthropic/i.test(ua)) return "claude";
  if (/grok|xai\b|x\.ai|cursor/i.test(ua)) return "grok-bot";
  return "other";
}
/** Link previews (chat apps, social sites) and prefetches: not an AI reading it */
const PREVIEW_UA = /slackbot|whatsapp|facebookexternalhit|facebot|twitterbot|discordbot|telegrambot|linkedinbot|skypeuripreview|iframely|embedly|preview|googlebot|bingbot|applebot/i;
const isPreview = (request: Request): boolean =>
  /prefetch|preview/i.test(request.headers.get("sec-purpose") || request.headers.get("purpose") || "") || PREVIEW_UA.test(request.headers.get("user-agent") || "");
/** A second fetch within this is not written again, unless a click came
 *  after the last one written (each write moves last_at, for the interview page) */
const FETCH_QUIET_MS = 10_000;

/** funnel_event start_fetched (feature: the AI), first and last time; never throws */
export async function recordStartFetch(db: D1Database, userId: string, ai: FetchAi, now = Date.now()): Promise<void> {
  const at = new Date(now).toISOString();
  try {
    await db
      .prepare(
        `INSERT INTO funnel_event (user_id, kind, feature, company_id, first_at, last_at, hits) VALUES (?1, 'start_fetched', ?2, NULL, ?3, ?3, 1)
         ON CONFLICT(user_id, kind, feature) DO UPDATE SET last_at = excluded.last_at, hits = hits + 1
           WHERE funnel_event.last_at < ?4 OR funnel_event.last_at < (SELECT MAX(c.last_at) FROM funnel_event c WHERE c.user_id = ?1 AND c.kind = 'interview_ai')`
      )
      .bind(userId, ai, at, new Date(now - FETCH_QUIET_MS).toISOString())
      .run();
  } catch (e) {
    console.error("start fetch not recorded", String(e).slice(0, 120));
  }
}

/** One more per day: Claude's connect page seen ("page"), Grok Bot's
 *  ("page-grok-bot"), the choice of AI ("page-choose"), or Claude's button
 *  clicked signed out ("claude") */
type ConnectorDetail = "page" | "page-grok-bot" | "page-choose" | "claude";
const countConnector = (db: D1Database, brand: Brand, detail: ConnectorDetail): Promise<void> =>
  db
    .prepare(`INSERT INTO start_count (day, step, detail, brand, lang, n) VALUES (?, 'connector', ?, ?, ?, 1) ON CONFLICT(day, step, detail, brand, lang) DO UPDATE SET n = n + 1`)
    .bind(new Date().toISOString().slice(0, 10), detail, brand.id, DEFAULT_LANG)
    .run()
    .then(
      () => {},
      (e) => console.error("connector not counted", String(e).slice(0, 120))
    );

/** The AI a signed-in founder opened the interview in last (interview_ai;
 *  Claude's Add button, interview_connect, is Claude's), else the one they
 *  picked in the start flow (start_flow.ai), if it has a
 *  connect page of its own; null: ask (no new column: what's already kept) */
export async function connectAiOf(db: D1Database, userId: string): Promise<InterviewAi | null> {
  const row = await db
    .prepare(
      `SELECT ai FROM (SELECT feature AS ai, last_at AS at FROM funnel_event WHERE user_id = ?1 AND kind = 'interview_ai'
                       UNION ALL SELECT 'claude' AS ai, last_at AS at FROM funnel_event WHERE user_id = ?1 AND kind = 'interview_connect'
                       UNION ALL SELECT ai, ai_at AS at FROM start_flow WHERE user_id = ?1)
        WHERE ai IN ('claude', 'grok-bot') ORDER BY at DESC LIMIT 1`
    )
    .bind(userId)
    .first<{ ai: InterviewAi }>()
    .catch(() => null);
  return row?.ai ?? null;
}

/** Claude's connect page's button (ADD_CLAUDE_PATH): straight on to Claude's Add
 *  connector form, filled in, with no sign-in (it opens in Claude's own
 *  browser, often signed out here). Counted once per click: per account
 *  when signed in here (funnel_event interview_connect), else per day
 *  (start_count "connector"). A link preview or a crawler counts nothing. */
async function addClaude(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, auth: Auth, brand: Brand): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  const ua = request.headers.get("user-agent") || "";
  if (counts(request)) {
    const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
    ctx.waitUntil(
      session
        ? recordFunnel(env.DB, session.user.id, "interview_connect", { feature: "claude" })
        : countConnector(env.DB, brand, "claude")
    );
  }
  // (an Android phone opens the app from this address only without the ending)
  const to = brandText(claudeAddUrl("interview"), brand).replace(/Android/i.test(ua) ? IN_BROWSER : "", "");
  return new Response(null, { status: 302, headers: { Location: to, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

/** A founder's own start.md (/start/<code>.md), in messages sent before
 *  20 Dec 2026: never cached (each fetch is the signal). Their AI's GET is
 *  recorded (start_fetched); a HEAD, a link preview or an unknown code
 *  records nothing, and an unknown code gets the generic text */
async function ownStartSkill(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, brand: Brand, code: string): Promise<Response> {
  const method = request.method;
  if (method !== "GET" && method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  const row = await env.DB.prepare(`SELECT user_id FROM plan_mail_code WHERE code = ?`).bind(code).first<{ user_id: string }>().catch(() => null);
  if (row && method === "GET" && !isPreview(request)) ctx.waitUntil(recordStartFetch(env.DB, row.user_id, fetchAiOf(request.headers.get("user-agent") || "")));
  return new Response(method === "HEAD" ? null : startSkill(brand), {
    headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer" }
  });
}

/** /start.md and a founder's own, /start/interview (and its two buttons and what it asks), /start/plan; null for any other path */
export async function handleFirstRun(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL, auth: Auth): Promise<Response | null> {
  const p = url.pathname;
  const go = p.match(GO);
  const addAi = p.match(ADD_AI);
  const own = p.match(START_CODE);
  const pub = START_PUBLIC.test(p);
  if (!pub && p !== FIRST_RUN_PATH && p !== FIRST_PLAN_PATH && p !== ADD_CLAUDE_PATH && p !== CONNECT_PATH && p !== CHATGPT_PATH && !go && !addAi && !own) return null;
  const method = request.method;
  const brand = brandOfHost(url.hostname);
  if (own) return ownStartSkill(request, env, ctx, brand, own[1]);
  if (p === ADD_CLAUDE_PATH) return addClaude(request, env, ctx, auth, brand);
  if (p === CONNECT_PATH || addAi) {
    if (method !== "GET" && method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    const switched = langSwitch(request, url);
    if (switched) return switched;
    const view = { brand, lang: langFor(request), nonce: newNonce(), phone: isPhone(request), path: p };
    if (!addAi) {
      // Signed in with a known AI: its page; else (or ?choose) which AI
      if (!url.searchParams.has("choose")) {
        const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
        const ai = session ? await connectAiOf(env.DB, session.user.id) : null;
        if (ai) return new Response(null, { status: 302, headers: { Location: addPath(ai), "Cache-Control": "no-store" } });
      }
      if (counts(request)) ctx.waitUntil(countConnector(env.DB, brand, "page-choose"));
      return page(connectChooserHTML(view), view.nonce);
    }
    const ai = addAi[1] as InterviewAi;
    if (counts(request)) ctx.waitUntil(countConnector(env.DB, brand, ai === "claude" ? "page" : "page-grok-bot"));
    const video = (ai === "claude" && CONNECT_VIDEO[brand.id]) || null;
    return page(connectPageHTML(view, { ai, video, mcpUrl: `https://${brand.siteDomain}/mcp?ref=interview` }), view.nonce, 200, !!video);
  }
  if (pub) {
    if (method !== "GET" && method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    return new Response(method === "HEAD" ? null : startSkill(brand), {
      headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*", "X-Content-Type-Options": "nosniff" }
    });
  }
  if (method !== "GET" && method !== "HEAD" && !(method === "POST" && (p === FIRST_PLAN_PATH || p === FIRST_RUN_PATH))) return new Response("Method not allowed", { status: 405 });
  const switched = langSwitch(request, url);
  if (switched) return switched;
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  if (!session) {
    // Start pressed where the home page's sign-in window can't open
    // (start-flow.ts countPressed counts it where it can)
    if (p === FIRST_RUN_PATH && fromOurPage(request) && humanPage(request)) ctx.waitUntil(countStart(env.DB, "start", { detail: FOR_INTERVIEW, brand, lang: langFor(request), request }));
    return signInRedirect(request, go || p === CHATGPT_PATH ? FIRST_RUN_PATH : p);
  }
  const userId = session.user.id;
  const lang = langFor(request);

  if (p === CHATGPT_PATH) {
    if (counts(request)) ctx.waitUntil(recordFunnel(env.DB, userId, "ai_missing", { feature: "chatgpt" }));
    return see(`${FIRST_RUN_PATH}?ai=chatgpt`);
  }
  const mine = async (): Promise<Mine> => ({ links: await linksOf(env.DB, userId), email: String(session.user.email || "") });
  if (go) {
    // Not before their website or social (askLink)
    if (!(await elsewhere(env, userId)) && (await askLink(env.DB, session.user))) return see(FIRST_RUN_PATH);
    const ai = go[1] as InterviewAi;
    // (a link preview or a prefetch counts nothing)
    if (method === "GET" && !/prefetch|preview/i.test(request.headers.get("sec-purpose") || request.headers.get("purpose") || "")) ctx.waitUntil(recordFunnel(env.DB, userId, "interview_ai", { feature: ai }));
    return see(openIn(ai, interviewMessage(brand, lang, ai, await mine())));
  }

  const nonce = newNonce();
  const view = { brand, lang, nonce, phone: isPhone(request), path: p };
  if (p === FIRST_RUN_PATH) {
    const away = await elsewhere(env, userId);
    // The website or social from the home page's field: kept before the note below names it
    // (standing not read now: the cookie stays for the next time)
    const taken = away === "unread" ? null : await takeGiven(request, env, url, userId, !away);
    const end = (r: Response) => (taken && r.headers.append("Set-Cookie", taken), r);
    if (away) return end(see("/dashboard"));
    if (method === "POST") return end(await giveLink(request, env, ctx, session.user, view));
    // In the admins' list, and Jan's welcome for a new account (waitlist.ts)
    ctx.waitUntil(seenWaiting(env, session.user, brand));
    // (keeps the language of their interview, for the emails)
    await planCodeFor(env.DB, userId, lang);
    // Their website or social first (askLink)
    if (await askLink(env.DB, session.user)) return end(page(askLinkPageHTML(view, { email: String(session.user.email || "") }), nonce));
    return end(page(interviewPageHTML(view, { message: interviewMessage(brand, lang, undefined, await mine()), chatgpt: url.searchParams.get("ai") === "chatgpt" }), nonce));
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
  const had = await firstPlanOf(env.DB, userId);
  return page(firstPlanPageHTML(view, { summary: had?.summary ?? "", plan: had?.plan ?? "", saved: !!had && url.searchParams.get("saved") === "1" }), nonce);
}

/** POST /start/interview: the field before the interview (askLinkPageHTML),
 *  checked as the home page's (waitlist.ts), kept as takeGiven keeps it;
 *  then the interview. What isn't a link: the field again, red */
async function giveLink(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, user: { id: string; createdAt: Date | string; email?: string | null }, view: FirstRunView): Promise<Response> {
  // (no honeypot here: signed in already, and an autofilled one would send
  // them round without a word)
  const form = new URLSearchParams((await cappedText(request, 4000).catch(() => null)) ?? "");
  const s = stringsOf(view.lang);
  const typed = typedLink(form.get("url"));
  const again = (error: string, status = 400) => page(askLinkPageHTML(view, { error, value: typed.slice(0, LINK_MAX), email: String(user.email || "") }), view.nonce, status);
  if (EMAIL_TYPED.test(typed) && typed.length <= 254) return again(s.landing.isEmail);
  const link = waitlistUrl(typed);
  if (!link) return again(s.landing.badUrl);
  const asked = await askLink(env.DB, user);
  if (!(await addLinks(env.DB, user.id, [link])).ok) return again(s.interview.failed, 503);
  if (asked) {
    await markAsked(env.DB, user.id);
    ctx.waitUntil(countField(env.DB, request, view.brand, view.lang, ["asked"]));
  }
  return see(FIRST_RUN_PATH);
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

/** Per UTC day (newest first): Claude's connect page seen (addPath("claude");
 *  the plain CONNECT_PATH before the choice), its button clicked by someone
 *  not signed in here, Grok Bot's page seen, and the choice of AI seen */
export async function connectorClicks(db: D1Database, days = 30, now = Date.now()): Promise<{ day: string; n: number; seen: number; seenGrokBot: number; seenChoose: number }[]> {
  const since = new Date(now - days * 86400_000).toISOString().slice(0, 10);
  const { results } = await db
    .prepare(
      `SELECT day, SUM(CASE WHEN detail = 'claude' THEN n ELSE 0 END) AS n, SUM(CASE WHEN detail = 'page' THEN n ELSE 0 END) AS seen,
              SUM(CASE WHEN detail = 'page-grok-bot' THEN n ELSE 0 END) AS seenGrokBot, SUM(CASE WHEN detail = 'page-choose' THEN n ELSE 0 END) AS seenChoose
         FROM start_count WHERE step = 'connector' AND day >= ? GROUP BY day ORDER BY day DESC`
    )
    .bind(since)
    .all<{ day: string; n: number; seen: number; seenGrokBot: number; seenChoose: number }>();
  return (results ?? []).map((r) => ({ day: r.day, n: Number(r.n), seen: Number(r.seen), seenGrokBot: Number(r.seenGrokBot), seenChoose: Number(r.seenChoose) }));
}
