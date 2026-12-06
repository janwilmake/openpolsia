// Sign-up forms on static sites (Jan, 6 December 2026: on every plan,
// the free one included). A form on a static app (or on the website while
// it is served as files: a worker website without the plan) that posts to
// /signup is answered by OpenPolsia itself, as handleSignup (app-runtime.ts)
// answers it in a worker app: the same fields, honeypots, ?ref tag, thank-you
// page or JSON, and the newsletter box with its double opt-in and Turnstile
// (newsletter.ts, unchanged). The sign-up is stored in the company DO
// (static_signup), not in an app database: queryAppDb and whoami read it
// from there (apps.ts).
//
// Limits, against spam and abuse (a static site has no code of its own):
// - honeypot fields (_gotcha, _hp, hp, honeypot, website_url): thanked, not stored;
// - 5 sign-ups per visitor (IP, hashed with the day and a secret) and day;
// - per company and UTC day: 50 on the free plan, 500 on a paid one;
// - per company in all: 500 on the free plan, 5,000 on a paid one (a full
//   list says so to the visitor; the founder sees full in queryAppDb);
// - Turnstile: a form that carries OpenPolsia's widget token on an apps
//   domain where the widget is on must pass it (a robot is refused); a
//   form without the widget relies on the limits above.
// One row per email address per app and environment; a repeat is thanked
// and not counted.
import type { Env } from "../../platform/types";
import { escapeHtml } from "../../platform/types";
import { sha256Hex } from "../../platform/encode";
import { isSignupRequest, type AppEnv, type Tier } from "./app-serve";
import { handleListApi, LIST_API_HOST, turnstileRequired, verifyTurnstile } from "../email/newsletter";

export { isSignupRequest };

export const STATIC_SIGNUP_LIMITS = {
  total: { free: 500, paid: 5000 },
  perDay: { free: 50, paid: 500 },
  perVisitorPerDay: 5,
  /** Rows queryAppDb returns for a static app */
  read: 200
} as const;

const HONEYPOTS = ["_gotcha", "_hp", "hp", "honeypot", "website_url"];
const TURNSTILE_FIELD = "cf-turnstile-response";
const YES = ["yes", "on", "true", "1"];
const SIGNUP_HEADER = "x-openpolsia-signup";

export const STATIC_SIGNUP_SQL = [
  `CREATE TABLE IF NOT EXISTS static_signup (id INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT NOT NULL, env TEXT NOT NULL, email TEXT NOT NULL,
     name TEXT, message TEXT, fields TEXT NOT NULL DEFAULT '{}', page TEXT, ref TEXT, created_at TEXT NOT NULL, UNIQUE (app, env, email))`,
  `CREATE TABLE IF NOT EXISTS static_signup_limit (day TEXT NOT NULL, key TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, key))`
];

/** One sign-up as it is stored. */
export interface StaticSignup {
  email: string;
  name: string | null;
  message: string | null;
  fields: Record<string, string>;
  page: string | null;
  ref: string | null;
}

export type StaticSignupAnswer = { ok: true; added: boolean } | { ok: false; error: string; status: number };

interface Sql {
  exec(query: string, ...bindings: unknown[]): Iterable<any> & { toArray?(): any[] };
}
const rows = (sql: Sql, q: string, ...b: unknown[]) => [...sql.exec(q, ...b)] as any[];

