// AI on the phone (the add-phone skill's "AI answers" and "AI calls"): what
// an app can't do itself, as it needs our OpenAI key. The rest (when the AI
// answers, what it knows and may do, what happens after) is the app's.
//
// How a call gets an AI: Twilio asks the app what to do (phone-hook.ts, its
// signature checked), and the app's TwiML asks for an AI (aiAsked). So a
// session is only ever opened for a call that runs now on the company's own
// phone, and an app has nothing to open one with. Then:
//   open     one row (phone_ai_session): the call, the longest time, the hold;
//            Twilio gets <Connect><Stream> to /api/phone/.../_ai/<id>/stream
//   stream   Twilio's signature, the id (once) and the call are checked; the
//            talking is phone-ai-relay.ts, in this request, with our key
//   hook     the AI's questions go to the app as {event: "tool", ...}, the
//            text and the outcome at the end as {event: "ended", ...}
//   after    Twilio asks what is next (/_ai/<id>/after): the app's own path,
//            with AiOutcome and AiReason. Also when no session could be
//            opened: the app has one place for its fallback
//
// Money: OpenAI's price + PHONE_MARKUP_BPS, booked as phone use, once per
// session (its ref). The most a session may cost is held in its row against
// the wallet and the daily cap (aiToday, phone.ts), so the cap can't be
// passed by calls that still run; with less left the call is shorter. The AI
// stops at a part of the caps (PHONE_AI.capShare): calls without it go on. One
// that broke off with our server is charged by phoneAiTick from its last beat.
//
// Who may: companies whose owner turned it on (phone-ai-optin.ts), while our
// own setting PHONE_AI_COMPANIES (types.ts) is "*". Taking that, the owner's
// yes or the key away starts no new ones; calls an AI has then go on to their end (at most their longest time).
import { requireDpaStrict } from "../../platform/subprocessors";
import { outsideEuRefusalStrict } from "../../platform/outside-eu";
import type { Env } from "../../platform/types";
import { chargeWallet, companyCap, MICROS, walletNumbers } from "../payments/wallet";
import { aiToday, capReached, monthCharged, phoneAccount, phoneAccountBySid, priceMicros, subAuthToken, subCreds, todaySpend, type PhoneAccountRow, type PhoneEnv } from "./phone";
import { MIN_BILLED_SECONDS, runCall, type AiSettings, type AiTool, type Outcome, type Socket, type Used } from "./phone-ai-relay";
import { deliverPhoneRequest, type Delivered, type PhoneDelivery } from "./phone-deliver";
import { reserveDailyLimit } from "../../platform/caps";
import { phoneAiOff } from "./phone-ai-gate";
import { alertOwner } from "../../platform/owner-alert";
import { signedByAccount } from "./phone-region";
import { same, twilioSignature } from "./twilio";

/** An app gives the call to an AI with TwiML that begins with what it asks for
 *  (JSON, base64) in a comment: <Response><!--phone-ai eyJ...-->. A platform
 *  that doesn't know it (before this, or rolled back) hands the TwiML to Twilio
 *  as it is, which skips the comment: what the app wrote after it runs (its way
 *  on without AI). Only at the very start, so nothing said or typed by a caller
 *  that ends up further on can ask for one. null: no AI asked */
export function aiAsked(out: Delivered): string | null {
  if (out.status !== 200) return null;
  const m = /^\s*(?:<\?xml[^>]*\?>\s*)?<Response>\s*<!--phone-ai ([A-Za-z0-9+/=]*)-->/.exec(out.body);
  if (!m) return null;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)));
  } catch {
    return ""; // (parseAsk says it doesn't read)
  }
}
/** Under an app's phone address; an app can't use it itself */
export const AI_PATH = "_ai/";

export const AI_VOICE_MODEL = "gpt-live-1.2";
/** Answers with the app's functions, when the voice asks for it */
export const AI_BACKEND_MODEL = "gpt-6-luna";
/** OpenAI's prices in USD (developers.openai.com/api/docs/pricing, 27 Dec
 *  2026): the voice per minute, by the second; the backend per million tokens */
export const AI_PRICE = { voiceMinute: 0.05, input: 0.1, cached: 0.01, output: 0.5 } as const;

