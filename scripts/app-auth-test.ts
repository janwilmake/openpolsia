// Tests for "Sign in with Google" for apps (src/capabilities/hosting/app-auth.ts,
// the helper in app-runtime.ts, CompanyApps and AppGateway in apps.ts):
// openpolsia.json "auth", the app's env, the broker's page and button
// (state, PKCE, nonce, only the /auth/callback of hosts the company serves,
// the return host shown), Google's callback (our state only, the ID
// token's checks, the daily limit), the token (audience, expiry, single
// use), the helper's routes end to end (a sealed state cookie: a leaked
// token is useless in another browser; cross-app CSRF on sessions; sign
// out by POST; allowed(); signOutUsers; unverified email refused), and
// email sign-in links (same-origin, throttled, single-use). Worker apps
// really run (scripts/app-fakes.ts);
// Google's token endpoint and Resend are a fake fetch.
// Run: node scripts/check.mjs app-auth
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { AppGateway, parseAppSettings } from "../src/capabilities/hosting/apps";
import {
  APP_AUTH_API_HOST,
  APP_AUTH_COOKIE,
  APP_AUTH_LIMITS,
  APP_AUTH_PARAM,
  APP_AUTH_ERROR_PARAM,
  APP_AUTH_START_PATH,
  GOOGLE_CALLBACK_PATH,
  appSessionSecret,
  handleAppAuthCallback,
  handleAppAuthStart,
  isAppAuthCallback,
  parseReturnAddress,
  isLocalPath,
  pseudonymousId,
  emailUserId,
  linksPerAppPerDay,
  signAppAuthToken,
  verifyAppAuthToken,
  type AppAuthClaims,
  type ResolveAppHost
} from "../src/capabilities/hosting/app-auth";
import type { AppTarget } from "../src/capabilities/hosting/app-serve";
import { b64url, sha256 } from "../src/platform/encode";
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
const resend: any[] = [];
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
  if (u.hostname === APP_AUTH_API_HOST) {
    assert.ok(sandboxGateway, "a gateway for the sandbox");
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
    if (url.pathname === "/env") return Response.json({ secret: typeof env.AUTH_SECRET === "string" && env.AUTH_SECRET.length >= 40, url: env.AUTH_URL || null });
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
  const c = fakeCompany({ brand: opts.brand });
  c.workerEnv.BETTER_AUTH_URL = "https://openpolsia.com";
  const door = {
    ...hostControlOf(c.apps),
    appAuthInfo: async (app: string, env: any, token: string | null) => JSON.parse(JSON.stringify(c.apps.authInfo(app, env, token))),
    appAuthConsume: async (jti: string, exp: number) => c.apps.authConsume(jti, exp)
  };
  c.workerEnv.COMPANY_DO = { idFromName: (n: string) => n, get: () => door };
  c.write("apps/portal/index.js", opts.code ?? APP);
  c.write("apps/portal/openpolsia.json", opts.settings ?? `{"auth": {"google": true}, "email": true}`);
  const deployed = await c.apps.deploy({ name: "portal" }, "acme");
  assert.equal(deployed.error, undefined, String(deployed.error));
  const token = (c.sql.exec("SELECT preview_token FROM app WHERE name = 'portal'").toArray()[0] as any).preview_token as string;
  // The platform's D1 (company names, daily limits) and env for the broker
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE company (id TEXT PRIMARY KEY, name TEXT, slug TEXT, brand TEXT);
    CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind));`);
  db.prepare(`INSERT INTO company (id, name, slug, brand) VALUES ('c1', ?, 'acme', ?)`).run(opts.name ?? "Acme Bookings", opts.brand ?? null);
  const env: any = {
    DB: d1(db),
    COMPANY_DO: c.workerEnv.COMPANY_DO,
    GOOGLE_CLIENT_ID: CLIENT_ID,
    GOOGLE_CLIENT_SECRET: "google-secret",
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

const press = (t: Setup, to: string, state = "s".repeat(43), site = "openpolsia.com", headers: Record<string, string> = { "sec-fetch-site": "same-origin" }) =>
  handleAppAuthStart(
    new Request(`https://${site}${APP_AUTH_START_PATH}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams({ to, state }).toString() }),
    t.env,
    new URL(`https://${site}${APP_AUTH_START_PATH}`),
    t.resolve
  );

