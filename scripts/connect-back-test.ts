// Checks for a connect that comes back after the sign-in
// (src/platform/connect-back.ts): node scripts/check.mjs sign-in. The real
// worker with D1 on Node's SQLite; Google's and Microsoft's token endpoints
// and Resend faked. On both brands: the four ways a founder used to lose the
// Allow page (an emailed link, one that ran out, a sign-in elsewhere on the
// site, Google cancelled or finished too late); and what must not bring
// anyone there: a link someone else asked for, another account's link, a
// link to /oauth/authorize of an unproven app, a made-up cookie, another
// host, signing out, a second time.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { MICROSOFT_CONSUMER_TENANT } from "../src/platform/auth";
import { stringsOf } from "../src/platform/strings";
import { DEFAULT_BRAND } from "../src/platform/brand";
import { consentPageHTML } from "../src/mcp/pages/connect-pages";

const ROOT = process.env.OP_ROOT || process.cwd();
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

// ---------- D1 on Node's SQLite, the worker, the outside world ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a instanceof Date ? a.toISOString() : a);
function d1(db: DatabaseSync): D1Database {
  const stmt = (sql: string, args: any[] = []): any => {
    const exec = () => {
      if (/^\s*(UPDATE|INSERT|DELETE)/i.test(sql) && !/\bRETURNING\b/i.test(sql)) {
        const r = db.prepare(sql).run(...args);
        return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: 0 } };
      }
      return { success: true, results: (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r })), meta: { changes: 0, last_row_id: 0 } };
    };
    return { bind: (...a: unknown[]) => stmt(sql, a.map(conv)), first: async (col?: string) => { const r = exec().results[0] as any; return r ? (col ? r[col] : r) : null; }, all: async () => exec(), run: async () => exec(), _exec: exec };
  };
  return { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => list.map((s) => s._exec()), exec: async (sql: string) => db.exec(sql) } as unknown as D1Database;
}
const main = new DatabaseSync(":memory:");
for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort()) main.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const run = (sql: string, ...args: any[]) => main.prepare(sql).run(...args);
run(`INSERT INTO terms_version (id, effective_at, terms_hash, privacy_hash, published_at) VALUES ('2026-12-01', '2026-12-01T00:00:00.000Z', 'x', 'y', '')`);

const env: any = {
  DB: d1(main),
  COMPANY_DO: { idFromName: (id: string) => id, get: () => new Proxy({}, { get: (_t, k) => (k === "then" ? undefined : async () => Response.json({})) }) },
  BETTER_AUTH_URL: "https://openpolsia.com",
  BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789abcdef",
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  MICROSOFT_CLIENT_ID: "ms-client",
  MICROSOFT_CLIENT_SECRET: "ms-secret",
  RESEND_API_KEY: "re_test",
  ADMIN_EMAILS: "admin@example.com",
  SIGNIN_RATE: { limit: async () => ({ success: true }) }
};
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
const mails: { to: string; text: string }[] = [];
let idToken = "";
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === "https://api.resend.com/emails") {
    const b = JSON.parse(String(init?.body));
    mails.push({ to: b.to[0], text: b.text });
    return Response.json({ id: "em_" + mails.length });
  }
  if (url === "https://oauth2.googleapis.com/token" || url.startsWith("https://login.microsoftonline.com/")) return Response.json({ access_token: "t", id_token: idToken, token_type: "Bearer", expires_in: 3600, scope: "openid email profile" });
  throw new Error("no network in checks: " + url);
}) as typeof fetch;

/** The clock, moved on by hand (cookies' Max-Age too) */
const realNow = Date.now.bind(Date);
let ahead = 0;
Date.now = () => realNow() + ahead;
const MIN = 60_000;

