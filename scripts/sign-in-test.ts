// Checks for sign-in (src/platform/sign-in.ts, src/platform/auth.ts):
// node scripts/check.mjs sign-in. The real worker (src/worker.ts) with D1 on
// Node's SQLite; Google's and Microsoft's token endpoints and Resend faked.
// Covered: the sign-in page (Google, Microsoft only when its secrets are
// set, "email me a link"); founder pages send a signed-out visitor there,
// back after (the next allow-list); Microsoft: state, PKCE S256, the nonce,
// scopes, no ID-token sign-in, which email counts as verified (personal
// accounts, work accounts with xms_edov, nothing else), linking to an
// existing user by verified email only; the emailed link: one email
// whether or not the address has an account, hashed at rest, 15 minutes,
// once, a button before it signs in, any browser, the old session ended,
// never into an account that signs in with Google or Microsoft, a new
// account as a first Google sign-in makes one; the rate limits (per IP and
// per address, a minute and a day); same-origin POSTs only; how each
// session started (session.sign_in) and the admin pages taking only
// Google's; the store reviewers' password login (review-login.ts); the line about the terms under every way in, in each language,
// and the acceptance stored when such a sign-in completes, only then.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { MICROSOFT_CONSUMER_TENANT, microsoftNonce, microsoftUserInfo, microsoftVerifiedEmail } from "../src/platform/auth";
import { SIGN_IN_EMAILS_PER_ADDRESS_DAY, SIGN_IN_EMAILS_PER_ADDRESS_IP_DAY, SIGN_IN_EMAILS_PER_IP_DAY, ipPrefix, linkNext, safeNext } from "../src/platform/sign-in";
import { REVIEW_TRIES_PER_IP_DAY } from "../src/platform/review-login";
import { DAILY_CAPS } from "../src/platform/caps";
import { googleSession } from "../src/platform/admin";
import { LANGS, LANG_CODES } from "../src/platform/strings";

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

