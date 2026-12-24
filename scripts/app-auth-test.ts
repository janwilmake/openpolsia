// Tests for sign-in for apps (src/capabilities/hosting/app-auth.ts, the
// helper in app-runtime.ts, CompanyApps and AppGateway in apps.ts):
// openpolsia.json "auth": true (the old {"google": true} refused at deploy,
// still on in a deployed version), the app's env, the broker's start
// (straight to Google or Microsoft: state, PKCE, nonce, only the
// /auth/callback of hosts the company serves; no POST), the providers'
// callbacks (our state only, the ID token's checks, Microsoft's verified
// email only, the daily limit), the token (audience, expiry, single use),
// the helper's routes end to end (a sealed state cookie: a leaked token is
// useless in another browser; cross-app CSRF on sessions; sign out by POST;
// allowed(email, { team }); signOutUsers; unverified email refused), email
// sign-in links (same-origin, throttled, single-use), and getUser's team
// (owner, admin, member, none, another company's member, an unverified
// account; asked once per request; a removal counts on the next request).
// Worker apps really run (scripts/app-fakes.ts); Google's and Microsoft's
// token endpoints and Resend are a fake fetch.
// Run: node scripts/check.mjs app-auth
import { forgetSwitch } from "../src/platform/subprocessors";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runtimeModuleSource } from "../src/capabilities/hosting/app-runtime";
import assert from "node:assert/strict";
import { AppGateway, parseAppSettings } from "../src/capabilities/hosting/apps";
import {
  APP_AUTH_API_HOST,
  handleAppAuthApi,
  APP_AUTH_COOKIE,
  APP_AUTH_LIMITS,
  APP_AUTH_PARAM,
  APP_AUTH_ERROR_PARAM,
  APP_AUTH_START_PATH,
  APP_AUTH_MICROSOFT_START_PATH,
  GOOGLE_CALLBACK_PATH,
  MICROSOFT_CALLBACK_PATH,
  appSessionSecret,
  parseReturnAddress,
  isLocalPath,
  pseudonymousId,
  emailUserId,
  linksPerAppPerDay,
  signAppAuthToken,
  verifyAppAuthToken,
  type AppAuthClaims,
  type ResolveAppHost, resetAppAuthOnCache, COMPANY_PASS } from "../src/capabilities/hosting/app-auth";
import { verifyCompanyPass } from "../src/capabilities/hosting/app-company-run";
import { handleAppAuthCallback, handleAppAuthStart, isAppAuthCallback } from "../src/capabilities/hosting/app-auth-broker";
import type { AppTarget } from "../src/capabilities/hosting/app-serve";
import { b64url, sha256 } from "../src/platform/encode";
import { MICROSOFT_CONSUMER_TENANT } from "../src/platform/auth";
import { fakeCompany, hostControlOf } from "./app-fakes";
import worker from "../src/worker";
import RECIPE from "../skills/start-my-business/customer-login.md";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

const CLIENT_ID = "client-123.apps.googleusercontent.com";
const MS_CLIENT_ID = "11111111-2222-3333-4444-555555555555";
const WORK_TENANT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const EVIL = `"><script>alert(1)</script>`;

// ---------- Google, Resend and the sandbox's fetch ----------

const google = {
  calls: [] as URLSearchParams[],
  /** What the next ID token says (merged over the defaults) */
  id: {} as Record<string, unknown>,
  /** The nonce of the last authorize URL */
  nonce: "",
  status: 200
};
const microsoft = {
  calls: [] as { url: string; body: URLSearchParams }[],
  /** What the next ID token says (merged over the defaults) */
  id: {} as Record<string, unknown>,
  nonce: ""
};
const resend: any[] = [];
/** The helper's calls to the platform's API (paths), to count /team */
const apiCalls: string[] = [];
let sandboxGateway: AppGateway | null = null;
const realFetch = globalThis.fetch;
function jwt(payload: object): string {
  const part = (o: object) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  return `${part({ alg: "RS256", kid: "k" })}.${part(payload)}.c2ln`;
}
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as any, init);
  const u = new URL(req.url);
  if (u.hostname === "oauth2.googleapis.com") {
    const body = new URLSearchParams(await req.text());
    google.calls.push(body);
    if (google.status !== 200) return Response.json({ error: "invalid_grant" }, { status: google.status });
    const id = {
      iss: "https://accounts.google.com",
      aud: CLIENT_ID,
      exp: Math.floor(Date.now() / 1000) + 3600,
      nonce: google.nonce,
      sub: "109876543210",
      email: "Ada@Example.com",
      email_verified: true,
      name: "Ada Lovelace",
      picture: "https://lh3.googleusercontent.com/a/abc=s96-c",
      ...google.id
    };
    return Response.json({ access_token: "ya29.secret-access", id_token: jwt(id), token_type: "Bearer", expires_in: 3599 });
  }
  if (u.hostname === "login.microsoftonline.com") {
    const body = new URLSearchParams(await req.text());
    microsoft.calls.push({ url: u.origin + u.pathname, body });
    const tid = (microsoft.id.tid as string) ?? MICROSOFT_CONSUMER_TENANT;
    const id = {
      iss: `https://login.microsoftonline.com/${tid}/v2.0`,
      aud: MS_CLIENT_ID,
      exp: Math.floor(Date.now() / 1000) + 3600,
      nonce: microsoft.nonce,
      tid,
      oid: "00000000-0000-0000-66f3-3332eca7ea81",
      email: "Grace@Outlook.example",
      name: "Grace Hopper",
      ...microsoft.id
    };
    return Response.json({ access_token: "eyJ.ms-access", id_token: jwt(id), token_type: "Bearer", expires_in: 3599 });
  }
  if (u.hostname === APP_AUTH_API_HOST) {
    assert.ok(sandboxGateway, "a gateway for the sandbox");
    apiCalls.push(u.pathname);
    return sandboxGateway!.fetch(req);
  }
  if (u.hostname === "api.resend.com") {
    resend.push({ auth: req.headers.get("authorization"), body: JSON.parse(await req.text()) });
    return Response.json({ id: "re_1" });
  }
  return realFetch(input as any, init);
}) as typeof fetch;

// ---------- A company with an app that signs in ----------

const APP = `import { handleAuth, getUser } from "./__openpolsia.js";
export default {
  async fetch(request, env) {
    const a = await handleAuth(request, env);
    if (a) return a;
    const url = new URL(request.url);
    if (url.pathname === "/me") return Response.json({ user: await getUser(request, env) });
    if (url.pathname === "/me2") { const a = await getUser(request, env); const b = await getUser(request, env); return Response.json({ same: a === b, user: a }); }
    if (url.pathname === "/env") return Response.json({ secret: typeof env.AUTH_SECRET === "string" && env.AUTH_SECRET.length >= 40, url: env.AUTH_URL || null, email: !!env.RESEND_KEY });
    return new Response("home");
  }
};
`;

function d1(db: DatabaseSync) {
  const stmt = (sql: string, args: any[] = []) => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => (db.prepare(sql).get(...args) as any) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) as any[] }),
    run: async () => (db.prepare(sql).run(...args), { meta: {} })
  });
  return { prepare: (sql: string) => stmt(sql) } as unknown as D1Database;
}

async function setup(opts: { settings?: string; brand?: string; name?: string; code?: string } = {}) {
  resetAppAuthOnCache();
  const c = fakeCompany({ brand: opts.brand });
  c.workerEnv.BETTER_AUTH_URL = "https://openpolsia.com";
  const door = {
    ...hostControlOf(c.apps),
    appAuthInfo: async (app: string, env: any, token: string | null) => JSON.parse(JSON.stringify(c.apps.authInfo(app, env, token))),
    appAuthConsume: async (jti: string, exp: number) => c.apps.authConsume(jti, exp),
    appCompanyPass: async (app: string, env: any, email: string) => c.apps.companyPass(app, env, email)
  };
  c.workerEnv.COMPANY_DO = { idFromName: (n: string) => n, get: () => door };
  c.write("apps/portal/index.js", opts.code ?? APP);
  c.write("apps/portal/openpolsia.json", opts.settings ?? `{"auth": true}`);
  const deployed = await c.apps.deploy({ name: "portal" }, "acme");
  assert.equal(deployed.error, undefined, String(deployed.error));
  const token = (c.sql.exec("SELECT preview_token FROM app WHERE name = 'portal'").toArray()[0] as any).preview_token as string;
  // The platform's D1 (company names, daily limits) and env for the broker
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE company (id TEXT PRIMARY KEY, name TEXT, slug TEXT, brand TEXT, user_id TEXT, region TEXT);
    CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind));
    CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE company_member (company_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT '', PRIMARY KEY (company_id, user_id));`);
  db.prepare(`INSERT INTO company (id, name, slug, brand, user_id) VALUES ('c1', ?, 'acme', ?, 'u_owner')`).run(opts.name ?? "Acme Bookings", opts.brand ?? null);
  // The team on the platform: an owner, an admin and a member of c1; a member of
  // another company; an account whose email isn't verified, listed as a member
  db.exec(`INSERT INTO company (id, name, slug, user_id) VALUES ('c2', 'Other', 'other', 'u_other_owner');
    INSERT INTO "user" (id, email, emailVerified) VALUES ('u_owner', 'Owner@Acme.example', 1), ('u_admin', 'admin@acme.example', 1), ('u_member', 'member@acme.example', 1),
      ('u_other_owner', 'boss@other.example', 1), ('u_other', 'bob@other.example', 1), ('u_unverified', 'unverified@acme.example', 0);
    INSERT INTO company_member (company_id, user_id, role) VALUES ('c1', 'u_admin', 'admin'), ('c1', 'u_member', 'member'), ('c1', 'u_unverified', 'member'), ('c2', 'u_other', 'member');`);
  const env: any = {
    DB: d1(db),
    COMPANY_DO: c.workerEnv.COMPANY_DO,
    GOOGLE_CLIENT_ID: CLIENT_ID,
    GOOGLE_CLIENT_SECRET: "google-secret",
    MICROSOFT_CLIENT_ID: MS_CLIENT_ID,
    MICROSOFT_CLIENT_SECRET: "microsoft-secret",
    BETTER_AUTH_SECRET: c.workerEnv.BETTER_AUTH_SECRET,
    BETTER_AUTH_URL: "https://openpolsia.com"
  };
  // Hosts as the worker resolves them (worker.ts resolveCompanyHost)
  const targets: Record<string, AppTarget> = {
    "portal--acme.openpolsia.app": { companyId: "c1", slug: "acme", app: "portal", env: "production", via: "app-host" },
    "portal--acme.firmkit.cloud": { companyId: "c1", slug: "acme", app: "portal", env: "production", via: "app-host" },
    [`portal--preview-${token}--acme.openpolsia.app`]: { companyId: "c1", slug: "acme", app: "portal", env: "preview", token, via: "app-host" },
    "portal--preview-wrongtoken--acme.openpolsia.app": { companyId: "c1", slug: "acme", app: "portal", env: "preview", token: "wrongtoken", via: "app-host" },
    "app.acme-own.com": { companyId: "c1", slug: "acme", app: "portal", env: "production", via: "custom-domain" },
    "acme.openpolsia.app": { companyId: "c1", slug: "acme", app: "site", env: "production", via: "subdomain" },
    "portal--acme.firmkit.dev": { companyId: "c1", slug: "acme", app: "portal", env: "preview", token, via: "app-host", trial: true }
  };
  const resolve: ResolveAppHost = async (to) => targets[to.hostname] || null;
  const gateway = (app: string, appEnv: "preview" | "production", companyId = "c1") =>
    Object.assign(Object.create(AppGateway.prototype), { env: { ...c.workerEnv, ...env, COMPANY_DO: c.workerEnv.COMPANY_DO }, ctx: { props: { companyId, app, tier: "paid", env: appEnv }, waitUntil() {} } }) as AppGateway;
  const previewHost = `portal--preview-${token}--acme.openpolsia.app`;
  return { c, db, env, resolve, gateway, token, previewHost, deployed };
}

function cookiesOf(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const i = pair.indexOf("=");
    out[pair.slice(0, i)] = pair.slice(i + 1);
  }
  return out;
}

type Setup = Awaited<ReturnType<typeof setup>>;
const CB = (host: string, next?: string) => `https://${host}/auth/callback${next ? `?next=${encodeURIComponent(next)}` : ""}`;