/** The button, then Google's answer: the broker's redirect to the app. */
async function throughGoogle(t: Setup, to: string, state = "s".repeat(43), opts: { site?: string; mutateCallback?: (u: URL) => void; cookie?: string } = {}) {
  const site = opts.site || "openpolsia.com";
  const pressed = await press(t, to, state, site);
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

await test("settings: \"auth\" is read, checked, and can't clash with secrets", () => {
  const ok = parseAppSettings(`{"auth": {"google": true}}`);
  assert.ok(!("error" in ok) && ok.auth?.google === true);
  const off = parseAppSettings(`{"auth": {}}`);
  assert.ok(!("error" in off) && off.auth?.google === false, "email links only");
  assert.match((parseAppSettings(`{"auth": true}`) as any).error, /"auth" in openpolsia\.json is an object/);
  assert.match((parseAppSettings(`{"auth": {"github": true}}`) as any).error, /unknown keys \(github\)/);
  assert.match((parseAppSettings(`{"auth": {"google": "yes"}}`) as any).error, /true or false/);
  assert.match((parseAppSettings(`{"auth": {"google": true}, "secrets": ["AUTH_SECRET"]}`) as any).error, /remove AUTH_SECRET/);
});

await test("deploy: a static app can't ask for \"auth\"; a worker app gets the note and its env", async () => {
  const c = fakeCompany();
  try {
    c.write("apps/plain/index.html", "<h1>hi</h1>");
    c.write("apps/plain/openpolsia.json", `{"auth": {"google": true}}`);
    assert.match(String((await c.apps.deploy({ name: "plain" }, "acme")).error), /only worker apps \(index\.js\) sign people in/);
  } finally {
    c.cleanup();
  }
  const t = await setup();
  try {
    const note = t.deployed.auth as any;
    assert.deepEqual(note.env, ["AUTH_SECRET", "AUTH_URL"]);
    assert.match(note.how, /handleAuth/);
    assert.match(note.recipe, /customer-login\.md/);
    const env = await (await serve(t, "preview", `https://${t.previewHost}/env`)).json();
    assert.deepEqual(env, { secret: true, url: "https://openpolsia.com/app-auth/google" });
  } finally {
    t.c.cleanup();
  }
});

await test("env: a Firmkit company's app signs in on firmkit.cc; preview and live have different session keys", async () => {
  const t = await setup({ brand: "firmkit" });
  try {
    const env = await (await serve(t, "preview", `https://${t.previewHost}/env`)).json();
    assert.equal(env.url, "https://firmkit.cc/app-auth/google");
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

await test("the page: 'Sign in to <company>', where you return to, powered by the brand of the site, escaped, no frames", async () => {
  const t = await setup({ name: `Acme ${EVIL}` });
  try {
    t.c.apps.promote("portal", "acme");
    const res = await start(t, CB("portal--acme.openpolsia.app", "/"));
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Sign in to Acme &quot;&gt;&lt;script&gt;/);
    assert.ok(!html.includes("<script>"), "no script");
    assert.match(html, /powered by OpenPolsia/);
    assert.match(html, /You'll return to <strong>portal--acme\.openpolsia\.app<\/strong>/);
    assert.match(html, /Continue with Google/);
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.match(res.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
    // The Continue button posts here and is answered with a 303 to Google:
    // browsers apply form-action to that redirect, so Google must be in it
    assert.match(res.headers.get("content-security-policy")!, /form-action 'self' https:\/\/accounts\.google\.com;/);
    const fk = await start(t, CB("portal--acme.openpolsia.app"), "s".repeat(43), "firmkit.cc");
    assert.match(await fk.text(), /powered by Firmkit/);
  } finally {
    t.c.cleanup();
  }
});

await test("the page refuses: other sites, other paths, unknown hosts, a bad state, an app without Google, a wrong preview token, a trial, not deployed", async () => {
  const t = await setup();
  try {
    const refused = async (to: string, state = "s".repeat(43), re = /isn't an app that signs in here/) => {
      const res = await start(t, to, state);
      assert.equal(res.status, 400, to);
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
    assert.equal((await start(t, CB(t.previewHost))).status, 200, "the preview with its token");
    t.c.apps.promote("portal", "acme");
    assert.equal((await start(t, CB("app.acme-own.com"))).status, 200, "an own domain");
    // An app that only sends email links
    t.c.write("apps/portal/openpolsia.json", `{"auth": {}}`);
    await t.c.apps.deploy({ name: "portal" }, "acme");
    await refused(CB(t.previewHost), "s".repeat(43), /hasn't turned on Sign in with Google/);
  } finally {
    t.c.cleanup();
  }
});

await test("the button: our state, PKCE S256, a nonce and the minimal scopes; Better Auth's registered redirect URI; cookie HttpOnly Secure Lax", async () => {
  const t = await setup();
  try {
    const res = await press(t, CB(t.previewHost, "/account"));
    assert.equal(res.status, 303);
    const g = new URL(res.headers.get("location")!);
    assert.equal(g.origin + g.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(g.searchParams.get("client_id"), CLIENT_ID);
    assert.equal(g.searchParams.get("redirect_uri"), "https://openpolsia.com/api/auth/callback/google");
    assert.equal(g.searchParams.get("scope"), "openid email profile");
    assert.equal(g.searchParams.get("response_type"), "code");
    assert.equal(g.searchParams.get("code_challenge_method"), "S256");
    assert.match(g.searchParams.get("state")!, /^app\.[A-Za-z0-9_-]{32}$/);
    assert.ok(g.searchParams.get("nonce")!.length >= 22);
    const line = res.headers.getSetCookie()[0];
    assert.match(line, /^__Host-op_app_auth=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
    const fk = await press(t, CB(t.previewHost), "s".repeat(43), "firmkit.cc");
    assert.equal(new URL(fk.headers.get("location")!).searchParams.get("redirect_uri"), "https://firmkit.cc/api/auth/callback/google");
    // Another site's form can't press it
    assert.equal((await press(t, CB(t.previewHost), "s".repeat(43), "openpolsia.com", { "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal((await press(t, CB(t.previewHost), "s".repeat(43), "openpolsia.com", { origin: "https://evil.example" })).status, 403);
  } finally {
    t.c.cleanup();
  }
});

await test("callback routing: only states with our prefix are the broker's; Better Auth keeps its own", () => {
  assert.ok(isAppAuthCallback(new URL("https://openpolsia.com/api/auth/callback/google?state=app.abc&code=x")));
  assert.ok(!isAppAuthCallback(new URL("https://openpolsia.com/api/auth/callback/google?state=Zk3pQ9aB0cD1eF2-H3iJ4kL5mN6o_7qR&code=x")));
  assert.ok(!isAppAuthCallback(new URL("https://openpolsia.com/app-auth/other?state=app.abc")));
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
    assert.deepEqual(await ok.json(), { user: { id: "g_x", email: "ada@example.com", emailVerified: true, name: "Ada", picture: null }, state: "s".repeat(43) });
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
    assert.equal((await start(t, s.to, s.state)).status, 200);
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

await test("email links: the platform's throttle per visitor reaches the app; email: true is needed; the rest works without Google", async () => {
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
  const u = await setup({ settings: `{"auth": {}}` });
  try {
    const origin = `https://${u.previewHost}`;
    const r = await serve(u, "preview", `${origin}/auth/email`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@example.com" }) });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /"email": true/);
    const g = await serve(u, "preview", `${origin}/auth/google`);
    assert.equal(g.status, 500);
    assert.match(await g.text(), /&quot;google&quot;: true/);
  } finally {
    u.c.cleanup();
  }
});

// ---------- The recipe (skills/start-my-business/customer-login.md) ----------

await test("recipe: customer-login.md's own files deploy and work: /account asks to sign in, the login page, an email link, the account page escaped", async () => {
  const blocks = [...RECIPE.matchAll(/```(json|js)\n([\s\S]*?)```/g)].map((m) => ({ lang: m[1], code: m[2] }));
  const json = blocks.find((b) => b.lang === "json")!.code;
  const js = blocks.find((b) => b.lang === "js")!.code;
  assert.deepEqual(JSON.parse(json), { auth: { google: true }, email: true });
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

await test("worker: /app-auth/google resolves return addresses as visitors' hosts; Google's callback goes to the broker only for its states", async () => {
  const t = await setup();
  try {
    t.db.exec(`ALTER TABLE company ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE company ADD COLUMN user_id TEXT;
      CREATE TABLE user_billing (user_id TEXT, subscription_status TEXT);
      CREATE TABLE custom_domain (hostname TEXT PRIMARY KEY, company_id TEXT, app_name TEXT, env TEXT, zone TEXT, active_at TEXT, verified_at TEXT, cf_id TEXT, status TEXT, ssl_status TEXT, updated_at TEXT, created_at TEXT);`);
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const call = (url: string, init: RequestInit = {}) => worker.fetch(new Request(url, { redirect: "manual", ...init }), t.env, ctx);
    const state = "w".repeat(43);
    const page = await call(`https://openpolsia.com/app-auth/google?to=${encodeURIComponent(CB(t.previewHost))}&state=${state}`);
    assert.equal(page.status, 200, await page.clone().text());
    assert.match(await page.text(), /Sign in to Acme Bookings · portal/);
    for (const host of ["evil.example", "openpolsia.com", "stripe.openpolsia.com", "openpolsia.app", "portal--preview-nottoken--acme.openpolsia.app", "portal--nobody.openpolsia.app"]) {
      const res = await call(`https://openpolsia.com/app-auth/google?to=${encodeURIComponent(CB(host))}&state=${state}`);
      assert.equal(res.status, 400, host);
    }
    const ours = await call("https://openpolsia.com/api/auth/callback/google?state=app.abc&code=x");
    assert.equal(ours.status, 400);
    assert.match(await ours.text(), /another browser/);
    const theirs = await call("https://openpolsia.com/api/auth/callback/google?state=Zk3pQ9aB0cD1eF2gH3iJ4kL5mN6oP7qR&code=x").catch((e) => e);
    if (theirs instanceof Response) assert.doesNotMatch(await theirs.text(), /another browser/, "Better Auth's own state is Better Auth's");
  } finally {
    t.c.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