// ---------- D1 on Node's SQLite (as in members-test.ts) ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a instanceof Date ? a.toISOString() : a);
function d1(db: DatabaseSync): D1Database {
  const meta = () => ({ changes: Number((db.prepare("SELECT changes() AS n").get() as any).n), last_row_id: 0 });
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      const r = (db.prepare(q).all(...args) as any[])[0];
      if (!r) return null;
      return col ? r[col] : { ...r };
    },
    all: async () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: meta() }),
    run: async () => {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
    _exec: () => {
      if (/^\s*(UPDATE|INSERT|DELETE)/i.test(q) && !/\bRETURNING\b/i.test(q)) {
        const r = db.prepare(q).run(...args);
        return { results: [], meta: { changes: Number(r.changes), last_row_id: 0 } };
      }
      return { results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), meta: meta() };
    }
  });
  return {
    prepare: (q: string) => stmt(q),
    batch: async (list: any[]) => {
      db.exec("BEGIN");
      try {
        const out = list.map((s) => s._exec());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    exec: async (q: string) => db.exec(q)
  } as unknown as D1Database;
}

const main = new DatabaseSync(":memory:");
main.exec(`CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, created_at TEXT)`);
// A company page signed out: on to sign-in by its slug (an unknown one is a 404, company-path.ts)
main.exec(`INSERT INTO "company" (id, user_id, name, slug) VALUES ('c1', 'u0', 'Acme', 'acme')`);
for (const m of ["0001_auth", "0047_brand", "0013_daily_caps", "0046_signup_source", "0068_user_country", "0011_admin_access", "0010_alert_log", "0105_session_sign_in", "0087_notices", "0167_mail_steps"]) {
  main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
}
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const nowIso = new Date().toISOString();
// Olive signs in with Google; Lena with emailed links only; Uma's address was never verified; Jan is the admin
for (const [id, email, verified] of [["u1", "olive@example.com", 1], ["u2", "lena@example.com", 1], ["u3", "uma@example.com", 0], ["u9", "jan@example.com", 1]] as const) {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`).run(id, email.split("@")[0], email, verified, nowIso, nowIso);
}
for (const [id, sub] of [["u1", "g-olive"], ["u9", "g-jan"]]) {
  main.prepare(`INSERT INTO "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") VALUES (?, ?, 'google', ?, ?, ?)`).run("acc_" + id, sub, id, nowIso, nowIso);
}

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";
const FIRMKIT = "https://firmkit.cc";

/** A session row and its cookie (sign_in: how it started; NULL: from before migration 0105) */
async function sessionCookie(userId: string, signIn: string | null = "google"): Promise<{ cookie: string; token: string; id: string }> {
  const token = "sess_" + userId + "_" + crypto.randomUUID().replace(/-/g, "");
  const id = crypto.randomUUID();
  const exp = new Date(Date.now() + 7 * 86400_000).toISOString();
  main.prepare(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId, sign_in) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, exp, token, nowIso, nowIso, userId, signIn);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)))));
  return { cookie: `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`, token, id };
}

// The sign-in burst limit (the SIGNIN_RATE binding): 5 a minute per key
const rateHits = new Map<string, number>();
const env: any = {
  DB,
  BETTER_AUTH_URL: ORIGIN,
  BETTER_AUTH_SECRET: SECRET,
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  MICROSOFT_CLIENT_ID: "ms-client",
  MICROSOFT_CLIENT_SECRET: "ms-secret",
  RESEND_API_KEY: "re_test",
  ADMIN_EMAILS: "jan@example.com",
  SIGNIN_RATE: {
    limit: async ({ key }: { key: string }) => {
      const n = (rateHits.get(key) || 0) + 1;
      rateHits.set(key, n);
      return { success: n <= 5 };
    }
  }
};
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
async function call(input: string, init: RequestInit = {}, ip = "203.0.113.9"): Promise<Response> {
  const req = new Request(input, { redirect: "manual", ...init });
  if (!req.headers.has("cf-connecting-ip")) req.headers.set("cf-connecting-ip", ip);
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
  return res;
}

// Email to a fake Resend; Google's and Microsoft's token endpoints; nothing else leaves
const mails: { to: string; subject: string; text: string }[] = [];
let googleIdToken = "";
let msIdToken = "";
const msTokenRequests: URLSearchParams[] = [];
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === "https://api.resend.com/emails") {
    const b = JSON.parse(String(init?.body));
    mails.push({ to: b.to[0], subject: b.subject, text: b.text });
    return Response.json({ id: "em_" + mails.length });
  }
  if (url === "https://oauth2.googleapis.com/token" && googleIdToken) {
    return Response.json({ access_token: "ya29.test", id_token: googleIdToken, token_type: "Bearer", expires_in: 3600, scope: "openid email profile" });
  }
  if (url === "https://login.microsoftonline.com/common/oauth2/v2.0/token" && msIdToken) {
    msTokenRequests.push(new URLSearchParams(String(init?.body ?? "")));
    return Response.json({ access_token: "eyJ.ms.at", id_token: msIdToken, token_type: "Bearer", expires_in: 3600, scope: "openid email profile" });
  }
  throw new Error("no network in checks: " + url);
}) as typeof fetch;

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const FORM = { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" };
const post = (path: string, body: string, cookie?: string, origin = ORIGIN, ip?: string) => call(origin + path, { method: "POST", headers: { ...FORM, ...(cookie ? { cookie } : {}) }, body }, ip);
/** The cookies a response sets, as a Cookie header (cleared ones left out) */
const cookiesOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .filter((c) => !/Max-Age=0/i.test(c))
    .map((c) => c.split(";")[0])
    .join("; ");
const sessionTokenOf = (res: Response) => {
  const c = res.headers.getSetCookie().find((x) => /better-auth\.session_token=/.test(x) && !/Max-Age=0/i.test(x));
  return c ? decodeURIComponent(c.split(";")[0].split("=")[1]).split(".")[0] : null;
};
/** Where a redirect goes, absolute (Better Auth's callbacks answer the path as given) */
const locOf = (res: Response, origin = ORIGIN) => new URL(res.headers.get("location")!, origin).href;
/** A new minute and a new day for the sign-in limits */
const freshLimits = () => {
  rateHits.clear();
  main.prepare(`DELETE FROM daily_cap WHERE kind LIKE 'signin_%'`).run();
  main.prepare(`DELETE FROM alert_log`).run();
};
const usersOf = (email: string) => q(`SELECT id, emailVerified FROM "user" WHERE lower(email) = ?`, email);
const links = () => q(`SELECT COUNT(*) AS n FROM "verification" WHERE identifier LIKE 'magic-link:%'`)[0].n;
const linkIn = (text: string) => (text.match(/https:\/\/[a-z.]+\/sign-in\/link\?token=[A-Za-z]{32}&next=[^\s]*/) || [])[0];

// ---------- The allow-list of where to go after ----------

await test("next: a path on this site only (its query kept); anything else is /dashboard", () => {
  for (const ok of ["/dashboard", "/dashboard/c1?payments=connected", "/oauth/authorize?client_id=x&state=y", "/invite/opiv_x", "/%2F%2Fevil.example"]) assert.equal(safeNext(ok, ORIGIN), ok, ok);
  for (const bad of ["", "dashboard", "//evil.example", "///evil.example", "/\\evil.example", "/\t/evil.example", "/\n/evil.example", "https://evil.example/", "https://openpolsia.com/dashboard", "javascript:alert(1)", "/sign-in?next=/x", "/sign-in/link?token=x", "/sign-out", null, undefined]) {
    assert.equal(safeNext(bad as any, ORIGIN), "/dashboard", JSON.stringify(bad));
  }
  // Dot segments that parse to "//" (another host to a browser): refused after parsing
  for (const bad of ["/.//evil.example/x", "/a/..//", "/a/..//evil.example", "/%2e//", "/%2e//evil.example", "/%2E%2E//evil.example", "/x/%2e%2e//evil.example"]) {
    assert.equal(safeNext(bad, ORIGIN), "/dashboard", bad);
  }
  // Ones that stay on this site: fine, never "//"
  assert.equal(safeNext("/../", ORIGIN), "/");
  assert.equal(safeNext("/a/../dashboard", ORIGIN), "/dashboard");
  for (const raw of ["/../", "/./", "/a/./../b", "/%2e/x"]) assert.ok(!safeNext(raw, ORIGIN).startsWith("//"), raw);
});

await test("next in an emailed link: only the dashboard, the account, an invite or a transfer (no query); anything else (an OAuth consent) is the dashboard", () => {
  const invite = "/invite/opiv_" + "a".repeat(43);
  const transfer = "/transfer/opxf_" + "b".repeat(43);
  // (an app's browser's code: start-flow.ts carryToBrowser)
  const open = "/start/open/" + "A".repeat(32);
  for (const ok of ["/dashboard", "/dashboard/c1", "/dashboard/c1/apps", "/account", "/pay/c1", invite, transfer, open]) assert.equal(linkNext(ok, ORIGIN), ok, ok);
  for (const bad of ["/start/open/x", open + "A", open + "?next=/oauth/authorize", "/oauth/authorize?client_id=x&state=y", "/dashboard/c1?payments=connected", "/dashboard/a/b/c", "/billing", "/account/export/opex_x", "/account/delete/x", "/claim/x", "/invite/opiv_x", "/connect/x/opsc_y", "/.//evil.example", "//evil.example", "/approve/x"]) {
    assert.equal(linkNext(bad, ORIGIN), "/dashboard", bad);
  }
});

await test("IPs are counted by address, an IPv6 address by its /64", () => {
  assert.equal(ipPrefix("203.0.113.9"), "203.0.113.9");
  assert.equal(ipPrefix("2001:db8:1:2::1"), "2001:db8:1:2::/64");
  assert.equal(ipPrefix("2001:0DB8:0001:0002:ffff:1:2:3"), "2001:db8:1:2::/64");
  assert.equal(ipPrefix("2001:db8::1"), "2001:db8:0:0::/64");
  assert.notEqual(ipPrefix("2001:db8:1:3::1"), ipPrefix("2001:db8:1:2::1"));
});

// ---------- The page ----------

await test("founder pages signed out: on to the sign-in page, back after; the page: Google, Microsoft, an email field; signed in: straight on", async () => {
  for (const path of ["/dashboard", "/dashboard/acme?payments=connected", "/account", "/billing", "/transfer/opxf_" + "a".repeat(43)]) {
    const res = await call(ORIGIN + path);
    assert.equal(res.status, 302, path);
    const to = new URL(res.headers.get("location")!);
    assert.equal(to.origin + to.pathname, ORIGIN + "/sign-in", path);
    assert.equal(to.searchParams.get("next"), path, path);
  }
  // On firmkit.cc: firmkit.cc's own page
  assert.equal(new URL((await call(FIRMKIT + "/dashboard")).headers.get("location")!).origin, FIRMKIT);
  const page = await call(ORIGIN + "/sign-in?next=%2Fdashboard%2Fc1");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
  assert.equal(page.headers.get("cache-control"), "no-store");
  const html = await page.text();
  assert.match(html, /<h1>Sign in<\/h1>/);
  // One form (no script: the box about emails goes with every button); Enter in the address is the email's button
  assert.match(html, /<form method="post" action="\/sign-in" class="choices">(<input type="hidden"[^>]*>)+<button type="submit" name="via" value="email" class="enter" tabindex="-1" aria-hidden="true"><\/button>\s*<div class="idp"><button type="submit" class="google" name="via" value="google" formnovalidate><svg[^]*?<\/svg><span>Continue with Google<\/span><\/button><\/div>\s*<details class="other"><summary>Other<\/summary>/);
  // Under Other, folded away (no script): the emailed link, then Microsoft
  assert.match(html, /<summary>Other<\/summary>\s*<div class="mail">[^]*<button type="submit" class="microsoft" name="via" value="microsoft" formnovalidate><svg[^]*?<\/svg><span>Sign in with Microsoft<\/span><\/button><\/div><\/details>/);
  assert.match(html, /<input type="email" name="email" required[^>]*><button type="submit" name="via" value="email">Email me a link<\/button>/);
  assert.equal((html.match(/<form/g) || []).length, 1, "one form");
  assert.match(html, /<span>OpenPolsia<\/span>/, "the brand's name at the top");
  assert.match(await (await call(FIRMKIT + "/sign-in")).text(), /<span>Firmkit<\/span>/, "firmkit's own name");
  assert.equal((html.match(/<input type="hidden" name="next" value="\/dashboard\/c1">/g) || []).length, 1, "the form comes back to the page");
  assert.ok(!/<script/i.test(html), "no script");
  // A next that isn't ours: the dashboard
  assert.match(await (await call(ORIGIN + "/sign-in?next=%2F%2Fevil.example")).text(), /name="next" value="\/dashboard"/);
  // Signed in: on to next, no page
  const olive = await sessionCookie("u1");
  const on = await call(ORIGIN + "/sign-in?next=%2Faccount", { headers: { cookie: olive.cookie } });
  assert.equal(on.status, 303);
  assert.equal(on.headers.get("location"), ORIGIN + "/account");
  // ... unless a page asked to switch accounts: the page, saying who is signed in
  const sw = await call(ORIGIN + "/sign-in?next=%2Faccount&switch=1", { headers: { cookie: olive.cookie } });
  assert.equal(sw.status, 200);
  assert.match(await sw.text(), /You&#39;re signed in as olive@example\.com\.|You're signed in as olive@example\.com\./);
});

await test("Microsoft off (its secrets unset): no button, and its POST starts nothing", async () => {
  const saved = env.MICROSOFT_CLIENT_SECRET;
  delete env.MICROSOFT_CLIENT_SECRET;
  try {
    const html = await (await call(ORIGIN + "/sign-in")).text();
    assert.doesNotMatch(html, /Microsoft/);
    assert.match(html, /value="google" formnovalidate><svg[^]*?<span>Continue with Google/);
    const res = await post("/sign-in", "via=microsoft&next=%2Fdashboard");
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("location"), null);
  } finally {
    env.MICROSOFT_CLIENT_SECRET = saved;
  }
});

await test("the page's POSTs and the link's button: same-origin only", async () => {
  const before = mails.length;
  for (const headers of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { origin: "https://evil.example" }]) {
    const res = await call(ORIGIN + "/sign-in", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: "via=email&email=olive%40example.com" });
    assert.equal(res.status, 403, JSON.stringify(headers));
    assert.equal((await call(ORIGIN + "/sign-in/link", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: "token=" + "a".repeat(32) })).status, 403);
    assert.equal((await call(ORIGIN + "/sign-in", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: "via=google" })).status, 403);
  }
  assert.equal(mails.length, before, "no email from another site's form");
});

// ---------- Google: the same session model, marked ----------

await test("another account asked for (switch=1, e.g. after Use another account): the page keeps it, Google shows its account chooser", async () => {
  const html = await (await call(ORIGIN + "/sign-in?next=%2Fdashboard&switch=1")).text();
  assert.equal((html.match(/name="switch" value="1"/g) || []).length, 1, "in the one form (Google uses it)");
  assert.doesNotMatch(await (await call(ORIGIN + "/sign-in?next=%2Fdashboard")).text(), /name="switch"/);
  const g = new URL((await post("/sign-in", "via=google&next=%2Fdashboard&switch=1")).headers.get("location")!);
  assert.equal(g.host, "accounts.google.com");
  assert.equal(g.searchParams.get("prompt"), "select_account");
});

await test("Google from the page: state cookie, PKCE S256, back to next; the session is a fresh token marked google", async () => {
  const lena = await sessionCookie("u2", "email-link");
  const start = await post("/sign-in", "via=google&next=%2Fdashboard%2Fc1", lena.cookie);
  assert.equal(start.status, 302);
  const g = new URL(start.headers.get("location")!);
  assert.equal(g.host, "accounts.google.com");
  assert.equal(g.searchParams.get("code_challenge_method"), "S256");
  assert.equal(g.searchParams.get("prompt"), null, "no account chooser by default");
  assert.ok(g.searchParams.get("state"));
  assert.equal(g.searchParams.get("redirect_uri"), ORIGIN + "/api/auth/callback/google");
  googleIdToken = `${b64({ alg: "none", typ: "JWT" })}.${b64({ iss: "https://accounts.google.com", sub: "g-olive", email: "olive@example.com", email_verified: true, name: "Olive", aud: "google-client", exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
  const back = await call(`${ORIGIN}/api/auth/callback/google?code=c&state=${encodeURIComponent(g.searchParams.get("state")!)}`, { headers: { cookie: `${lena.cookie}; ${cookiesOf(start)}` } });
  googleIdToken = "";
  assert.equal(back.status, 302);
  assert.equal(locOf(back), ORIGIN + "/dashboard/c1");
  const token = sessionTokenOf(back);
  assert.ok(token && token !== lena.token, "a new session token, never the one the browser had");
  assert.equal(q(`SELECT sign_in, userId FROM session WHERE token = ?`, token)[0].sign_in, "google");
  assert.equal(q(`SELECT userId FROM session WHERE token = ?`, token)[0].userId, "u1");
});

// ---------- Microsoft ----------

/** The page's Microsoft button: the redirect, its URL, the cookies */
async function msStart(next = "/dashboard", origin = ORIGIN) {
  const res = await post("/sign-in", `via=microsoft&next=${encodeURIComponent(next)}`, undefined, origin);
  assert.equal(res.status, 302);
  return { res, url: new URL(res.headers.get("location")!), cookies: cookiesOf(res) };
}
const now = () => Math.floor(Date.now() / 1000);
/** An ID token as Microsoft's token endpoint returns it (claims over the defaults) */
const msToken = (claims: Record<string, unknown>) => {
  const tid = (claims.tid as string) ?? MICROSOFT_CONSUMER_TENANT;
  return `${b64({ alg: "RS256", typ: "JWT", kid: "k" })}.${b64({ aud: "ms-client", iss: `https://login.microsoftonline.com/${tid}/v2.0`, tid, oid: "oid-" + crypto.randomUUID(), iat: now(), nbf: now(), exp: now() + 3600, name: "Someone", ...claims })}.sig`;
};
/** Microsoft's callback for a start, with this ID token (made with the start's real nonce unless given) */
async function msCallback(start: Awaited<ReturnType<typeof msStart>>, claims: (nonce: string) => Record<string, unknown>, cookie = start.cookies, origin = ORIGIN) {
  msIdToken = msToken(claims(start.url.searchParams.get("nonce")!));
  try {
    return await call(`${origin}/api/auth/callback/microsoft?code=ms-code&state=${encodeURIComponent(start.url.searchParams.get("state")!)}`, { headers: { cookie } });
  } finally {
    msIdToken = "";
  }
}
const msAccounts = () => q(`SELECT "userId" AS u, "accountId" AS a FROM "account" WHERE "providerId" = 'microsoft' ORDER BY "createdAt"`);

await test("Microsoft: common tenant, only openid email profile, select_account, state, PKCE S256 and a nonce bound to the state; the code goes with its verifier", async () => {
  const s = await msStart("/dashboard/c1");
  assert.equal(s.url.origin + s.url.pathname, "https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
  assert.equal(s.url.searchParams.get("client_id"), "ms-client");
  assert.equal(s.url.searchParams.get("scope"), "openid email profile");
  assert.equal(s.url.searchParams.get("response_type"), "code");
  assert.equal(s.url.searchParams.get("response_mode"), null, "query, the default");
  assert.equal(s.url.searchParams.get("prompt"), "select_account");
  assert.equal(s.url.searchParams.get("redirect_uri"), ORIGIN + "/api/auth/callback/microsoft");
  assert.equal(s.url.searchParams.get("code_challenge_method"), "S256");
  const state = s.url.searchParams.get("state")!;
  assert.equal(s.url.searchParams.get("nonce"), await microsoftNonce(SECRET, state));
  assert.ok(s.cookies.length > 0, "the state cookie goes with the redirect");
  // A personal account: signs up, back to next
  msTokenRequests.length = 0;
  const back = await msCallback(s, (nonce) => ({ nonce, email: "Petra@Outlook.example", oid: "oid-petra" }));
  assert.equal(back.status, 302, await back.clone().text());
  assert.equal(locOf(back), ORIGIN + "/dashboard/c1");
  const verifier = msTokenRequests[0]?.get("code_verifier") || "";
  assert.equal(createHash("sha256").update(verifier).digest("base64url"), s.url.searchParams.get("code_challenge"), "PKCE: the verifier of the challenge");
  assert.equal(msTokenRequests[0].get("client_secret"), "ms-secret");
  const [petra] = usersOf("petra@outlook.example");
  assert.ok(petra, "a new user, as a first Google sign-in makes one");
  assert.equal(petra.emailVerified, 1);
  assert.deepEqual(msAccounts().filter((a) => a.u === petra.id).map((a) => a.a), ["oid-petra"]);
  assert.equal(q(`SELECT sign_in FROM session WHERE token = ?`, sessionTokenOf(back))[0].sign_in, "microsoft");
  assert.equal(q(`SELECT accessToken, refreshToken, idToken FROM "account" WHERE "accountId" = 'oid-petra'`)[0].idToken, null, "no tokens kept");
  // Again: the same user (by the account's oid)
  const again = await msCallback(await msStart(), (nonce) => ({ nonce, email: "petra@outlook.example", oid: "oid-petra" }));
  assert.equal(again.status, 302);
  assert.equal(usersOf("petra@outlook.example").length, 1);
});

await test("Microsoft: a work account's email counts only with xms_edov; then it is the existing user of that verified email (linked), never a second one", async () => {
  const tid = "11111111-2222-3333-4444-555555555555";
  const accounts = msAccounts().length;
  // No xms_edov (an admin could have typed any address): refused, nothing made or linked
  const no = await msCallback(await msStart(), (nonce) => ({ nonce, tid, email: "olive@example.com", oid: "oid-evil" }));
  assert.equal(no.status, 302);
  const to = new URL(locOf(no));
  assert.equal(to.pathname, "/sign-in");
  assert.equal(to.searchParams.get("failed"), "microsoft");
  assert.equal(sessionTokenOf(no), null, "no session");
  assert.equal(msAccounts().length, accounts, "nothing linked");
  assert.match(await (await call(to.toString())).text(), /Microsoft didn&#39;t confirm an email address|Microsoft didn't confirm an email address/);
  for (const edov of [false, "false", 0, null]) {
    const r = await msCallback(await msStart(), (nonce) => ({ nonce, tid, email: "olive@example.com", xms_edov: edov }));
    assert.equal(sessionTokenOf(r), null, String(edov));
  }
  // Nor the UPN or preferred_username
  const upn = await msCallback(await msStart(), (nonce) => ({ nonce, tid, preferred_username: "olive@example.com", upn: "olive@example.com" }));
  assert.equal(sessionTokenOf(upn), null, "no email claim: no sign-in");
  // xms_edov true: Olive's own account (she signs in with Google too)
  const yes = await msCallback(await msStart("/account"), (nonce) => ({ nonce, tid, email: "olive@example.com", xms_edov: true, oid: "oid-olive" }));
  assert.equal(yes.status, 302);
  assert.equal(locOf(yes), ORIGIN + "/account");
  assert.deepEqual(usersOf("olive@example.com").map((u) => u.id), ["u1"], "no second account");
  assert.deepEqual(msAccounts().filter((a) => a.u === "u1").map((a) => a.a), ["oid-olive"]);
  assert.equal(q(`SELECT userId FROM session WHERE token = ?`, sessionTokenOf(yes))[0].userId, "u1");
  // A user whose own address was never verified: not linked by Microsoft's word alone
  const uma = await msCallback(await msStart(), (nonce) => ({ nonce, email: "uma@example.com", oid: "oid-uma" }));
  assert.equal(sessionTokenOf(uma), null);
  assert.equal(msAccounts().filter((a) => a.u === "u3").length, 0);
});

await test("Microsoft: a token for another request (nonce), another app (aud), a tenant it doesn't name (iss), expired, or without a state cookie: no sign-in", async () => {
  const users = q(`SELECT COUNT(*) AS n FROM "user"`)[0].n;
  const cases: [string, (nonce: string) => Record<string, unknown>][] = [
    ["another nonce", () => ({ nonce: "x".repeat(43), email: "nina@outlook.example" })],
    ["no nonce", () => ({ email: "nina@outlook.example" })],
    ["another app", (nonce) => ({ nonce, aud: "someone-else", email: "nina@outlook.example" })],
    ["issuer of another tenant", (nonce) => ({ nonce, email: "nina@outlook.example", iss: "https://login.microsoftonline.com/99999999-9999-9999-9999-999999999999/v2.0" })],
    ["expired", (nonce) => ({ nonce, email: "nina@outlook.example", exp: now() - 3600 })],
    ["no oid", (nonce) => ({ nonce, email: "nina@outlook.example", oid: "" })]
  ];
  for (const [name, claims] of cases) {
    const r = await msCallback(await msStart(), claims);
    assert.equal(sessionTokenOf(r), null, name);
  }
  // The other start's nonce with this start's state: refused (the nonce is the state's)
  const a = await msStart();
  const b = await msStart();
  const swapped = await msCallback(a, () => ({ nonce: b.url.searchParams.get("nonce"), email: "nina@outlook.example" }));
  assert.equal(sessionTokenOf(swapped), null, "a nonce of another state");
  // Without the state cookie (another browser finishing the flow): refused
  const c = await msStart();
  const noCookie = await msCallback(c, (nonce) => ({ nonce, email: "nina@outlook.example" }), "");
  assert.equal(sessionTokenOf(noCookie), null, "no state cookie");
  assert.equal(q(`SELECT COUNT(*) AS n FROM "user"`)[0].n, users, "nobody made");
});

await test("Microsoft: only through the page: an ID token posted to Better Auth is refused, and a sign-in started there (no nonce) fails at the callback", async () => {
  const headers = { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin" };
  const idt = await call(ORIGIN + "/api/auth/sign-in/social", { method: "POST", headers, body: JSON.stringify({ provider: "microsoft", idToken: { token: msToken({ email: "ida@outlook.example" }) } }) });
  assert.ok(idt.status >= 400, String(idt.status));
  assert.equal(usersOf("ida@outlook.example").length, 0);
  const direct = await call(ORIGIN + "/api/auth/sign-in/social", { method: "POST", headers, body: JSON.stringify({ provider: "microsoft", callbackURL: "/dashboard", disableRedirect: true }) });
  assert.equal(direct.status, 200);
  const u = new URL(((await direct.json()) as any).url);
  assert.equal(u.searchParams.get("nonce"), null);
  const r = await msCallback({ res: direct, url: u, cookies: cookiesOf(direct) }, () => ({ email: "ida@outlook.example" }));
  assert.equal(sessionTokenOf(r), null);
  assert.equal(usersOf("ida@outlook.example").length, 0);
});

await test("Microsoft on firmkit.cc: firmkit.cc's own callback", async () => {
  const s = await msStart("/dashboard", FIRMKIT);
  assert.equal(s.url.searchParams.get("redirect_uri"), FIRMKIT + "/api/auth/callback/microsoft");
  const back = await msCallback(s, (nonce) => ({ nonce, email: "kit@outlook.example" }), s.cookies, FIRMKIT);
  assert.equal(locOf(back, FIRMKIT), FIRMKIT + "/start/interview", "a new account's first sign-in (waiting-test.ts)");
  assert.equal(q(`SELECT brand FROM "user" WHERE email = 'kit@outlook.example'`)[0].brand, "firmkit");
});

await test("which Microsoft email counts as verified (unit)", () => {
  assert.equal(microsoftVerifiedEmail({ tid: MICROSOFT_CONSUMER_TENANT, email: "A@Outlook.com" }), "a@outlook.com");
  assert.equal(microsoftVerifiedEmail({ tid: "t", email: "a@corp.example", xms_edov: true }), "a@corp.example");
  assert.equal(microsoftVerifiedEmail({ tid: "t", email: "a@corp.example", xms_edov: "1" }), "a@corp.example");
  assert.equal(microsoftVerifiedEmail({ tid: "t", email: "a@corp.example" }), null);
  assert.equal(microsoftVerifiedEmail({ tid: "t", email: "a@corp.example", email_verified: true }), null, "only xms_edov speaks for a tenant's address");
  assert.equal(microsoftVerifiedEmail({ tid: MICROSOFT_CONSUMER_TENANT, preferred_username: "a@outlook.com" }), null);
  assert.equal(microsoftVerifiedEmail({ tid: "t", upn: "a@corp.example", xms_edov: true }), null);
  assert.equal(microsoftVerifiedEmail({ tid: MICROSOFT_CONSUMER_TENANT, email: "not an address" }), null);
  assert.equal(microsoftUserInfo("garbage", { clientId: "ms-client", nonce: "n" }), null);
  assert.equal(microsoftUserInfo(undefined, { clientId: "ms-client", nonce: "n" }), null);
  assert.equal(microsoftUserInfo(msToken({ nonce: "n", email: "a@b.example" }), { clientId: "ms-client", nonce: "" }), null, "no expected nonce: no sign-in");
});

// ---------- The emailed link ----------

let lenaLink = "";
await test("email me a link: the same page whether the address has an account or not; a link to a link-only or new address, the provider's name to one that signs in with Google", async () => {
  mails.length = 0;
  freshLimits();
  const pageFor = async (email: string) => {
    const res = await post("/sign-in", `via=email&email=${encodeURIComponent(email)}&next=%2Fdashboard%2Fc1`);
    assert.equal(res.status, 200, email);
    return (await res.text()).replaceAll(email, "ADDRESS");
  };
  const known = await pageFor("lena@example.com");
  const google = await pageFor("olive@example.com");
  const nobody = await pageFor("newbie@example.com");
  assert.equal(google, known, "an account with Google: the same page");
  assert.equal(nobody, known, "no account: the same page");
  assert.match(known, /We emailed ADDRESS how to sign in\. A link works 15 minutes, once\./);
  assert.deepEqual(mails.map((m) => m.to), ["lena@example.com", "olive@example.com", "newbie@example.com"]);
  assert.ok(mails.every((m) => m.subject === "Sign in to OpenPolsia"));
  lenaLink = linkIn(mails[0].text)!;
  assert.ok(lenaLink.startsWith(ORIGIN + "/sign-in/link?token="), mails[0].text);
  assert.ok(lenaLink.endsWith("&next=%2Fdashboard%2Fc1"));
  assert.match(mails[0].text, /The link works 15 minutes, once\./);
  // Olive signs in with Google: no link in hers (a mailbox alone never opens it)
  assert.ok(!mails[1].text.includes("/sign-in/link"), "no sign-in link");
  // (Olive linked Microsoft above: both named)
  assert.match(mails[1].text, /olive@example\.com signs in with Google or Microsoft here, not with an emailed link\. Choose Google or Microsoft on the sign-in page:\nhttps:\/\/openpolsia\.com\/sign-in\?next=%2Fdashboard%2Fc1/);
  assert.ok(linkIn(mails[2].text), "a new address gets a link");
  assert.equal(usersOf("newbie@example.com").length, 0, "nobody made by asking");
  // Stored hashed, bound to the address, 15 minutes
  const raw = new URL(lenaLink).searchParams.get("token")!;
  const row = q(`SELECT identifier, value, expiresAt FROM "verification" WHERE identifier = ?`, "magic-link:" + createHash("sha256").update(raw).digest("base64url"))[0];
  assert.ok(row, "the token's hash is the key");
  assert.ok(!q(`SELECT identifier, value FROM "verification"`).some((r: any) => String(r.identifier).includes(raw) || String(r.value).includes(raw)), "the token itself isn't stored");
  assert.equal(JSON.parse(row.value).email, "lena@example.com");
  const minutes = (Date.parse(row.expiresAt) - Date.now()) / 60_000;
  assert.ok(minutes > 14 && minutes <= 15, String(minutes));
  // Not an address: said, nothing sent
  const bad = await post("/sign-in", "via=email&email=nope&next=%2Fdashboard");
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /<details class="other" open><summary>[^]*value="nope"/, "the email form open, the address kept");
  assert.equal(mails.length, 3);
  // Better Auth's own magic-link routes don't exist (only our page asks for links)
  for (const p of ["/api/auth/sign-in/magic-link", "/api/auth/magic-link/verify?token=" + raw]) {
    assert.equal((await call(ORIGIN + p, { method: p.includes("verify") ? "GET" : "POST", headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin" }, body: p.includes("verify") ? undefined : JSON.stringify({ email: "lena@example.com" }) })).status, 404, p);
  }
});

await test("the link: opening it shows whom it signs in and uses nothing; its button signs in (any browser), once; the session is marked email-link", async () => {
  const before = links();
  const open = await call(lenaLink);
  assert.equal(open.status, 200);
  const html = await open.text();
  assert.match(html, /<h1>Sign in\?<\/h1>/);
  assert.match(html, /As lena@example\.com\./);
  const raw = new URL(lenaLink).searchParams.get("token")!;
  assert.match(html, new RegExp(`<form method="post" action="/sign-in/link"><input type="hidden" name="token" value="${raw}"><input type="hidden" name="next" value="/dashboard/c1"><input type="hidden" name="agreed" value="1"><div class="actions"><button type="submit" class="primary">Sign in</button></div></form>\\s*<p class="agree">By signing in you accept`));
  assert.equal(links(), before, "nothing used by opening it (a mail scanner)");
  // The button, in a browser with no cookies at all (not the one that asked): signs in
  const res = await post("/sign-in/link", `token=${raw}&next=%2Fdashboard%2Fc1`);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), ORIGIN + "/dashboard/c1");
  const token = sessionTokenOf(res)!;
  const s = q(`SELECT userId, sign_in FROM session WHERE token = ?`, token)[0];
  assert.deepEqual([s.userId, s.sign_in], ["u2", "email-link"]);
  assert.equal(links(), before - 1, "used up");
  // Replay: refused
  const twice = await post("/sign-in/link", `token=${raw}&next=%2Fdashboard%2Fc1`);
  assert.equal(twice.status, 410);
  assert.equal(sessionTokenOf(twice), null);
  assert.match(await twice.text(), /This sign-in link was used or is too old\./);
  assert.equal((await call(lenaLink)).status, 410, "and opening it again");
  // ... but signed in, opening it again goes on to the page: no new session, nothing signed in
  const cookie = cookiesOf(res);
  const sessions = () => q(`SELECT count(*) AS n FROM session`)[0].n;
  const had = sessions();
  const again = await call(lenaLink, { headers: { cookie } });
  assert.deepEqual([again.status, again.headers.get("location"), sessionTokenOf(again), sessions()], [303, ORIGIN + "/dashboard/c1", null, had]);
  const elsewhere = new URL(lenaLink);
  elsewhere.searchParams.set("next", "//evil.example");
  assert.equal(new URL((await call(elsewhere.toString(), { headers: { cookie } })).headers.get("location")!).origin, ORIGIN, "never to another site");
  elsewhere.searchParams.set("next", "/oauth/authorize?client_id=c&state=s");
  assert.equal((await call(elsewhere.toString(), { headers: { cookie } })).headers.get("location"), ORIGIN + "/dashboard", "nor to a consent");
  elsewhere.searchParams.set("token", "short");
  assert.equal((await call(elsewhere.toString(), { headers: { cookie } })).status, 303);
  assert.equal((await call(elsewhere.toString())).status, 410, "signed out: as before");
  assert.equal((await post("/sign-in/link", `token=${raw}&next=%2Fdashboard%2Fc1`, cookie)).status, 410, "the button's replay: still refused");
});

await test("the link for a new address: a new user with the address verified (as a first Google sign-in), back to a checked next", async () => {
  mails.length = 0;
  await post("/sign-in", `via=email&email=fresh%40example.com&next=${encodeURIComponent("//evil.example")}`);
  const link = linkIn(mails[0].text)!;
  assert.ok(link.endsWith("&next=%2Fdashboard"), "the page's next was checked before it went out");
  const raw = new URL(link).searchParams.get("token")!;
  const res = await post("/sign-in/link", `token=${raw}&next=${encodeURIComponent("https://evil.example/x")}`);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), ORIGIN + "/start/interview", "a next that isn't ours: as the dashboard's, so a new account's first page");
  const [fresh] = usersOf("fresh@example.com");
  assert.equal(fresh.emailVerified, 1);
  assert.equal(q(`SELECT COUNT(*) AS n FROM "account" WHERE "userId" = ?`, fresh.id)[0].n, 0, "no provider account");
  assert.equal(q(`SELECT brand FROM "user" WHERE id = ?`, fresh.id)[0].brand, "openpolsia", "the sign-up hooks ran");
});

await test("the link opened where someone else is signed in: the page says whom it signs out; the click ends that session and starts a fresh one", async () => {
  mails.length = 0;
  freshLimits();
  await post("/sign-in", "via=email&email=lena%40example.com&next=%2Faccount");
  const link = linkIn(mails[0].text)!;
  const raw = new URL(link).searchParams.get("token")!;
  const fresh = await sessionCookie("u3", "email-link");
  const html = await (await call(link, { headers: { cookie: fresh.cookie } })).text();
  assert.match(html, /As lena@example\.com\. You(&#39;|')re signed in as uma@example\.com: this signs you out\./);
  const res = await post("/sign-in/link", `token=${raw}&next=%2Faccount`, fresh.cookie);
  assert.equal(res.status, 303);
  const token = sessionTokenOf(res)!;
  assert.notEqual(token, fresh.token, "never the session the browser had");
  assert.equal(q(`SELECT COUNT(*) AS n FROM session WHERE id = ?`, fresh.id)[0].n, 0, "the other session ended");
  assert.equal(q(`SELECT userId FROM session WHERE token = ?`, token)[0].userId, "u2");
  // Signed in as that address already: on, the link left for later (unused)
  mails.length = 0;
  freshLimits();
  await post("/sign-in", "via=email&email=lena%40example.com&next=%2Faccount");
  const again = linkIn(mails[0].text)!;
  const n = links();
  const lena = await sessionCookie("u2", "email-link");
  const on = await call(again, { headers: { cookie: lena.cookie } });
  assert.equal(on.status, 303);
  assert.equal(on.headers.get("location"), ORIGIN + "/account");
  assert.equal(links(), n);
});

await test("the link: expired, malformed, or for an account that started signing in with Google or Microsoft since: refused, and the last one not used up", async () => {
  mails.length = 0;
  freshLimits();
  await post("/sign-in", "via=email&email=lena%40example.com&next=%2Fdashboard");
  const raw = new URL(linkIn(mails[0].text)!).searchParams.get("token")!;
  const id = "magic-link:" + createHash("sha256").update(raw).digest("base64url");
  main.prepare(`UPDATE "verification" SET expiresAt = ? WHERE identifier = ?`).run(new Date(Date.now() - 60_000).toISOString(), id);
  const old = await post("/sign-in/link", `token=${raw}&next=%2Fdashboard`);
  assert.equal(old.status, 410);
  assert.equal(sessionTokenOf(old), null);
  assert.equal((await call(`${ORIGIN}/sign-in/link?token=${raw}`)).status, 410);
  for (const bad of ["", "short", "A".repeat(31) + "1", "A".repeat(33), "a".repeat(32)]) {
    assert.equal((await post("/sign-in/link", `token=${encodeURIComponent(bad)}&next=%2Fdashboard`)).status, 410, bad);
  }
  // Lena adds Microsoft: her links stop working (not used up), and her next email names Microsoft
  mails.length = 0;
  await post("/sign-in", "via=email&email=lena%40example.com&next=%2Fdashboard");
  const raw2 = new URL(linkIn(mails[0].text)!).searchParams.get("token")!;
  main.prepare(`INSERT INTO "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") VALUES ('acc_lena_ms', 'oid-lena', 'microsoft', 'u2', ?, ?)`).run(nowIso, nowIso);
  const n = links();
  for (const res of [await call(`${ORIGIN}/sign-in/link?token=${raw2}&next=%2Fdashboard`), await post("/sign-in/link", `token=${raw2}&next=%2Fdashboard`)]) {
    assert.equal(res.status, 403);
    assert.match(await res.text(), /lena@example\.com signs in with Microsoft here\./);
    assert.equal(sessionTokenOf(res), null);
  }
  assert.equal(links(), n, "not used up");
  mails.length = 0;
  await post("/sign-in", "via=email&email=lena%40example.com&next=%2Fdashboard");
  assert.match(mails[0].text, /lena@example\.com signs in with Microsoft here, not with an emailed link\./);
  assert.ok(!linkIn(mails[0].text));
});

const ask = (email: string, ip: string) => post("/sign-in", `via=email&email=${encodeURIComponent(email)}&next=%2Fdashboard`, undefined, ORIGIN, ip);
const mailsTo = (email: string) => mails.filter((m) => m.to === email).length;

await test("asking for links: the answer comes at once, before the account lookup, the link and the email (waitUntil); the same for every address", async () => {
  freshLimits();
  for (const email of ["fresh@example.com", "olive@example.com", "never-seen@example.com"]) {
    mails.length = 0;
    const links0 = links();
    const req = new Request(ORIGIN + "/sign-in", { method: "POST", redirect: "manual", headers: { ...FORM, "cf-connecting-ip": "198.51.100.7" }, body: `via=email&email=${encodeURIComponent(email)}&next=%2Fdashboard` });
    const res = await worker.fetch(req, env, ctx);
    assert.equal(res.status, 200, email);
    assert.equal(mails.length, 0, "no email yet when the page answers");
    assert.equal(links(), links0, "no link yet when the page answers");
    assert.ok(pending.length > 0, "the rest runs after the answer");
    await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
    assert.equal(mailsTo(email), 1, email);
  }
});

await test("asking for links: nobody else can use up an address's emails; a minute and a day per IP (IPv6: its /64) and per address from that IP; over all IPs an address's ceiling only stops sending", async () => {
  // A minute, per IP (several addresses)
  freshLimits();
  for (let i = 0; i < 5; i++) assert.equal((await ask(`ip${i}@example.com`, "192.0.2.50")).status, 200);
  const burst = await ask("ip9@example.com", "192.0.2.50");
  assert.equal(burst.status, 429);
  assert.match(await burst.text(), /Wait a minute, then try again\./);
  // ... an IPv6 /64 is one IP
  freshLimits();
  for (let i = 0; i < 5; i++) assert.equal((await ask(`v6-${i}@example.com`, `2001:db8:1:2::${i + 1}`)).status, 200);
  assert.equal((await ask("v6-9@example.com", "2001:db8:1:2:ffff:ffff:ffff:ffff")).status, 429, "the same /64");
  assert.equal((await ask("v6-9@example.com", "2001:db8:1:3::1")).status, 200, "another /64");
  // An attacker asking for the address of Fresh (a link-only account) over and over, from one IP: 429 to them only
  freshLimits();
  mails.length = 0;
  for (let i = 0; i < SIGN_IN_EMAILS_PER_ADDRESS_IP_DAY; i++) {
    rateHits.clear();
    assert.equal((await ask("fresh@example.com", "192.0.2.66")).status, 200);
  }
  rateHits.clear();
  const day = await ask("fresh@example.com", "192.0.2.66");
  assert.equal(day.status, 429);
  assert.match(await day.text(), /Use the newest email, or try again tomorrow\./);
  // ... Fresh, from her own IP: still a link
  rateHits.clear();
  const before = mailsTo("fresh@example.com");
  assert.equal((await ask("fresh@example.com", "203.0.113.200")).status, 200);
  assert.equal(mailsTo("fresh@example.com"), before + 1, "Fresh gets her link");
  assert.ok(linkIn(mails[mails.length - 1].text));
  // ... the same IPv6 /64 is the same asker
  freshLimits();
  for (let i = 0; i < SIGN_IN_EMAILS_PER_ADDRESS_IP_DAY; i++) {
    rateHits.clear();
    assert.equal((await ask("fresh@example.com", `2001:db8:9:9::${i + 1}`)).status, 200);
  }
  rateHits.clear();
  assert.equal((await ask("fresh@example.com", "2001:db8:9:9::abcd")).status, 429);
  // Over all IPs: past an address's ceiling, the same page, nothing sent (an account or nobody alike)
  for (const email of ["olive@example.com", "nobody-yet@example.com"]) {
    freshLimits();
    mails.length = 0;
    for (let i = 0; i < SIGN_IN_EMAILS_PER_ADDRESS_DAY; i++) {
      rateHits.clear();
      assert.equal((await ask(email, `198.51.100.${10 + i}`)).status, 200, email);
    }
    assert.equal(mailsTo(email), SIGN_IN_EMAILS_PER_ADDRESS_DAY);
    rateHits.clear();
    const over = await ask(email, "198.51.100.250");
    assert.equal(over.status, 200, "the same page");
    assert.match(await over.text(), /Check your email/);
    assert.equal(mailsTo(email), SIGN_IN_EMAILS_PER_ADDRESS_DAY, "nothing more sent");
  }
  // A day, per IP
  freshLimits();
  for (let i = 0; i < SIGN_IN_EMAILS_PER_IP_DAY; i++) {
    rateHits.clear();
    assert.equal((await ask(`day${i}@example.com`, "192.0.2.77")).status, 200);
  }
  rateHits.clear();
  assert.equal((await ask("day99@example.com", "192.0.2.77")).status, 429);
  // Neither an address nor an IP in the keys
  const kinds = q(`SELECT kind FROM daily_cap WHERE kind LIKE 'signin_%'`).map((r: any) => r.kind);
  assert.ok(kinds.includes("signin_email"));
  assert.ok(kinds.filter((k: string) => k !== "signin_email").every((k: string) => /^signin_link_(ip|pair|to):[0-9a-f]{32}$/.test(k)), kinds.join(","));
  assert.ok(![...rateHits.keys()].some((k) => k.includes("@") || k.includes("192.0.2") || k.includes("2001:")), "the binding's keys are hashed too");
});

await test("asking for links: the limiter fails closed (the binding erring or missing, D1 failing): nothing sent", async () => {
  freshLimits();
  mails.length = 0;
  const saved = env.SIGNIN_RATE;
  try {
    env.SIGNIN_RATE = { limit: async () => { throw new Error("binding down"); } };
    assert.equal((await ask("fresh@example.com", "203.0.113.31")).status, 429);
    delete env.SIGNIN_RATE;
    assert.equal((await ask("fresh@example.com", "203.0.113.31")).status, 429);
  } finally {
    env.SIGNIN_RATE = saved;
  }
  // D1's daily counts unreadable: refused
  freshLimits();
  main.exec(`ALTER TABLE daily_cap RENAME TO daily_cap_away`);
  main.exec(`CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL)`);
  try {
    assert.equal((await ask("fresh@example.com", "203.0.113.32")).status, 429);
  } finally {
    main.exec(`DROP TABLE daily_cap`);
    main.exec(`ALTER TABLE daily_cap_away RENAME TO daily_cap`);
  }
  assert.equal(mails.length, 0);
});

await test("asking for links: a daily cap over all addresses; 80% alerts the owner, reached: the page says to use Google or Microsoft (and the owner is told)", async () => {
  const cap = DAILY_CAPS.signin_email;
  const today = new Date().toISOString().slice(0, 10);
  // Just under 80%: this one makes 80%: the alert, and the link
  freshLimits();
  mails.length = 0;
  main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'signin_email', ?)`).run(today, Math.ceil(cap * 0.8) - 1);
  assert.equal((await ask("fresh@example.com", "203.0.113.41")).status, 200);
  assert.equal(mailsTo("fresh@example.com"), 1);
  assert.deepEqual(mails.filter((m) => m.to === "jan@example.com").map((m) => m.subject), ["Sign-in emails: 80% of today's cap"]);
  // Once per 6 hours
  rateHits.clear();
  await ask("fresh@example.com", "203.0.113.42");
  assert.equal(mails.filter((m) => m.to === "jan@example.com").length, 1);
  // Reached
  freshLimits();
  mails.length = 0;
  main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'signin_email', ?)`).run(today, cap);
  const full = await ask("fresh@example.com", "203.0.113.43");
  assert.equal(full.status, 503);
  assert.match(await full.text(), /Sign-in emails are paused until tomorrow\. Use Google or Microsoft\./);
  assert.equal(mailsTo("fresh@example.com"), 0);
  assert.deepEqual(mails.filter((m) => m.to === "jan@example.com").map((m) => m.subject), ["Sign-in emails: the daily cap is reached"]);
  freshLimits();
});

await test("an emailed link carries only an allowed next: an OAuth consent asked for becomes the dashboard, in the email and when the link is opened with another", async () => {
  freshLimits();
  mails.length = 0;
  const consent = "/oauth/authorize?client_id=evil&redirect_uri=https%3A%2F%2Fevil.example&state=x";
  await post("/sign-in", `via=email&email=fresh%40example.com&next=${encodeURIComponent(consent)}`);
  const link = linkIn(mails[0].text)!;
  assert.ok(link.endsWith("&next=%2Fdashboard&own=1"), link);
  const raw = new URL(link).searchParams.get("token")!;
  // A link edited to carry the consent: the dashboard all the same
  const page = await (await call(`${ORIGIN}/sign-in/link?token=${raw}&next=${encodeURIComponent(consent)}`)).text();
  assert.match(page, /<input type="hidden" name="next" value="\/dashboard">/);
  const res = await post("/sign-in/link", `token=${raw}&next=${encodeURIComponent(consent)}`);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), ORIGIN + "/dashboard");
  // An invite: kept
  mails.length = 0;
  freshLimits();
  const invite = "/invite/opiv_" + "c".repeat(43);
  await post("/sign-in", `via=email&email=fresh%40example.com&next=${encodeURIComponent(invite)}`);
  assert.ok(linkIn(mails[0].text)!.endsWith("&next=" + encodeURIComponent(invite)));
});

await test("the former site firmkit.cc: an emailed link asked for there (on the way to an OAuth consent) opens there and signs in there, so the consent on firmkit.cc then finds the session", async () => {
  freshLimits();
  mails.length = 0;
  const html = { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" };
  const consent = "/oauth/authorize?client_id=c&state=s";
  // The sign-in page on its way to the consent: firmkit.cc's own
  const page = await call(`${FIRMKIT}/sign-in?next=${encodeURIComponent(consent)}`, { headers: html });
  assert.equal(page.status, 200);
  await post("/sign-in", `via=email&email=cora%40example.com&next=${encodeURIComponent(consent)}`, undefined, FIRMKIT);
  const link = linkIn(mails[0].text)!;
  assert.ok(link.startsWith(FIRMKIT + "/sign-in/link?token="), link);
  assert.ok(link.endsWith("&next=%2Fdashboard&own=1"), link);
  // A browser opening it: firmkit.cc's page, not a 301 to firmkit.ai
  const open = await call(link, { headers: html });
  assert.equal(open.status, 200);
  assert.match(await open.text(), /As cora@example\.com\./);
  const raw = new URL(link).searchParams.get("token")!;
  const res = await post("/sign-in/link", `token=${raw}&next=%2Fdashboard&own=1`, undefined, FIRMKIT);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), FIRMKIT + "/dashboard?own=1", "which says to go back to the AI app (waiting-test.ts)");
  // ... on this host, where the session is: no 301 to firmkit.ai
  assert.ok((await call(`${FIRMKIT}/dashboard?own=1`, { headers: html })).headers.get("location")!.startsWith(FIRMKIT + "/sign-in"));
  assert.equal((await call(`${FIRMKIT}/dashboard`, { headers: html })).status, 301);
  const cookie = cookiesOf(res);
  assert.ok(sessionTokenOf(res));
  // Back from the AI app: the sign-in page on firmkit.cc finds the session and goes on to the consent
  const again = await call(`${FIRMKIT}/sign-in?next=${encodeURIComponent(consent)}`, { headers: { ...html, cookie } });
  assert.equal(again.status, 303);
  assert.equal(again.headers.get("location"), FIRMKIT + consent);
});

// ---------- How a session started ----------

await test("a sign-in whose method can't be stored fails: no session left, no cookie (emailed link and Microsoft)", async () => {
  freshLimits();
  mails.length = 0;
  await post("/sign-in", "via=email&email=marked%40example.com&next=%2Fdashboard");
  const raw = new URL(linkIn(mails[0].text)!).searchParams.get("token")!;
  const sessions = () => q(`SELECT COUNT(*) AS n FROM session`)[0].n;
  main.exec(`CREATE TRIGGER no_mark BEFORE UPDATE OF sign_in ON session BEGIN SELECT RAISE(ABORT, 'D1 down'); END`);
  try {
    const n = sessions();
    const res = await post("/sign-in/link", `token=${raw}&next=%2Fdashboard`);
    assert.equal(sessionTokenOf(res), null, "no cookie");
    assert.equal(sessions(), n, "no session row");
    const ms = await msCallback(await msStart(), (nonce) => ({ nonce, email: "unmarked@outlook.example", oid: "oid-unmarked" }));
    assert.equal(sessionTokenOf(ms), null, "no cookie");
    assert.equal(sessions(), n, "no session row");
  } finally {
    main.exec(`DROP TRIGGER no_mark`);
  }
});

// ---------- The admin pages: Google only ----------

// ---------- The terms: signing in from a page with the line accepts the version in force ----------

const termsRows = (email: string) => q(`SELECT t.version_id AS v, t.status, t.how FROM user_terms t JOIN "user" u ON u.id = t.user_id WHERE lower(u.email) = ? ORDER BY t.version_id`, email);
/** Google's button (form) and its callback, as this account */
async function google(email: string, form: string, start: () => Promise<Response> = () => post("/sign-in", form)): Promise<Response> {
  const res = await start();
  const state = new URL(res.headers.get("location")!).searchParams.get("state")!;
  googleIdToken = `${b64({ alg: "none", typ: "JWT" })}.${b64({ iss: "https://accounts.google.com", sub: "g-" + email, email, email_verified: true, name: "Someone", aud: "google-client", exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
  try {
    return await call(`${ORIGIN}/api/auth/callback/google?code=c&state=${encodeURIComponent(state)}`, { headers: { cookie: cookiesOf(res) } });
  } finally {
    googleIdToken = "";
  }
}

await test("the terms: until here no version was in force, so nothing was stored and nobody was held up", () => {
  assert.equal(q(`SELECT COUNT(*) AS n FROM user_terms`)[0].n, 0);
  main.prepare(`INSERT INTO terms_version (id, effective_at, terms_hash, privacy_hash, published_at) VALUES ('2026-12-08', '2026-12-08T00:00:00.000Z', 'a', 'b', ?), ('2026-12-16', '2026-12-09T00:00:00.000Z', 'a', 'b', ?), ('2099-02-01', '2099-02-01T00:00:00.000Z', 'a', 'b', ?)`).run(nowIso, nowIso, nowIso);
});

await test("the terms: one line (the terms link, 18+, then the privacy policy's own link) on every page with a way in, in each language, after the buttons and before the page ends; on the emailed link's page too", async () => {
  for (const lang of LANG_CODES) {
    const w = LANGS[lang].legal;
    const want = `${LANGS[lang].signIn.agree.replace("{terms}", w.terms)} · ${w.privacy}`;
    for (const next of ["/dashboard", "/start", "/waitlist/thanks", "/oauth/authorize?client_id=x"]) {
      const html = await (await call(`${ORIGIN}/sign-in?next=${encodeURIComponent(next)}`, { headers: { cookie: "op_lang=" + lang } })).text();
      const line = html.match(/<p class="agree">([^]*?)<\/p>/)![1];
      assert.equal(line.replace(/<[^>]*>/g, "").replaceAll("&#39;", "'").replaceAll("&amp;", "&"), want, `${lang} ${next}`);
      for (const p of ["/terms", "/privacy"]) assert.ok(line.includes(`<a href="${p}" target="_blank" rel="noopener">`), `${lang} ${p}`);
      assert.ok(!line.includes('href="/dpa"'), `${lang}: the DPA is part of the terms`);
      assert.ok(html.indexOf('class="agree"') > html.indexOf('value="email"') && html.indexOf('name="agreed"') < html.indexOf('value="google"'), lang);
      assert.match(want, /18/);
    }
  }
});

await test("the terms: Google and Microsoft from the page: a new account, an old one and one only notified accept the version in force when they come back; an accepted one stays as it was; a later version isn't touched", async () => {
  assert.equal((await google("new-g@example.com", "via=google&next=%2Fdashboard&agreed=1")).status, 302);
  assert.deepEqual(termsRows("new-g@example.com"), [{ v: "2026-12-16", status: "accepted", how: "sign-in" }]);
  const at = q(`SELECT at FROM user_terms t JOIN "user" u ON u.id = t.user_id WHERE u.email = 'new-g@example.com'`)[0].at;
  await google("new-g@example.com", "via=google&next=%2Fdashboard&agreed=1");
  assert.equal(q(`SELECT at FROM user_terms t JOIN "user" u ON u.id = t.user_id WHERE u.email = 'new-g@example.com'`)[0].at, at, "accepted once");
  // Told by notices about the one in force and a later one
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u40', 'Told', 'told@example.com', 1, ?, ?)`).run(nowIso, nowIso);
  main.prepare(`INSERT INTO "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") VALUES ('a40', 'g-told@example.com', 'google', 'u40', ?, ?)`).run(nowIso, nowIso);
  for (const v of ["2026-12-16", "2099-02-01"]) main.prepare(`INSERT INTO user_terms (user_id, version_id, status, how, notice_id, at) VALUES ('u40', ?, 'notified', 'notice', 'n', ?)`).run(v, nowIso);
  await google("told@example.com", "via=google&next=%2Fdashboard&agreed=1");
  assert.deepEqual(termsRows("told@example.com"), [{ v: "2026-12-16", status: "accepted", how: "sign-in" }, { v: "2099-02-01", status: "notified", how: "notice" }]);
  const s = await post("/sign-in", "via=microsoft&next=%2Fdashboard&agreed=1");
  await msCallback({ res: s, url: new URL(s.headers.get("location")!), cookies: cookiesOf(s) }, (nonce) => ({ nonce, email: "new-ms@outlook.example" }));
  assert.deepEqual(termsRows("new-ms@outlook.example"), [{ v: "2026-12-16", status: "accepted", how: "sign-in" }]);
});