const start = (t: Setup, to: string, state = "s".repeat(43), site = "openpolsia.com") => {
  const url = `https://${site}${APP_AUTH_START_PATH}?to=${encodeURIComponent(to)}&state=${encodeURIComponent(state)}`;
  return handleAppAuthStart(new Request(url), t.env, new URL(url), t.resolve);
};

/** The broker's start, then Google's answer: the broker's redirect to the app. */
async function throughGoogle(t: Setup, to: string, state = "s".repeat(43), opts: { site?: string; mutateCallback?: (u: URL) => void; cookie?: string } = {}) {
  const site = opts.site || "openpolsia.com";
  const pressed = await start(t, to, state, site);
  assert.equal(pressed.status, 303, await pressed.clone().text());
  const g = new URL(pressed.headers.get("location")!);
  google.nonce = g.searchParams.get("nonce")!;
  const cb = new URL(`https://${site}${GOOGLE_CALLBACK_PATH}`);
  cb.searchParams.set("state", g.searchParams.get("state")!);
  cb.searchParams.set("code", "4/code-xyz");
  opts.mutateCallback?.(cb);
  const cookie = opts.cookie ?? `${APP_AUTH_COOKIE}=${cookiesOf(pressed)[APP_AUTH_COOKIE]}`;
  const res = await handleAppAuthCallback(new Request(cb, { headers: { cookie } }), t.env, cb, t.resolve);
  return { pressed, g, res };
}

/** A request to the app as a browser sends it: same-origin unless the
 *  test says otherwise (Sec-Fetch-Site), from one visitor IP. */
async function serve(t: Setup, appEnv: "preview" | "production", url: string, init: RequestInit = {}) {
  sandboxGateway = t.gateway("portal", appEnv);
  const headers = new Headers(init.headers);
  if (!headers.has("sec-fetch-site") && !headers.has("origin")) headers.set("sec-fetch-site", "same-origin");
  if (!headers.has("cf-connecting-ip")) headers.set("cf-connecting-ip", "203.0.113.9");
  const out = await t.c.apps.serve("portal", appEnv, new Request(url, { ...init, headers, redirect: "manual" }));
  assert.equal(out.error, undefined, String(out.error));
  return out.response as Response;
}

/** The app's sign-in link: its sealed state cookie and the broker's address. */
async function appStart(t: Setup, origin: string, next = "/account", appEnv: "preview" | "production" = "preview") {
  const first = await serve(t, appEnv, `${origin}/auth/google?next=${encodeURIComponent(next)}`);
  assert.equal(first.status, 302);
  const sealed = cookiesOf(first)["__Host-op_auth_state"];
  const broker = new URL(first.headers.get("location")!);
  return { sealed, cookie: "__Host-op_auth_state=" + sealed, to: broker.searchParams.get("to")!, state: broker.searchParams.get("state")!, broker };
}

/** All the way: the app's link, Google, the app's callback; the session cookie. */
async function googleSignIn(t: Setup, origin: string, next = "/account", appEnv: "preview" | "production" = "preview") {
  const s = await appStart(t, origin, next, appEnv);
  const { res } = await throughGoogle(t, s.to, s.state);
  const back = await serve(t, appEnv, res.headers.get("location")!, { headers: { cookie: s.cookie } });
  return { back, session: cookiesOf(back)["__Host-op_session"], start: s, callback: res.headers.get("location")! };
}

const formPost = (fields: Record<string, string>, headers: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
  body: new URLSearchParams(fields).toString()
});

// ---------- Settings ----------

await test("settings: \"auth\" is one switch; the old {\"google\": true} is refused with its fix; it can't clash with secrets", () => {
  const ok = parseAppSettings(`{"auth": true}`);
  assert.ok(!("error" in ok) && ok.auth === true);
  const off = parseAppSettings(`{"auth": false}`);
  assert.ok(!("error" in off) && off.auth === undefined, "false is off");
  for (const old of [`{"google": true}`, `{}`, `{"google": false}`, `"yes"`, `1`]) {
    const e = (parseAppSettings(`{"auth": ${old}}`) as any).error;
    assert.match(e, /write "auth": true/, old);
    assert.ok(!e.includes("\n"), "one line");
  }
  assert.match((parseAppSettings(`{"auth": {"google": true}}`, "firmkit.json") as any).error, /"auth" in firmkit\.json/);
  assert.match((parseAppSettings(`{"auth": true, "secrets": ["AUTH_SECRET"]}`) as any).error, /remove AUTH_SECRET/);
  assert.match((parseAppSettings(`{"auth": true, "secrets": ["RESEND_KEY"]}`) as any).error, /remove RESEND_KEY/, "sign-in links go from the company address");
  assert.ok(!("error" in parseAppSettings(`{"auth": true, "email": true}`)), "with email too");
});

await test("deploy: a static app can't ask for \"auth\"; a worker app gets the note and its env", async () => {
  const c = fakeCompany();
  try {
    c.write("apps/plain/index.html", "<h1>hi</h1>");
    c.write("apps/plain/openpolsia.json", `{"auth": true}`);
    assert.match(String((await c.apps.deploy({ name: "plain" }, "acme")).error), /only worker apps \(index\.js\) sign people in/);
    // A worker app with the old form: refused, with the one-line fix
    c.write("apps/old/index.js", APP);
    c.write("apps/old/openpolsia.json", `{"auth": {"google": true}, "email": true}`);
    assert.match(String((await c.apps.deploy({ name: "old" }, "acme")).error), /"auth" in openpolsia\.json is now one switch: write "auth": true/);
  } finally {
    c.cleanup();
  }
  const t = await setup();
  try {
    const note = t.deployed.auth as any;
    assert.match(note.how, /handleAuth/);
    assert.match(note.team, /if \(!user\?\.team\) return 403/);
    assert.match(note.team, /allowed: \(email, u\) => !!u\.team/);
    assert.ok(note.routes.some((r: string) => r.includes("/auth/microsoft")));
    assert.match(note.recipe, /customer-login\.md/);
    const env = await (await serve(t, "preview", `https://${t.previewHost}/env`)).json();
    assert.deepEqual(env, { secret: true, url: "https://openpolsia.com/app-auth/google", email: true });
  } finally {
    t.c.cleanup();
  }
});

await test("env: a Firmkit company's app signs in on firmkit.ai; preview and live have different session keys", async () => {
  const t = await setup({ brand: "firmkit" });
  try {
    const env = await (await serve(t, "preview", `https://${t.previewHost}/env`)).json();
    assert.equal(env.url, "https://firmkit.ai/app-auth/google");
    const s = "test-auth-secret";
    assert.notEqual(await appSessionSecret(s, "c1", "portal", "preview"), await appSessionSecret(s, "c1", "portal", "production"));
    assert.notEqual(await appSessionSecret(s, "c1", "portal", "production"), await appSessionSecret(s, "c2", "portal", "production"));
  } finally {
    t.c.cleanup();
  }
});

// ---------- The broker ----------

await test("return addresses: https, the app's /auth/callback only, no query but a same-site next; no port, user or fragment", () => {
  const env = {};
  const host = "portal--acme.openpolsia.app";
  assert.equal(parseReturnAddress(`http://${host}/auth/callback`, env), null);
  assert.equal(parseReturnAddress(`https://user:pw@${host}/auth/callback`, env), null);
  assert.equal(parseReturnAddress(`https://${host}:8443/auth/callback`, env), null);
  assert.equal(parseReturnAddress("javascript:alert(1)", env), null);
  assert.equal(parseReturnAddress("x".repeat(3000), env), null);
  assert.equal(parseReturnAddress(`https://${host}/steal`, env), null, "another path of the app");
  assert.equal(parseReturnAddress(`https://${host}/auth/callback/x`, env), null);
  assert.equal(parseReturnAddress(`https://${host}/auth/callback?next=%2Fa&x=1`, env), null, "another parameter");
  assert.equal(parseReturnAddress(`https://${host}/auth/callback?next=%2Fa&next=%2Fb`, env), null, "next twice");
  assert.equal(parseReturnAddress(`https://${host}/auth/callback?${APP_AUTH_PARAM}=old`, env), null, "our own parameter");
  for (const next of ["//evil.example", "https://evil.example", "/\\evil.example", "/\tx", "evil"]) assert.equal(parseReturnAddress(CB(host, next), env), null, next);
  assert.equal(parseReturnAddress(CB(host, "/account?tab=2") + "#frag", env)!.toString(), `https://${host}/auth/callback?next=%2Faccount%3Ftab%3D2`, "the fragment dropped");
  assert.equal(parseReturnAddress(CB(host), env)!.toString(), `https://${host}/auth/callback`);
  assert.ok(isLocalPath("/a/b?c=1") && !isLocalPath("//x") && !isLocalPath("/\\x"));
  assert.ok(parseReturnAddress("http://portal--acme.localhost.localhost:8787/auth/callback", { LOCAL_DEV: "1" }), "http on localhost in wrangler dev");
});