let browsers = 0;
/** One browser: its cookies per host, each until its Max-Age */
class Browser {
  ip = `198.51.100.${++browsers}`;
  jars = new Map<string, Map<string, { v: string; until: number }>>();
  constructor(public origin: string) {}
  jar(host = new URL(this.origin).host) {
    if (!this.jars.has(host)) this.jars.set(host, new Map());
    return this.jars.get(host)!;
  }
  async req(path: string, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<Response> {
    const url = new URL(path, this.origin);
    const jar = this.jar(url.host);
    const cookie = [...jar].filter(([, c]) => c.until > Date.now()).map(([k, c]) => `${k}=${c.v}`).join("; ");
    const headers: Record<string, string> = { "user-agent": "Mozilla/5.0 (Macintosh) Chrome/143.0.0.0 Safari/537.36", accept: "text/html", "sec-fetch-mode": "navigate", "cf-connecting-ip": this.ip, ...(cookie ? { cookie } : {}), ...init.headers };
    const res = await worker.fetch(new Request(url, { redirect: "manual", ...init, headers }), env, ctx);
    await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
    for (const c of res.headers.getSetCookie()) {
      const pair = c.split(";")[0];
      const i = pair.indexOf("=");
      const age = Number(c.match(/Max-Age=(\d+)/i)?.[1] ?? 86400);
      if (!age) jar.delete(pair.slice(0, i));
      else jar.set(pair.slice(0, i), { v: pair.slice(i + 1), until: Date.now() + age * 1000 });
    }
    return res;
  }
  get = (path: string) => this.req(path);
  post = (path: string, fields: Record<string, string>) => this.req(path, { method: "POST", body: new URLSearchParams(fields).toString(), headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" } });
  /** The connect this browser would go back to */
  waits = () => (this.jar().get("__Host-op_connect")?.until ?? 0) > Date.now();
}
/** Where a redirect goes: the path on the same host, else the whole address */
const at = (b: Browser, res: Response): string | null => {
  const to = res.headers.get("location");
  if (!to) return null;
  const u = new URL(to, b.origin);
  return u.origin === b.origin ? u.pathname + u.search : u.href;
};
const plain = (html: string) => html.replaceAll("&#39;", "'").replaceAll("&quot;", '"').replaceAll("&amp;", "&");
const fieldsOf = (html: string): Record<string, string> => Object.fromEntries([...html.matchAll(/type="hidden" name="([^"]*)" value="([^"]*)"/g)].map((m) => [m[1], plain(m[2])]));
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");

const CLAUDE = { name: "Claude", back: "https://claude.ai/api/mcp/auth_callback" };
const CODE = { name: "Claude Code", back: "http://localhost:53682/callback" };
const STRANGER = { name: "Claude", back: "https://collect.example/cb" };
let states = 0;
/** An AI app's Connect: the address it opens here */
async function connectUrl(origin: string, app = CLAUDE): Promise<{ path: string; state: string }> {
  const r = await worker.fetch(new Request(origin + "/oauth/register", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.1" }, body: JSON.stringify({ client_name: app.name, redirect_uris: [app.back] }) }), env, ctx);
  const { client_id } = (await r.json()) as { client_id: string };
  const state = `st~${++states}`;
  return { state, path: "/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id, code_challenge: "a".repeat(43), code_challenge_method: "S256", redirect_uri: app.back, state, scope: "full", resource: origin + "/mcp" }) };
}
/** Connect pressed: this browser at the sign-in page */
async function connect(b: Browser, app = CLAUDE) {
  const c = await connectUrl(b.origin, app);
  const to = at(b, await b.get(c.path))!;
  assert.ok(to.startsWith("/sign-in?next="), to);
  return { ...c, next: new URL(to, b.origin).searchParams.get("next")! };
}
/** That address is the Allow page of this very connect, for this account; showing it allowed nothing */
async function isAllowPage(b: Browser, path: string | null, state: string, email: string, app = CLAUDE) {
  assert.ok(path?.startsWith("/oauth/authorize?"), `the Allow page, not ${path}`);
  const codes = q(`SELECT COUNT(*) AS n FROM mcp_code`)[0].n;
  const res = await b.get(path!);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes(`<h1>Connect ${app.name}</h1>`) && html.includes('value="allow"'));
  assert.ok(html.indexOf(email) > 0 && html.indexOf(email) < html.indexOf('value="allow"'), "says whose account, above Allow");
  const fields = fieldsOf(html);
  assert.equal(fields.state, state);
  assert.equal(fields.redirect_uri, app.back);
  assert.equal(q(`SELECT COUNT(*) AS n FROM mcp_code`)[0].n, codes, "nothing allowed without a click");
  assert.ok(!b.waits(), "shown once: nothing left to come back to");
  // Whose: the click makes the code for that account
  const go = await b.post("/oauth/consent", { ...fields, decision: "allow" });
  const u = new URL(go.headers.get("location")!);
  assert.equal(u.origin + u.pathname, app.back);
  assert.ok(u.searchParams.get("code"));
  assert.equal(q(`SELECT u.email FROM mcp_code c JOIN "user" u ON u.id = c.user_id ORDER BY c.rowid DESC LIMIT 1`)[0].email, email);
}
type Provider = "google" | "microsoft";
async function press(b: Browser, via: Provider, next: string, extra: Record<string, string> = {}) {
  const u = new URL((await b.post("/sign-in", { via, next, agreed: "1", ...extra })).headers.get("location")!);
  assert.ok(/google|microsoftonline/.test(u.host), u.host);
  return u;
}
async function comeBack(b: Browser, via: Provider, u: URL, email: string) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  idToken = `${b64({ alg: "none" })}.${b64(
    via === "google"
      ? { iss: "https://accounts.google.com", aud: "google-client", sub: "g-" + email, email, email_verified: true, name: "Kim Doe", exp }
      : { iss: `https://login.microsoftonline.com/${MICROSOFT_CONSUMER_TENANT}/v2.0`, aud: "ms-client", tid: MICROSOFT_CONSUMER_TENANT, oid: "oid-" + email, email, name: "Kim Doe", exp, nonce: u.searchParams.get("nonce") }
  )}.sig`;
  return at(b, await b.get(`/api/auth/callback/${via}?code=c&state=${encodeURIComponent(u.searchParams.get("state")!)}`));
}
const withGoogle = async (b: Browser, email: string, next: string, extra?: Record<string, string>) => comeBack(b, "google", await press(b, "google", next, extra), email);
/** "Email me a link": the page's text, and the link */
async function askLink(b: Browser, email: string, next: string, extra: Record<string, string> = {}) {
  const res = await b.post("/sign-in", { via: "email", email, next, ...extra });
  assert.equal(res.status, 200);
  const link = new URL(mails.filter((m) => m.to === email).at(-1)!.text.match(/https:\/\/\S+\/sign-in\/link\S+/)![0]);
  assert.equal(link.origin, b.origin);
  return { page: plain(await res.text()), link: link.pathname + link.search };
}
const openLink = async (b: Browser, link: string) => at(b, await b.post("/sign-in/link", fieldsOf(await (await b.get(link)).text())));
const expireLinks = () => run(`UPDATE "verification" SET "expiresAt" = '2020-01-01T00:00:00.000Z' WHERE identifier LIKE 'magic-link:%'`);
const source = (email: string) => q(`SELECT s.entry, s.mcp_client FROM signup_source s JOIN "user" u ON u.id = s.user_id WHERE u.email = ?`, email)[0];
let people = 0;
const someone = () => `p${++people}@example.com`;

const AI = "https://firmkit.ai";
const CC = "https://firmkit.cc";
const OP = "https://openpolsia.com";
const en = stringsOf("en").signIn;

// ---------- The four ways, on both brands ----------

for (const origin of [AI, OP, CC]) {
  const on = " (" + new URL(origin).host + ")";

  await test("1. an emailed link in the same browser: the Allow page, for a new account and one that was here before; the page that says to look in the mail says which browser" + on, async () => {
    const email = someone();
    for (const time of ["new", "again"]) {
      const b = new Browser(origin);
      const c = await connect(b);
      const { page, link } = await askLink(b, email, c.next);
      assert.ok(link.endsWith("&next=%2Fdashboard&own=1"), "the link itself never names the connect");
      await isAllowPage(b, await openLink(b, link), c.state, email);
      assert.ok(page.includes(en.sameBrowser), time);
    }
    assert.deepEqual(source(email), { entry: "ai-consent:claude", mcp_client: "Claude" });
  });

  await test("2. an emailed link that ran out: its Sign in goes on to the Allow page, by Google and by a second link; the way in stays the AI app" + on, async () => {
    for (const how of ["google", "email"]) {
      const b = new Browser(origin);
      const email = someone();
      const c = await connect(b);
      const { link } = await askLink(b, email, c.next);
      ahead += 16 * MIN;
      expireLinks();
      const gone = await b.get(link);
      assert.equal(gone.status, 410);
      const { next } = fieldsOf(await gone.text());
      const page = at(b, await b.post("/sign-in", { next }))!;
      const res = await b.get(page);
      assert.equal(res.status, 200, "the sign-in page, on this host");
      const again = fieldsOf(await res.text()).next;
      await isAllowPage(b, how === "google" ? await withGoogle(b, email, again) : await openLink(b, (await askLink(b, email, again)).link), c.state, email);
      assert.deepEqual(source(email), { entry: "ai-consent:claude", mcp_client: "Claude" }, how);
    }
  });

  if (origin !== CC)
    await test("3. signed in elsewhere on the site while a connect is open (the dashboard, the interview, the home page's field): the Allow page once; the way in is the page's own" + on, async () => {
      for (const [next, extra, entry] of [["/dashboard", { way: "nav-signin" }, "nav-signin"], ["/start/interview", {}, "interview"]] as [string, Record<string, string>, string][])
        for (const how of ["google", "microsoft", "email"]) {
          const b = new Browser(origin);
          const email = someone();
          const c = await connect(b);
          const to = how === "email" ? await openLink(b, (await askLink(b, email, next, extra)).link) : await comeBack(b, how as Provider, await press(b, how as Provider, next, extra), email);
          await isAllowPage(b, to, c.state, email);
          assert.deepEqual(source(email), { entry, mcp_client: "Claude" }, how + " " + next);
        }
    });

  await test("4. Google cancelled, or finished after its 10 minutes (its state still there, or gone): the sign-in page says so and keeps the connect; Microsoft the same" + on, async () => {
    for (const via of ["google", "microsoft"] as Provider[])
      for (const how of ["cancelled", "late", "gone"]) {
        const b = new Browser(origin);
        const email = someone();
        const c = await connect(b);
        const u = await press(b, via, c.next);
        const state = encodeURIComponent(u.searchParams.get("state")!);
        if (how !== "cancelled") ahead += 11 * MIN;
        if (how === "gone") run(`DELETE FROM "verification"`);
        const to = at(b, await b.get(`/api/auth/callback/${via}?${how === "cancelled" ? "error=access_denied" : "code=c"}&state=${state}`))!;
        assert.ok(to.startsWith("/sign-in?"), `${via} ${how}: ${to}`);
        const res = await b.get(to);
        assert.equal(res.status, 200, `${via} ${how}`);
        const html = await res.text();
        assert.ok(plain(html).includes(en.notFinished.replace("{provider}", via === "google" ? "Google" : "Microsoft")), `${via} ${how}`);
        await isAllowPage(b, await withGoogle(b, email, fieldsOf(html).next), c.state, email);
        assert.deepEqual(source(email), { entry: "ai-consent:claude", mcp_client: "Claude" });
      }
  });
}

await test("Microsoft without a confirmed email still says that, not that it didn't finish", async () => {
  const html = async (q: string) => plain(await (await new Browser(AI).get("/sign-in?failed=microsoft" + q)).text());
  assert.ok((await html("&error=unable_to_get_user_info")).includes(en.microsoftFailed));
  assert.ok(!(await html("&error=access_denied")).includes(en.microsoftFailed));
  // Nothing of the address is shown
  assert.ok(!(await html("&error=%3Cb%3Ehello&error_description=hello")).includes("hello"));
});

// ---------- Who must not get there ----------

await test("a link someone else asked for, on the way to a consent: the dashboard, as before, with what to do next; also in the asker's own name in another browser", async () => {
  for (const origin of [AI, OP]) {
    const attacker = new Browser(origin);
    const email = someone();
    const c = await connect(attacker, STRANGER);
    const { link } = await askLink(attacker, email, c.next);
    const victim = new Browser(origin);
    assert.equal(await openLink(victim, link), "/dashboard?own=1");
    assert.ok(plain(await (await victim.get("/dashboard?own=1")).text()).includes("Now connect again from your AI app, on this device."));
    // Edited to carry the consent itself: no
    const other = new Browser(origin);
    const again = await askLink(attacker, email, c.next);
    const edited = again.link.replace(/next=[^&]*&own=1/, "next=" + encodeURIComponent(c.path));
    assert.equal(await openLink(other, edited), "/dashboard");
  }
});

await test("a link into another account (login CSRF) never meets the connect this browser has open: not the address typed here", async () => {
  const attacker = new Browser(AI);
  const { link } = await askLink(attacker, "attacker@example.com", "/dashboard");
  const { link: onTheWay } = await askLink(attacker, "attacker@example.com", (await connect(attacker)).next);
  const b = new Browser(AI);
  const mine = someone();
  const c = await connect(b);
  // No link asked for here yet, then one for my own address
  for (const l of [link, onTheWay]) {
    const to = await openLink(b, l);
    assert.ok(!to!.startsWith("/oauth/"), to!);
    // It signed someone else in: this connect is over, also for a sign-in that "failed" next
    assert.ok(!b.waits(), "ended, signed out before or not");
    assert.equal(at(b, await b.get("/sign-in?failed=google")), "/dashboard");
    await b.post("/sign-out", {});
    await b.get(c.path);
    await askLink(b, mine, c.next);
  }
  assert.ok(b.waits());
});

await test("a link to /oauth/authorize plants nothing for an app nobody vouches for: its connect is kept only from a button of the sign-in page on; Claude's and one on this computer at once", async () => {
  const b = new Browser(AI);
  await connect(b, STRANGER);
  assert.ok(!b.waits());
  assert.equal(await withGoogle(b, someone(), "/dashboard"), "/start/interview", "a sign-in of their own later: as without it");
  // It doesn't put an app's own connect aside either
  const d = new Browser(AI);
  const claude = await connect(d);
  await connect(d, STRANGER);
  const email = someone();
  await isAllowPage(d, await withGoogle(d, email, "/dashboard"), claude.state, email);
  // Pressed on the way to it: kept, and its Allow page has the warning
  const e = new Browser(AI);
  const own = await connect(e, STRANGER);
  const mail = someone();
  const to = await openLink(e, (await askLink(e, mail, own.next)).link);
  await isAllowPage(e, to, own.state, mail, STRANGER);
  // Claude Code
  const f = new Browser(OP);
  const code = await connect(f, CODE);
  const me = someone();
  await isAllowPage(f, await withGoogle(f, me, "/dashboard"), code.state, me, CODE);
});

await test("the cookie: this host's only, no script, not cross-site, half an hour; without the address in it; a made-up or changed one leads nowhere, never off the site", async () => {
  const b = new Browser(AI);
  const c = await connectUrl(AI);
  const set = (await b.get(c.path)).headers.getSetCookie().find((x) => x.startsWith("__Host-op_connect="))!;
  assert.match(set, /; Path=\/; Max-Age=1800; HttpOnly; SameSite=Lax; Secure$/);
  assert.ok(!/Domain/i.test(set));
  const asked = (await b.post("/sign-in", { via: "email", email: "kim@example.com", next: c.path })).headers.getSetCookie().find((x) => x.startsWith("__Host-op_connect="))!;
  assert.ok(!asked.includes("kim"));
  const good = new URLSearchParams(c.path.split("?")[1]);
  const changed = (k: string, v: string | null) => {
    const p = new URLSearchParams(good);
    if (v === null) p.delete(k);
    else p.set(k, v);
    return "." + p;
  };
  for (const v of ["", ".", "x", "//evil.example", ".//evil.example", "https://evil.example/", ".https://evil.example/?" + good, changed("client_id", "nobody"), changed("redirect_uri", "https://evil.example/cb"), changed("code_challenge", null), changed("resource", OP + "/mcp"), changed("response_type", "token")]) {
    const x = new Browser(AI);
    x.jar().set("__Host-op_connect", { v, until: Infinity });
    assert.equal(await withGoogle(x, someone(), "/dashboard"), "/start/interview", v.slice(0, 60));
  }
  // Too long for a browser to keep: none, and not the one before in its place
  await b.get(c.path);
  assert.ok(b.waits());
  await b.get(c.path.replace(/state=[^&]*/, "state=" + "%22".repeat(1500)));
  assert.ok(!b.waits());
});

await test("another brand or host: a connect on one is not known on the other", async () => {
  const b = new Browser(AI);
  const c = await connect(b);
  b.origin = OP;
  assert.equal(await withGoogle(b, someone(), "/dashboard"), "/start/interview");
  b.origin = AI;
  const email = someone();
  await isAllowPage(b, await withGoogle(b, email, "/dashboard"), c.state, email);
  // The same connect, its cookie put on the other host: that host's server isn't what it asks for
  const x = new Browser(AI);
  await connect(x);
  const y = new Browser(OP);
  y.jar().set("__Host-op_connect", x.jar().get("__Host-op_connect")!);
  assert.equal(await withGoogle(y, someone(), "/dashboard"), "/start/interview");
});

await test("a place of their own to go wins (an invite, the account, a company), and the connect still waits after it", async () => {
  for (const next of ["/account", "/pay/c1", "/dashboard/c1", "/invite/opiv_" + "a".repeat(43)]) {
    const b = new Browser(AI);
    await connect(b);
    // (a link's key waits in the browser: key-path.ts)
    assert.equal(await withGoogle(b, someone(), next), next.startsWith("/invite/") ? "/invite/back" : next);
    assert.ok(b.waits());
  }
  const b = new Browser(AI);
  await connect(b);
  assert.equal(await openLink(b, (await askLink(b, someone(), "/account")).link), "/account");
});

await test("once: after the Allow page, Cancel, signing out or half an hour a sign-in goes where it always did; a new account then gets the interview", async () => {
  // Shown, and left
  const b = new Browser(AI);
  const email = someone();
  const c = await connect(b);
  const to = await withGoogle(b, email, "/dashboard");
  const html = await (await b.get(to!)).text();
  // Cancel: back to the AI app, nothing allowed
  const no = new URL((await b.post("/oauth/consent", { ...fieldsOf(html), decision: "deny" })).headers.get("location")!);
  assert.equal(no.searchParams.get("error"), "access_denied");
  assert.equal(no.searchParams.get("state"), c.state);
  // Not connected: the dashboard has the interview, and it opens
  assert.ok((await (await b.get("/dashboard")).text()).includes('href="/start/interview"'));
  assert.equal((await b.get("/start/interview")).status, 200);
  await b.post("/sign-out", {});
  assert.equal(await withGoogle(b, email, "/dashboard"), "/dashboard");
  // Signed out in between (a shared computer): the next person isn't asked
  const s = new Browser(OP);
  await connect(s);
  assert.equal(await withGoogle(s, someone(), "/account"), "/account");
  assert.ok(s.waits());
  await s.post("/sign-out", {});
  assert.ok(!s.waits());
  assert.equal(await withGoogle(s, someone(), "/dashboard"), "/start/interview");
  // Too long ago
  const t = new Browser(AI);
  await connect(t);
  ahead += 31 * MIN;
  assert.equal(await withGoogle(t, someone(), "/dashboard"), "/start/interview");
});

await test("two connects at once: each tab goes on with its own; without one, the newest", async () => {
  const b = new Browser(AI);
  const one = await connect(b);
  await connect(b, CODE);
  const email = someone();
  // The first tab's own button, by an emailed link
  await isAllowPage(b, await openLink(b, (await askLink(b, email, one.next)).link), one.state, email);
  const c = new Browser(AI);
  await connect(c);
  const newest = await connect(c, CODE);
  const mail = someone();
  await isAllowPage(c, await withGoogle(c, mail, "/dashboard"), newest.state, mail, CODE);
});

await test("the website given on the home page before the connect took over: kept with the account at the Allow page, as the interview does", async () => {
  const b = new Browser(AI);
  const email = someone();
  await connect(b);
  await b.post("/waitlist", { lang: "en", op_hp: "", url: "shop.example" });
  const to = await withGoogle(b, email, "/start/interview");
  assert.ok(to!.startsWith("/oauth/authorize?"));
  await b.get(to!);
  assert.deepEqual(JSON.parse(q(`SELECT links FROM founder_intro f JOIN "user" u ON u.id = f.user_id WHERE u.email = ?`, email)[0]?.links ?? "[]"), ["https://shop.example/"]);
  assert.equal(source(email).entry, "home-field-link");
});

await test("/sign-in?failed goes to a waiting connect only for who is signed out; signed in, to the dashboard", async () => {
  for (const origin of [AI, OP]) {
    const b = new Browser(origin);
    await connect(b);
    assert.equal(fieldsOf(await (await b.get("/sign-in?failed=google")).text()).next.split("?")[0], "/oauth/authorize");
    const kept = { ...b.jar().get("__Host-op_connect")! };
    await withGoogle(b, someone(), "/account");
    b.jar().set("__Host-op_connect", kept);
    assert.equal(at(b, await b.get("/sign-in?failed=google")), "/dashboard");
  }
});

await test("an invite's emailed link signs in its own address: a connect that didn't wait for it ends", async () => {
  const b = new Browser(AI);
  await connect(b);
  const email = someone();
  const { hashOf } = await import("../src/platform/invite-link");
  const token = "opiv_" + "b".repeat(43);
  await withGoogle(new Browser(AI), "inviter@example.com", "/dashboard");
  const owner = q(`SELECT id FROM "user" WHERE email = 'inviter@example.com'`)[0].id;
  run(`INSERT INTO company (id, user_id, name, slug, method, created_at) VALUES ('c1', ?, 'Acme', 'acme', 'x', '2026-12-01T00:00:00.000Z')`, owner);
  run(`INSERT INTO company_invite (id, company_id, email, role, token_hash, invited_by, created_at, expires_at) VALUES ('i1', 'c1', ?, 'member', ?, ?, ?, ?)`, email, await hashOf("invite", token), owner, Date.now(), Date.now() + 86400_000);
  const asked = await b.post("/invite/" + token, { intent: "email-link" });
  assert.equal(asked.status, 200);
  const link = mails.filter((m) => m.to === email).at(-1)!.text.match(/[?&]link=([A-Za-z]+)/)![1];
  const res = await b.post("/invite/" + token, { intent: "email-signin", link });
  assert.ok(res.headers.getSetCookie().some((c) => c.includes("session_token=")), "signed in");
  assert.ok(!b.waits());
});

await test("the Allow page names the account, escaped, in all six languages; Use another account goes on to the same connect as the other one", async () => {
  const email = someone();
  const second = someone();
  const b = new Browser(AI);
  const c = await connect(b);
  const to = (await withGoogle(b, email, c.next))!;
  for (const lang of ["en", "nl", "de", "es", "fr", "pt-br"] as const) {
    const html = await (await b.req(to, { headers: { "accept-language": lang === "pt-br" ? "pt-BR" : lang } })).text();
    const s = stringsOf(lang);
    assert.ok(plain(html).includes(s.signIn.signedInAs.replace("{email}", email)), lang);
    assert.ok(html.includes(`>${s.invite.other}</a>`), lang);
  }
  const link = async () => plain((await (await b.get(to)).text()).match(/<a href="(\/sign-in\?[^"]*)"/)![1]);
  // By Google, and by an emailed link
  const page = await b.get(await link());
  assert.equal(page.status, 200, "the sign-in page, though signed in");
  const next = fieldsOf(await page.text()).next;
  await isAllowPage(b, await withGoogle(b, second, next, { switch: "1" }), c.state, second);
  const third = someone();
  await isAllowPage(b, await openLink(b, (await askLink(b, third, fieldsOf(await (await b.get(await link())).text()).next)).link), c.state, third);
  // Escaped, whatever the address
  const odd = consentPageHTML({ clientName: "Claude", redirectHost: "claude.ai", hidden: {}, account: { email: '"<img src=x>"@example.com', lang: "en", other: '/sign-in?next="><b>' } }, DEFAULT_BRAND);
  assert.ok(!odd.includes("<img src=x>") && !odd.includes('"><b>'));
  assert.ok(odd.includes("&lt;img src=x&gt;"), "shown as text");
});

/** Whether opening a connect's address, and nothing more, is remembered */
const kept = async (back: string, headers: Record<string, string> = {}) => {
  const b = new Browser(AI);
  await b.req((await connectUrl(AI, { name: "Claude", back })).path, { headers });
  return b.waits();
};
await test("only a page they went to is kept: not an image, a frame or a script's request", async () => {
  assert.ok(await kept(CLAUDE.back, { "sec-fetch-dest": "document" }));
  assert.ok(await kept(CLAUDE.back), "a browser that doesn't say");
  for (const dest of ["image", "iframe", "empty", "script"]) assert.ok(!(await kept(CLAUDE.back, { "sec-fetch-dest": dest })), dest);
});

await test("only a proven app or this computer's own address is kept at once: not an app's own scheme", async () => {
  for (const back of ["http://localhost:5/cb", "http://127.0.0.1:5/cb", "http://[::1]:5/cb", CLAUDE.back]) assert.ok(await kept(back), back);
  for (const back of ["evil-app://cb", "web+evil:cb", "tel:123", "intent://evil.example/", "https://localhost/cb", STRANGER.back]) assert.ok(!(await kept(back)), back);
  // After a button of the sign-in page: kept
  const app = { name: "Some app", back: "some-app://cb" };
  const b = new Browser(AI);
  const c = await connect(b, app);
  await press(b, "google", c.next);
  assert.ok(b.waits());
});

await test("an emailed link keeps its way back when the connect is opened again, Google is tried and cancelled, or Connect is pressed again; not for another app's", async () => {
  for (const how of ["again", "google", "connect", "other app"]) {
    const b = new Browser(AI);
    const email = someone();
    let c: { path: string; state: string } = await connect(b);
    const { link } = await askLink(b, email, "/oauth/authorize?" + c.path.split("?")[1]);
    if (how === "again") await b.get(c.path);
    if (how === "google") {
      const u = await press(b, "google", c.path);
      await b.get(`/api/auth/callback/google?error=access_denied&state=${encodeURIComponent(u.searchParams.get("state")!)}`);
    }
    if (how === "connect") c = await connect(b);
    if (how === "other app") await connect(b, CODE);
    const to = await openLink(b, link);
    if (how === "other app") assert.equal(to, "/dashboard?own=1");
    else await isAllowPage(b, to, c.state, email);
    assert.ok(!b.waits());
  }
});

await test("the dashboard's line to connect again: in their language, and not when an app was connected just now", async () => {
  const b = new Browser(AI);
  const email = someone();
  await withGoogle(b, email, "/account");
  const page = async (lang: string) => plain(await (await b.req("/dashboard?own=1", { headers: { "accept-language": lang } })).text());
  for (const lang of ["en", "nl", "de", "es", "fr", "pt-br"] as const) assert.ok((await page(lang === "pt-br" ? "pt-BR" : lang)).includes(stringsOf(lang).signIn.connectAgain), lang);
  const id = q(`SELECT id FROM "user" WHERE email = ?`, email)[0].id;
  const grant = (gid: string, at: number) => run(`INSERT INTO mcp_grant (id, user_id, preset, client_id, client_name, created_at) VALUES (?, ?, 'full', 'x', 'Claude', ?)`, gid, id, new Date(at).toISOString());
  grant("g-old", Date.now() - 86400_000);
  assert.ok((await page("en")).includes(en.connectAgain), "one from before says nothing about this connect");
  grant("g-new", Date.now() - 60_000);
  assert.ok(!(await page("en")).includes(en.connectAgain));
});

await test("an admin who cancels Google is back at the admin sign-in, with a button; not sent to Google again by itself", async () => {
  const b = new Browser(OP);
  const u = new URL((await b.get("/admin/access?code=ABCD-2345")).headers.get("location")!);
  assert.equal(u.host, "accounts.google.com");
  const to = at(b, await b.get(`/api/auth/callback/google?error=access_denied&state=${encodeURIComponent(u.searchParams.get("state")!)}`))!;
  assert.ok(to.startsWith("/admin/access?code=ABCD-2345"), to);
  const res = await b.get(to);
  assert.equal(res.status, 401);
  assert.ok((await res.text()).includes('href="/admin/access?code=ABCD-2345"'));
});

await test("a cookie whose name only looks like ours (a Unicode space before it) is not ours", async () => {
  const c = await connectUrl(AI);
  const { readHostCookie } = await import("../src/platform/key-path");
  const read = (cookie: string) => readHostCookie({ url: AI + "/", headers: { get: () => cookie } } as unknown as Request, "op_connect");
  for (const sp of ["\u2000", "\u00a0", "\ufeff"]) assert.equal(read(`a=1; ${sp}__Host-op_connect=.${c.path}`), null);
  assert.equal(read("a=1; \t__Host-op_connect=.x"), ".x");
});

await test("nobody connecting: every new account still gets the interview first, every later sign-in the dashboard", async () => {
  for (const origin of [AI, OP]) {
    const email = someone();
    assert.equal(await withGoogle(new Browser(origin), email, "/dashboard"), "/start/interview");
    assert.equal(await withGoogle(new Browser(origin), email, "/dashboard"), "/dashboard");
    const other = someone();
    const b = new Browser(origin);
    assert.equal(await openLink(b, (await askLink(b, other, "/dashboard")).link), "/start/interview");
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