/** Only against runaway costs: what an app asks for otherwise is what it gets. */
export const PHONE_AI = {
  /** Without a number from the app */
  minutes: 10,
  atOnce: 2,
  /** The most an app can ask for. An hour is longer than any call an AI
   *  should have; ten at once of an hour is about $33, so a mistake is
   *  stopped by the daily cap first */
  maxMinutes: 60,
  maxAtOnce: 10,
  /** All companies together: our one key at OpenAI */
  maxEverywhere: 50,
  /** An AI again in the same call (after a put-through that failed, say) */
  perCall: 3,
  /** The part of the daily and the month's cap an AI may be started in. The
   *  rest is for the calls themselves: a cap that is reached stops the whole
   *  phone (phone.ts suspendPhone), and the AI must not be what does it */
  capShare: 0.8,
  /** Left in the wallet for the calls, for the same reason */
  keepUsd: 1,
  /** Twilio's spend of today is asked while the caller waits: at most this long */
  spendMs: 1_000,
  /** Times a day a company's apps may ask if an AI could take a call */
  readyPerDay: 1_000,
  /** With less money left than for this, the AI isn't started */
  minSeconds: 60,
  /** Held for the backend's tokens (they cost about $0.002 a minute) */
  backendUsd: 0.02,
  /** From the answer to Twilio to its stream: a notice is spoken in between */
  openMs: 3 * 60_000,
  /** No beat for this long: our server is gone */
  goneMs: 90_000,
  keepDays: 90,
  /** The month's hard limit at OpenAI, all companies together (PHONE_AI_MONTH_USD
   *  changes it), and the parts of it at which we are mailed */
  monthUsd: 50,
  tellAt: [0.8, 0.5],
  /** OpenAI refused the last call this recently: nobody is rung for an AI */
  downMs: 10 * 60_000
} as const;
/** The relay's reasons (phone-ai-relay.ts) when OpenAI takes nobody's calls:
 *  our limit there is reached, the key, or it is down. Not one that an app can
 *  cause for the others, like a voice that doesn't exist */
const REFUSED = `COALESCE(reason LIKE 'the voice couldn_t be reached' OR (reason LIKE 'the voice refused%' AND (reason LIKE '%quota%' OR reason LIKE '%billing%' OR reason LIKE '%rate_limit%' OR reason LIKE '%api_key%')), 0)`;

const STREAM_HOSTS = "https://api.openai.com/v1/live/sessions";

/** What a session cost, at our price, in micro-dollars */
export function aiCost(u: Used): number {
  const usd = (Math.max(0, u.seconds) / 60) * AI_PRICE.voiceMinute + ((Math.max(0, u.input - u.cached) * AI_PRICE.input + u.cached * AI_PRICE.cached + u.output * AI_PRICE.output) / 1e6);
  return priceMicros(usd);
}
const holdFor = (seconds: number) => priceMicros((seconds / 60) * AI_PRICE.voiceMinute + PHONE_AI.backendUsd);

// ---------- What the app asks for ----------

export interface AiAsk extends AiSettings {
  maxSeconds: number;
  atOnce: number;
  /** The app's TwiML before the AI (a notice, the recording's start) */
  before: string;
  hook: string;
  after: string;
}