/** In the company DO: store one sign-up within the limits. */
export function storeStaticSignup(sql: Sql, app: string, env: AppEnv, tier: Tier, s: StaticSignup, visitor: string, now = new Date()): StaticSignupAnswer {
  for (const q of STATIC_SIGNUP_SQL) sql.exec(q);
  const day = now.toISOString().slice(0, 10);
  sql.exec("DELETE FROM static_signup_limit WHERE day < ?", day);
  // A repeat of the same address: thanked, nothing counted
  if (rows(sql, "SELECT 1 FROM static_signup WHERE app = ? AND env = ? AND email = ?", app, env, s.email).length) return { ok: true, added: false };
  const take = (key: string, max: number) => {
    sql.exec("INSERT INTO static_signup_limit (day, key, n) VALUES (?, ?, 0) ON CONFLICT(day, key) DO NOTHING", day, key);
    return rows(sql, "UPDATE static_signup_limit SET n = n + 1 WHERE day = ? AND key = ? AND n < ? RETURNING n", day, key, max).length > 0;
  };
  if (!take(`v:${visitor}`, STATIC_SIGNUP_LIMITS.perVisitorPerDay)) return { ok: false, error: "Too many sign-ups, please try again tomorrow.", status: 429 };
  const total = Number(rows(sql, "SELECT COUNT(*) AS n FROM static_signup")[0]?.n) || 0;
  if (total >= STATIC_SIGNUP_LIMITS.total[tier]) return { ok: false, error: "Sign-ups are closed for now. Please try again later.", status: 507 };
  if (!take("company", STATIC_SIGNUP_LIMITS.perDay[tier])) return { ok: false, error: "Too many sign-ups today, please try again tomorrow.", status: 429 };
  const added = rows(
    sql,
    "INSERT INTO static_signup (app, env, email, name, message, fields, page, ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(app, env, email) DO NOTHING RETURNING id",
    app,
    env,
    s.email,
    s.name,
    s.message,
    JSON.stringify(s.fields),
    s.page,
    s.ref,
    now.toISOString()
  ).length > 0;
  return { ok: true, added };
}

/** The sign-ups of an app environment, newest first (queryAppDb, whoami). */
export function readStaticSignups(sql: Sql, app: string, env: AppEnv, limit: number = STATIC_SIGNUP_LIMITS.read): { total: number; rows: Record<string, unknown>[] } {
  try {
    const total = Number(rows(sql, "SELECT COUNT(*) AS n FROM static_signup WHERE app = ? AND env = ?", app, env)[0]?.n) || 0;
    const list = rows(sql, "SELECT email, name, message, fields, page, ref, created_at FROM static_signup WHERE app = ? AND env = ? ORDER BY id DESC LIMIT ?", app, env, limit);
    return { total, rows: list.map((r) => ({ ...r })) };
  } catch {
    return { total: 0, rows: [] }; // no table yet
  }
}

/** The company's stored sign-ups in all (the free plan's cap counts them all). */
export function staticSignupCount(sql: Sql): number {
  try {
    return Number(rows(sql, "SELECT COUNT(*) AS n FROM static_signup")[0]?.n) || 0;
  } catch {
    return 0;
  }
}

/** An app's sign-ups go with it (its purge from the trash). */
export function deleteStaticSignups(sql: Sql, app: string): void {
  try {
    sql.exec("DELETE FROM static_signup WHERE app = ?", app);
  } catch {}
}

// ---------- The visitor's request (edge or company DO) ----------

const clean = (v: unknown, max: number) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);