await test("the terms: nothing stored for a sign-in without the line: a page from before it, Better Auth's own address (also when its body says so), one that isn't finished", async () => {
  await google("old-page@example.com", "via=google&next=%2Fdashboard");
  assert.equal(usersOf("old-page@example.com").length, 1);
  const json = (extra: object) => () => call(ORIGIN + "/api/auth/sign-in/social", { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ provider: "google", callbackURL: "/dashboard", ...extra }) }).then(async (r) => {
    const out = new Response(null, { status: 302, headers: { location: ((await r.json()) as any).url } });
    for (const c of r.headers.getSetCookie()) out.headers.append("set-cookie", c);
    return out;
  });
  await google("direct@example.com", "", json({ additionalData: { serverContext: { termsShown: true }, termsShown: true } }));
  assert.equal(usersOf("direct@example.com").length, 1);
  for (const e of ["old-page@example.com", "direct@example.com"]) assert.deepEqual(termsRows(e), [], e);
  const n = q(`SELECT COUNT(*) AS n FROM user_terms`)[0].n;
  await post("/sign-in", "via=google&next=%2Fdashboard&agreed=1");
  assert.equal(q(`SELECT COUNT(*) AS n FROM user_terms`)[0].n, n, "started, never finished");
});

await test("the terms: an emailed link, opened in another browser: its own page has the line and its button accepts; opening or asking for it doesn't; a button from before the line signs in without", async () => {
  freshLimits();
  mails.length = 0;
  await post("/sign-in", "via=email&email=mail-new%40example.com&next=%2Fwaitlist%2Fthanks");
  const link = linkIn(mails[0].text)!;
  assert.match(await (await call(link)).text(), /By signing in you accept our <a href="\/terms"/);
  assert.equal(usersOf("mail-new@example.com").length, 0, "asked for and opened: no account, nothing accepted");
  const raw = new URL(link).searchParams.get("token")!;
  assert.equal((await post("/sign-in/link", `token=${raw}&next=%2Fdashboard&agreed=1`)).status, 303);
  assert.deepEqual(termsRows("mail-new@example.com"), [{ v: "2026-12-16", status: "accepted", how: "sign-in" }]);
  mails.length = 0;
  await post("/sign-in", "via=email&email=mail-old%40example.com&next=%2Fdashboard");
  assert.equal((await post("/sign-in/link", `token=${new URL(linkIn(mails[0].text)!).searchParams.get("token")}&next=%2Fdashboard`)).status, 303);
  assert.deepEqual(termsRows("mail-old@example.com"), []);
});