/** The app's answer read, or what is wrong with it */
export function parseAsk(body: string): AiAsk | { error: string } {
  let j: any;
  try {
    j = JSON.parse(body);
  } catch {
    return { error: "not JSON" };
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return { error: "not an object" };
  const long: string[] = [];
  const text = (key: string, max: number) => {
    const v = j[key] === undefined || j[key] === null ? "" : String(j[key]).trim();
    if (v.length > max) long.push(`${key} is over ${max} characters`);
    return v;
  };
  const number = (key: string, normal: number, max: number) => {
    const n = Number(j[key]);
    return Number.isFinite(n) && n > 0 ? Math.min(n, max) : normal;
  };
  const path = (key: string) => (typeof j[key] === "string" && /^\/[\w./-]{1,100}$/.test(j[key]) && !j[key].startsWith("/_ai") && !j[key].includes("..") && !j[key].includes("//") ? (j[key] as string) : "");
  const ask: AiAsk = {
    instructions: text("instructions", 40_000),
    greeting: text("greeting", 1_000).replace(/<\/?say>/gi, ""),
    listenFirst: j.listenFirst === true,
    voice: /^[a-z]{2,24}$/.test(j.voice) ? j.voice : "marin",
    eagerness: ["low", "medium", "high"].includes(j.eagerness) ? j.eagerness : "medium",
    backend: text("backend", 20_000),
    tools: [],
    voicemail: j.voicemail === true,
    wrapUp: text("wrapUp", 1_000) || "This call has to end in a minute. Tell the caller, round off politely, and offer to take a message.",
    maxSeconds: Math.max(PHONE_AI.minSeconds, Math.round(number("maxMinutes", PHONE_AI.minutes, PHONE_AI.maxMinutes) * 60)),
    atOnce: Math.max(1, Math.floor(number("atOnce", PHONE_AI.atOnce, PHONE_AI.maxAtOnce))),
    before: text("before", 8_000),
    hook: path("hook"),
    after: path("after")
  };
  if (long.length) return { error: long.join(", ") };
  if (!ask.instructions) return { error: "no instructions" };
  if (!ask.hook || !ask.after) return { error: 'hook and after: the app\'s own paths, like "/phone/ai"' };
  const tools = j.tools === undefined ? [] : j.tools;
  if (!Array.isArray(tools) || tools.length > 16 || JSON.stringify(tools).length > 24_000) return { error: "tools: at most 16, 24,000 characters" };
  for (const t of tools) {
    if (!t || !/^[a-z][a-z0-9_]{0,60}$/.test(t.name) || typeof t.description !== "string" || !t.parameters || typeof t.parameters !== "object" || Array.isArray(t.parameters)) return { error: "a tool needs a name (a_b), a description and parameters (JSON schema)" };
    ask.tools.push({ name: t.name, description: t.description, parameters: t.parameters } satisfies AiTool);
  }
  return ask;
}

// ---------- Opening one ----------

type PhoneApp = Pick<PhoneDelivery, "app" | "env">;
interface SessionRow {
  id: string;
  company_id: string;
  user_id: string;
  account_sid: string;
  call_sid: string;
  app: string;
  env: "live" | "preview";
  state: "open" | "live" | "ended" | "charged";
  settings: string | null;
  hook: string;
  after: string;
  max_seconds: number;
  hold_micros: number;
  cost_micros: number;
  seconds: number;
  outcome: Outcome | null;
  reason: string | null;
  created_at: number;
  beat_at: number;
}

const OPEN = `state IN ('open', 'live')`;
const x = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const twiml = (xml: string): Delivered => ({ status: 200, contentType: "text/xml; charset=utf-8", body: `<?xml version="1.0" encoding="UTF-8"?><Response>${xml}</Response>` });
const newId = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Twilio's spend of today that isn't charged yet, in micro-dollars; not
 *  known within spendMs: 0 (the caller waits, and capShare leaves room) */
async function twilioToday(env: Env, row: PhoneAccountRow): Promise<{ all: number; rated: number }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = (async () => {
    const creds = await subCreds(env as PhoneEnv, row);
    const t = creds && (await todaySpend(creds));
    return t ? { all: Math.round(t.usd * MICROS), rated: Math.round((t.usd - t.fees) * MICROS) } : null;
  })().catch(() => null);
  const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), PHONE_AI.spendMs)));
  const got = await Promise.race([read, late]).finally(() => clearTimeout(timer));
  if (!got) console.log("phone ai: today's spend not known in time", row.company_id);
  return got ?? { all: 0, rated: 0 };
}

/** What an AI call of this company may cost now, or why there is none */
async function room(env: Env, row: PhoneAccountRow, maxSeconds: number, now: number): Promise<{ seconds: number; hold: number; walletMost: number; dayMost: number } | { why: string }> {
  const companyId = row.company_id;
  const off = await phoneAiOff(env, companyId);
  if (off) return { why: off };
  if (row.status !== "active") return { why: "the phone is paused" };
  const [noDpa, eu, wallet, held, today, month, cap, twilio] = await Promise.all([
    requireDpaStrict(env.DB, companyId, "openai-voice"),
    outsideEuRefusalStrict(env.DB, companyId, "ai"),
    walletNumbers(env.DB, row.user_id),
    env.DB.prepare(`SELECT COALESCE(SUM(MAX(hold_micros, cost_micros)), 0) AS n FROM phone_ai_session WHERE user_id = ? AND ${OPEN}`).bind(row.user_id).first<{ n: number }>(),
    aiToday(env.DB, companyId, now),
    monthCharged(env.DB, companyId, now),
    companyCap(env.DB, companyId),
    twilioToday(env, row)
  ]);
  if (noDpa) return { why: "this company only uses providers with a data processing agreement, and there is none with OpenAI yet" };
  if (eu) return { why: "the company's owner blocks AI services outside the EU" };
  // What may still be spent on it: the wallet, today's cap and the month's,
  // each less what Twilio's calls of today cost, what other AI calls hold, and
  // what stays for the calls themselves. With less than asked: a shorter call
  const holds = Number(held?.n) || 0;
  const walletMost = wallet.available - twilio.all - PHONE_AI.keepUsd * MICROS;
  const dayMost = row.daily_cap_cents * (MICROS / 100) * PHONE_AI.capShare - twilio.rated;
  const left = Math.min(walletMost - holds, dayMost - today.held * MICROS, cap * MICROS * PHONE_AI.capShare - month - twilio.all - holds);
  const perSecond = holdFor(3600) / 3600 - holdFor(0) / 3600;
  const seconds = Math.min(maxSeconds, Math.floor((left - holdFor(0)) / perSecond));
  if (seconds < PHONE_AI.minSeconds) return { why: walletMost - holds <= left ? "the wallet is too low" : "the phone's spend cap is nearly reached; the rest is for calls without AI" };
  return { seconds, hold: holdFor(seconds), walletMost, dayMost };
}