await test("the start: straight to Google (no page, no POST): our state, PKCE S256, a nonce, the minimal scopes, select_account; Better Auth's registered redirect URI; cookie HttpOnly Secure Lax", async () => {
  const t = await setup();
  try {
    const res = await start(t, CB(t.previewHost, "/account"));
    assert.equal(res.status, 303, await res.clone().text());
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    const g = new URL(res.headers.get("location")!);
    assert.equal(g.origin + g.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(g.searchParams.get("client_id"), CLIENT_ID);
    assert.equal(g.searchParams.get("redirect_uri"), "https://openpolsia.com/api/auth/callback/google");
    assert.equal(g.searchParams.get("scope"), "openid email profile");
    assert.equal(g.searchParams.get("response_type"), "code");
    assert.equal(g.searchParams.get("code_challenge_method"), "S256");
    assert.match(g.searchParams.get("code_challenge")!, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(g.searchParams.get("prompt"), "select_account");
    assert.match(g.searchParams.get("state")!, /^app\.[A-Za-z0-9_-]{32}$/);
    assert.ok(g.searchParams.get("nonce")!.length >= 22);
    assert.ok(![...g.searchParams.values()].some((v) => v.includes(t.previewHost)), "Google doesn't see the app's address");
    const line = res.headers.getSetCookie()[0];
    assert.match(line, /^__Host-op_app_auth=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
    const fk = await start(t, CB(t.previewHost), "s".repeat(43), "firmkit.ai");
    assert.equal(fk.status, 303);
    assert.equal(new URL(fk.headers.get("location")!).searchParams.get("redirect_uri"), "https://firmkit.ai/api/auth/callback/google");
    // An app deployed before the move starts on firmkit.cc: its callback stays there (the state cookie is that host's)
    const cc = await start(t, CB(t.previewHost), "s".repeat(43), "firmkit.cc");
    assert.equal(cc.status, 303);
    assert.equal(new URL(cc.headers.get("location")!).searchParams.get("redirect_uri"), "https://firmkit.cc/api/auth/callback/google");
    // The old page's POST is gone
    for (const method of ["POST", "PUT"]) {
      const url = `https://openpolsia.com${APP_AUTH_START_PATH}`;
      const body = new URLSearchParams({ to: CB(t.previewHost), state: "s".repeat(43) }).toString();
      const res = await handleAppAuthStart(new Request(url, { method, headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" }, body }), t.env, new URL(url), t.resolve);
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.get("location"), null);
      assert.equal(res.headers.getSetCookie().length, 0);
    }
  } finally {
    t.c.cleanup();
  }
});

await test("the start refuses with a page: other sites, other paths, unknown hosts, a bad state, an app without sign-in, a wrong preview token, a trial, not deployed", async () => {
  const t = await setup();
  try {
    const refused = async (to: string, state = "s".repeat(43), re = /isn't an app that signs in here/) => {
      const res = await start(t, to, state);
      assert.equal(res.status, 400, to);
      assert.equal(res.headers.get("location"), null, to);
      assert.equal(res.headers.getSetCookie().length, 0, "no state cookie");
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      assert.match(res.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
      assert.match(res.headers.get("content-security-policy")!, /form-action 'none'/, "no forms left on the broker's pages");
      assert.match(await res.text(), re, to);
    };
    await refused("https://evil.example/auth/callback");
    await refused(`https://${t.previewHost}/account`, "s".repeat(43), /isn't valid/);
    await refused(CB("portal--acme.openpolsia.app"), "short", /isn't valid/);
    await refused(CB("portal--acme.openpolsia.app"), "s".repeat(43) + "<", /isn't valid/);
    await refused(CB("portal--acme.openpolsia.app")); // live: not promoted yet
    await refused(CB("portal--preview-wrongtoken--acme.openpolsia.app"));
    await refused(CB("portal--acme.firmkit.dev"));
    await refused(CB("acme.openpolsia.app")); // the website has no app "site" here
    assert.equal((await start(t, CB(t.previewHost))).status, 303, "the preview with its token");
    t.c.apps.promote("portal", "acme");
    assert.equal((await start(t, CB("app.acme-own.com"))).status, 303, "an own domain");
    // An app without "auth"
    t.c.write("apps/portal/openpolsia.json", `{"email": true}`);
    await t.c.apps.deploy({ name: "portal" }, "acme");
    await refused(CB(t.previewHost), "s".repeat(43), /hasn't turned on sign-in/);
  } finally {
    t.c.cleanup();
  }
});

await test("callback routing: only states with our prefix are the broker's; Better Auth keeps its own", () => {
  assert.ok(isAppAuthCallback(new URL("https://openpolsia.com/api/auth/callback/google?state=app.abc&code=x")));
  assert.ok(!isAppAuthCallback(new URL("https://openpolsia.com/api/auth/callback/google?state=Zk3pQ9aB0cD1eF2-H3iJ4kL5mN6o_7qR&code=x")));
  assert.ok(!isAppAuthCallback(new URL("https://openpolsia.com/app-auth/other?state=app.abc")));
  assert.ok(isAppAuthCallback(new URL("https://openpolsia.com/api/auth/callback/microsoft?state=app.abc&code=x")));
  assert.ok(!isAppAuthCallback(new URL("https://openpolsia.com/api/auth/callback/microsoft?state=Zk3pQ9aB0cD1eF2-H3iJ4kL5mN6o_7qR&code=x")));
});

await test("callback: the code exchanged with the verifier; a token for this app environment; Google's tokens dropped", async () => {
  const t = await setup();
  try {
    google.calls.length = 0;
    google.id = {};
    const { g, res } = await throughGoogle(t, CB(t.previewHost, "/account"), "a".repeat(43));
    assert.equal(res.status, 303);
    assert.match(res.headers.getSetCookie()[0], /^__Host-op_app_auth=; .*Max-Age=0/, "the broker's cookie removed");
    const call = google.calls[0];
    assert.equal(call.get("grant_type"), "authorization_code");
    assert.equal(call.get("code"), "4/code-xyz");
    assert.equal(call.get("redirect_uri"), "https://openpolsia.com/api/auth/callback/google");
    assert.equal(b64url(await sha256(call.get("code_verifier")!)), g.searchParams.get("code_challenge"), "PKCE: the verifier matches the challenge");
    const to = new URL(res.headers.get("location")!);
    assert.equal(to.host, t.previewHost);
    assert.equal(to.pathname, "/auth/callback");
    assert.equal(to.searchParams.get("next"), "/account");
    const token = to.searchParams.get(APP_AUTH_PARAM)!;
    assert.ok(!token.includes("ya29"), "no Google access token in it");
    const claims = (await verifyAppAuthToken(t.env.BETTER_AUTH_SECRET, token))!;
    assert.equal(claims.aud, "c1/portal/preview");
    assert.equal(claims.email, "ada@example.com");
    assert.equal(claims.ev, true);
    assert.equal(claims.st, "a".repeat(43));
    assert.equal(claims.sub, await pseudonymousId(t.env.BETTER_AUTH_SECRET, "c1", "109876543210"));
    assert.ok(!claims.sub.includes("109876543210"), "not Google's own id");
    assert.notEqual(claims.sub, await pseudonymousId(t.env.BETTER_AUTH_SECRET, "c2", "109876543210"), "another company sees another id");
    assert.ok(claims.exp - Date.now() <= APP_AUTH_LIMITS.tokenMs && claims.exp - Date.now() > 60_000, "about 2 minutes");
  } finally {
    t.c.cleanup();
  }
});

await test("callback refuses: no or another browser's cookie, a changed state, a bad ID token (nonce, audience, issuer, expired)", async () => {
  const t = await setup();
  try {
    google.id = {};
    const noCookie = await throughGoogle(t, CB(t.previewHost), "a".repeat(43), { cookie: "" });
    assert.equal(noCookie.res.status, 400);
    assert.match(await noCookie.res.text(), /another browser/);
    const changed = await throughGoogle(t, CB(t.previewHost), "a".repeat(43), { mutateCallback: (u) => u.searchParams.set("state", "app.forged") });
    assert.equal(changed.res.status, 400);
    for (const bad of [{ nonce: "other" }, { aud: "someone-else" }, { iss: "https://evil.example" }, { exp: 1000 }, { email: undefined }]) {
      google.id = bad;
      const { res } = await throughGoogle(t, CB(t.previewHost));
      assert.equal(res.status, 303, JSON.stringify(bad));
      const to = new URL(res.headers.get("location")!);
      assert.equal(to.searchParams.get(APP_AUTH_ERROR_PARAM), "failed", JSON.stringify(bad));
      assert.equal(to.searchParams.get(APP_AUTH_PARAM), null);
    }
    google.id = {};
    const cancelled = await throughGoogle(t, CB(t.previewHost), "a".repeat(43), {
      mutateCallback: (u) => {
        u.searchParams.delete("code");
        u.searchParams.set("error", "access_denied");
      }
    });
    assert.equal(new URL(cancelled.res.headers.get("location")!).searchParams.get(APP_AUTH_ERROR_PARAM), "access_denied");
  } finally {
    google.id = {};
    t.c.cleanup();
  }
});

await test("callback: the daily limit per app", async () => {
  const t = await setup();
  try {
    const day = new Date().toISOString().slice(0, 10);
    t.db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'app_auth:c1:portal', ?)`).run(day, APP_AUTH_LIMITS.perAppPerDay);
    const { res } = await throughGoogle(t, CB(t.previewHost));
    assert.equal(new URL(res.headers.get("location")!).searchParams.get(APP_AUTH_ERROR_PARAM), "unavailable");
  } finally {
    t.c.cleanup();
  }
});

// ---------- The API at the gateway ----------

const api = (gw: AppGateway, path: string, body: unknown) =>
  gw.fetch(new Request(`https://${APP_AUTH_API_HOST}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

await test("gateway: the user once, for this app environment only; expired and forged tokens refused", async () => {
  const t = await setup();
  try {
    const secret = t.env.BETTER_AUTH_SECRET;
    const claims = (over: Partial<AppAuthClaims> = {}): AppAuthClaims => ({ aud: "c1/portal/preview", sub: "g_x", email: "ada@example.com", ev: true, name: "Ada", pic: null, st: "s".repeat(43), jti: b64url(crypto.getRandomValues(new Uint8Array(16))), exp: Date.now() + 60_000, ...over });
    const token = await signAppAuthToken(secret, claims());
    assert.equal((await api(t.gateway("portal", "production"), "/verify", { token })).status, 400, "not the live app's");
    assert.equal((await api(t.gateway("other", "preview"), "/verify", { token })).status, 400, "not another app's");
    assert.equal((await api(t.gateway("portal", "preview", "c2"), "/verify", { token })).status, 400, "not another company's");
    const ok = await api(t.gateway("portal", "preview"), "/verify", { token });
    assert.equal(ok.status, 200);
    // (and env.COMPANY's pass: the provider verified the address)
    const { pass, passMs, ...rest } = (await ok.json()) as any;
    assert.deepEqual(rest, { user: { id: "g_x", email: "ada@example.com", emailVerified: true, name: "Ada", picture: null }, provider: "google", state: "s".repeat(43) });
    assert.equal(typeof pass, "string");
    assert.equal(passMs, COMPANY_PASS.sessionMs);
    assert.deepEqual(await (await api(t.gateway("portal", "preview"), "/verify", { token })).json(), { error: "used" }, "single use");
    assert.equal((await api(t.gateway("portal", "preview"), "/verify", { token: await signAppAuthToken(secret, claims({ exp: Date.now() - 1 })) })).status, 400, "expired");
    assert.equal((await api(t.gateway("portal", "preview"), "/verify", { token: await signAppAuthToken("another-secret", claims()) })).status, 400, "signed by someone else");
    assert.equal((await api(t.gateway("portal", "preview"), "/verify", { token: token.replace(/^./, "x") })).status, 400, "changed");
    assert.equal((await t.gateway("portal", "preview").fetch(new Request(`https://${APP_AUTH_API_HOST}/verify`))).status, 404);
    // /consume: an email link's id once, per app environment; bounded expiry
    const jti = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const exp = Date.now() + 10 * 60_000;
    const first = await api(t.gateway("portal", "preview"), "/consume", { jti, exp, email: "Ada@Example.com" });
    assert.equal(first.status, 200);
    assert.equal(((await first.json()) as any).id, await emailUserId(t.env.BETTER_AUTH_SECRET, "c1", "ada@example.com"));
    assert.equal((await api(t.gateway("portal", "preview"), "/consume", { jti: b64url(crypto.getRandomValues(new Uint8Array(16))), exp })).status, 400, "no email");
    assert.equal((await api(t.gateway("portal", "preview"), "/consume", { jti, exp, email: "ada@example.com" })).status, 400, "once");
    assert.equal((await api(t.gateway("portal", "production"), "/consume", { jti, exp, email: "ada@example.com" })).status, 200, "the live app's ids are its own");
    assert.equal((await api(t.gateway("portal", "preview"), "/consume", { jti: "x", exp, email: "ada@example.com" })).status, 400);
    assert.equal((await api(t.gateway("portal", "preview"), "/consume", { jti: b64url(new Uint8Array(16)), exp: Date.now() + 86400_000, email: "ada@example.com" })).status, 400, "no far-off expiry");
  } finally {
    t.c.cleanup();
  }
});

await test("gateway: /link throttles email sign-in links per visitor (IPv4, IPv6 /64) and per app (half the company's app email a day)", async () => {
  const t = await setup();
  try {
    const gw = t.gateway("portal", "preview");
    for (let i = 0; i < APP_AUTH_LIMITS.linksPerIpPerDay; i++) assert.equal((await api(gw, "/link", { ip: "198.51.100.7" })).status, 200);
    assert.equal((await api(gw, "/link", { ip: "198.51.100.7" })).status, 429, "this visitor's day is used up");
    assert.equal((await api(gw, "/link", { ip: "198.51.100.8" })).status, 200, "another visitor");
    // IPv6: one /64 is one visitor (a connection gets a whole /64)
    for (let i = 0; i < APP_AUTH_LIMITS.linksPerIpPerDay; i++) assert.equal((await api(gw, "/link", { ip: `2001:db8:1:2::${(i + 1).toString(16)}` })).status, 200);
    assert.equal((await api(gw, "/link", { ip: "2001:db8:1:2:ffff:1:2:3" })).status, 429, "another address in the same /64");
    assert.equal((await api(gw, "/link", { ip: "2001:db8:1:3::1" })).status, 200, "another /64");
    assert.ok(!t.db.prepare("SELECT kind FROM daily_cap").all().some((r: any) => /198\.51|2001/.test(String(r.kind))), "no IP address stored");
    assert.equal(linksPerAppPerDay("paid"), 250);
    assert.equal(linksPerAppPerDay("free"), 25);
    const day = new Date().toISOString().slice(0, 10);
    t.db.prepare(`UPDATE daily_cap SET n = ? WHERE day = ? AND kind = 'app_auth_link:c1:portal'`).run(linksPerAppPerDay("paid"), day);
    assert.equal((await api(gw, "/link", { ip: "198.51.100.9" })).status, 429, "the app's day is used up");
  } finally {
    t.c.cleanup();
  }
});

// ---------- End to end through the app's helper ----------

await test("end to end: the app's /auth/google (sealed state, only its hash leaves), the broker, Google, the app's callback, a session", async () => {
  const t = await setup();
  try {
    google.id = {};
    const origin = `https://${t.previewHost}`;
    const s = await appStart(t, origin, "/account");
    assert.equal(s.broker.origin + s.broker.pathname, "https://openpolsia.com/app-auth/google");
    assert.equal(s.to, `${origin}/auth/callback?next=%2Faccount`);
    assert.match(s.state, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(!s.sealed.includes(s.state), "the cookie holds s, sealed; the broker gets only its hash");
    assert.equal((await start(t, s.to, s.state)).status, 303);
    const { res } = await throughGoogle(t, s.to, s.state);
    const signedIn = await serve(t, "preview", res.headers.get("location")!, { headers: { cookie: s.cookie } });
    assert.equal(signedIn.status, 303, await signedIn.clone().text());
    assert.equal(signedIn.headers.get("location"), "/account");
    const session = cookiesOf(signedIn)["__Host-op_session"];
    assert.match(signedIn.headers.getSetCookie().find((l) => l.startsWith("__Host-op_session="))!, /HttpOnly; Secure; SameSite=Lax; Max-Age=2592000/);
    const me = await (await serve(t, "preview", `${origin}/me`, { headers: { cookie: "__Host-op_session=" + session } })).json();
    assert.equal(me.user.email, "ada@example.com");
    assert.equal(me.user.name, "Ada Lovelace");
    assert.equal(me.user.via, "google");
    assert.match(me.user.id, /^g_/);
    // The same callback again: used
    const replay = await serve(t, "preview", res.headers.get("location")!, { headers: { cookie: s.cookie } });
    assert.equal(replay.status, 400);
    assert.match(await replay.text(), /expired or was already used/);
    // A forged session, and the preview's session on the live app
    assert.equal((await (await serve(t, "preview", `${origin}/me`, { headers: { cookie: "__Host-op_session=" + session.replace(/^./, "x") } })).json()).user, null);
    t.c.apps.promote("portal", "acme");
    assert.equal((await (await serve(t, "production", "https://portal--acme.openpolsia.app/me", { headers: { cookie: "__Host-op_session=" + session } })).json()).user, null);
  } finally {
    t.c.cleanup();
  }
});

await test("end to end: a leaked token is useless in another browser (no sealed cookie, a forged one, another sign-in's) and isn't spent by trying", async () => {
  const t = await setup();
  try {
    google.id = {};
    const origin = `https://${t.previewHost}`;
    const victim = await appStart(t, origin);
    const { res } = await throughGoogle(t, victim.to, victim.state);
    const leaked = res.headers.get("location")!;
    const attacker = await appStart(t, origin);
    for (const cookie of ["", "__Host-op_auth_state=" + "z".repeat(40), attacker.cookie, "__Host-op_auth_state=" + victim.state]) {
      const r = await serve(t, "preview", leaked, { headers: { cookie } });
      assert.equal(r.status, 400, cookie);
      assert.match(await r.text(), /start the sign-in again in this browser/);
      assert.equal(r.headers.getSetCookie().length, 0);
    }
    // Still unspent: the victim's own browser signs in with it
    const ok = await serve(t, "preview", leaked, { headers: { cookie: victim.cookie } });
    assert.equal(ok.status, 303);
    assert.ok(cookiesOf(ok)["__Host-op_session"]);
  } finally {
    t.c.cleanup();
  }
});

await test("end to end: cross-app CSRF: a session counts for a changing request only from this app's own pages; sign out is a same-origin POST", async () => {
  const t = await setup();
  try {
    google.id = {};
    const origin = `https://${t.previewHost}`;
    const { session } = await googleSignIn(t, origin);
    const cookie = "__Host-op_session=" + session;
    const me = async (init: RequestInit) => (await (await serve(t, "preview", `${origin}/me`, init)).json()).user;
    assert.ok(await me({ method: "POST", headers: { cookie, "sec-fetch-site": "same-origin" } }), "its own page");
    assert.ok(await me({ method: "POST", headers: { cookie, origin } }), "its own origin (no Sec-Fetch-Site)");
    assert.equal(await me({ method: "POST", headers: { cookie, "sec-fetch-site": "same-site" } }), null, "another app on the apps domain");
    assert.equal(await me({ method: "POST", headers: { cookie, origin: "https://other--acme.openpolsia.app" } }), null);
    assert.equal(await me({ method: "POST", headers: { cookie, "sec-fetch-site": "none" } }), null);
    assert.ok(await me({ headers: { cookie, "sec-fetch-site": "same-site" } }), "a GET (a link from anywhere) reads the session");
    // A WebSocket upgrade (a GET another site's page can open): only from the app's own origin
    const ws = (extra: Record<string, string>) => me({ headers: { cookie, upgrade: "websocket", ...extra } });
    assert.ok(await ws({ origin }), "its own origin");
    assert.equal(await ws({ origin: "https://other--acme.openpolsia.app" }), null, "another app's page");
    assert.equal(await ws({ "sec-fetch-site": "same-origin" }), null, "no Origin: refused");
    // Sign out: GET only shows a button; another app's POST doesn't sign out
    const page = await serve(t, "preview", `${origin}/auth/logout?next=%2F`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.getSetCookie().length, 0);
    assert.match(await page.text(), /<form method="post" action="\/auth\/logout\?next=%2F">/);
    const cross = await serve(t, "preview", `${origin}/auth/logout?next=%2F`, { method: "POST", headers: { cookie, "sec-fetch-site": "same-site" } });
    assert.equal(cross.status, 403);
    const out = await serve(t, "preview", `${origin}/auth/logout?next=%2F`, { method: "POST", headers: { cookie } });
    assert.equal(out.status, 303);
    assert.match(out.headers.getSetCookie()[0], /^__Host-op_session=; .*Max-Age=0/);
  } finally {
    t.c.cleanup();
  }
});

await test("end to end: an unverified Google email isn't signed in; a cancel shows a page; next can't leave the site; the login page", async () => {
  const t = await setup();
  try {
    const origin = `https://${t.previewHost}`;
    google.id = { email_verified: false };
    const r = (await googleSignIn(t, origin)).back;
    assert.equal(r.status, 403);
    assert.match(await r.text(), /hasn't verified/);
    google.id = {};
    const evil = await googleSignIn(t, origin, "//evil.example");
    assert.equal(evil.back.headers.get("location"), "/", "//evil.example is another site: home instead");
    const cancelled = await serve(t, "preview", `${origin}/auth/callback?${APP_AUTH_ERROR_PARAM}=access_denied&next=%2F`);
    assert.match(await cancelled.text(), /cancelled/);
    const other = await serve(t, "preview", `${origin}/somewhere`);
    assert.equal(await other.text(), "home", "other paths are the app's own");
    const login = await (await serve(t, "preview", `${origin}/auth/login?next=%2Faccount`)).text();
    assert.match(login, /href="\/auth\/google\?next=%2Faccount"/);
    assert.match(login, /<form method="post" action="\/auth\/email"><input type="hidden" name="next" value="\/account">/);
  } finally {
    google.id = {};
    t.c.cleanup();
  }
});

await test("end to end: the sign-in pages take the app's brand (colors, font, logo); only checked values reach the page", async () => {
  const brand = { ink: "#252320", paper: "#f5f1e9", primary: "#a5523d", font: "Manrope, system-ui, sans-serif", logo: "https://example.com/logo.svg", fontUrl: "https://fonts.example/css?family=Manrope&display=swap" };
  const evil = { ink: "red;}</style><script>alert(1)</script>", paper: "#fff", primary: "url(x)", font: "x;}body{display:none}", logo: "javascript:alert(1)", fontUrl: "http://evil.example/x.css" };
  const t = await setup({ code: APP.replace("await handleAuth(request, env)", `await handleAuth(request, env, { name: "Acme", brand: new URL(request.url).searchParams.get("evil") ? ${JSON.stringify(evil)} : ${JSON.stringify(brand)} })`) });
  try {
    const origin = `https://${t.previewHost}`;
    const login = await (await serve(t, "preview", `${origin}/auth/login?next=%2F`)).text();
    assert.match(login, /background:#f5f1e9;color:#252320;font:16px\/1\.5 Manrope, system-ui, sans-serif/);
    assert.match(login, /button\{border:1px solid #a5523d;background:#a5523d;color:#f5f1e9/);
    assert.match(login, /<img class="logo" src="https:\/\/example\.com\/logo\.svg" alt="">/);
    assert.match(login, /<link rel="stylesheet" href="https:\/\/fonts\.example\/css\?family=Manrope&amp;display=swap">/);
    const msg = await (await serve(t, "preview", `${origin}/auth/email?t=nope`)).text();
    assert.match(msg, /class="logo"/, "messages too");
    const bad = await (await serve(t, "preview", `${origin}/auth/login?evil=1`)).text();
    assert.ok(!bad.includes("<script") && !bad.includes("javascript:") && !bad.includes("evil.example") && !bad.includes("display:none") && !bad.includes("url(x)"), bad);
    assert.match(bad, /background:#fff;color:#1b1b1f;font:16px\/1\.5 system-ui/, "the defaults instead");
  } finally {
    t.c.cleanup();
  }
});

await test("end to end: allowed() decides who may sign in, by Google and by email, with the same answer for everyone", async () => {
  const t = await setup({ code: APP.replace("await handleAuth(request, env)", 'await handleAuth(request, env, { name: "Acme Portal", allowed: async (e) => e === "ada@example.com" })') });
  try {
    resend.length = 0;
    google.id = { email: "mallory@example.com" };
    const origin = `https://${t.previewHost}`;
    const no = await googleSignIn(t, origin);
    assert.equal(no.back.status, 403);
    assert.match(await no.back.text(), /mallory@example\.com has no access here/);
    google.id = {};
    assert.equal((await googleSignIn(t, origin)).back.status, 303, "ada may");
    const a = await serve(t, "preview", `${origin}/auth/email`, formPost({ email: "mallory@example.com" }, { "cf-connecting-ip": "198.51.100.20" }));
    const b = await serve(t, "preview", `${origin}/auth/email`, formPost({ email: "ada@example.com" }, { "cf-connecting-ip": "198.51.100.21" }));
    assert.equal((await a.text()).replace(/mallory/g, "X"), (await b.text()).replace(/ada/g, "X"), "the same answer");
    assert.deepEqual(resend.map((m) => m.body.to), ["ada@example.com"], "only ada gets a link");
    assert.match(resend[0].body.subject, /Your sign-in link for Acme Portal/);
  } finally {
    t.c.cleanup();
  }
});

await test("end to end: signOutUsers signs everyone out of one app environment (a new session key), and their links stop working", async () => {
  const t = await setup();
  try {
    google.id = {};
    resend.length = 0;
    const origin = `https://${t.previewHost}`;
    const { session } = await googleSignIn(t, origin);
    await serve(t, "preview", `${origin}/auth/email`, formPost({ email: "grace@example.com" }));
    const tval = new URL(resend[0].body.text.match(/https:\S+/)[0]).searchParams.get("t")!;
    const me = async () => (await (await serve(t, "preview", `${origin}/me`, { headers: { cookie: "__Host-op_session=" + session } })).json()).user;
    assert.ok(await me());
    const idBefore = (await me()).id;
    assert.deepEqual(t.c.apps.signOutUsers("portal", "preview"), { signedOut: "preview" });
    assert.equal(await me(), null, "signed out");
    assert.equal((await serve(t, "preview", `${origin}/auth/email`, formPost({ t: tval }))).status, 400, "the old link too");
    const again = await googleSignIn(t, origin);
    assert.equal(again.back.status, 303, "a new sign-in works");
    const after = (await (await serve(t, "preview", `${origin}/me`, { headers: { cookie: "__Host-op_session=" + again.session } })).json()).user;
    assert.equal(after.id, idBefore, "the Google user id stays");
    // An email user's id stays too
    resend.length = 0;
    await serve(t, "preview", `${origin}/auth/email`, formPost({ email: "grace@example.com" }));
    const t2 = new URL(resend[0].body.text.match(/https:\S+/)[0]).searchParams.get("t")!;
    const viaEmail = await serve(t, "preview", `${origin}/auth/email`, formPost({ t: t2 }));
    const grace = (await (await serve(t, "preview", `${origin}/me`, { headers: { cookie: "__Host-op_session=" + cookiesOf(viaEmail)["__Host-op_session"] } })).json()).user;
    assert.equal(grace.id, await emailUserId(t.env.BETTER_AUTH_SECRET, "c1", "grace@example.com"), "the email user id stays");
    assert.match(String(t.c.apps.signOutUsers("nope", "preview").error), /No app named/);
  } finally {
    t.c.cleanup();
  }
});

// ---------- Email sign-in links ----------

await test("email links: same-origin form only; a link from the company address; GET shows a button; its POST signs in, once; tampered links refused", async () => {
  const t = await setup();
  try {
    resend.length = 0;
    const origin = `https://${t.previewHost}`;
    // Another site (or app) can't send links in this app's name
    for (const h of [{ "sec-fetch-site": "same-site" }, { origin: "https://evil.example" }]) {
      assert.equal((await serve(t, "preview", `${origin}/auth/email`, formPost({ email: "victim@example.com" }, h))).status, 403, JSON.stringify(h));
    }
    assert.equal(resend.length, 0);
    const sent = await serve(t, "preview", `${origin}/auth/email`, formPost({ email: "Grace@Example.com", next: "/orders" }));
    assert.equal(sent.status, 200);
    assert.match(await sent.text(), /If grace@example\.com can sign in here, a sign-in link is on its way/);
    assert.equal(resend.length, 1);
    assert.equal(resend[0].body.to, "grace@example.com");
    assert.match(resend[0].body.subject, /Your sign-in link for portal--preview-/);
    const link = resend[0].body.text.match(/https:\S+/)[0];
    assert.ok(link.startsWith(`${origin}/auth/email?t=`));
    // Opening the link (or a mail scanner) signs no one in
    const page = await serve(t, "preview", link);
    assert.equal(page.status, 200);
    assert.equal(page.headers.getSetCookie().length, 0);
    assert.match(await page.text(), /as <strong>grace@example\.com<\/strong>/);
    const tval = new URL(link).searchParams.get("t")!;
    // Another site's form with someone's own link: login CSRF
    for (const h of [{ "sec-fetch-site": "cross-site" }, { origin: "https://evil.example" }]) {
      const csrf = await serve(t, "preview", `${origin}/auth/email`, formPost({ t: tval }, h));
      assert.equal(csrf.status, 403, JSON.stringify(h));
      assert.equal(csrf.headers.getSetCookie().length, 0);
    }
    const signed = await serve(t, "preview", `${origin}/auth/email`, formPost({ t: tval }));
    assert.equal(signed.status, 303);
    assert.equal(signed.headers.get("location"), "/orders");
    const session = cookiesOf(signed)["__Host-op_session"];
    const me = await (await serve(t, "preview", `${origin}/me`, { headers: { cookie: "__Host-op_session=" + session } })).json();
    assert.equal(me.user.email, "grace@example.com");
    assert.equal(me.user.via, "email");
    assert.equal(me.user.id, await emailUserId(t.env.BETTER_AUTH_SECRET, "c1", "grace@example.com"), "the platform's per-company id");
    // Once
    const again = await serve(t, "preview", `${origin}/auth/email`, formPost({ t: tval }));
    assert.equal(again.status, 400);
    assert.match(await again.text(), /already used/);
    // A changed link, a bad address
    assert.equal((await serve(t, "preview", `${origin}/auth/email`, formPost({ t: tval.replace(/^./, "x") }))).status, 400);
    const bad = await serve(t, "preview", `${origin}/auth/email`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "not-an-address" }) });
    assert.equal(bad.status, 400);
    assert.equal(resend.length, 1, "nothing sent for a bad address");
  } finally {
    t.c.cleanup();
  }
});

await test("email links: the platform's throttle per visitor reaches the app; \"auth\" alone sends them; a RESEND_KEY of the app's own leaves them to it", async () => {
  const t = await setup();
  try {
    resend.length = 0;
    const origin = `https://${t.previewHost}`;
    for (let i = 0; i < APP_AUTH_LIMITS.linksPerIpPerDay; i++) assert.equal((await serve(t, "preview", `${origin}/auth/email`, formPost({ email: `p${i}@example.com` }, { "cf-connecting-ip": "198.51.100.50" }))).status, 200);
    const over = await serve(t, "preview", `${origin}/auth/email`, formPost({ email: "one-more@example.com" }, { "cf-connecting-ip": "198.51.100.50" }));
    assert.equal(over.status, 429);
    assert.match(await over.text(), /Too many sign-in links/);
    assert.equal(resend.length, APP_AUTH_LIMITS.linksPerIpPerDay);
  } finally {
    t.c.cleanup();
  }
  // A version deployed before "auth": true, listing a Resend key of its own: no placeholder, so no links from the company address
  const u = await setup();
  try {
    u.c.sql.exec(`UPDATE app_file SET content = ? WHERE path = 'openpolsia.json'`, `{"auth": {"google": true}, "secrets": ["RESEND_KEY"]}`);
    const origin = `https://${u.previewHost}`;
    const r = await serve(u, "preview", `${origin}/auth/email`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@example.com" }) });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /"auth": true in openpolsia\.json \(or firmkit\.json\)/);
  } finally {
    u.c.cleanup();
  }
});

// ---------- Sign in with Microsoft ----------

const startMs = (t: Setup, to: string, state = "s".repeat(43), site = "openpolsia.com") => {
  const url = `https://${site}${APP_AUTH_MICROSOFT_START_PATH}?to=${encodeURIComponent(to)}&state=${encodeURIComponent(state)}`;
  return handleAppAuthStart(new Request(url), t.env, new URL(url), t.resolve);
};

/** The broker's Microsoft start, then Microsoft's answer: the broker's redirect to the app. */
async function throughMicrosoft(t: Setup, to: string, state = "s".repeat(43), opts: { site?: string; path?: string } = {}) {
  const site = opts.site || "openpolsia.com";
  const pressed = await startMs(t, to, state, site);
  assert.equal(pressed.status, 303, await pressed.clone().text());
  const m = new URL(pressed.headers.get("location")!);
  microsoft.nonce = m.searchParams.get("nonce")!;
  const cb = new URL(`https://${site}${opts.path || MICROSOFT_CALLBACK_PATH}`);
  cb.searchParams.set("state", m.searchParams.get("state")!);
  cb.searchParams.set("code", "M.C5_BAY.2.U.code-xyz");
  const res = await handleAppAuthCallback(new Request(cb, { headers: { cookie: `${APP_AUTH_COOKIE}=${cookiesOf(pressed)[APP_AUTH_COOKIE]}` } }), t.env, cb, t.resolve);
  return { pressed, m, res };
}

await test("Microsoft: the start goes straight to Microsoft (common tenant, PKCE S256, a nonce, minimal scopes, select_account, the code in the query); Better Auth's registered redirect URI per brand; off without its keys", async () => {
  const t = await setup();
  try {
    const res = await startMs(t, CB(t.previewHost, "/account"));
    assert.equal(res.status, 303, await res.clone().text());
    const m = new URL(res.headers.get("location")!);
    assert.equal(m.origin + m.pathname, "https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
    assert.equal(m.searchParams.get("client_id"), MS_CLIENT_ID);
    assert.equal(m.searchParams.get("redirect_uri"), "https://openpolsia.com/api/auth/callback/microsoft");
    assert.equal(m.searchParams.get("scope"), "openid email profile");
    assert.equal(m.searchParams.get("response_type"), "code");
    assert.equal(m.searchParams.get("response_mode"), "query");
    assert.equal(m.searchParams.get("code_challenge_method"), "S256");
    assert.equal(m.searchParams.get("prompt"), "select_account");
    assert.match(m.searchParams.get("state")!, /^app\.[A-Za-z0-9_-]{32}$/);
    assert.ok(m.searchParams.get("nonce")!.length >= 22);
    assert.ok(![...m.searchParams.values()].some((v) => v.includes(t.previewHost)), "Microsoft doesn't see the app's address");
    assert.match(res.headers.getSetCookie()[0], /^__Host-op_app_auth=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
    const fk = await startMs(t, CB(t.previewHost), "s".repeat(43), "firmkit.cc");
    assert.equal(new URL(fk.headers.get("location")!).searchParams.get("redirect_uri"), "https://firmkit.cc/api/auth/callback/microsoft");
    // The same return-address rules as Google's
    const evil = await startMs(t, "https://evil.example/auth/callback");
    assert.equal(evil.status, 400);
    assert.equal(evil.headers.get("location"), null);
    // Without the Entra app's keys: a page, no redirect
    const off = await handleAppAuthStart(new Request(`https://openpolsia.com${APP_AUTH_MICROSOFT_START_PATH}?to=${encodeURIComponent(CB(t.previewHost))}&state=${"s".repeat(43)}`), { ...t.env, MICROSOFT_CLIENT_SECRET: "" }, new URL(`https://openpolsia.com${APP_AUTH_MICROSOFT_START_PATH}?to=${encodeURIComponent(CB(t.previewHost))}&state=${"s".repeat(43)}`), t.resolve);
    assert.equal(off.status, 503);
    assert.match(await off.text(), /Microsoft is unavailable/);
  } finally {
    t.c.cleanup();
  }
});

await test("Microsoft callback: the code exchanged with the verifier at Microsoft; a token for this app environment (a per-company m_ id, the verified email); Microsoft's tokens dropped", async () => {
  const t = await setup();
  try {
    microsoft.calls.length = 0;
    microsoft.id = {};
    const { m, res } = await throughMicrosoft(t, CB(t.previewHost, "/account"), "a".repeat(43));
    assert.equal(res.status, 303);
    const call = microsoft.calls[0];
    assert.equal(call.url, "https://login.microsoftonline.com/common/oauth2/v2.0/token");
    assert.equal(call.body.get("grant_type"), "authorization_code");
    assert.equal(call.body.get("client_id"), MS_CLIENT_ID);
    assert.equal(call.body.get("client_secret"), "microsoft-secret");
    assert.equal(call.body.get("redirect_uri"), "https://openpolsia.com/api/auth/callback/microsoft");
    assert.equal(b64url(await sha256(call.body.get("code_verifier")!)), m.searchParams.get("code_challenge"), "PKCE");
    const token = new URL(res.headers.get("location")!).searchParams.get(APP_AUTH_PARAM)!;
    assert.ok(!token.includes("ms-access"));
    const claims = (await verifyAppAuthToken(t.env.BETTER_AUTH_SECRET, token))!;
    assert.equal(claims.aud, "c1/portal/preview");
    assert.equal(claims.email, "grace@outlook.example");
    assert.equal(claims.ev, true);
    assert.equal(claims.pv, "microsoft");
    assert.equal(claims.pic, null);
    assert.match(claims.sub, /^m_/);
    assert.equal(claims.sub, await pseudonymousId(t.env.BETTER_AUTH_SECRET, "c1", `${MICROSOFT_CONSUMER_TENANT}:00000000-0000-0000-66f3-3332eca7ea81`, "microsoft"));
    assert.notEqual(claims.sub, await pseudonymousId(t.env.BETTER_AUTH_SECRET, "c2", `${MICROSOFT_CONSUMER_TENANT}:00000000-0000-0000-66f3-3332eca7ea81`, "microsoft"), "another company sees another id");
    // The gateway names the provider
    const ok = await api(t.gateway("portal", "preview"), "/verify", { token });
    assert.equal(((await ok.json()) as any).provider, "microsoft");
    // A work account whose tenant verified the email's domain (xms_edov)
    microsoft.id = { tid: WORK_TENANT, email: "Kim@Contoso.example", xms_edov: true };
    const work = await throughMicrosoft(t, CB(t.previewHost));
    const wc = (await verifyAppAuthToken(t.env.BETTER_AUTH_SECRET, new URL(work.res.headers.get("location")!).searchParams.get(APP_AUTH_PARAM)))!;
    assert.equal(wc.email, "kim@contoso.example");
  } finally {
    microsoft.id = {};
    t.c.cleanup();
  }
});

await test("Microsoft refuses: an email the tenant didn't verify (no nOAuth; said to the app), a bad ID token (nonce, audience, issuer, expired, no oid), a Google sign-in's state on Microsoft's callback", async () => {
  const t = await setup();
  try {
    microsoft.id = { tid: WORK_TENANT, email: "ceo@victim.example" };
    const un = await throughMicrosoft(t, CB(t.previewHost));
    const to = new URL(un.res.headers.get("location")!);
    assert.equal(to.searchParams.get(APP_AUTH_ERROR_PARAM), "unverified");
    assert.equal(to.searchParams.get(APP_AUTH_PARAM), null);
    for (const bad of [{ nonce: "other" }, { aud: "someone-else" }, { iss: "https://login.microsoftonline.com/common/v2.0" }, { exp: 1000 }, { oid: undefined }, { email: "not-an-address" }]) {
      microsoft.id = bad;
      const { res } = await throughMicrosoft(t, CB(t.previewHost));
      const back = new URL(res.headers.get("location")!);
      assert.equal(back.searchParams.get(APP_AUTH_PARAM), null, JSON.stringify(bad));
      assert.ok(["failed", "unverified"].includes(back.searchParams.get(APP_AUTH_ERROR_PARAM)!), JSON.stringify(bad));
    }
    microsoft.id = {};
    // A sign-in started for Google, its state brought to Microsoft's callback: refused before any code is spent
    microsoft.calls.length = 0;
    google.calls.length = 0;
    const pressed = await start(t, CB(t.previewHost));
    const g = new URL(pressed.headers.get("location")!);
    const cb = new URL(`https://openpolsia.com${MICROSOFT_CALLBACK_PATH}?state=${g.searchParams.get("state")}&code=x`);
    const crossed = await handleAppAuthCallback(new Request(cb, { headers: { cookie: `${APP_AUTH_COOKIE}=${cookiesOf(pressed)[APP_AUTH_COOKIE]}` } }), t.env, cb, t.resolve);
    assert.equal(crossed.status, 400);
    assert.equal(microsoft.calls.length + google.calls.length, 0);
  } finally {
    microsoft.id = {};
    t.c.cleanup();
  }
});

await test("end to end: Sign in with Microsoft from the app's ready login page (brand kept), a session via microsoft; an unverified email is told to use Google or a link", async () => {
  const t = await setup({ code: APP.replace("await handleAuth(request, env)", `await handleAuth(request, env, { name: "Acme", brand: { primary: "#a5523d" } })`) });
  try {
    microsoft.id = {};
    const origin = `https://${t.previewHost}`;
    const login = await (await serve(t, "preview", `${origin}/auth/login?next=%2Faccount`)).text();
    assert.match(login, /<a href="\/auth\/google\?next=%2Faccount" class="btn">Sign in with Google<\/a>/);
    assert.match(login, /<a href="\/auth\/microsoft\?next=%2Faccount" class="btn">Sign in with Microsoft<\/a>/);
    assert.match(login, /Email me a sign-in link/, "\"auth\" alone sends email links");
    assert.match(login, /#a5523d/);
    const first = await serve(t, "preview", `${origin}/auth/microsoft?next=%2Faccount`);
    assert.equal(first.status, 302);
    const broker = new URL(first.headers.get("location")!);
    assert.equal(broker.origin + broker.pathname, "https://openpolsia.com/app-auth/microsoft");
    const cookie = "__Host-op_auth_state=" + cookiesOf(first)["__Host-op_auth_state"];
    const { res } = await throughMicrosoft(t, broker.searchParams.get("to")!, broker.searchParams.get("state")!);
    const back = await serve(t, "preview", res.headers.get("location")!, { headers: { cookie } });
    assert.equal(back.status, 303, await back.clone().text());
    assert.equal(back.headers.get("location"), "/account");
    const me = (await (await serve(t, "preview", `${origin}/me`, { headers: { cookie: "__Host-op_session=" + cookiesOf(back)["__Host-op_session"] } })).json()).user;
    assert.equal(me.email, "grace@outlook.example");
    assert.equal(me.via, "microsoft");
    assert.match(me.id, /^m_/);
    // An unverified work email
    microsoft.id = { tid: WORK_TENANT, email: "ceo@victim.example" };
    const again = await serve(t, "preview", `${origin}/auth/microsoft`);
    const b2 = new URL(again.headers.get("location")!);
    const r2 = await throughMicrosoft(t, b2.searchParams.get("to")!, b2.searchParams.get("state")!);
    const page = await serve(t, "preview", r2.res.headers.get("location")!, { headers: { cookie: "__Host-op_auth_state=" + cookiesOf(again)["__Host-op_auth_state"] } });
    assert.equal(page.status, 403);
    assert.match(await page.text(), /Microsoft didn&#39;t confirm|Microsoft didn't confirm/);
    assert.equal(page.headers.getSetCookie().filter((l) => l.startsWith("__Host-op_session=")).length, 0);
  } finally {
    microsoft.id = {};
    t.c.cleanup();
  }
});

await test("deployed versions keep what they had: an older version's {\"google\": true} is Google, {} or {\"google\": false} neither; email links only with its own \"email\": true; false or no \"auth\" is off", async () => {
  const G = "https://openpolsia.com/app-auth/google";
  const cases: [string, unknown, { secret: boolean; url: string | null; email: boolean }, { google: number; microsoft: number } | null][] = [
    [`{"auth": true}`, { on: true }, { secret: true, url: G, email: true }, { google: 303, microsoft: 303 }],
    [`{"auth": {"google": true}}`, { on: true, only: ["google"] }, { secret: true, url: G, email: false }, { google: 303, microsoft: 400 }],
    [`{"auth": {"google": true}, "email": true}`, { on: true, only: ["google"] }, { secret: true, url: G, email: true }, { google: 303, microsoft: 400 }],
    [`{"auth": {}}`, { on: true, only: [] }, { secret: true, url: null, email: false }, { google: 400, microsoft: 400 }],
    [`{"auth": {"google": false}, "email": true}`, { on: true, only: [] }, { secret: true, url: null, email: true }, { google: 400, microsoft: 400 }],
    [`{"auth": false}`, { on: false }, { secret: false, url: null, email: false }, null],
    [`{}`, { on: false }, { secret: false, url: null, email: false }, null]
  ];
  for (const [old, info, want, broker] of cases) {
    const t = await setup();
    try {
      t.c.sql.exec(`UPDATE app_file SET content = ? WHERE path = 'openpolsia.json'`, old);
      assert.deepEqual(t.c.apps.authInfo("portal", "preview", null), info, old);
      assert.deepEqual(await (await serve(t, "preview", `https://${t.previewHost}/env`)).json(), want, old);
      if (broker) {
        assert.equal((await start(t, CB(t.previewHost))).status, broker.google, old + " google");
        assert.equal((await startMs(t, CB(t.previewHost))).status, broker.microsoft, old + " microsoft");
      }
    } finally {
      t.c.cleanup();
    }
  }
});

// ---------- getUser's team ----------

/** Signed in by an email link, as that address: the session cookie. */
async function emailSignIn(t: Setup, origin: string, email: string, ip = "198.51.100.77"): Promise<string> {
  resend.length = 0;
  const sent = await serve(t, "preview", `${origin}/auth/email`, formPost({ email }, { "cf-connecting-ip": ip }));
  assert.equal(sent.status, 200);
  assert.equal(resend.length, 1, `a link for ${email}`);
  const tval = new URL(resend[0].body.text.match(/https:\S+/)[0]).searchParams.get("t")!;
  const signed = await serve(t, "preview", `${origin}/auth/email`, formPost({ t: tval }));
  assert.equal(signed.status, 303);
  return "__Host-op_session=" + cookiesOf(signed)["__Host-op_session"];
}

await test("team: getUser's user.team is the role in the app's company (owner, admin, member); null for a non-member, another company's member and an unverified account; asked once per request", async () => {
  const t = await setup();
  try {
    const origin = `https://${t.previewHost}`;
    const cases: [string, string | null][] = [
      ["owner@acme.example", "owner"],
      ["admin@acme.example", "admin"],
      ["member@acme.example", "member"],
      ["stranger@example.com", null],
      ["bob@other.example", null],
      ["boss@other.example", null],
      ["unverified@acme.example", null]
    ];
    for (const [email, team] of cases) {
      const cookie = await emailSignIn(t, origin, email);
      apiCalls.length = 0;
      const got = await (await serve(t, "preview", `${origin}/me2`, { headers: { cookie } })).json();
      assert.equal(got.user.email, email);
      assert.equal(got.user.team, team, email);
      assert.equal(got.same, true, "one answer per request");
      assert.deepEqual(apiCalls, ["/team"], "the team asked once for two getUser calls");
    }
    // Signed out: no team asked
    apiCalls.length = 0;
    assert.equal((await (await serve(t, "preview", `${origin}/me`)).json()).user, null);
    assert.deepEqual(apiCalls, []);
    // The gateway answers for its own company only
    assert.deepEqual(await (await api(t.gateway("portal", "preview"), "/team", { email: "Admin@Acme.example" })).json(), { team: "admin" });
    assert.deepEqual(await (await api(t.gateway("portal", "preview", "c2"), "/team", { email: "admin@acme.example" })).json(), { team: null });
    assert.deepEqual(await (await api(t.gateway("portal", "preview", "c2"), "/team", { email: "bob@other.example" })).json(), { team: "member" });
    assert.deepEqual(await (await api(t.gateway("portal", "preview"), "/team", { email: "" })).json(), { team: null });
  } finally {
    t.c.cleanup();
  }
});

await test("team: removing someone from the team (or changing a role) counts on their next request; the platform unreachable is null", async () => {
  const t = await setup();
  try {
    const origin = `https://${t.previewHost}`;
    const cookie = await emailSignIn(t, origin, "admin@acme.example");
    const team = async () => (await (await serve(t, "preview", `${origin}/me`, { headers: { cookie } })).json()).user.team;
    assert.equal(await team(), "admin");
    t.db.exec(`UPDATE company_member SET role = 'member' WHERE user_id = 'u_admin'`);
    assert.equal(await team(), "member");
    t.db.exec(`DELETE FROM company_member WHERE user_id = 'u_admin'`);
    assert.equal(await team(), null, "removed: at once, same session");
    // The platform's database unreachable: no team (closed), still signed in
    t.db.exec(`INSERT INTO company_member (company_id, user_id, role) VALUES ('c1', 'u_admin', 'admin')`);
    const realDb = t.env.DB;
    t.env.DB = { prepare: () => { throw new Error("D1 down"); } };
    try {
      const me = (await (await serve(t, "preview", `${origin}/me`, { headers: { cookie } })).json()).user;
      assert.equal(me.email, "admin@acme.example");
      assert.equal(me.team, null);
    } finally {
      t.env.DB = realDb;
    }
    assert.equal(await team(), "admin");
  } finally {
    t.c.cleanup();
  }
});

await test("team: /team only for an app environment with \"auth\" on; each call counted as one of the app's outgoing requests", async () => {
  const t = await setup();
  try {
    const gw = t.gateway("portal", "preview");
    let counted = 0;
    const team = (email: string) =>
      handleAppAuthApi(new Request(`https://${APP_AUTH_API_HOST}/team`, { method: "POST", body: JSON.stringify({ email }) }), gw.env as any, { companyId: "c1", app: "portal", env: "preview", tier: "paid", count: () => counted++ });
    const on = await team("owner@acme.example");
    assert.deepEqual(await on.json(), { team: "owner" });
    assert.equal(counted, 1);
    // The same app environment without "auth" (a deploy that turned it off): refused, not counted
    t.c.sql.exec(`UPDATE app_file SET content = '{}' WHERE path = 'openpolsia.json'`);
    resetAppAuthOnCache();
    const off = await team("owner@acme.example");
    assert.equal(off.status, 403);
    assert.equal(counted, 1);
    // Through the gateway too
    assert.equal((await api(gw, "/team", { email: "owner@acme.example" })).status, 403);
  } finally {
    t.c.cleanup();
  }
});

await test("email links: the link is sent after the answer (ctx.waitUntil): an address with access answers before Resend does, with the same text as one without", async () => {
  const dir = mkdtempSync(join(tmpdir(), "op-auth-"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "helper.js"), runtimeModuleSource({}));
  const helper = await import(pathToFileURL(join(dir, "helper.js")).href);
  const real = globalThis.fetch;
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const sent: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as any, init);
    const u = new URL(req.url);
    if (u.hostname === APP_AUTH_API_HOST) return Response.json(u.pathname === "/team" ? { team: null } : { ok: true });
    if (u.hostname === "api.resend.com") {
      await held;
      sent.push(JSON.parse(await req.text()).to);
      return Response.json({ id: "re_1" });
    }
    throw new Error("no internet: " + u.hostname);
  }) as typeof fetch;
  try {
    const env = { AUTH_SECRET: "x".repeat(48), RESEND_KEY: "re_openpolsia" };
    const opts = { name: "Tool", allowed: (email: string) => email === "in@acme.example" };
    const ask = async (email: string) => {
      const request = new Request("https://tool--acme.openpolsia.app/auth/email", { method: "POST", headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" }, body: JSON.stringify({ email }) });
      const later: Promise<unknown>[] = [];
      ((globalThis as any)[Symbol.for("openpolsia.ctx")] ||= new WeakMap()).set(request, { waitUntil: (p: Promise<unknown>) => void later.push(p) });
      const res: Response = await Promise.race([helper.handleAuth(request, env, opts), new Promise<never>((_, no) => setTimeout(() => no(new Error("the answer waited for Resend")), 2000))]);
      return { status: res.status, body: (await res.json()).message.replace(email, "<email>"), later };
    };
    const yes = await ask("in@acme.example");
    const no = await ask("out@acme.example");
    assert.deepEqual([yes.status, yes.body], [no.status, no.body], "the same answer");
    assert.equal(yes.later.length, 1, "the send handed to waitUntil");
    assert.equal(no.later.length, 0);
    assert.deepEqual(sent, [], "not sent yet: the answer came first");
    release();
    await Promise.all(yes.later);
    assert.deepEqual(sent, ["in@acme.example"]);
  } finally {
    globalThis.fetch = real;
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("team: a session the app makes itself (signIn, or a signInLink it didn't email) never has a team, not even for the owner's address; allowed() gets team null for it", async () => {
  const code = APP.replace('import { handleAuth, getUser } from "./__openpolsia.js";', 'import { handleAuth, getUser, signIn, signInLink } from "./__openpolsia.js";')
    .replace("await handleAuth(request, env)", "await handleAuth(request, env, { allowed: (email, u) => u.team === null })")
    .replace('if (url.pathname === "/me")', 'if (url.pathname === "/own") return signIn(request, env, { id: "own", email: url.searchParams.get("email"), via: "google" }, "/me");\n    if (url.pathname === "/ownlink") return new Response(await signInLink(request, env, url.searchParams.get("email"), "/me"));\n    if (url.pathname === "/me")');
  const t = await setup({ code });
  try {
    const origin = `https://${t.previewHost}`;
    // The app's own sign-in, from a typed address: the owner's
    const own = await serve(t, "preview", `${origin}/own?email=Owner@Acme.example`);
    assert.equal(own.status, 303);
    const cookie = "__Host-op_session=" + cookiesOf(own)["__Host-op_session"];
    apiCalls.length = 0;
    const me = (await (await serve(t, "preview", `${origin}/me`, { headers: { cookie } })).json()).user;
    assert.equal(me.email, "owner@acme.example");
    assert.equal(me.team, null, "signIn() proves nothing to the platform");
    assert.deepEqual(apiCalls, [], "not even asked");
    // A link the app handed out itself (not emailed): allowed() gets team null (this app lets only
    // those in), it signs in, with no team
    const link = await (await serve(t, "preview", `${origin}/ownlink?email=owner@acme.example`)).text();
    const signed = await serve(t, "preview", `${origin}/auth/email`, formPost({ t: new URL(link).searchParams.get("t")! }));
    assert.equal(signed.status, 303);
    const linkCookie = "__Host-op_session=" + cookiesOf(signed)["__Host-op_session"];
    assert.equal((await (await serve(t, "preview", `${origin}/me`, { headers: { cookie: linkCookie } })).json()).user.team, null);
    // The same address asking for an emailed link: allowed() gets team "owner" (so here: no link)
    resend.length = 0;
    assert.equal((await serve(t, "preview", `${origin}/auth/email`, formPost({ email: "owner@acme.example" }, { "cf-connecting-ip": "198.51.100.41" }))).status, 200);
    assert.equal(resend.length, 0);
  } finally {
    t.c.cleanup();
  }
});

await test("team: allowed(email, { team }) gets the role: an internal tool lets only the team in (Google and email); allowed(email) alone still works", async () => {
  const t = await setup({ code: APP.replace("await handleAuth(request, env)", 'await handleAuth(request, env, { name: "Tool", allowed: (email, u) => !!u.team })') });
  try {
    const origin = `https://${t.previewHost}`;
    resend.length = 0;
    await serve(t, "preview", `${origin}/auth/email`, formPost({ email: "stranger@example.com" }, { "cf-connecting-ip": "198.51.100.31" }));
    assert.equal(resend.length, 0, "no link for someone outside the team");
    const cookie = await emailSignIn(t, origin, "member@acme.example");
    assert.equal((await (await serve(t, "preview", `${origin}/me`, { headers: { cookie } })).json()).user.team, "member");
    google.id = { email: "outsider@example.com" };
    const no = await googleSignIn(t, origin);
    assert.equal(no.back.status, 403);
    google.id = { email: "Owner@Acme.example" };
    assert.equal((await googleSignIn(t, origin)).back.status, 303, "the owner by Google");
    // A link sent while on the team, used after removal: refused
    resend.length = 0;
    await serve(t, "preview", `${origin}/auth/email`, formPost({ email: "admin@acme.example" }, { "cf-connecting-ip": "198.51.100.32" }));
    const tval = new URL(resend[0].body.text.match(/https:\S+/)[0]).searchParams.get("t")!;
    t.db.exec(`DELETE FROM company_member WHERE user_id = 'u_admin'`);
    assert.equal((await serve(t, "preview", `${origin}/auth/email`, formPost({ t: tval }))).status, 403);
  } finally {
    google.id = {};
    t.c.cleanup();
  }
});

// ---------- The recipe (skills/start-my-business/customer-login.md) ----------

await test("recipe: customer-login.md's own files deploy and work: /account asks to sign in, the login page, an email link, the account page escaped", async () => {
  const blocks = [...RECIPE.matchAll(/```(json|js)\n([\s\S]*?)```/g)].map((m) => ({ lang: m[1], code: m[2] }));
  const json = blocks.find((b) => b.lang === "json")!.code;
  const js = blocks.find((b) => b.lang === "js")!.code;
  assert.deepEqual(JSON.parse(json), { auth: true });
  const t = await setup({ settings: json });
  try {
    t.c.write("apps/portal/index.js", js);
    const out = await t.c.apps.deploy({ name: "portal" }, "acme");
    assert.equal(out.error, undefined, String(out.error));
    resend.length = 0;
    const origin = `https://${t.previewHost}`;
    const away = await serve(t, "preview", `${origin}/account`);
    assert.equal(away.status, 302);
    assert.equal(away.headers.get("location"), `${origin}/auth/login?next=%2Faccount`);
    const login = await (await serve(t, "preview", away.headers.get("location")!)).text();
    assert.match(login, /Sign in with Google/);
    assert.match(login, /Email me a sign-in link/);
    const sent = await serve(t, "preview", `${origin}/auth/email`, formPost({ next: "/account", email: `x${EVIL.replace(/[^a-z]/g, "")}@example.com` }));
    assert.equal(sent.status, 200);
    const tval = new URL(resend[0].body.text.match(/https:\S+/)[0]).searchParams.get("t")!;
    const signed = await serve(t, "preview", `${origin}/auth/email`, formPost({ t: tval }));
    assert.equal(signed.headers.get("location"), "/account");
    const page = await (await serve(t, "preview", `${origin}/account`, { headers: { cookie: "__Host-op_session=" + cookiesOf(signed)["__Host-op_session"] } })).text();
    assert.match(page, /<h1>Hello xscriptalertscript@example\.com<\/h1>/);
    assert.match(page, /<form method="post" action="\/auth\/logout"><button>Sign out<\/button><\/form>/);
    // A Google name with HTML in it
    google.id = { name: `Mallory ${EVIL}` };
    const { session } = await googleSignIn(t, origin);
    const page2 = await (await serve(t, "preview", `${origin}/account`, { headers: { cookie: "__Host-op_session=" + session } })).text();
    assert.match(page2, /<h1>Hello Mallory &quot;&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/h1>/);
    google.id = {};
  } finally {
    t.c.cleanup();
  }
});

// ---------- The worker's routing ----------

await test("worker: /.well-known/jwks.json on firmkit.ai and openpolsia.com (the caller token's public keys, cacheable); 503 without the key; only GET and HEAD", async () => {
  const t = await setup();
  try {
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const env = { ...t.env, OPEN_ID_SIGNING_KEY: JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey)) };
    for (const host of ["firmkit.ai", "openpolsia.com"]) {
      const res = await worker.fetch(new Request(`https://${host}/.well-known/jwks.json`), env, ctx);
      assert.equal(res.status, 200, host);
      assert.equal(res.headers.get("Cache-Control"), "public, max-age=300");
      const { keys } = (await res.json()) as any;
      assert.equal(keys.length, 1);
      assert.equal(keys[0].alg, "EdDSA");
      assert.equal(keys[0].d, undefined, "never the private part");
    }
    assert.equal((await worker.fetch(new Request("https://firmkit.ai/.well-known/jwks.json", { method: "POST" }), env, ctx)).status, 405);
    assert.equal((await worker.fetch(new Request("https://firmkit.ai/.well-known/jwks.json"), t.env, ctx)).status, 503, "no key: none to publish");
  } finally {
    t.c.cleanup();
  }
});

await test("worker: /app-auth/google resolves return addresses as visitors' hosts; Google's callback goes to the broker only for its states", async () => {
  const t = await setup();
  try {
    t.db.exec(`ALTER TABLE company ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
      CREATE TABLE custom_domain (hostname TEXT PRIMARY KEY, company_id TEXT, app_name TEXT, env TEXT, zone TEXT, active_at TEXT, verified_at TEXT, cf_id TEXT, status TEXT, ssl_status TEXT, updated_at TEXT, created_at TEXT, is_primary INTEGER, added_by TEXT);`);
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const call = (url: string, init: RequestInit = {}) => worker.fetch(new Request(url, { redirect: "manual", ...init }), t.env, ctx);
    const state = "w".repeat(43);
    const go = await call(`https://openpolsia.com/app-auth/google?to=${encodeURIComponent(CB(t.previewHost))}&state=${state}`);
    assert.equal(go.status, 303, await go.clone().text());
    assert.match(go.headers.get("location")!, /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
    assert.ok(cookiesOf(go)[APP_AUTH_COOKIE], "the state cookie");
    const body = new URLSearchParams({ to: CB(t.previewHost), state }).toString();
    const post = await call("https://openpolsia.com/app-auth/google", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
    assert.ok(post.status === 405 || post.status === 404, `POST: ${post.status}`);
    for (const host of ["evil.example", "openpolsia.com", "stripe.openpolsia.com", "openpolsia.app", "portal--preview-nottoken--acme.openpolsia.app", "portal--nobody.openpolsia.app"]) {
      const res = await call(`https://openpolsia.com/app-auth/google?to=${encodeURIComponent(CB(host))}&state=${state}`);
      assert.equal(res.status, 400, host);
    }
    const ms = await call(`https://openpolsia.com/app-auth/microsoft?to=${encodeURIComponent(CB(t.previewHost))}&state=${state}`);
    assert.equal(ms.status, 303, await ms.clone().text());
    assert.match(ms.headers.get("location")!, /^https:\/\/login\.microsoftonline\.com\/common\/oauth2\/v2\.0\/authorize\?/);
    const msOurs = await call("https://openpolsia.com/api/auth/callback/microsoft?state=app.abc&code=x");
    assert.equal(msOurs.status, 400);
    assert.match(await msOurs.text(), /another browser/);
    const ours = await call("https://openpolsia.com/api/auth/callback/google?state=app.abc&code=x");
    assert.equal(ours.status, 400);
    assert.match(await ours.text(), /another browser/);
    const theirs = await call("https://openpolsia.com/api/auth/callback/google?state=Zk3pQ9aB0cD1eF2gH3iJ4kL5mN6oP7qR&code=x").catch((e) => e);
    if (theirs instanceof Response) assert.doesNotMatch(await theirs.text(), /another browser/, "Better Auth's own state is Better Auth's");
  } finally {
    t.c.cleanup();
  }
});

await test("a company that holds customer data (customer-data.ts): its apps sign in by email link only, and the buttons come back when it is off; its own sandbox each way", async () => {
  const t = await setup();
  try {
    const url = async () => (await (await serve(t, "preview", `https://${t.previewHost}/env`)).json()).url;
    assert.equal(await url(), "https://openpolsia.com/app-auth/google", "a warm sandbox with the buttons");
    let on: string | null = new Date().toISOString();
    const prepare = t.c.workerEnv.DB.prepare;
    t.c.workerEnv.DB = { prepare: (q: string) => (/SELECT customer_data_at FROM "company"/.test(q) ? { bind: () => ({ first: async () => ({ customer_data_at: on }) }) } : prepare(q)) };
    // The switch went on: the DO is told (worker.ts, updateCompany)
    forgetSwitch();
    t.c.apps.phoneChanged();
    assert.equal(await url(), null, "email links only");
    // The email link still goes out (app-mail.ts signInLinkMail), with next "/"
    t.db.exec(`ALTER TABLE company ADD COLUMN customer_data_at TEXT`);
    t.db.prepare(`UPDATE company SET customer_data_at = ? WHERE id = 'c1'`).run(on);
    forgetSwitch();
    const cookie = await emailSignIn(t, `https://${t.previewHost}`, "owner@acme.example");
    assert.ok(cookie.length > 20);
    t.db.prepare(`UPDATE company SET customer_data_at = NULL WHERE id = 'c1'`).run();
    on = null;
    forgetSwitch();
    t.c.apps.phoneChanged();
    assert.equal(await url(), "https://openpolsia.com/app-auth/google", "back");
  } finally {
    forgetSwitch();
    t.c.cleanup();
  }
});

// ---------- env.COMPANY's pass (runtime r37) ----------

await test("company pass: a Google sign-in keeps the platform's pass in its own cookie (12 hours, HttpOnly); logout and a sign-in without one remove it", async () => {
  const t = await setup();
  try {
    const origin = `https://${t.previewHost}`;
    const { back } = await googleSignIn(t, origin);
    const line = back.headers.getSetCookie().find((l) => l.startsWith(COMPANY_PASS.cookie + "="))!;
    assert.match(line, /HttpOnly; Secure; SameSite=Lax; Max-Age=43200$/);
    const pass = cookiesOf(back)[COMPANY_PASS.cookie];
    const target = (await t.c.apps.passTarget("portal", "preview"))!;
    assert.deepEqual({ ...(await verifyCompanyPass(t.env.BETTER_AUTH_SECRET, target, pass))!, exp: 0 }, { e: "ada@example.com", k: "s", pe: 0, exp: 0 });
    // Not a key the app has: AUTH_SECRET doesn't make or check it
    assert.equal(await verifyCompanyPass("another-secret", target, pass), null);
    const out = await serve(t, "preview", `${origin}/auth/logout`, { method: "POST" });
    assert.ok(out.headers.getSetCookie().some((l) => l.startsWith(COMPANY_PASS.cookie + "=;") && /Max-Age=0/.test(l)), "logout removes it");
  } finally {
    t.c.cleanup();
  }
});

await test("company pass: never from an email link: a link pass (lp) in the link, in an <img> or on another host changes nothing; the link's session clears an older pass", async () => {
  const t = await setup();
  try {
    const origin = `https://${t.previewHost}`;
    // Signed in with Google first: a pass
    const { back } = await googleSignIn(t, origin);
    assert.ok(cookiesOf(back)[COMPANY_PASS.cookie]);
    resend.length = 0;
    await serve(t, "preview", `${origin}/auth/email`, formPost({ email: "member@acme.example" }, { "cf-connecting-ip": "198.51.100.5" }));
    const mail = resend[0].body;
    assert.ok(!/lp=/.test(mail.text + (mail.html || "")), "the email as it goes out has no link pass");
    const link = new URL(mail.text.match(/https:\S+/)[0]);
    // The app seals its own link for the owner and puts it where a mail scanner fetches it: /consume still makes no pass
    const sandbox = t.gateway("portal", "preview");
    for (const [i, lp] of ["x".repeat(40), "eyJqIjoiYSJ9.c2ln"].entries()) {
      const out = (await (await sandbox.fetch(new Request(`https://${APP_AUTH_API_HOST}/consume`, { method: "POST", body: JSON.stringify({ jti: "j".repeat(22) + i, exp: Date.now() + 60_000, email: "Owner@Acme.example".toLowerCase(), lp }) }))).json()) as any;
      assert.equal(out.ok, true, JSON.stringify(out));
      assert.equal(out.pass, undefined, "no pass from /consume, whatever lp says");
    }
    const page = await (await serve(t, "preview", link.toString() + "&lp=" + "y".repeat(40))).text();
    assert.ok(!/name="lp"/.test(page), "the helper carries no lp");
    const signed = await serve(t, "preview", `${origin}/auth/email`, formPost({ t: link.searchParams.get("t")!, lp: "z".repeat(40) }, { cookie: `${COMPANY_PASS.cookie}=${cookiesOf(back)[COMPANY_PASS.cookie]}` }));
    assert.equal(signed.status, 303);
    assert.ok(cookiesOf(signed)["__Host-op_session"], "signed in by the link");
    assert.equal(cookiesOf(signed)[COMPANY_PASS.cookie], "", "and the older pass is removed: an email-link session has no company access");
  } finally {
    t.c.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