await test("the terms: not stored (the database down): the sign-in goes on, the dashboard asks", async () => {
  main.exec(`ALTER TABLE user_terms RENAME TO user_terms_away`);
  const res = await google("later@example.com", "via=google&next=%2Fdashboard&agreed=1");
  main.exec(`ALTER TABLE user_terms_away RENAME TO user_terms`);
  assert.ok(sessionTokenOf(res), "signed in");
  assert.deepEqual(termsRows("later@example.com"), []);
});

// ---------- No line or box about emails at sign-in (Jan, 18 Dec) ----------

const mailSteps = (email: string) => q(`SELECT m.choice FROM mail_steps m JOIN "user" u ON u.id = m.user_id WHERE lower(u.email) = ?`, email);

await test("emails: no line or box about them at sign-in, in any language or brand, nor on the emailed link's page; the old fields (a page from before) store nothing", async () => {
  for (const lang of LANG_CODES) {
    for (const origin of [ORIGIN, FIRMKIT]) {
      const html = await (await call(`${origin}/sign-in?next=%2Fdashboard`, { headers: { cookie: "op_lang=" + lang } })).text();
      assert.ok(html.includes('<p class="agree">') && !/mail-line|name="mail_(line|no)"|No thanks/.test(html), `${lang} ${origin}`);
    }
  }
  // Google and Microsoft, new accounts, posted from a page from before (the line and a ticked box)
  await google("steps-no@example.com", "via=google&next=%2Fdashboard&agreed=1&mail_line=de&mail_no=1");
  assert.equal(usersOf("steps-no@example.com").length, 1);
  assert.deepEqual(mailSteps("steps-no@example.com"), []);
  const s = await post("/sign-in", "via=microsoft&next=%2Fdashboard&agreed=1&mail_line=fr&mail_no=1");
  await msCallback({ res: s, url: new URL(s.headers.get("location")!), cookies: cookiesOf(s) }, (nonce) => ({ nonce, email: "steps-ms@outlook.example" }));
  assert.equal(usersOf("steps-ms@outlook.example").length, 1);
  assert.deepEqual(mailSteps("steps-ms@outlook.example"), []);
  // The emailed link: nothing about emails in the link or on its page; its button stores nothing either
  freshLimits();
  mails.length = 0;
  await post("/sign-in", "via=email&email=steps-mail%40example.com&next=%2Fdashboard&agreed=1&mail_line=nl&mail_no=1");
  const link = new URL(linkIn(mails[0].text)!);
  assert.equal(link.searchParams.get("mail"), null);
  const page = await (await call(link.href)).text();
  assert.ok(page.includes("By signing in you accept our") && !/mail-line|name="mail_(line|no)"|No thanks/.test(page), "the link's page: the terms line only");
  assert.equal((await post("/sign-in/link", `token=${link.searchParams.get("token")}&next=%2Fdashboard&agreed=1&mail_line=en&mail_no=1`)).status, 303);
  assert.equal(usersOf("steps-mail@example.com").length, 1);
  assert.deepEqual(mailSteps("steps-mail@example.com"), []);
});