/** A thank-you or error page with a link back to the form's page. */
function signupPage(status: number, title: string, text: string, back: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head>` +
      `<body style="font-family:system-ui,sans-serif;max-width:560px;margin:15vh auto;padding:0 16px;color:#222"><h1 style="font-size:22px">${escapeHtml(title)}</h1><p style="color:#555">${escapeHtml(text)}</p><p><a href="${escapeHtml(back)}">Back</a></p></body></html>`,
    { status, headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" } }
  );
}

export interface StaticSignupDeps {
  env: Partial<Env>;
  companyId: string;
  app: string;
  appEnv: AppEnv;
  /** Stores it in the company DO (appStaticSignup) */
  store(s: StaticSignup, visitor: string): Promise<StaticSignupAnswer>;
  /** The newsletter box (newsletter.ts handleListApi); by default the list API in this worker */
  list?(body: Record<string, unknown>): Promise<string>;
}

/** POST /signup on a static site: as handleSignup answers it in a worker app. */
export async function handleStaticSignup(request: Request, d: StaticSignupDeps): Promise<Response> {
  const url = new URL(request.url);
  const isJson = (request.headers.get("content-type") || "").includes("application/json");
  let back = "/";
  let page: string | null = null;
  let tag: string | null = null;
  try {
    const r = new URL(request.headers.get("referer") || "");
    if (r.host === url.host) {
      back = r.pathname + r.search;
      page = r.pathname.slice(0, 200);
      tag = r.searchParams.get("ref");
    }
  } catch {}
  const answer = (ok: boolean, text: string, status?: number, extra?: Record<string, unknown>) =>
    isJson
      ? Response.json(ok ? { ok: true, ...(extra || {}) } : { error: text }, { status: status || (ok ? 200 : 400) })
      : signupPage(status || (ok ? 200 : 400), ok ? "Thanks" : "Sign-up", text, back);

  const raw = await request.text().catch(() => "");
  if (raw.length > 32_768) return answer(false, "This form is too large.", 413);
  const fields: Record<string, string> = {};
  if (isJson) {
    let b: unknown = {};
    try {
      b = JSON.parse(raw);
    } catch {}
    if (b && typeof b === "object" && !Array.isArray(b)) for (const k of Object.keys(b).slice(0, 30)) if (typeof (b as any)[k] === "string") fields[k] = (b as any)[k];
  } else {
    for (const [k, v] of new URLSearchParams(raw)) if (Object.keys(fields).length < 30) fields[k] = v;
  }
  const keys = Object.keys(fields);
  const pick = (test: (k: string) => boolean) => {
    const k = keys.find(test);
    return k ? String(fields[k]).trim() : "";
  };
  if (keys.some((k) => HONEYPOTS.includes(k.toLowerCase()) && String(fields[k]).trim())) return answer(true, "Thanks! You're on the list.");
  const email = pick((k) => /email/i.test(k)).toLowerCase();
  if (email.length > 254 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(email)) return answer(false, "Please enter a valid email address.");
  const name = pick((k) => /name/i.test(k) && !/email/i.test(k)).slice(0, 100);
  const message = pick((k) => /message|msg|comment/i.test(k)).slice(0, 1000);
  const extra: Record<string, string> = {};
  for (const k of keys) {
    if (/email/i.test(k) || HONEYPOTS.includes(k.toLowerCase()) || k === TURNSTILE_FIELD || (name && /name/i.test(k)) || (message && /message|msg|comment/i.test(k))) continue;
    extra[k.slice(0, 50)] = String(fields[k]).slice(0, 500);
  }
  // OpenPolsia's Turnstile widget, when the form has it on our apps domain
  const token = String(fields[TURNSTILE_FIELD] || "").trim();
  if (token && turnstileRequired(d.env, url.host) && (await verifyTurnstile(d.env, token, url.host)) !== "ok") {
    return answer(false, "Please tick \"I'm not a robot\" and send the form again.");
  }
  const day = new Date().toISOString().slice(0, 10);
  const visitor = (await sha256Hex(`static-signup|${d.env.BETTER_AUTH_SECRET || ""}|${day}|${request.headers.get("cf-connecting-ip") || ""}`)).slice(0, 32);
  const ref = tag && /^[a-z0-9][a-z0-9._-]{0,39}$/i.test(tag) ? tag.toLowerCase() : null;
  const stored = await d.store({ email, name: name || null, message: message || null, fields: extra, page, ref }, visitor);
  if (!stored.ok) return answer(false, stored.error, stored.status);

  // The newsletter box: as in a worker app (newsletter.ts); never refuses the sign-up
  let listed: string | null = null;
  if (YES.includes(String(fields.newsletter || "").trim().toLowerCase())) {
    const body = { email, newsletter: true, form: clean(fields.form, 60), page, ref, consent: clean(fields.consent, 300), host: url.host, token: token.slice(0, 4096) };
    try {
      listed = d.list
        ? await d.list(body)
        : String(
            ((await (
              await handleListApi(
                new Request(`https://${LIST_API_HOST}/subscribe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
                d.env as Env,
                { companyId: d.companyId, app: d.app, env: d.appEnv }
              )
            ).json()) as { newsletter?: string }).newsletter || "unavailable"
          );
    } catch {
      listed = "unavailable";
    }
  }
  const THANKS: Record<string, string> = {
    pending: "Thanks! Check your inbox and confirm your subscription (the email may take a few minutes).",
    robot: "Thanks, you're signed up. For the newsletter, tick \"I'm not a robot\" and send the form again.",
    unavailable: "Thanks, you're signed up. The newsletter confirmation couldn't be sent right now: please try again later."
  };
  const res = answer(true, (listed && THANKS[listed]) || "Thanks! You're on the list.", 200, listed ? { newsletter: listed } : undefined);
  if (stored.added) res.headers.set(SIGNUP_HEADER, "1");
  return res;
}
