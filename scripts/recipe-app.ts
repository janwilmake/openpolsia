// Shared by the tests of the recipe templates in skills/ (grow's short
// links, survey, waitlist and customer list; add-support; the shop,
// bookkeeping and the brand kit): a recipe's files exactly as the skill
// serves them ("## apps/<app>/<file>" and its code block), deployed to a
// company's preview with scripts/app-fakes.ts (the app code really runs;
// the Worker Loader, AppHosts and SQLite are fakes), requests to it, its
// database, logs and crons, Stripe's webhook, the platform's sign-in
// (handleAuth), and Resend, Stripe's API (a handler per test), env.AI,
// env.BROWSER and env.FILES faked.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fakeCompany, hostControlOf } from "./app-fakes";
import { readAppLogs } from "../src/capabilities/hosting/app-logs";
import { AppGateway } from "../src/capabilities/hosting/apps";
import { APP_AUTH_API_HOST, resetAppAuthOnCache } from "../src/capabilities/hosting/app-auth";
import { STRIPE_API_HOST, stripeSignatureHeader } from "../src/capabilities/payments/stripe-connect";
import { saveSecret } from "../src/platform/secrets";

let passed = 0;
let failed = 0;
export async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}
export function done() {
  console.log(`\n${passed} passed, ${failed} failed`);
  // Timers of the fakes (a cron run's timeout) would keep Node waiting
  process.exit(failed ? 1 : 0);
}

export const ROOT = process.env.OP_ROOT || process.cwd();
export const skillFile = (skill: string, f: string) => readFileSync(join(ROOT, "skills", skill, f), "utf8");

/** A recipe's files, as the skill serves them: each "## apps/<app>/<file>" heading and its code block */
export function recipeFiles(skill: string, f: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of skillFile(skill, f).matchAll(/^## apps\/[^/\s]+\/(\S+)\n\n```[a-z]*\n([\s\S]*?)\n```$/gm)) {
    assert.ok(!(m[1] in out), `${f}: ${m[1]} once`);
    out[m[1]] = m[2] + "\n";
  }
  return out;
}

/** Replace a part of a template (it must be there) */
export function swap(code: string, from: string | RegExp, to: string): string {
  assert.ok(typeof from === "string" ? code.includes(from) : from.test(code), `the template has ${from}`);
  return code.replace(from, to);
}

// ---------- Resend, Stripe and the sign-in API, faked ----------

export const emails: any[] = [];
let resendDown = false;
export const setResendDown = (down: boolean) => (resendDown = down);
/** Stripe's API as a test answers it: (method, path with its query, form body); { error, status } for an error */
export type StripeFake = (method: string, path: string, body: URLSearchParams) => unknown | Promise<unknown>;
export const stripeCalls: { method: string; path: string; body: URLSearchParams; auth: string | null }[] = [];
let stripeFake: StripeFake = () => ({ error: { message: "Stripe isn't faked in this test" }, status: 404 });
export const fakeStripe = (f: StripeFake) => (stripeFake = f);
/** The gateway of the app under test (the platform's sign-in API) */
let gateway: AppGateway | null = null;
globalThis.fetch = (async (input: any, init?: any) => {
  const req = new Request(input, init);
  const u = new URL(req.url);
  if (u.hostname === "api.resend.com" && u.pathname === "/emails") {
    if (resendDown) return Response.json({ message: "down" }, { status: 500 });
    emails.push(await req.json());
    return Response.json({ id: `email_${emails.length}` });
  }
  if (u.hostname === APP_AUTH_API_HOST && gateway) return gateway.fetch(req);
  if (u.hostname === STRIPE_API_HOST) {
    const body = new URLSearchParams(req.method === "POST" ? await req.text() : "");
    stripeCalls.push({ method: req.method, path: u.pathname + u.search, body, auth: req.headers.get("authorization") });
    const out: any = await stripeFake(req.method, u.pathname + u.search, body);
    const { headers, ...answer } = out ?? {};
    return Response.json(answer?.error ? { error: answer.error } : answer, { status: answer?.error ? Number(answer.status) || 400 : 200, headers });
  }
  throw new Error("no internet in tests: " + u.hostname);
}) as typeof fetch;

export const form = (fields: Record<string, string> | [string, string][]) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });

export const PREVIEW_HOST = (app: string) => `${app}--preview-abcd1234--acme.openpolsia.app`;
export const WHSEC = "whsec_recipe_test_secret";

/** The company's D1 stub, with daily_cap (the sign-in API's and the files' limits), the files'
 *  rows and the company's team (members.ts roleByEmail: getUser's team) on SQLite in front of it */