await test("store reviewers (REVIEW_LOGIN): off without the secret; with it one address gets a password field, no email; a right password signs in once and goes on, also to an AI's consent", async () => {
  const address = "review@firmkit.example";
  const password = "Zk4".repeat(12);
  const hash = createHash("sha256").update(password).digest("hex");
  const next = "/oauth/authorize?client_id=x&state=y";
  const ask = (email = address) => post("/sign-in", `via=email&email=${encodeURIComponent(email)}&next=${encodeURIComponent(next)}&agreed=1`);
  const enter = (pw: string, email = address, cookie?: string, to = next) => post("/sign-in", `via=review&email=${encodeURIComponent(email)}&password=${encodeURIComponent(pw)}&next=${encodeURIComponent(to)}&agreed=1`, cookie);
  const sessions = () => q(`SELECT COUNT(*) AS n FROM session`)[0].n;
  try {
    // Off: an address like any other, and its button starts nothing. A secret of another form: off too
    for (const off of [undefined, "", address, `${address} ${password}`, hash]) {
      env.REVIEW_LOGIN = off;
      freshLimits();
      mails.length = 0;
      const res = await ask();
      assert.doesNotMatch(await res.text(), /type="password"/, String(off));
      assert.equal(mails.length, 1, "the emailed link as always");
      const n = sessions();
      assert.equal(sessionTokenOf(await enter(password)), null);
      assert.equal(sessions(), n);
    }
    env.REVIEW_LOGIN = `${address} ${hash}`;
    freshLimits();
    mails.length = 0;
    // The sign-in page itself says nothing about it
    assert.doesNotMatch(await (await call(ORIGIN + "/sign-in")).text(), /type="password"|value="review"|reviewer/);
    const page = await ask();
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /type="password"/);
    assert.ok(html.includes("By signing in you accept our"), "the line about the terms");
    assert.match(page.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
    assert.equal(mails.length, 0, "no email");
    assert.doesNotMatch(await (await ask("someone@example.com")).text(), /type="password"/, "only that address");
    // Wrong password, or the right one with another address (an account with emailed links only, one that
    // signs in with Google or Microsoft, none at all): refused, no session, no account made
    main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u_links', 'links', 'links-only@example.com', 1, ?, ?)`).run(nowIso, nowIso);
    const before = sessions();
    for (const [pw, email] of [["nope", address], ["", address], [hash, address], [password, "links-only@example.com"], [password, "nobody@example.com"], [password, "lena@example.com"], [password, "olive@example.com"]] as const) {
      freshLimits();
      const res = await enter(pw, email);
      assert.equal(res.status, 403, `${pw} ${email}`);
      assert.equal(sessionTokenOf(res), null);
      assert.ok(!(await res.text()).includes(password), "the password never comes back");
    }
    assert.equal(sessions(), before);
    assert.equal(usersOf(address).length + usersOf("nobody@example.com").length, 0);
    // A secret made from nothing or from a short password: no way in
    for (const weak of ["", "1234", "a".repeat(31)]) {
      env.REVIEW_LOGIN = `${address} ${createHash("sha256").update(weak).digest("hex")}`;
      freshLimits();
      assert.equal((await enter(weak)).status, 403, JSON.stringify(weak));
    }
    env.REVIEW_LOGIN = `${address} ${hash}`;
    assert.equal(sessions(), before);
    // Another site's form: refused
    assert.equal((await call(ORIGIN + "/sign-in", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "cross-site" }, body: `via=review&email=${address}&password=${password}` })).status, 403);
    // Right: that account, the old session ended, on to the AI's consent; the token used up
    freshLimits();
    const lena = await sessionCookie("u2", "email-link");
    const made = links();
    const ok = await enter(password, address, lena.cookie);
    assert.equal(ok.status, 303);
    assert.equal(locOf(ok), ORIGIN + next);
    const token = sessionTokenOf(ok);
    assert.ok(token && token !== lena.token);
    const user = usersOf(address);
    assert.equal(user.length, 1);
    assert.equal(q(`SELECT userId FROM session WHERE token = ?`, token)[0].userId, user[0].id);
    assert.equal(q(`SELECT 1 FROM session WHERE token = ?`, lena.token).length, 0, "the session the browser had ended");
    assert.equal(links(), made, "no link left");
    assert.ok(termsRows(address).some((t) => t.status === "accepted" && t.how === "sign-in"), "the terms accepted, as with any sign-in");
    // Again: the same account. Never off this site
    assert.equal(locOf(await enter(password, address, undefined, "//evil.example")), ORIGIN + "/dashboard");
    assert.equal(usersOf(address).length, 1);
    // No admin page, as for any session that isn't Google's
    const s = q(`SELECT id FROM session WHERE token = ?`, token)[0].id;
    assert.equal(await googleSession(DB, s), false);
    // An address that signs in with Google: never by a password
    env.REVIEW_LOGIN = `olive@example.com ${hash}`;
    freshLimits();
    const google = await enter(password, "olive@example.com");
    assert.equal(google.status, 403);
    assert.equal(sessionTokenOf(google), null);
  } finally {
    delete env.REVIEW_LOGIN;
    freshLimits();
  }
});

