// What deployApp and AppGateway say about the free limits (small worker
// apps without a saved card, 16 Dec 2026; review of #704): words only, so
// in the second part (late.ts), not where every app is served.
import { ALL_BRANDS } from "../../platform/brand";
import type { Env } from "../../platform/types";
import { turnstileKeys } from "../email/list-door";
import { companySink, sendReport } from "../../platform/usage";
import { APP_DAILY_REQUESTS, APP_FREE_CPU_MS, APP_OBJECT_LIMITS, type AppEnv, type CapturedLog } from "./app-serve";

type GatewayProps = { companyId?: string; app?: string; env?: AppEnv };

/** A refused fetch of a free app is said in its log at most this often
 *  (per app environment and isolate) */
const FREE_REFUSED_SAY_MS = 3600_000;
const freeRefusedSaid = new Map<string, number>();

/** The app's log hears once in a while that its fetches are refused for
 *  want of a card (an app whose company had a card keeps running, with
 *  403s where it fetches). */
export function sayFreeRefused(env: Env, props: GatewayProps, host: string, waitUntil: (p: Promise<unknown>) => void) {
  const companyId = props.companyId;
  if (!companyId || !props.app) return;
  const appEnv: AppEnv = props.env === "production" ? "production" : "preview";
  const key = `${companyId}:${props.app}:${appEnv}`;
  const now = Date.now();
  if (now - (freeRefusedSaid.get(key) || 0) < FREE_REFUSED_SAY_MS) return;
  if (freeRefusedSaid.size > 10_000) freeRefusedSaid.clear();
  freeRefusedSaid.set(key, now);
  const sink = companySink(env);
  if (!sink(companyId)) return;
  const text = `Outgoing requests are refused (fetch to ${host.slice(0, 100)}: 403): the company has no saved card with a monthly top-up or auto-recharge. The app runs; what it fetches doesn't. Said at most once an hour.`;
  waitUntil(sendReport(() => sink(companyId)!, { requests: 0, logs: [{ app: String(props.app), env: appEnv, lines: [{ at: now, level: "warn", text, status: 403 } as CapturedLog] }], errors: [], hits: [], usage: [] }).catch(() => {}));
}

/** deployApp without the card gate: what runs free and what a saved card
 *  adds, before the agent works around a limit it read about */
export const FREE_PLAN_NOTE =
  `Without a saved card (a monthly top-up or auto-recharge) a small worker app runs free: index.js with one database (class App, ${APP_OBJECT_LIMITS.free.soft / 1024 / 1024} MB), ${APP_FREE_CPU_MS} ms of CPU per request, ${APP_DAILY_REQUESTS.free.toLocaleString("en-US")} requests a day for all the owner's free companies together (past it the website's pages are served from their files), AI in the app with Workers AI's own models (env.AI, ids starting with @cf/, text and images, no API key) within the free daily allowance. No alarms or WebSockets. A saved card adds outgoing requests (fetch), email, payments, sign-in, scheduled jobs, Claude, GPT and Gemini (env.AI), more Durable Objects, more CPU and the rest. If the app needs one of these, ask the founder once to add one (whoami autoCharge; walletSettings monthlyTopUp) before building around it, e.g. with an AI model that runs in the visitor's browser or an API key in the page.`;

/** deployApp of a static site with a form that posts to /signup: static
 *  sign-ups are phased out (static-signups.ts is frozen), so the founder's
 *  AI moves the site to the signup-form recipe, a worker app that runs free. */
export const STATIC_SIGNUP_NUDGE =
  "This static site's form posts to /signup, where OpenPolsia saves sign-ups for static sites: that is being phased out. Make the site a small worker app with its own /signup (skill start-my-business, signup-form.md; it runs without a card) and copy the sign-ups across as that recipe says.";
const SIGNUP_FORM = /<form\b[^>]*\baction\s*=\s*["']?(?:https?:\/\/[^"'\s>\/]+)?\/signup\/?(?:[?#][^"'\s>]*)?["'\s>]/i;
/** A static version's HTML has a form that posts to /signup. */
export function postsToSignup(files: { path: string; content: string }[]): boolean {
  return files.some((f) => /\.html?$/i.test(f.path) && SIGNUP_FORM.test(f.content));
}
const NEWSLETTER_BOX = /<input\b[^>]*\bname\s*=\s*["']?newsletter\b/i;
/** deployApp's nudge for a static site whose form posts to /signup. Held
 *  back for a form with a newsletter box while our Turnstile widget has no
 *  keys: without a card the recipe's box needs that check, so the move
 *  would stop its confirmations. */
export function signupNudge(files: { path: string; content: string }[], env: Partial<Env> | undefined): { signupForm?: string } {
  if (!postsToSignup(files)) return {};
  const checkOn = ALL_BRANDS.some((b) => !!turnstileKeys(env ?? {}, b));
  if (!checkOn && files.some((f) => /\.html?$/i.test(f.path) && NEWSLETTER_BOX.test(f.content))) return {};
  return { signupForm: STATIC_SIGNUP_NUDGE };
}

/** A worker app's code that fetches a web address: without a saved card
 *  that part answers 403 (AppGateway); deployApp says so at once. */
export const FREE_FETCH_NOTE =
  "This app's code fetches web addresses: without a saved card (a monthly top-up or auto-recharge) each such request gets a 403 (the app runs; that part doesn't, and appLogs says so). Ask the founder to add one, or leave the fetch out.";
const FETCHES_WEB = /\bfetch\s*\(\s*[`'"]https?:\/\//;
export function fetchesWeb(files: { path: string; content: string }[]): boolean {
  return files.some((f) => /\.(m?js|ts)$/i.test(f.path) && FETCHES_WEB.test(f.content));
}
/** deployApp's note for free worker code that fetches */
export const fetchNote = (files: { path: string; content: string }[]): { fetchRefused?: string } => (fetchesWeb(files) ? { fetchRefused: FREE_FETCH_NOTE } : {});