/** A session for this call, or why not */
async function openSession(env: Env, row: PhoneAccountRow, to: PhoneApp, callSid: string, ask: AiAsk, now = Date.now()): Promise<{ id: string } | { why: string }> {
  const companyId = row.company_id;
  const may = await room(env, row, ask.maxSeconds, now);
  if ("why" in may) return may;
  const { seconds, hold } = may;
  const id = newId();
  const { maxSeconds: _m, atOnce: _a, before: _b, hook, after, ...settings } = ask;
  // Checked again where it is written: two calls at the same moment can't both take the last place or the last money
  const r = await env.DB.prepare(
    `INSERT INTO phone_ai_session (id, company_id, user_id, account_sid, call_sid, app, env, state, settings, hook, after, max_seconds, hold_micros, created_at, beat_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, 'open', ?8, ?9, ?10, ?11, ?12, ?13, ?13
      WHERE (SELECT COUNT(*) FROM phone_ai_session WHERE company_id = ?2 AND ${OPEN}) < ?14
        AND (SELECT COUNT(*) FROM phone_ai_session WHERE ${OPEN}) < ?15
        AND (SELECT COUNT(*) FROM phone_ai_session WHERE company_id = ?2 AND call_sid = ?5) < ?16
        AND NOT EXISTS (SELECT 1 FROM phone_ai_session WHERE company_id = ?2 AND call_sid = ?5 AND ${OPEN})
        AND (SELECT COALESCE(SUM(MAX(hold_micros, cost_micros)), 0) FROM phone_ai_session WHERE user_id = ?3 AND ${OPEN}) <= ?17
        AND (SELECT COALESCE(SUM(CASE WHEN ${OPEN} THEN MAX(hold_micros, cost_micros) ELSE cost_micros END), 0) FROM phone_ai_session WHERE company_id = ?2 AND (created_at >= ?18 OR ${OPEN})) <= ?19`
  )
    .bind(id, companyId, row.user_id, row.account_sid, callSid, to.app, to.env === "production" ? "live" : "preview", JSON.stringify(settings), hook, after, seconds, hold, now, ask.atOnce, PHONE_AI.maxEverywhere, PHONE_AI.perCall, may.walletMost - hold, now - (now % 86_400_000), may.dayMost - hold)
    .run();
  return r.meta?.changes ? { id } : { why: "other AI calls are running" };
}

/** An app asks env.PHONE_URL + "/_ai/ready?atOnce=2": could an AI take a call
 *  now? For one that is about to call someone, so nobody is rung for an AI
 *  that isn't there. It never leaves the platform: the app's outgoing requests
 *  go through AppGateway (apps.ts), which says whose app asks. It opens and
 *  holds nothing. */
export async function aiReady(url: string, env: Env, props: { companyId?: string; tier?: string }, now = Date.now()): Promise<Response> {
  const companyId = String(props.companyId || "");
  let why = "";
  try {
    const atOnce = Math.max(1, Math.min(PHONE_AI.maxAtOnce, Number(new URL(url).searchParams.get("atOnce")) || PHONE_AI.atOnce));
    const card = props.tier === "paid" && !!companyId;
    const row = card ? await phoneAccount(env.DB, companyId) : null;
    // (each time asks Twilio and the database: a count of its own)
    const often = card && !(await reserveDailyLimit(env.DB, `phone_ai_ready:${companyId}`, PHONE_AI.readyPerDay));
    const may = !card ? { why: "it needs a saved card" } : often ? { why: "it was asked too often today" } : row?.account_sid ? await room(env, row, PHONE_AI.minSeconds, now) : { why: "the phone isn't on" };
    if ("why" in may) why = may.why;
    else {
      const n = await env.DB.prepare(`SELECT COUNT(*) AS every, COALESCE(SUM(company_id = ?), 0) AS own FROM phone_ai_session WHERE ${OPEN}`).bind(companyId).first<{ every: number; own: number }>();
      const last = await env.DB.prepare(`SELECT ${REFUSED} AS refused FROM phone_ai_session WHERE created_at >= ? AND outcome IS NOT NULL ORDER BY created_at DESC LIMIT 1`).bind(now - PHONE_AI.downMs).first<{ refused: number }>();
      if (!n || n.own >= atOnce || n.every >= PHONE_AI.maxEverywhere) why = "other AI calls are running";
      else if (last?.refused) why = "the AI can't be reached at the moment, try again in ten minutes";
    }
  } catch (e) {
    console.error("phone ai: ready", companyId, String((e as Error)?.message || e).slice(0, 200));
    why = "it couldn't be checked now";
  }
  return Response.json(why ? { ok: false, why } : { ok: true });
}

