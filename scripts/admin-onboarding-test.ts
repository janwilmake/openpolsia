// /admin/onboarding and its API (src/platform/pages/admin-onboarding.ts,
// routes in admin.ts): node scripts/check.mjs admin-onboarding (also in admin).
// D1 on Node's SQLite with the real migrations. Covered: no token, no access;
// the write checks every field (caps, https links only, the photo's type and
// size, unknown fields, fit values), changes only what it sends, null clears,
// an unknown account is a 404; the JSON and the page list who signed up in
// the last 60 days and everyone researched, never us or eval runs; names,
// texts and links are escaped; the niche and fit filters; the page's CSP;
// every call audited; the account's deletion takes the profile.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { handleAdmin } from "../src/platform/admin";
import { adminOnboardingHTML, profileChange } from "../src/platform/pages/admin-onboarding";
import { setPaid } from "./paid-fixture";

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

function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(q, a.map((x) => (x === undefined ? null : x))),
    first: async (col?: string) => {
      const r = db.prepare(q).get(...args) as any;
      return r ? (col ? r[col] : { ...r }) : null;
    },
    all: async () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })) }),
    run: async () => ({ meta: { changes: Number(db.prepare(q).run(...args).changes) } }),
    _run: () => db.prepare(q).run(...args)
  });
  return { prepare: (q: string) => stmt(q), batch: async (l: any[]) => l.map((s) => ({ meta: { changes: Number(s._run().changes) } })) } as unknown as D1Database;
}

const db = new DatabaseSync(":memory:");
db.exec(`
  CREATE TABLE "user" (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL DEFAULT 0, image TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, brand TEXT);
  CREATE TABLE company (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, created_at TEXT);
  CREATE TABLE mcp_grant (id TEXT PRIMARY KEY, user_id TEXT, client_name TEXT, created_at TEXT, last_used_at TEXT, revoked_at TEXT);
  CREATE TABLE mcp_token (grant_id TEXT, created_at INTEGER);
  CREATE TABLE claude_org_person (trust_id TEXT NOT NULL, user_id TEXT NOT NULL, company_id TEXT NOT NULL, grant_id TEXT, joined INTEGER NOT NULL DEFAULT 0, first_at TEXT NOT NULL, last_at TEXT NOT NULL);
  CREATE TABLE user_terms (user_id TEXT NOT NULL, version_id TEXT NOT NULL, status TEXT NOT NULL, how TEXT, notice_id TEXT, at TEXT NOT NULL);
  CREATE TABLE admin_token (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
  CREATE TABLE admin_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL, company_id TEXT, detail TEXT);
`);
for (const m of ["0068_user_country", "0127_founder_intro", "0151_waitlist_contact", "0164_founder_step", "0170_company_step", "0172_founder_profile", "0176_first_plan", "0177_plan_mail"]) db.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));

const now = Date.now();
const daysAgo = (n: number) => new Date(now - n * 86_400_000).toISOString();
const user = (id: string, name: string, email: string, created: string, extra = "") =>
  db.prepare(`INSERT INTO "user" (id, name, email, createdAt, updatedAt${extra ? ", image" : ""}) VALUES (?, ?, ?, ?, ?${extra ? ", ?" : ""})`).run(...([id, name, email, created, created, ...(extra ? [extra] : [])] as any[]));
user("u1", "Olive <b>Grower</b>", "olive@example.com", daysAgo(2), "https://lh3.googleusercontent.com/a/olive");
user("u2", "Dave", "dave@example.com", daysAgo(10));
user("old", "Old Timer", "old@example.com", daysAgo(200));
user("old2", "Old Researched", "old2@example.com", daysAgo(200));
user("admin1", "Admin", "admin@example.com", daysAgo(1));
user("ev", "Eval", "x@trial.invalid", daysAgo(1));
db.exec(`INSERT INTO company (id, user_id, name) VALUES ('c1', 'u1', 'Olive Grove')`);
setPaid(db, "u1");
db.exec(`INSERT INTO founder_step (user_id, step, since, reason, stuck, milestones, updated_at) VALUES ('u1', 'live', '${daysAgo(1)}', 'the page is not live', 1, '{}', '${daysAgo(0)}')`);
db.exec(`INSERT INTO mcp_grant (id, user_id, client_name, created_at) VALUES ('g1', 'u1', 'Claude', '${daysAgo(1)}')`);
db.exec(`INSERT INTO founder_intro (user_id, links) VALUES ('u2', '["https://dave.example/", "javascript:alert(1)"]')`);
db.exec(`INSERT INTO waitlist_contact (user_id, phone) VALUES ('u2', '+31600000000')`);