export function capsD1(stub: any) {
  const db = new DatabaseSync(":memory:");
  for (const m of ["0013_daily_caps.sql", "0022_files.sql"]) db.exec(readFileSync(join(ROOT, "migrations", m), "utf8"));
  db.exec(`CREATE TABLE company (id TEXT PRIMARY KEY, user_id TEXT);
    CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE company_member (company_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT '', PRIMARY KEY (company_id, user_id));`);
  const local = (q: string) => /\b(daily_cap|file_object|file_cleanup|company_member)\b|JOIN "user"/.test(q);
  const stmt = (q: string, args: any[]) => ({
    first: async () => (local(q) ? ((db.prepare(q).get(...args) as any) ?? null) : stub.prepare(q).bind(...args).first()),
    run: async () => (local(q) ? db.prepare(q).run(...args) : stub.prepare(q).bind(...args).run()),
    all: async () => (local(q) ? { results: db.prepare(q).all(...args) } : stub.prepare(q).bind(...args).all())
  });
  // batch: the statements in order (each synchronous here, so none interleaves)
  const batch = async (stmts: any[]) => {
    const out = [];
    for (const s of stmts) out.push(await s.all());
    return out;
  };
  return { prepare: (q: string) => ({ ...stmt(q, []), bind: (...args: any[]) => stmt(q, args) }), batch, local: db };
}

export type TeamRole = "owner" | "admin" | "member";
/** Put someone on the company's team (c1) on the platform, or take them off (null) */
export function setTeam(d1: { local: DatabaseSync }, email: string, role: TeamRole | null) {
  const db = d1.local;
  const id = "u_" + email.toLowerCase();
  db.prepare(`INSERT OR IGNORE INTO "user" (id, email) VALUES (?, ?)`).run(id, email);
  db.prepare(`DELETE FROM company_member WHERE user_id = ?`).run(id);
  db.prepare(`UPDATE company SET user_id = NULL WHERE user_id = ?`).run(id);
  if (role === "owner") db.prepare(`INSERT INTO company (id, user_id) VALUES ('c1', ?) ON CONFLICT(id) DO UPDATE SET user_id = excluded.user_id`).run(id);
  else if (role) db.prepare(`INSERT INTO company_member (company_id, user_id, role) VALUES ('c1', ?, ?)`).run(id, role);
}

/** env.FILES: an in-memory bucket */
export function memoryR2() {
  const objects = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  const meta = (key: string, o: { bytes: Uint8Array; contentType?: string }) => ({ key, size: o.bytes.byteLength, uploaded: ((o as { at?: Date }).at ??= new Date()), httpMetadata: { contentType: o.contentType } });
  return {
    objects,
    async head(key: string) {
      const o = objects.get(key);
      return o ? meta(key, o) : null;
    },
    async get(key: string) {
      const o = objects.get(key);
      return o ? { ...meta(key, o), body: new Response(o.bytes).body } : null;
    },
    async put(key: string, value: any, opts?: { httpMetadata?: { contentType?: string } }) {
      const bytes = value instanceof Uint8Array ? value.slice() : new Uint8Array(await new Response(value).arrayBuffer());
      objects.set(key, { bytes, contentType: opts?.httpMetadata?.contentType });
      return meta(key, objects.get(key)!);
    },
    async list() {
      return { objects: [], truncated: false, delimitedPrefixes: [] };
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    }
  };
}

/** A company with one app of a recipe, deployed to its preview. ai: env.AI.run's answer;
 *  browser: env.BROWSER's methods; files: env.FILES in memory; stripe: the app's Stripe key
 *  and webhook secret (fakeStripe answers the API); auth: the platform's sign-in API (login);
 *  secrets: the company's secrets (name -> value), as uploadSecretLink saves them. */