/** The app gave the call to an AI (phone-hook.ts): Twilio's answer for it.
 *  When it can't be: what the app wants then, at once. */
export async function answerWithAi(env: Env, row: PhoneAccountRow, to: PhoneApp, form: URLSearchParams | null, answer: Delivered, asked: string, origin: string): Promise<Delivered> {
  const callSid = form?.get("CallSid") || "";
  const ask = parseAsk(asked);
  let why = "error" in ask ? `the app's answer: ${ask.error}` : !/^CA[0-9a-f]{32}$/i.test(callSid) || form?.get("AccountSid") !== row.account_sid ? "not a call" : "";
  if (!why && !("error" in ask)) {
    try {
      const s = await openSession(env, row, to, callSid, ask);
      if ("id" in s) {
        const base = `${origin}/api/phone/${encodeURIComponent(row.company_id)}/${to.app}/${to.env === "production" ? "live" : "preview"}/${AI_PATH}${s.id}`;
        const after = x(`${base}/after`);
        // (the Redirect: should Twilio go on without asking the action)
        return twiml(`${ask.before}<Connect action="${after}"><Stream url="${x(base.replace(/^http/, "ws"))}/stream"/></Connect><Redirect method="POST">${after}</Redirect>`);
      }
      why = s.why;
    } catch (e) {
      console.error("phone ai: not opened", row.company_id, String((e as Error)?.message || e).slice(0, 200));
      why = "it couldn't be started";
    }
  }
  console.log("phone ai: off", row.company_id, to.app, why);
  if ("error" in ask) {
    // Where the app wants its call back isn't known for sure: only a path that reads right
    let after = "";
    try {
      after = String(JSON.parse(asked)?.after || "");
    } catch {
      // not JSON
    }
    if (!/^\/[\w/-]{1,100}$/.test(after) || after.startsWith("/_ai")) return plain(answer);
    return withoutAi(await deliverPhoneRequest(env, row.company_id, row.account_sid!, afterRequest(to, after, form, "off", why)));
  }
  return withoutAi(await deliverPhoneRequest(env, row.company_id, row.account_sid!, afterRequest(to, ask.after, form, "off", why)));
}

const sorry = () => twiml("<Say>Sorry, we can't take your call right now. Please try again later.</Say><Hangup/>");
/** The app's TwiML without its question for an AI: the call's own way on */
const plain = (out: Delivered): Delivered => {
  const body = out.body.replace(/<!--phone-ai [A-Za-z0-9+/=]*-->/, "");
  return /<Response>\s*<[A-Za-z]/.test(body) ? { ...out, contentType: "text/xml; charset=utf-8", body } : sorry();
};
/** No AI again straight after one that couldn't be: a call would go round */
const withoutAi = (out: Delivered): Delivered => (aiAsked(out) === null ? out : plain(out));

function afterRequest(to: PhoneApp, path: string, form: URLSearchParams | null, outcome: Outcome, reason: string): PhoneDelivery {
  const f = new URLSearchParams(form ?? "");
  f.set("AiOutcome", outcome);
  f.set("AiReason", reason);
  return { ...to, method: "POST", path, query: "", contentType: "application/x-www-form-urlencoded", body: f.toString() };
}

const sessionOf = (db: D1Database, id: string) => (/^[0-9a-f]{64}$/.test(id) ? db.prepare(`SELECT * FROM phone_ai_session WHERE id = ?`).bind(id).first<SessionRow>() : Promise.resolve(null));

/** Twilio asks what comes after the AI (its signature is checked already):
 *  the request for the app, or false when there is no such session. */
export async function aiAfter(env: Env, row: PhoneAccountRow, to: PhoneApp, rest: string, form: URLSearchParams | null): Promise<PhoneDelivery | false> {
  const [, id, what] = rest.split("/");
  const s = what === "after" && form ? await sessionOf(env.DB, id) : null;
  if (!s || s.account_sid !== row.account_sid || s.call_sid !== form!.get("CallSid") || s.app !== to.app || (s.env === "live") !== (to.env === "production")) return false;
  // Still open: the stream never came. Live without an outcome: our server went
  if (s.state === "open") await settle(env, s, { seconds: 0, input: 0, cached: 0, output: 0 }, "failed", "the stream didn't start");
  return afterRequest(to, s.after, form, s.outcome ?? "failed", s.reason ?? "the AI broke off");
}