const TOKEN = "opa_onboarding_test_token";
db.prepare(`INSERT INTO admin_token (id, token_hash, user_id, created_at, expires_at) VALUES ('t1', ?, 'admin1', '2026-01-01', '2999-01-01')`).run(createHash("sha256").update(TOKEN).digest("hex"));
const env: any = { DB: d1(db), ADMIN_EMAILS: "admin@example.com", BETTER_AUTH_URL: "https://openpolsia.com", BETTER_AUTH_SECRET: "s" };
const auth: any = { api: { getSession: async () => null } };
async function call(method: string, path: string, body?: unknown, token: string | null = TOKEN) {
  const url = new URL("https://openpolsia.com" + path);
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== "GET") headers["content-type"] = "application/json";
  const res = (await handleAdmin(new Request(url, { method, headers, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) }), env, auth, url))!;
  const text = await res.text();
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: res.status, data, text, headers: res.headers };
}
const PHOTO = "data:image/jpeg;base64," + Buffer.from("fake jpeg bytes").toString("base64");

async function main() {
  await test("no token: no access to the API, the write or the page", async () => {
    assert.equal((await call("GET", "/admin/api/onboarding", undefined, null)).status, 401);
    assert.ok([401, 403].includes((await call("POST", "/admin/api/onboarding/u1", { niche: "x" }, null)).status), "a write without a token is refused");
    assert.equal((await call("GET", "/admin/api/onboarding", undefined, "opa_wrong")).status, 401);
    const page = await call("GET", "/admin/onboarding", undefined, null);
    assert.ok(page.status !== 200 || !page.text.includes("Olive"), "the page shows nothing without access");
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM founder_profile`).get()!.n, 0);
  });

  await test("the write checks every field", () => {
    const bad: [Record<string, unknown>, RegExp][] = [
      [{}, /Nothing to change/],
      [{ nope: 1 }, /Unknown fields: nope/],
      [{ headline: "x".repeat(201) }, /headline/],
      [{ finding: 5 }, /finding/],
      [{ niche: "x".repeat(41) }, /niche/],
      [{ fit: "great" }, /fit: one of/],
      [{ links: ["http://plain.example/"] }, /links/],
      [{ links: ["javascript:alert(1)"] }, /links/],
      [{ links: Array(9).fill("https://a.example/") }, /links/],
      [{ photo: "https://evil.example/a.jpg" }, /photo/],
      [{ photo: "data:image/svg+xml;base64,PHN2Zz4=" }, /photo/],
      [{ photo: "data:image/jpeg;base64," + "A".repeat(70_000) }, /photo/],
      [{ photo: 'data:image/jpeg;base64,AAAA" onerror="x' }, /photo/],
      [{ photoSource: "ftp://x.example/" }, /photoSource/]
    ];
    for (const [b, re] of bad) {
      const r = profileChange(b);
      assert.ok("error" in r && re.test(r.error), `${JSON.stringify(b).slice(0, 60)} -> ${JSON.stringify(r).slice(0, 120)}`);
    }
    assert.equal(profileChange(null as any).hasOwnProperty("error"), true);
    const okr = profileChange({ niche: "  Local   Services ", fit: "fit", links: ["https://olive.example/"], photo: PHOTO, headline: " Grows olives " });
    assert.ok("change" in okr);
    assert.equal(okr.change.niche, "local services");
    assert.equal(okr.change.headline, "Grows olives");
  });

  await test("POST saves, changes only what it sends, null clears; audited", async () => {
    const a = await call("POST", "/admin/api/onboarding/u1", { headline: "Olive farmer <script>alert(1)</script>", business: "Sells olive oil online", niche: "Food", fit: "fit", finding: "The form saves nobody", next: "Call", links: ["https://olive.example/?a=1&b=2"], photo: PHOTO, photoSource: "https://linkedin.example/in/olive" });
    assert.equal(a.status, 200, a.text);
    assert.equal(a.data.profile.niche, "food");
    assert.match(String(a.data.profile.photo), /characters/, "the photo itself isn't echoed back");
    const b = await call("POST", "/admin/api/onboarding/u1", { next: "Mail her", photo: null });
    assert.equal(b.status, 200, b.text);
    const row = db.prepare(`SELECT * FROM founder_profile WHERE user_id = 'u1'`).get() as any;
    assert.equal(row.next, "Mail her");
    assert.equal(row.business, "Sells olive oil online", "an unsent field stays");
    assert.equal(row.photo, null, "null clears");
    assert.equal(row.updated_by.startsWith("token:"), true, row.updated_by);
    await call("POST", "/admin/api/onboarding/u1", { photo: PHOTO });
    assert.equal((await call("POST", "/admin/api/onboarding/nobody", { niche: "x" })).status, 404);
    assert.equal((await call("POST", "/admin/api/onboarding/ev", { niche: "x" })).status, 404, "never for an eval or trial account");
    assert.equal((await call("POST", "/admin/api/onboarding/u1", { fit: "great" })).status, 400);
    assert.equal((await call("POST", "/admin/api/onboarding/old2", { niche: "coaching", fit: "maybe" })).status, 200);
    const audits = db.prepare(`SELECT method, path, detail FROM admin_audit WHERE path LIKE '/admin/api/onboarding/%'`).all() as any[];
    assert.ok(audits.length >= 5 && audits.every((x) => x.method === "POST"), JSON.stringify(audits).slice(0, 200));
    assert.ok(!audits.some((x) => String(x.detail).includes("base64")), "the audit keeps no body");
  });

  await test("who only joined through their company's Claude isn't on the list, and nothing about them is saved; once they accepted the terms themselves, they are as anyone", async () => {
    user("byclaude", "Colleague", "colleague@example.com", daysAgo(1));
    db.exec(`INSERT INTO claude_org_person (trust_id, user_id, company_id, joined, first_at, last_at) VALUES ('t', 'byclaude', 'c1', 1, '${daysAgo(1)}', '${daysAgo(1)}')`);
    const listed = async () => (await call("GET", "/admin/api/onboarding")).data.people.some((p: any) => p.id === "byclaude");
    try {
      assert.equal(await listed(), false);
      assert.equal((await call("POST", "/admin/api/onboarding/byclaude", { niche: "x" })).status, 409);
      // Notes from before: not shown, in the list or on their own page; counted, and kept
      db.exec(`INSERT INTO founder_profile (user_id, headline, links, updated_at, updated_by) VALUES ('byclaude', 'Old note', '[]', '${daysAgo(1)}', 'x')`);
      assert.equal(await listed(), false);
      assert.ok(!(await call("GET", "/admin/onboarding")).text.includes("Old note"));
      const own = (await call("GET", "/admin/onboarding/byclaude")).text;
      assert.ok(!own.includes("Old note") && own.includes("we don&#39;t look those people up"), own.slice(-400));
      const notes = readFileSync(join(ROOT, "scripts/owner-yes-check.sql"), "utf8").match(/\((SELECT COUNT\(\*\) FROM founder_profile[\s\S]*?)\) AS notes_by_claude/)![1];
      const count = () => (db.prepare(`SELECT (${notes}) AS n`).get() as any).n;
      assert.equal(count(), 1);
      db.exec(`INSERT INTO user_terms (user_id, version_id, status, how, at) VALUES ('byclaude', 'v', 'accepted', 'sign-in', '${daysAgo(0)}')`);
      assert.equal(await listed(), true);
      assert.equal(count(), 0);
    } finally {
      db.exec(`DELETE FROM "user" WHERE id = 'byclaude'`);
      db.exec(`DELETE FROM founder_profile WHERE user_id = 'byclaude'`);
      db.exec(`DELETE FROM claude_org_person WHERE user_id = 'byclaude'`);
      db.exec(`DELETE FROM user_terms WHERE user_id = 'byclaude'`);
    }
  });

  await test("the JSON: recent sign-ups and everyone researched, never us or evals", async () => {
    const r = await call("GET", "/admin/api/onboarding");
    assert.equal(r.status, 200, r.text);
    const ids = r.data.people.map((p: any) => p.id);
    assert.deepEqual(ids.sort(), ["old2", "u1", "u2"].sort());
    const olive = r.data.people.find((p: any) => p.id === "u1");
    assert.equal(olive.step, "live");
    assert.equal(olive.stuck, true);
    assert.equal(olive.ai, "Claude");
    assert.equal(olive.companies, "Olive Grove");
    assert.equal(olive.profile.fit, "fit");
    assert.ok(!JSON.stringify(r.data).includes("base64"), "no photo bytes in the JSON");
    const dave = r.data.people.find((p: any) => p.id === "u2");
    assert.equal(dave.phone, true);
    assert.ok(!JSON.stringify(dave).includes("+31600000000"), "the phone number itself isn't shown");
    assert.deepEqual(dave.signupLinks, ["https://dave.example/"]);
    assert.equal(dave.profile, null);
    // The interview's pasted plan (first-run.ts): here only that there is one, its size and date; the text on the page
    db.exec(`INSERT INTO first_plan (user_id, summary, plan, created_at, updated_at) VALUES ('u2', 'Dave sells secret sauce', 'Day 1: the secret recipe page', '2026-12-18T00:00:00.000Z', '2026-12-18T00:00:00.000Z')`);
    const withPlan = await call("GET", "/admin/api/onboarding");
    const fp = withPlan.data.people.find((p: any) => p.id === "u2").firstPlan;
    assert.deepEqual(fp, { summaryLength: 23, planLength: 29, at: "2026-12-18T00:00:00.000Z", text: "on the page" });
    assert.ok(!withPlan.text.includes("secret sauce") && !withPlan.text.includes("secret recipe"), "no plan text in the JSON");
    assert.ok((await call("GET", "/admin/onboarding")).text.includes("Day 1: the secret recipe page"), "the page shows it");
    db.exec(`DELETE FROM first_plan WHERE user_id = 'u2'`);
  });

  await test("the page: escaped, with photos, filters and a strict CSP", async () => {
    const r = await call("GET", "/admin/onboarding");
    assert.equal(r.status, 200);
    const csp = r.headers.get("content-security-policy") || "";
    assert.match(csp, /default-src 'none'/);
    assert.doesNotMatch(csp, /script-src/);
    assert.match(csp, /img-src data: https:\/\/\*\.googleusercontent\.com;/);
    assert.ok(!r.text.includes("<script>alert"), "the headline is escaped");
    assert.ok(r.text.includes("Olive &lt;b&gt;Grower&lt;/b&gt;"), "the name is escaped");
    assert.ok(r.text.includes(`src="${PHOTO}"`), "our own photo first");
    assert.ok(r.text.includes("olive.example/?a=1&amp;b=2"), "links escaped");
    assert.ok(r.text.includes("Put the page live") && r.text.includes("stuck"), "where they stand");
    assert.ok(r.text.includes(">food <b>1</b>") && r.text.includes(">coaching <b>1</b>") && r.text.includes(">none <b>1</b>"), "niche counts");
    assert.ok(r.text.includes("left a number"));
    const f = await call("GET", "/admin/onboarding?niche=coaching");
    assert.ok(f.text.includes("Old Researched") && !f.text.includes("Olive &lt;b&gt;"), "the niche filter");
    const g = await call("GET", "/admin/onboarding?fit=none");
    assert.ok(g.text.includes("Dave") && !g.text.includes("Old Researched"), "the fit filter");
    // Google's picture when there is no photo of our own
    db.exec(`UPDATE founder_profile SET photo = NULL WHERE user_id = 'u1'`);
    const h = await call("GET", "/admin/onboarding");
    assert.ok(h.text.includes('src="https://lh3.googleusercontent.com/a/olive"'));
    db.exec(`UPDATE "user" SET image = 'javascript:alert(1)' WHERE id = 'u1'`);
    const i = await call("GET", "/admin/onboarding");
    assert.ok(!i.text.includes("javascript:"), "only an https picture");
    assert.equal(adminOnboardingHTML([]).includes("Nobody here"), true);
  });

  await test("the account's deletion takes the profile", () => {
    const src = readFileSync(join(ROOT, "src/platform/account.ts"), "utf8");
    assert.match(src, /DELETE FROM founder_profile WHERE user_id = \?/);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}
main();