await test("store reviewers: several accounts in REVIEW_LOGIN (Meta Muse asks for two), each only with its own password; one bad entry, a repeated address or too many: off", async () => {
  const a = "review@firmkit.example", b = "review2@firmkit.example";
  const pa = "Zk4".repeat(12), pb = "Qm7".repeat(12);
  const h = (p: string) => createHash("sha256").update(p).digest("hex");
  const enter = (pw: string, email: string) => post("/sign-in", `via=review&email=${encodeURIComponent(email)}&password=${encodeURIComponent(pw)}&next=%2Fdashboard&agreed=1`);
  const ask = (email: string) => post("/sign-in", `via=email&email=${encodeURIComponent(email)}&next=%2Fdashboard&agreed=1`);
  try {
    for (const sep of [";", " ; ", "\n"]) {
      env.REVIEW_LOGIN = `${a} ${h(pa)}${sep}${b} ${h(pb)}`;
      freshLimits();
      assert.match(await (await ask(a)).text(), /type="password"/, "first");
      assert.match(await (await ask(b)).text(), /type="password"/, "second");
      assert.doesNotMatch(await (await ask("someone@example.com")).text(), /type="password"/, "only those");
      freshLimits();
      for (const [pw, email] of [[pb, a], [pa, b]]) {
        const res = await enter(pw, email);
        assert.equal(res.status, 403, "the other's password");
        assert.equal(sessionTokenOf(res), null);
      }
      freshLimits();
      assert.equal((await enter(pa, a)).status, 303, JSON.stringify(sep));
      freshLimits();
      assert.equal((await enter(pb, b)).status, 303, JSON.stringify(sep));
    }
    // Each case: the secret, and an address and password that would sign in were it on
    const off: [string, string, string][] = [
      [`${a} ${h(pa)};${b} ${pb}`, a, pa],
      [`${a} ${h(pa)};${a} ${h(pb)}`, a, pa],
      [[1, 2, 3, 4, 5].map((i) => `r${i}@firmkit.example ${h(pa + i)}`).join(";"), "r1@firmkit.example", pa + 1],
    ];
    for (const [secret, email, pw] of off) {
      env.REVIEW_LOGIN = secret;
      freshLimits();
      assert.doesNotMatch(await (await ask(email)).text(), /type="password"/, secret.slice(0, 60));
      assert.equal(sessionTokenOf(await enter(pw, email)), null, secret.slice(0, 60));
    }
    // Four is the most
    env.REVIEW_LOGIN = [1, 2, 3, 4].map((i) => `r${i}@firmkit.example ${h(pa + i)}`).join(";");
    freshLimits();
    assert.equal((await enter(pa + 4, "r4@firmkit.example")).status, 303);
  } finally {
    delete env.REVIEW_LOGIN;
    freshLimits();
  }
});