// ---------- The call itself ----------

/** Twilio signs a stream's address as it was given; whether with the last
 *  slash its library adds isn't written down, so both are taken */
async function signedStream(token: string, request: Request): Promise<boolean> {
  const signature = request.headers.get("x-twilio-signature");
  if (!signature) return false;
  const u = new URL(request.url);
  for (const scheme of ["wss:", "https:"]) for (const end of ["", "/"]) if (same(await twilioSignature(token, `${scheme}//${u.host}${u.pathname}${end}`), signature)) return true;
  return false;
}

async function dialOpenAi(env: Env): Promise<Socket> {
  const res = await fetch(STREAM_HOSTS, { headers: { Upgrade: "websocket", Authorization: `Bearer ${env.OPENAI_VOICE_KEY}` }, redirect: "manual" });
  const ws = (res as { webSocket?: WebSocket | null }).webSocket;
  if (!ws) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`OpenAI answered ${res.status}`);
  }
  ws.accept();
  return ws as unknown as Socket;
}
/** Tests put a pretended voice here */
export const voiceDoor = { dial: dialOpenAi };

const median = (a: number[]) => (a.length ? [...a].sort((p, q) => p - q)[Math.floor((a.length - 1) / 2)] : null);

/** /_ai/<id>/stream: Twilio's sound of the call */
export async function aiStream(request: Request, env: Env, waitUntil: (p: Promise<unknown>) => void): Promise<Response> {
  const at = new URL(request.url).pathname.split("/");
  const no = (status: number) => new Response(null, { status });
  if (request.method !== "GET" || at.length !== 9 || at[6] !== "_ai" || at[8] !== "stream") return no(404);
  const s = await sessionOf(env.DB, at[7]);
  if (!s || s.state !== "open" || s.app !== at[4] || s.env !== at[5] || s.created_at < Date.now() - PHONE_AI.openMs) return no(404);
  const row = await phoneAccountBySid(env.DB, s.account_sid);
  if (!row || !(await signedByAccount(env, row.account_sid, await subAuthToken(env as PhoneEnv, row), (token) => signedStream(token, request)))) return no(403);
  if (row.status !== "active" || (await phoneAiOff(env, s.company_id))) return no(403);
  // Once: whoever is first has it
  const took = await env.DB.prepare(`UPDATE phone_ai_session SET state = 'live', settings = NULL, beat_at = ? WHERE id = ? AND state = 'open'`).bind(Date.now(), s.id).run();
  if (!took.meta?.changes || !s.settings) return no(409);
  const pair = new WebSocketPair();
  pair[1].accept();
  waitUntil(talk(env, s, pair[1] as unknown as Socket, waitUntil));
  return new Response(null, { status: 101, webSocket: pair[0] });
}

const ENDING_MS = 1_000;
/** After these the call is over; after any other it goes on (put through, voicemail) */
const CALL_OVER: readonly Outcome[] = ["caller", "goodbye", "silence", "voicemail"];

