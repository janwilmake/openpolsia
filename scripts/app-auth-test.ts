// Tests for "Sign in with Google" for apps (src/capabilities/hosting/app-auth.ts,
// the helper in app-runtime.ts, CompanyApps and AppGateway in apps.ts):
// openpolsia.json "auth", the app's env, the broker's page and button
// (state, PKCE, nonce, only hosts the company serves), Google's callback
// (our state only, the ID token's checks, the daily limit), the token
// (audience, expiry, single use), the helper's routes end to end (state
// cookie against login CSRF, unverified email refused, the session), and
// email sign-in links. Worker apps really run (scripts/app-fakes.ts);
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
  pseudonymousId,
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

async function setup(opts: { settings?: string; brand?: string; name?: string } = {}) {
  const c = fakeCompany({ brand: opts.brand });
  c.workerEnv.BETTER_AUTH_URL = "https://openpolsia.com";
  const door = {
    ...hostControlOf(c.apps),
    appAuthInfo: async (app: string, env: any, token: string | null) => JSON.parse(JSON.stringify(c.apps.authInfo(app, env, token))),
    appAuthConsume: async (jti: string, exp: number) => c.apps.authConsume(jti, exp)
  };
  c.workerEnv.COMPANY_DO = { idFromName: (n: string) => n, get: () => door };
  c.write("apps/portal/index.js", APP);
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

const start = (t: Awaited<ReturnType<typeof setup>>, to: string, state = "s".repeat(24), site = "openpolsia.com") => {
  const url = `https://${site}${APP_AUTH_START_PATH}?to=${encodeURIComponent(to)}&state=${encodeURIComponent(state)}`;
  return handleAppAuthStart(new Request(url), t.env, new URL(url), t.resolve);
};

const press = (t: Awaited<ReturnType<typeof setup>>, to: string, state = "s".repeat(24), site = "openpolsia.com", headers: Record<string, string> = { "sec-fetch-site": "same-origin" }) =>
  handleAppAuthStart(
    new Request(`https://${site}${APP_AUTH_START_PATH}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams({ to, state }).toString() }),
    t.env,
    new URL(`https://${site}${APP_AUTH_START_PATH}`),
    t.resolve
  );

/** The button, then Google's answer: the broker's redirect to the app. */
async function throughGoogle(t: Awaited<ReturnType<typeof setup>>, to: string, state = "s".repeat(24), opts: { site?: string; mutateCallback?: (u: URL) => void; cookie?: string } = {}) {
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

async function serve(t: Awaited<ReturnType<typeof setup>>, appEnv: "preview" | "production", url: string, init: RequestInit = {}) {
  sandboxGateway = t.gateway("portal", appEnv);
  const out = await t.c.apps.serve("portal", appEnv, new Request(url, { ...init, redirect: "manual" }));
  assert.equal(out.error, undefined, String(out.error));
  return out.response as Response;
}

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

await test("return addresses: https on a company's host only; no other site, no port, no user, no fragment", () => {
  const env = {};
  assert.equal(parseReturnAddress("http://portal--acme.openpolsia.app/auth/callback", env), null);
  assert.equal(parseReturnAddress("https://user:pw@portal--acme.openpolsia.app/", env), null);
  assert.equal(parseReturnAddress("https://portal--acme.openpolsia.app:8443/", env), null);
  assert.equal(parseReturnAddress("javascript:alert(1)", env), null);
  assert.equal(parseReturnAddress("x".repeat(3000), env), null);
  const u = parseReturnAddress(`https://portal--acme.openpolsia.app/auth/callback?next=%2Fa&${APP_AUTH_PARAM}=old#frag`, env)!;
  assert.equal(u.toString(), "https://portal--acme.openpolsia.app/auth/callback?next=%2Fa", "our parameter and the fragment dropped");
  assert.ok(parseReturnAddress("http://portal--acme.localhost.localhost:8787/x", { LOCAL_DEV: "1" }), "http on localhost in wrangler dev");
});

await test("the page: 'Sign in to <company>', powered by the brand of the site, escaped, no frames", async () => {
  const t = await setup({ name: `Acme ${EVIL}` });
  try {
    t.c.apps.promote("portal", "acme");
    const res = await start(t, "https://portal--acme.openpolsia.app/auth/callback?next=%2F");
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Sign in to Acme &quot;&gt;&lt;script&gt;/);
    assert.ok(!html.includes("<script>"), "no script");
    assert.match(html, /powered by OpenPolsia/);
    assert.match(html, /Continue with Google/);
    assert.match(html, /Back to portal--acme\.openpolsia\.app/);
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.match(res.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
    const fk = await start(t, "https://portal--acme.openpolsia.app/auth/callback", "s".repeat(24), "firmkit.cc");
    assert.match(await fk.text(), /powered by Firmkit/);
  } finally {
    t.c.cleanup();
  }
});

await test("the page refuses: other sites, unknown hosts, a bad state, an app without Google, a wrong preview token, a trial, not deployed", async () => {
  const t = await setup();
  try {
    const refused = async (to: string, state = "s".repeat(24), re = /isn't an app that signs in here/) => {
      const res = await start(t, to, state);
      assert.equal(res.status, 400, to);
      assert.match(await res.text(), re, to);
    };
    await refused("https://evil.example/steal");
    await refused("https://portal--acme.openpolsia.app/cb", "short", /isn't valid/);
    await refused("https://portal--acme.openpolsia.app/cb", "s".repeat(24) + "<", /isn't valid/);
    await refused("https://portal--acme.openpolsia.app/cb", "s".repeat(24), /isn't an app that signs in here/); // live: not promoted yet
    await refused("https://portal--preview-wrongtoken--acme.openpolsia.app/cb");
    await refused("https://portal--acme.firmkit.dev/cb");
    await refused("https://acme.openpolsia.app/cb"); // the website has no app "site" here
    assert.equal((await start(t, `https://${t.previewHost}/auth/callback`)).status, 200, "the preview with its token");
    t.c.apps.promote("portal", "acme");
    assert.equal((await start(t, "https://app.acme-own.com/auth/callback")).status, 200, "an own domain");
    // An app that only sends email links
    t.c.write("apps/portal/openpolsia.json", `{"auth": {}}`);
    await t.c.apps.deploy({ name: "portal" }, "acme");
    await refused(`https://${t.previewHost}/auth/callback`, "s".repeat(24), /hasn't turned on Sign in with Google/);
  } finally {
    t.c.cleanup();
  }
});

await test("the button: our state, PKCE S256, a nonce and the minimal scopes; Better Auth's registered redirect URI; cookie HttpOnly Secure Lax", async () => {
  const t = await setup();
  try {
    const res = await press(t, `https://${t.previewHost}/auth/callback?next=%2Faccount`);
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
    assert.ok(!line.includes(t.previewHost), "the cookie is signed, not readable as a plain return address");
    const fk = await press(t, `https://${t.previewHost}/auth/callback`, "s".repeat(24), "firmkit.cc");
    assert.equal(new URL(fk.headers.get("location")!).searchParams.get("redirect_uri"), "https://firmkit.cc/api/auth/callback/google");
    // Another site's form can't press it
    assert.equal((await press(t, `https://${t.previewHost}/auth/callback`, "s".repeat(24), "openpolsia.com", { "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal((await press(t, `https://${t.previewHost}/auth/callback`, "s".repeat(24), "openpolsia.com", { origin: "https://evil.example" })).status, 403);
  } finally {
    t.c.cleanup();
  }
});

await test("callback routing: only states with our prefix are the broker's; Better Auth keeps its own", () => {
  assert.ok(isAppAuthCallback(new URL("https://openpolsia.com/api/auth/callback/google?state=app.abc&code=x")));
  assert.ok(!isAppAuthCallback(new URL("https://openpolsia.com/api/auth/callback/google?state=Zk3pQ9aB0cD1eF2gH3iJ4kL5mN6oP7qR&code=x")));
  assert.ok(!isAppAuthCallback(new URL("https://openpolsia.com/app-auth/other?state=app.abc")));
});

await test("callback: the code exchanged with the verifier; a token for this app environment; Google's tokens dropped", async () => {
  const t = await setup();
  try {
    google.calls.length = 0;
    google.id = {};
    const { pressed, g, res } = await throughGoogle(t, `https://${t.previewHost}/auth/callback?next=%2Faccount`, "a".repeat(24));
    assert.equal(res.status, 303);
    assert.match(res.headers.getSetCookie()[0], /^__Host-op_app_auth=; .*Max-Age=0/, "the broker's cookie removed");
    const call = google.calls[0];
    assert.equal(call.get("grant_type"), "authorization_code");
    assert.equal(call.get("code"), "4/code-xyz");
    assert.equal(call.get("redirect_uri"), "https://openpolsia.com/api/auth/callback/google");
    assert.equal(b64url(await sha256(call.get("code_verifier")!)), g.searchParams.get("code_challenge"), "PKCE: the verifier matches the challenge");
    assert.ok(pressed);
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
    assert.equal(claims.st, "a".repeat(24));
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
    const noCookie = await throughGoogle(t, `https://${t.previewHost}/auth/callback`, "a".repeat(24), { cookie: "" });
    assert.equal(noCookie.res.status, 400);
    assert.match(await noCookie.res.text(), /another browser/);
    const changed = await throughGoogle(t, `https://${t.previewHost}/auth/callback`, "a".repeat(24), { mutateCallback: (u) => u.searchParams.set("state", "app.forged") });
    assert.equal(changed.res.status, 400);
    for (const bad of [{ nonce: "other" }, { aud: "someone-else" }, { iss: "https://evil.example" }, { exp: 1000 }, { email: undefined }]) {
      google.id = bad;
      const { res } = await throughGoogle(t, `https://${t.previewHost}/auth/callback`);
      assert.equal(res.status, 303, JSON.stringify(bad));
      const to = new URL(res.headers.get("location")!);
      assert.equal(to.searchParams.get(APP_AUTH_ERROR_PARAM), "failed", JSON.stringify(bad));
      assert.equal(to.searchParams.get(APP_AUTH_PARAM), null);
    }
    google.id = {};
    const cancelled = await throughGoogle(t, `https://${t.previewHost}/auth/callback`, "a".repeat(24), {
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
    const { res } = await throughGoogle(t, `https://${t.previewHost}/auth/callback`);
    assert.equal(new URL(res.headers.get("location")!).searchParams.get(APP_AUTH_ERROR_PARAM), "unavailable");
  } finally {
    t.c.cleanup();
  }
});

// ---------- The token at the gateway ----------

await test("gateway: the user once, for this app environment only; expired and forged tokens refused", async () => {
  const t = await setup();
  try {
    const secret = t.env.BETTER_AUTH_SECRET;
    const claims = (over: Partial<AppAuthClaims> = {}): AppAuthClaims => ({ aud: "c1/portal/preview", sub: "g_x", email: "ada@example.com", ev: true, name: "Ada", pic: null, st: "s".repeat(24), jti: b64url(crypto.getRandomValues(new Uint8Array(16))), exp: Date.now() + 60_000, ...over });
    const verify = (gw: AppGateway, token: string) => gw.fetch(new Request(`https://${APP_AUTH_API_HOST}/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) }));
    const token = await signAppAuthToken(secret, claims());
    assert.equal((await verify(t.gateway("portal", "production"), token)).status, 400, "not the live app's");
    assert.equal((await verify(t.gateway("other", "preview"), token)).status, 400, "not another app's");
    assert.equal((await verify(t.gateway("portal", "preview", "c2"), token)).status, 400, "not another company's");
    const ok = await verify(t.gateway("portal", "preview"), token);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { user: { id: "g_x", email: "ada@example.com", emailVerified: true, name: "Ada", picture: null }, state: "s".repeat(24) });
    const again = await verify(t.gateway("portal", "preview"), token);
    assert.deepEqual(await again.json(), { error: "used" }, "single use");
    assert.equal((await verify(t.gateway("portal", "preview"), await signAppAuthToken(secret, claims({ exp: Date.now() - 1 })))).status, 400, "expired");
    assert.equal((await verify(t.gateway("portal", "preview"), await signAppAuthToken("another-secret", claims()))).status, 400, "signed by someone else");
    assert.equal((await verify(t.gateway("portal", "preview"), token.replace(/^./, "x"))).status, 400, "changed");
    const get = await t.gateway("portal", "preview").fetch(new Request(`https://${APP_AUTH_API_HOST}/verify`));
    assert.equal(get.status, 404);
  } finally {
    t.c.cleanup();
  }
});

// ---------- End to end through the app's helper ----------

await test("end to end: the app's /auth/google, the broker, Google, the app's callback, a session; replay and login CSRF refused", async () => {
  const t = await setup();
  try {
    google.id = {};
    const origin = `https://${t.previewHost}`;
    // The app's sign-in link
    const first = await serve(t, "preview", `${origin}/auth/google?next=%2Faccount`);
    assert.equal(first.status, 302);
    const stateCookie = cookiesOf(first)["__Host-op_auth_state"];
    assert.ok(stateCookie && stateCookie.length >= 24);
    const toBroker = new URL(first.headers.get("location")!);
    assert.equal(toBroker.origin + toBroker.pathname, "https://openpolsia.com/app-auth/google");
    assert.equal(toBroker.searchParams.get("to"), `${origin}/auth/callback?next=%2Faccount`);
    assert.equal(toBroker.searchParams.get("state"), stateCookie);
    // The broker's page, its button, Google, the callback
    assert.equal((await start(t, toBroker.searchParams.get("to")!, stateCookie)).status, 200);
    const { res } = await throughGoogle(t, toBroker.searchParams.get("to")!, stateCookie);
    const back = res.headers.get("location")!;
    // Another browser (no state cookie, or another one) can't use it: login CSRF
    const csrf = await serve(t, "preview", back, { headers: { cookie: "__Host-op_auth_state=" + "z".repeat(24) } });
    assert.equal(csrf.status, 400);
    assert.match(await csrf.text(), /start the sign-in again/);
    // That consumed the token: get a fresh one for the real browser
    const fresh = await throughGoogle(t, toBroker.searchParams.get("to")!, stateCookie);
    const signedIn = await serve(t, "preview", fresh.res.headers.get("location")!, { headers: { cookie: "__Host-op_auth_state=" + stateCookie } });
    assert.equal(signedIn.status, 303, await signedIn.clone().text());
    assert.equal(signedIn.headers.get("location"), "/account");
    const session = cookiesOf(signedIn)["__Host-op_session"];
    assert.ok(session);
    assert.match(signedIn.headers.getSetCookie().find((l) => l.startsWith("__Host-op_session="))!, /HttpOnly; Secure; SameSite=Lax; Max-Age=2592000/);
    const me = await (await serve(t, "preview", `${origin}/me`, { headers: { cookie: "__Host-op_session=" + session } })).json();
    assert.equal(me.user.email, "ada@example.com");
    assert.equal(me.user.name, "Ada Lovelace");
    assert.equal(me.user.via, "google");
    assert.match(me.user.id, /^g_/);
    // The same callback again: used
    const replay = await serve(t, "preview", fresh.res.headers.get("location")!, { headers: { cookie: "__Host-op_auth_state=" + stateCookie } });
    assert.equal(replay.status, 400);
    assert.match(await replay.text(), /expired or was already used/);
    // A forged session, and the preview's session on the live app
    assert.equal((await (await serve(t, "preview", `${origin}/me`, { headers: { cookie: "__Host-op_session=" + session.replace(/^./, "x") } })).json()).user, null);
    t.c.apps.promote("portal", "acme");
    assert.equal((await (await serve(t, "production", "https://portal--acme.openpolsia.app/me", { headers: { cookie: "__Host-op_session=" + session } })).json()).user, null);
    // Sign out
    const out = await serve(t, "preview", `${origin}/auth/logout?next=%2F`);
    assert.match(out.headers.getSetCookie()[0], /^__Host-op_session=; .*Max-Age=0/);
  } finally {
    t.c.cleanup();
  }
});

await test("end to end: an unverified Google email isn't signed in; a cancel shows a page; next can't leave the site", async () => {
  const t = await setup();
  try {
    const origin = `https://${t.previewHost}`;
    google.id = { email_verified: false };
    const state = "u".repeat(24);
    const { res } = await throughGoogle(t, `${origin}/auth/callback?next=%2F%2Fevil.example`, state);
    const r = await serve(t, "preview", res.headers.get("location")!, { headers: { cookie: "__Host-op_auth_state=" + state } });
    assert.equal(r.status, 403);
    assert.match(await r.text(), /hasn't verified/);
    google.id = {};
    const ok = await throughGoogle(t, `${origin}/auth/callback?next=%2F%2Fevil.example`, state);
    const signed = await serve(t, "preview", ok.res.headers.get("location")!, { headers: { cookie: "__Host-op_auth_state=" + state } });
    assert.equal(signed.headers.get("location"), "/", "//evil.example is another site: home instead");
    const cancelled = await serve(t, "preview", `${origin}/auth/callback?${APP_AUTH_ERROR_PARAM}=access_denied&next=%2F`);
    assert.match(await cancelled.text(), /cancelled/);
    const other = await serve(t, "preview", `${origin}/somewhere`);
    assert.equal(await other.text(), "home", "other paths are the app's own");
  } finally {
    google.id = {};
    t.c.cleanup();
  }
});

// ---------- Email sign-in links ----------

await test("email links: POST /auth/email sends a link from the company address; GET shows a button; its POST signs in; tampered links refused", async () => {
  const t = await setup();
  try {
    resend.length = 0;
    const origin = `https://${t.previewHost}`;
    const sent = await serve(t, "preview", `${origin}/auth/email`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "email=Grace%40Example.com&next=%2Forders" });
    assert.equal(sent.status, 200);
    assert.match(await sent.text(), /Check your inbox/);
    assert.equal(resend.length, 1);
    assert.equal(resend[0].body.to, "grace@example.com");
    assert.match(resend[0].body.subject, /Your sign-in link for portal--preview-/);
    const link = resend[0].body.text.match(/https:\S+/)[0];
    assert.ok(link.startsWith(`${origin}/auth/email?t=`));
    // Opening the link (or a mail scanner) signs no one in
    const page = await serve(t, "preview", link);
    assert.equal(page.status, 200);
    assert.equal(page.headers.getSetCookie().length, 0);
    const html = await page.text();
    assert.match(html, /Sign in as <strong>grace@example\.com<\/strong>/);
    const tval = new URL(link).searchParams.get("t")!;
    // Another site's form with someone's own link: login CSRF
    for (const h of [{ "sec-fetch-site": "cross-site" }, { origin: "https://evil.example" }]) {
      const csrf = await serve(t, "preview", `${origin}/auth/email`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...h }, body: new URLSearchParams({ t: tval }).toString() });
      assert.equal(csrf.status, 403, JSON.stringify(h));
      assert.equal(csrf.headers.getSetCookie().length, 0);
    }
    const signed = await serve(t, "preview", `${origin}/auth/email`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: tval }).toString() });
    assert.equal(signed.status, 303);
    assert.equal(signed.headers.get("location"), "/orders");
    const session = cookiesOf(signed)["__Host-op_session"];
    const me = await (await serve(t, "preview", `${origin}/me`, { headers: { cookie: "__Host-op_session=" + session } })).json();
    assert.equal(me.user.email, "grace@example.com");
    assert.equal(me.user.via, "email");
    assert.match(me.user.id, /^e_/);
    // A changed link, a bad address, JSON
    const forged = await serve(t, "preview", `${origin}/auth/email`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: tval.replace(/^./, "x") }).toString() });
    assert.equal(forged.status, 400);
    const bad = await serve(t, "preview", `${origin}/auth/email`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "not-an-address" }) });
    assert.equal(bad.status, 400);
    assert.equal(resend.length, 1, "nothing sent for a bad address");
  } finally {
    t.c.cleanup();
  }
});

await test("email links need \"email\": true to send; the rest of the helper works without Google", async () => {
  const t = await setup({ settings: `{"auth": {}}` });
  try {
    resend.length = 0;
    const origin = `https://${t.previewHost}`;
    const r = await serve(t, "preview", `${origin}/auth/email`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@example.com" }) });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /"email": true/);
    const g = await serve(t, "preview", `${origin}/auth/google`);
    assert.equal(g.status, 500);
    assert.match(await g.text(), /&quot;google&quot;: true/);
  } finally {
    t.c.cleanup();
  }
});

// ---------- The recipe (skills/start-my-business/customer-login.md) ----------

await test("recipe: customer-login.md's own files deploy and work: /account asks to sign in, the login page, an email link, the account page escaped", async () => {
  const blocks = [...RECIPE.matchAll(/```(json|js|html)\n([\s\S]*?)```/g)].map((m) => ({ lang: m[1], code: m[2] }));
  const json = blocks.find((b) => b.lang === "json")!.code;
  const js = blocks.find((b) => b.lang === "js")!.code;
  const html = blocks.find((b) => b.lang === "html")!.code;
  assert.deepEqual(JSON.parse(json), { auth: { google: true }, email: true });
  const t = await setup({ settings: json });
  try {
    t.c.write("apps/portal/index.js", js);
    t.c.write("apps/portal/login.html", html);
    const out = await t.c.apps.deploy({ name: "portal" }, "acme");
    assert.equal(out.error, undefined, String(out.error));
    resend.length = 0;
    const origin = `https://${t.previewHost}`;
    const away = await serve(t, "preview", `${origin}/account`);
    assert.equal(away.status, 302);
    assert.equal(away.headers.get("location"), `${origin}/login`);
    assert.match(await (await serve(t, "preview", `${origin}/login`)).text(), /Email me a sign-in link/);
    const sent = await serve(t, "preview", `${origin}/auth/email`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ next: "/account", email: `x${EVIL.replace(/[^a-z]/g, "")}@example.com` }).toString() });
    assert.equal(sent.status, 200);
    const tval = new URL(resend[0].body.text.match(/https:\S+/)[0]).searchParams.get("t")!;
    const signed = await serve(t, "preview", `${origin}/auth/email`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ t: tval }).toString() });
    assert.equal(signed.headers.get("location"), "/account");
    const page = await (await serve(t, "preview", `${origin}/account`, { headers: { cookie: "__Host-op_session=" + cookiesOf(signed)["__Host-op_session"] } })).text();
    assert.match(page, /<h1>Hello xscriptalertscript@example\.com<\/h1>/);
    assert.match(page, /Sign out/);
    // A Google name with HTML in it
    google.id = { name: `Mallory ${EVIL}` };
    const state = "r".repeat(24);
    const { res } = await throughGoogle(t, `${origin}/auth/callback?next=%2Faccount`, state);
    const viaGoogle = await serve(t, "preview", res.headers.get("location")!, { headers: { cookie: "__Host-op_auth_state=" + state } });
    const page2 = await (await serve(t, "preview", `${origin}/account`, { headers: { cookie: "__Host-op_session=" + cookiesOf(viaGoogle)["__Host-op_session"] } })).text();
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
    const state = "w".repeat(24);
    const page = await call(`https://openpolsia.com/app-auth/google?to=${encodeURIComponent(`https://${t.previewHost}/auth/callback`)}&state=${state}`);
    assert.equal(page.status, 200, await page.clone().text());
    assert.match(await page.text(), /Sign in to Acme Bookings · portal/);
    for (const to of ["https://evil.example/x", "https://openpolsia.com/x", "https://stripe.openpolsia.com/x", "https://openpolsia.app/x", "https://portal--preview-nottoken--acme.openpolsia.app/x", "https://portal--nobody.openpolsia.app/x"]) {
      const res = await call(`https://openpolsia.com/app-auth/google?to=${encodeURIComponent(to)}&state=${state}`);
      assert.equal(res.status, 400, to);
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