await test("store reviewers: REVIEW_LOGIN_2 adds logins beside REVIEW_LOGIN; a mistake in one leaves the other's on, and an address in both keeps the first's password", async () => {
  const a = "review@firmkit.example", b = "review3@firmkit.example";
  const pa = "Zk4".repeat(12), pb = "Qm7".repeat(12);
  const h = (p: string) => createHash("sha256").update(p).digest("hex");
  const enter = (pw: string, email: string) => {
    freshLimits();
    return post("/sign-in", `via=review&email=${encodeURIComponent(email)}&password=${encodeURIComponent(pw)}&next=%2Fdashboard&agreed=1`);
  };
  const field = async (email: string) => {
    freshLimits();
    return /type="password"/.test(await (await post("/sign-in", `via=email&email=${encodeURIComponent(email)}&next=%2Fdashboard&agreed=1`)).text());
  };
  const first = `${a} ${h(pa)}`, second = `${b} ${h(pb)}`;
  // Each case: the two secrets, and whether a's and b's own password signs in
  const cases: [string | undefined, string | undefined, boolean, boolean][] = [
    [first, second, true, true],
    [undefined, second, false, true],
    [first, undefined, true, false],
    [first, `${b} ${pb}`, true, false],
    [`${first};broken`, second, false, true],
    [first, `${a} ${h(pb)};${second}`, true, true],
  ];
  try {
    for (const [one, two, aIn, bIn] of cases) {
      env.REVIEW_LOGIN = one;
      env.REVIEW_LOGIN_2 = two;
      const label = JSON.stringify([one?.slice(-20), two?.slice(-20)]);
      for (const [email, own, other, on] of [[a, pa, pb, aIn], [b, pb, pa, bIn]] as const) {
        assert.equal(await field(email), on, `${label} ${email}: the password field`);
        const res = await enter(own, email);
        assert.equal(res.status === 303 && !!sessionTokenOf(res), on, `${label} ${email}: its own password`);
        assert.equal(sessionTokenOf(await enter(other, email)), null, `${label} ${email}: the other's password`);
      }
    }
  } finally {
    delete env.REVIEW_LOGIN;
    delete env.REVIEW_LOGIN_2;
    freshLimits();
  }
});