/** Exported for the tests */
export async function talk(env: Env, s: SessionRow, phone: Socket, waitUntil: (p: Promise<unknown>) => void): Promise<void> {
  const to: PhoneApp = { app: s.app, env: s.env === "live" ? "production" : "preview" };
  const tell = (event: Record<string, unknown>) =>
    deliverPhoneRequest(env, s.company_id, s.account_sid, { ...to, method: "POST", path: s.hook, query: "", contentType: "application/json", body: JSON.stringify({ CallSid: s.call_sid, AccountSid: s.account_sid, ...event }) });
  const r = await runCall({
    phone,
    dial: () => voiceDoor.dial(env),
    model: env.PHONE_AI_MODEL || AI_VOICE_MODEL,
    backendModel: AI_BACKEND_MODEL,
    settings: JSON.parse(s.settings!) as AiSettings,
    pin: { callSid: s.call_sid, accountSid: s.account_sid },
    maxSeconds: s.max_seconds,
    app: async (name, args) => {
      const out = await tell({ event: "tool", name, args });
      if (out.status !== 200) throw new Error(`the app answered ${out.status}`);
      const j = JSON.parse(out.body) as { result?: unknown; close?: unknown };
      return { result: j?.result ?? null, close: j?.close === true };
    },
    beat: (used) =>
      waitUntil(
        env.DB.prepare(`UPDATE phone_ai_session SET beat_at = ?, seconds = ?, cost_micros = ? WHERE id = ? AND state = 'live'`)
          .bind(Date.now(), used.seconds, aiCost(used), s.id)
          .run()
          .catch((e) => console.error("phone ai: beat", String(e).slice(0, 120)))
      ),
    // How it ended is written down first: Twilio asks for it as soon as the stream closes
    // (a slow database: the caller waits a second for it, not longer)
    ending: (outcome, reason) =>
      waitUntil(
        Promise.race([
          env.DB.prepare(`UPDATE phone_ai_session SET outcome = ?, reason = ? WHERE id = ? AND state = 'live'`)
            .bind(outcome, reason, s.id)
            .run()
            .catch((e) => console.error("phone ai: outcome", String(e).slice(0, 120))),
          new Promise((r) => setTimeout(r, ENDING_MS))
        ]).finally(() => {
            try {
              phone.close(1000, "done");
            } catch {
              // closed already
            }
          })
      )
  });
  const speed = { readyMs: r.readyMs, replies: r.delays.length, medianMs: median(r.delays), maxMs: r.delays.length ? Math.max(...r.delays) : null };
  // How fast it felt, for us: no words, no numbers
  console.log("phone ai: call", JSON.stringify({ company: s.company_id, outcome: r.outcome, reason: r.reason, seconds: Math.round(r.used.seconds), ...speed, delays: r.delays.slice(0, 60) }));
  // (its own waitUntil: after a hang-up this request has 30 seconds left)
  const rest = Promise.all([
    settle(env, s, r.used, r.outcome, r.reason, speed).catch((e) => console.error("phone ai: not settled yet", String(e).slice(0, 200))),
    ended(tell, { outcome: r.outcome, reason: r.reason, seconds: Math.round(r.used.seconds), transcript: r.lines, speed })
  ]);
  waitUntil(rest);
  await rest;
}

/** The app hears how it went, with the text: tried three times. The text is nowhere else, so then it is gone. */
async function ended(tell: (e: Record<string, unknown>) => Promise<Delivered>, what: Record<string, unknown>): Promise<boolean> {
  for (const wait of [0, 2_000, 6_000]) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    const out = await tell({ event: "ended", ...what });
    if (out.status >= 200 && out.status < 300) return true;
  }
  console.error("phone ai: the app didn't take the end of a call");
  return false;
}

// ---------- The money ----------

interface Speed {
  readyMs: number | null;
  replies: number;
  medianMs: number | null;
  maxMs: number | null;
}

/** The session ends and is charged, once: the first that comes counts. */
async function settle(env: Env, s: SessionRow, used: Used, outcome: Outcome, reason: string, speed?: Speed, now = Date.now()): Promise<boolean> {
  const cost = Math.max(aiCost(used), s.cost_micros);
  const r = await env.DB.prepare(
    `UPDATE phone_ai_session SET state = 'ended', settings = NULL, cost_micros = ?2, seconds = ?3, tokens = ?4, outcome = COALESCE(outcome, ?5), reason = COALESCE(reason, ?6),
            ready_ms = ?7, replies = ?8, reply_ms = ?9, reply_max_ms = ?10, ended_at = ?11 WHERE id = ?1 AND ${OPEN}`
  )
    .bind(s.id, cost, used.seconds, JSON.stringify([used.input, used.cached, used.output]), outcome, reason, speed?.readyMs ?? null, speed?.replies ?? null, speed?.medianMs ?? null, speed?.maxMs ?? null, now)
    .run();
  if (!r.meta?.changes) return false;
  await charge(env, { ...s, cost_micros: cost, seconds: used.seconds }, now);
  // The cap counts both: Twilio's part is read now, not at the next check.
  // Not when the call goes on: it would end while it is put through (the
  // 15-minute check comes soon enough)
  if (cost && CALL_OVER.includes(outcome)) await capReached(env as PhoneEnv, s.company_id, now, "phone_ai").catch(() => {});
  return true;
}

/** Booked under the session's own ref, so a second time books nothing */
async function charge(env: Env, s: Pick<SessionRow, "id" | "user_id" | "company_id" | "cost_micros" | "seconds">, now: number): Promise<void> {
  if (s.cost_micros > 0) {
    // (the ref without the id's secret part: it is in the owner's export)
    await chargeWallet(env.DB, { userId: s.user_id, companyId: s.company_id, kind: "phone", micros: s.cost_micros, ref: `phone:ai:${s.id.slice(0, 32)}`, note: `AI on the phone, ${Math.ceil(s.seconds)} seconds`, day: new Date(now).toISOString().slice(0, 10), prepaid: false, now });
  }
  await env.DB.prepare(`UPDATE phone_ai_session SET state = 'charged' WHERE id = ? AND state = 'ended'`).bind(s.id).run();
}