export async function setup(
  app: string,
  appFiles: Record<string, string>,
  o: { ai?: (model: string, inputs: any) => any; browser?: Record<string, (...a: any[]) => any>; files?: boolean; stripe?: boolean; auth?: boolean; team?: Record<string, TeamRole>; secrets?: Record<string, string> } = {}
) {
  resetAppAuthOnCache();
  const c = fakeCompany();
  for (const [name, value] of Object.entries(o.secrets || {})) {
    const r = await saveSecret(c.sql, "test-auth-secret", "c1", { name, value });
    assert.ok("secret" in r, JSON.stringify(r));
  }
  if (o.ai) c.hosts.exports.AppAI = () => ({ run: async (model: string, inputs: any) => o.ai!(model, inputs) });
  if (o.browser) (c.hosts.exports as any).AppBrowser = () => o.browser;
  if (o.files || o.auth) c.workerEnv.DB = capsD1(c.workerEnv.DB);
  if (o.files) c.workerEnv.FILES = memoryR2();
  for (const [email, role] of Object.entries(o.team || {})) setTeam(c.workerEnv.DB, email, role);
  if (o.stripe) {
    // Payments as stripe-test.ts tests them; here only what the app gets
    const s = c.apps.stripe as any;
    s.ensureApp = async () => ({});
    s.appEnv = async () => ({ STRIPE_API_HOST, STRIPE_KEY: "opsk_test_recipe", STRIPE_WEBHOOK_SECRET: WHSEC });
    s.signature = async (_app: string, _env: string, payload: string) => stripeSignatureHeader(payload, WHSEC, Math.floor(Date.now() / 1000));
  }
  if (o.auth) {
    // The company DO's door for the sign-in API (single-use ids)
    c.workerEnv.COMPANY_DO = { idFromName: (n: string) => n, get: () => ({ ...hostControlOf(c.apps), appAuthConsume: async (jti: string, exp: number) => c.apps.authConsume(jti, exp), appAuthInfo: async (app: string, env: any, token: string | null) => JSON.parse(JSON.stringify(c.apps.authInfo(app, env, token))) }) };
    gateway = Object.assign(Object.create(AppGateway.prototype), { env: c.workerEnv, ctx: { props: { companyId: "c1", app, tier: "paid", env: "preview" }, waitUntil() {} } }) as AppGateway;
  }
  for (const [p, content] of Object.entries(appFiles)) c.write(`apps/${app}/${p}`, content);
  const out: any = await c.apps.deploy({ name: app }, "acme");
  assert.equal(out.error, undefined, String(out.error));
  let n = 0;
  const req = async (path: string, init: RequestInit & { ip?: string; origin?: string; ua?: string; cookie?: string } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cf-connecting-ip", init.ip ?? `203.0.113.${++n % 250}`);
    if (init.ua) headers.set("user-agent", init.ua);
    if (init.cookie) headers.set("cookie", init.cookie);
    if (init.origin) headers.set("origin", init.origin);
    else if (!headers.has("sec-fetch-site")) headers.set("sec-fetch-site", "same-origin");
    const r = await c.apps.serve(app, "preview", new Request(`https://${PREVIEW_HOST(app)}${path}`, { ...init, headers, redirect: "manual" }));
    assert.equal(r.error, undefined, String(r.error));
    return r.response!;
  };
  const rows = async (sql: string) => {
    const q = (await c.apps.queryDb({ name: app, env: "preview", sql })) as any;
    assert.equal(q.error, undefined, String(q.error));
    return q.rows as any[];
  };
  const logs = async () => {
    await c.hosts.settle();
    c.apps.flushLogs();
    return readAppLogs(c.sql, { app, env: "preview", limit: 200 }).map((l) => `${l.level} ${l.text}`);
  };
  const cron = async (name: string) => (await c.apps.runCronNow({ app, name, env: "preview" })) as any;
  /** A Stripe event to the app's webhook, signed as the platform signs it */
  const webhook = async (type: string, object: any) =>
    (await c.apps.deliverStripeEvent(app, "preview", JSON.stringify({ id: `evt_${type}_${object.id}_${++n}`, object: "event", type, data: { object } }), "acme")) as any;
  /** The company's team on the platform: someone on it (a role) or off it (null) */
  const team = (email: string, role: TeamRole | null) => setTeam(c.workerEnv.DB, email, role);
  return { c, out, req, rows, logs, cron, webhook, team };
}
export type Recipe = Awaited<ReturnType<typeof setup>>;

/** Sign in by the platform's email link (handleAuth; setup with auth): the session cookie */
export async function login(t: Recipe, email: string): Promise<string> {
  emails.length = 0;
  const asked = await t.req("/auth/email", form({ email }));
  assert.equal(asked.status, 200);
  const mail = emails.find((e) => e.to === email);
  assert.ok(mail, `a sign-in email to ${email}`);
  const link = new URL(mail.text.match(/https:\/\/\S+\/auth\/email\?t=\S+/)![0]);
  const signedIn = await t.req("/auth/email", form({ t: link.searchParams.get("t")! }));
  assert.equal(signedIn.status, 303);
  const set = signedIn.headers.getSetCookie().find((l) => l.startsWith("__Host-op_session=")) || "";
  assert.ok(set, "a session cookie");
  emails.length = 0;
  return set.split(";")[0];
}