await test("store reviewers: the tries of one IP, a minute and a day; no limiter: refused", async () => {
  const password = "Zk4".repeat(12);
  env.REVIEW_LOGIN = `review@firmkit.example ${createHash("sha256").update(password).digest("hex")}`;
  const enter = (pw: string, ip: string) => post("/sign-in", `via=review&email=review%40firmkit.example&password=${pw}&next=%2Fdashboard`, undefined, ORIGIN, ip);
  const limiter = env.SIGNIN_RATE;
  try {
    freshLimits();
    for (let i = 0; i < 5; i++) assert.equal((await enter("nope", "198.51.100.7")).status, 403);
    assert.equal((await enter(password, "198.51.100.7")).status, 429, "a minute's are used up, also for the right one");
    assert.equal((await enter(password, "198.51.100.8")).status, 303, "another IP isn't kept out");
    rateHits.clear();
    for (let i = 5; i < REVIEW_TRIES_PER_IP_DAY; i++) {
      rateHits.clear();
      assert.equal((await enter("nope", "198.51.100.7")).status, 403, String(i));
    }
    rateHits.clear();
    assert.equal((await enter(password, "198.51.100.7")).status, 429, "the day's");
    freshLimits();
    delete env.SIGNIN_RATE;
    assert.equal((await enter(password, "198.51.100.7")).status, 429);
    env.SIGNIN_RATE = { limit: async () => Promise.reject(new Error("binding down")) };
    assert.equal((await enter(password, "198.51.100.7")).status, 429, "a limiter that fails");
  } finally {
    env.SIGNIN_RATE = limiter;
    delete env.REVIEW_LOGIN;
    freshLimits();
  }
});

await test("admin: only a session that started with Google; one from before sessions said how (NULL), Microsoft's or an emailed link's goes to Google", async () => {
  const g = await sessionCookie("u9", "google");
  const legacy = await sessionCookie("u9", null);
  const ms = await sessionCookie("u9", "microsoft");
  const link = await sessionCookie("u9", "email-link");
  assert.equal(await googleSession(DB, g.id), true);
  assert.equal(await googleSession(DB, legacy.id), false, "NULL: sign in with Google once more");
  assert.equal(await googleSession(DB, ms.id), false);
  assert.equal(await googleSession(DB, link.id), false);
  assert.equal(await googleSession(DB, "nope"), false);
  const page = await call(ORIGIN + "/admin/access", { headers: { cookie: g.cookie } });
  assert.equal(page.status, 200, "Google: the passkey page");
  for (const s of [legacy, ms, link]) {
    const res = await call(ORIGIN + "/admin/access", { headers: { cookie: s.cookie } });
    assert.equal(res.status, 302);
    assert.equal(new URL(res.headers.get("location")!).host, "accounts.google.com", "on to Google, never the sign-in page");
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