/** One key and one limit at OpenAI for all companies: when it is reached every
 *  AI stops, and calls ring or go to voicemail. So we are mailed before that,
 *  and when OpenAI refuses calls. */
async function tellUs(env: Env, now: number): Promise<void> {
  const month = new Date(now).toISOString().slice(0, 7);
  const recent = now - 30 * 60_000;
  const r = await env.DB.prepare(
    `SELECT COALESCE(SUM(CASE WHEN created_at >= ?1 THEN cost_micros END), 0) AS micros, COALESCE(SUM(created_at >= ?2 AND ${REFUSED}), 0) AS refused FROM phone_ai_session WHERE created_at >= MIN(?1, ?2)`
  )
    .bind(Date.parse(`${month}-01T00:00:00Z`), recent)
    .first<{ micros: number; refused: number }>();
  if (!r) return;
  const limit = Number(env.PHONE_AI_MONTH_USD) > 0 ? Number(env.PHONE_AI_MONTH_USD) : PHONE_AI.monthUsd;
  // What we charged, less our mark-up: what OpenAI counts
  const spent = r.micros / priceMicros(1);
  const part = PHONE_AI.tellAt.find((p) => spent >= limit * p);
  if (part) {
    await alertOwner(
      env,
      `phone_ai_month:${month}:${limit}:${part}`,
      `AI on the phone: $${spent.toFixed(2)} of $${limit} at OpenAI this month`,
      `<p>The AI calls of all companies together cost $${spent.toFixed(2)} at OpenAI in ${month}. At $${limit} OpenAI refuses every company's calls until next month; they then ring or go to voicemail.</p><p>Raise the limit of the project at OpenAI, then set PHONE_AI_MONTH_USD to the same.</p>`,
      40 * 86_400_000
    );
  }
  if (r.refused) {
    await alertOwner(
      env,
      "phone_ai_refused",
      "AI on the phone: OpenAI refuses calls",
      `<p>OpenAI didn't take ${r.refused} AI call${r.refused === 1 ? "" : "s"} in the last half hour. Incoming calls rang on or went to voicemail; the AI calls nobody for ten minutes after each.</p><p>Look at the limit and the key of the project at OpenAI, and in the logs for "phone ai: no voice". To stop the AI for everybody: empty PHONE_AI_COMPANIES.</p>`
    );
  }
}

/** Every 15 minutes (worker.ts): sessions whose stream never came, calls that
 *  broke off with our server (charged to their last beat, the app told), and
 *  charges that failed. */
export async function phoneAiTick(env: Env, now = Date.now()): Promise<number> {
  const list = async (where: string, ...args: unknown[]) => (await env.DB.prepare(`SELECT * FROM phone_ai_session WHERE ${where} LIMIT 100`).bind(...args).all<SessionRow>()).results ?? [];
  let n = 0;
  try {
    for (const s of await list(`state = 'open' AND created_at < ?`, now - PHONE_AI.openMs)) if (await settle(env, s, { seconds: 0, input: 0, cached: 0, output: 0 }, "failed", "the stream didn't start", undefined, now)) n++;
    for (const s of await list(`state = 'live' AND beat_at < ?`, now - PHONE_AI.goneMs)) {
      // Beats come every 20 seconds: at least what a started session costs
      const used = { seconds: Math.max(MIN_BILLED_SECONDS, s.seconds), input: 0, cached: 0, output: 0 };
      if (!(await settle(env, s, used, "failed", "the AI broke off", undefined, now))) continue;
      n++;
      await deliverPhoneRequest(env, s.company_id, s.account_sid, {
        app: s.app,
        env: s.env === "live" ? "production" : "preview",
        method: "POST",
        path: s.hook,
        query: "",
        contentType: "application/json",
        body: JSON.stringify({ CallSid: s.call_sid, AccountSid: s.account_sid, event: "ended", outcome: s.outcome ?? "failed", reason: "the AI broke off", seconds: Math.round(used.seconds), transcript: [] })
      });
    }
    for (const s of await list(`state = 'ended'`)) await charge(env, s, now);
    await tellUs(env, now).catch((e) => console.error("phone ai: the month's cost not read", String(e).slice(0, 120)));
    await env.DB.prepare(`DELETE FROM phone_ai_session WHERE state = 'charged' AND created_at < ?`).bind(now - PHONE_AI.keepDays * 86_400_000).run();
  } catch (e) {
    // Before migration 0211
    if (!/no such table/i.test(String((e as Error)?.message ?? e))) throw e;
  }
  return n;
}
