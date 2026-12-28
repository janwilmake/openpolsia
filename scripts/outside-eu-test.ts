// Checks for services outside the EU in an EU company (src/platform/
// outside-eu.ts, outside-eu-page.ts, migration 0197; research/eu-region.md):
// node scripts/check.mjs outside-eu.
// Covered: each service refused in an EU company without the founder's yes,
// the answer naming what leaves and to whom, with the link: apps' AI (a
// Workers AI model too), phone (turning it on, buying a number, WhatsApp),
// Git repos (createRepo, importRepo, commitFolder, push links); allowed after
// the yes; other companies unchanged (and their switch never read); before
// migration 0197 (off, can't be turned on); a read that fails (try again,
// never a guess); the founder's page (signed out, the owner, an admin, a
// member, not an EU company, on and off, who and when, the activity); the
// yes in the chat with "Confirm in the chat" on (the owner only); the
// company page's row; the gates in the source (readFile's images, meetings,
// the apps' phone key, an app's live source); /security says it.
// D1 on Node's SQLite with every migration; Artifacts and Twilio faked (no
// network call is made before the refusal).
import { repoStore } from "../src/capabilities/git/repo-store";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resetCompanyRegions } from "../src/platform/company-region";
import { OUTSIDE_EU_RULE, forgetOutsideEu, isOutsideEuRefusal, outsideEuRefusal, outsideEuState } from "../src/platform/outside-eu";
import { handleOutsideEu, setOutsideEu } from "../src/platform/outside-eu-page";
import { AiError, reserveAi } from "../src/capabilities/hosting/app-ai";
import { fakeCompany } from "./app-fakes";
import { buyNumber, enablePhone } from "../src/capabilities/phone/phone";
import { startSignup } from "../src/capabilities/phone/whatsapp";
import { commitFolder, createRepo, importRepo, pushLink, type RepoCtx } from "../src/capabilities/git/repos";
import { REPO_TABLE_SQL, REPO_PROXY_TOKEN_TABLE_SQL } from "../src/capabilities/git/repo-tables";
import { TRASH_SQL } from "../src/platform/trash";
import { MAIL_QUOTA_TABLE_SQL } from "../src/capabilities/email/mail";
import { offerConfirm, runConfirmTool } from "../src/mcp/confirm-in-chat";
import { companyPageHTML } from "../src/platform/pages/account-pages";
import { MeetProxy } from "../src/capabilities/meet/meet";

const ROOT = process.env.OP_ROOT || process.cwd();
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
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

// ---------- D1 on Node's SQLite (as in subprocessors-test.ts), its queries counted ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a);
const asked: string[] = [];
function d1(db: DatabaseSync, o: { fail?: RegExp } = {}): D1Database {
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      asked.push(q);
      if (o.fail?.test(q)) throw new Error("D1_ERROR: the database is down");
      const r = (db.prepare(q).all(...args) as any[])[0];
      if (!r) return null;
      return col ? r[col] : { ...r };
    },
    all: async () => {
      asked.push(q);
      if (o.fail?.test(q)) throw new Error("D1_ERROR: the database is down");
      return { results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: {} };
    },
    run: async () => {
      asked.push(q);
      if (o.fail?.test(q)) throw new Error("D1_ERROR: the database is down");
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    }
  });
  return {
    prepare: (q: string) => stmt(q),
    batch: async (list: any[]) => Promise.all(list.map((s) => s.run())),
    exec: async (q: string) => db.exec(q)
  } as unknown as D1Database;
}

function database(before?: string) {
  const main = new DatabaseSync(":memory:");
  for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort()) if (!before || f < before) main.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
  const now = new Date().toISOString();
  for (const [id, email] of [
    ["u1", "owner@example.com"],
    ["u2", "admin@example.com"],
    ["u3", "member@example.com"],
    ["u4", "other@example.com"]
  ]) main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, id, email, now, now);
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active, region) VALUES ('ceu', 'u1', 'Acme EU', 'acme-eu', 'describe', ?, 1, 'eu')`).run(now);
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('cus', 'u1', 'Beta', 'beta', 'describe', ?, 1)`).run(now);
  main.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('ceu', 'u2', 'admin', ?), ('ceu', 'u3', 'member', ?)`).run(now, now);
  return main;
}

const main = database();
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const fresh = () => (resetCompanyRegions(), forgetOutsideEu());
/** The yes, as the page stores it, or off again */
const allow = async (on: boolean) => {
  const out = await setOutsideEu(DB, "ceu", on, { kind: "user", userId: "u1", label: "owner@example.com", via: "page" });
  assert.ok(!("error" in out), JSON.stringify(out));
};
fresh();

// ---------- The rule ----------

await test("an EU company without the yes: each service refused, the answer naming what leaves and to whom, with the founder's link", async () => {
  fresh();
  const ai = await outsideEuRefusal(DB, "ceu", "ai");
  const phone = await outsideEuRefusal(DB, "ceu", "phone");
  const repos = await outsideEuRefusal(DB, "ceu", "repos");
  for (const t of [ai, phone, repos]) {
    assert.ok(t && isOutsideEuRefusal(t), String(t));
    assert.match(t!, /^Not done: Acme EU keeps its data in the EU, and this sends it outside the EU/);
    assert.ok(t!.includes("https://openpolsia.com/outside-eu/ceu"), t!);
    assert.match(t!, /Only the founder allows services outside the EU/);
    // One line
    assert.ok(!t!.includes("\n"));
  }
  assert.match(ai!, /\(AI models\): .*Cloudflare Workers AI, which runs worldwide, or to the model's maker \(Anthropic, OpenAI or Google\) in the US/);
  assert.match(phone!, /\(Phone\): calls, texts, recordings and voicemail go through Twilio, in the US/);
  assert.match(repos!, /\(Git repos not yet stored in the EU\): .*Cloudflare Artifacts without a region, until we copy it to the EU/);
});

await test("the company's brand: the link is on its own site", async () => {
  main.prepare(`UPDATE "company" SET brand = 'firmkit' WHERE id = 'ceu'`).run();
  fresh();
  assert.ok((await outsideEuRefusal(DB, "ceu", "phone"))!.includes("https://firmkit.ai/outside-eu/ceu"));
  main.prepare(`UPDATE "company" SET brand = NULL WHERE id = 'ceu'`).run();
  fresh();
});

await test("other companies: no change, and their switch is never read", async () => {
  fresh();
  asked.length = 0;
  for (const s of ["ai", "phone", "repos"] as const) assert.equal(await outsideEuRefusal(DB, "cus", s), null);
  // A company with no row (a test's, a deleted one's call): as before
  assert.equal(await outsideEuRefusal(DB, "nope", "ai"), null);
  assert.equal(await outsideEuRefusal(undefined, "ceu", "ai"), null, "no database: as before");
  assert.ok(!asked.some((s) => /outside_eu/.test(s)), asked.join("\n"));
  const st = await outsideEuState(DB, "cus");
  assert.equal(st.eu, false);
  assert.equal(st.on, true);
});

await test("after the founder's yes: allowed, with who and when; off again: refused again", async () => {
  fresh();
  await allow(true);
  const row = q(`SELECT outside_eu_at AS at, outside_eu_by AS by FROM "company" WHERE id = 'ceu'`)[0];
  assert.equal(row.by, "u1");
  assert.ok(Date.now() - Date.parse(row.at) < 60_000);
  for (const s of ["ai", "phone", "repos"] as const) assert.equal(await outsideEuRefusal(DB, "ceu", s), null);
  const audit = q(`SELECT action, detail, actor_id AS actor, via FROM company_audit WHERE company_id = 'ceu' AND action = 'company.outsideEu'`);
  assert.deepEqual(audit.map((a) => [a.detail, a.actor, a.via]), [["on", "u1", "page"]]);
  // Saying it again changes nothing
  await allow(true);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_audit WHERE company_id = 'ceu' AND action = 'company.outsideEu'`)[0].n, 1);
  await allow(false);
  assert.deepEqual(q(`SELECT outside_eu_at AS at, outside_eu_by AS by FROM "company" WHERE id = 'ceu'`)[0], { at: null, by: null });
  assert.ok(isOutsideEuRefusal((await outsideEuRefusal(DB, "ceu", "phone"))!));
  // Not for a company outside the EU
  const out = await setOutsideEu(DB, "cus", true, { kind: "user", userId: "u1", via: "page" });
  assert.ok("error" in out && /isn't in the EU/.test(out.error));
  assert.equal(q(`SELECT outside_eu_at AS at FROM "company" WHERE id = 'cus'`)[0].at, null);
});

await test("before migration 0197: an EU company reads as off, and the yes can't be stored", async () => {
  const old = database("0197");
  const OLD = d1(old);
  fresh();
  assert.ok(isOutsideEuRefusal((await outsideEuRefusal(OLD, "ceu", "ai"))!));
  const out = await setOutsideEu(OLD, "ceu", true, { kind: "user", userId: "u1", via: "page" });
  assert.ok("error" in out && /isn't available yet/.test(out.error));
  fresh();
});

await test("the switch can't be read: 'try again', neither a refusal nor a yes", async () => {
  fresh();
  const BAD = d1(main, { fail: /outside_eu_at/ });
  const t = await outsideEuRefusal(BAD, "ceu", "phone");
  assert.ok(t && !isOutsideEuRefusal(t) && /couldn't be read just now/.test(t), String(t));
  fresh();
  // Other companies don't read it at all
  assert.equal(await outsideEuRefusal(BAD, "cus", "phone"), null);
  fresh();
});

// ---------- Each service ----------

await test("apps' AI: the company's hold refuses every model in an EU company without the yes (Workers AI's too: no model is named); allowed after; other companies as before", async () => {
  fresh();
  const eu = fakeCompany({ companyId: "ceu" });
  const us = fakeCompany({ companyId: "cus" });
  try {
    eu.workerEnv.DB = DB;
    us.workerEnv.DB = DB;
    const no = await eu.apps.aiHold("chat", "production", "h1", 10);
    assert.ok(no && isOutsideEuRefusal(no), String(no));
    assert.match(no!, /\(AI models\): .*Cloudflare Workers AI, which runs worldwide/);
    // The app's side: a 403 with the link, not the budget's 402
    const refusedBy = async (text: string) => {
      const budget = { hold: async () => text, settle: async () => {} };
      const e: any = await reserveAi({ db: DB, budget } as any, { companyId: "ceu", tier: "paid" }, 10).catch((x) => x);
      assert.ok(e instanceof AiError, String(e));
      return [e.status, e.code];
    };
    assert.deepEqual(await refusedBy(no!), [403, "outside_eu"]);
    assert.deepEqual(await refusedBy("The monthly budget is used up."), [402, "budget"]);
    // Another company: the hold as before (here: no such app)
    const other = await us.apps.aiHold("chat", "production", "h2", 10);
    assert.ok(other && !isOutsideEuRefusal(other) && /turned off or no longer here/.test(other), String(other));
    await allow(true);
    assert.equal(await eu.apps.aiHold("chat", "production", "h3", 10), other);
    await allow(false);
    // Unread: the hold throws (the app: "try again"), never a yes
    fresh();
    eu.workerEnv.DB = d1(main, { fail: /outside_eu_at/ });
    await assert.rejects(eu.apps.aiHold("chat", "production", "h4", 10), /couldn't be read/);
  } finally {
    eu.cleanup();
    us.cleanup();
    fresh();
  }
});

const twilioEnv: any = { DB, TWILIO_ACCOUNT_SID: "AC" + "0".repeat(32), TWILIO_API_KEY_SID: "SK" + "0".repeat(32), TWILIO_API_KEY_SECRET: "secret", TWILIO_AUTH_TOKEN: "token" };
const realFetch = globalThis.fetch;
let fetched = 0;
globalThis.fetch = (async () => (fetched++, new Response("{}", { status: 500 }))) as typeof fetch;

await test("phone: turning it on, buying a number and WhatsApp refused in an EU company without the yes, before Twilio is called; other companies as before", async () => {
  fresh();
  fetched = 0;
  const on = await enablePhone(twilioEnv, "ceu");
  assert.ok(!on.ok && isOutsideEuRefusal(on.error), JSON.stringify(on));
  assert.match((on as { error: string }).error, /Twilio, in the US/);
  const buy = await buyNumber(twilioEnv, "ceu", { number: "+14155550123" });
  assert.ok(!buy.ok && isOutsideEuRefusal(buy.error), JSON.stringify(buy));
  const wa = await startSignup(twilioEnv, "ceu", "u1", "+14155550123", "Acme");
  assert.ok("error" in wa && isOutsideEuRefusal(wa.error), JSON.stringify(wa));
  assert.equal(fetched, 0, "Twilio isn't called");
  // Another company: on as before (no phone account yet: Twilio's own steps)
  const other = await buyNumber(twilioEnv, "cus", { number: "+14155550123" });
  assert.ok(!other.ok && !isOutsideEuRefusal(other.error), JSON.stringify(other));
  // After the yes: past this check (the next one: phone isn't on yet)
  await allow(true);
  const after = await buyNumber(twilioEnv, "ceu", { number: "+14155550123" });
  assert.ok(!after.ok && !isOutsideEuRefusal(after.error), JSON.stringify(after));
  assert.equal(after.ok ? "" : after.error, (other as { error: string }).error);
  await allow(false);
});
globalThis.fetch = realFetch;

function doSql() {
  const raw = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...b: any[]) {
      const rows: any[] = b.length === 0 && query.trim().split(";").filter((s) => s.trim()).length > 1 ? (raw.exec(query), []) : (raw.prepare(query).all(...b.map(conv)) as any[]);
      return Object.assign(rows[Symbol.iterator](), { toArray: () => rows });
    }
  };
  for (const s of [TRASH_SQL, REPO_TABLE_SQL, REPO_PROXY_TOKEN_TABLE_SQL, MAIL_QUOTA_TABLE_SQL]) sql.exec(s);
  return sql;
}
function repoCtx(companyId: string): RepoCtx & { created: string[] } {
  const created: string[] = [];
  const artifacts = {
    create: async (name: string) => (created.push(name), { remote: `https://acct.artifacts.example/git/ns/${name}.git`, token: "art_v1_x" }),
    get: async (name: string) => ({ revokeToken: async () => true, info: async () => ({ remote: `https://acct.artifacts.example/git/ns/${name}.git` }), [Symbol.dispose]() {} })
  } as unknown as Artifacts;
  return { sql: doSql(), db: DB, artifacts, companyId, companySlug: companyId, created };
}

await test("Git repos: createRepo, importRepo, commitFolder and push links refused in an EU company without the yes, before Artifacts; allowed after; other companies as before", async () => {
  fresh();
  const eu = repoCtx("ceu");
  for (const out of [
    await createRepo(eu, { name: "site", folder: "apps/site" }),
    await importRepo(eu, { name: "shop", url: "https://github.com/example/shop" }),
    await commitFolder(eu, { repo: "site", message: "x" }),
    await pushLink(eu, { repo: "site" })
  ]) assert.ok("error" in out && isOutsideEuRefusal(String(out.error)) && /Cloudflare Artifacts/.test(String(out.error)), JSON.stringify(out));
  assert.deepEqual(eu.created, []);
  assert.equal([...eu.sql.exec("SELECT COUNT(*) AS n FROM repo")][0].n, 0, "no row taken");
  // Another company: made as before
  const us = repoCtx("cus");
  const made = await createRepo(us, { name: "site", folder: "apps/site" });
  assert.ok(!("error" in made), JSON.stringify(made));
  assert.deepEqual(us.created, ["cus--site"]);
  // After the yes
  await allow(true);
  const later = await createRepo(eu, { name: "site", folder: "apps/site" });
  assert.ok(!("error" in later), JSON.stringify(later));
  assert.deepEqual(eu.created, ["ceu--site"]);
  // Off again: no commit, push link or new repo; the repo stays
  await allow(false);
  for (const out of [await commitFolder(eu, { repo: "site", message: "x" }), await pushLink(eu, { repo: "site" })]) assert.ok("error" in out && isOutsideEuRefusal(String(out.error)), JSON.stringify(out));
  assert.equal([...eu.sql.exec("SELECT COUNT(*) AS n FROM repo")][0].n, 1);
  // Stored in the EU (repo-store.ts): nothing to ask. The one from before still asks
  const inEu = repoCtx("ceu");
  const both = { ...eu, artifacts: repoStore({ ARTIFACTS: eu.artifacts as Artifacts, ARTIFACTS_EU: inEu.artifacts as Artifacts }, "eu") };
  const own = await createRepo(both, { name: "docs", folder: "docs" });
  assert.ok(!("error" in own), JSON.stringify(own));
  assert.deepEqual([eu.created, inEu.created], [["ceu--site"], ["ceu--docs"]]);
  // (past the gate: this test has no documents)
  const inside = await commitFolder(both, { repo: "docs", message: "x" }).catch((e) => ({ error: String(e) }));
  assert.ok(!("error" in inside && isOutsideEuRefusal(String(inside.error))), JSON.stringify(inside));
  const before = await commitFolder(both, { repo: "site", message: "x" });
  assert.ok("error" in before && isOutsideEuRefusal(String(before.error)), JSON.stringify(before));
});

// ---------- The founder's page ----------

const sessions: Record<string, { id: string; email: string }> = {
  owner: { id: "u1", email: "owner@example.com" },
  admin: { id: "u2", email: "admin@example.com" },
  member: { id: "u3", email: "member@example.com" },
  other: { id: "u4", email: "other@example.com" }
};
const auth = { api: { getSession: async ({ headers }: { headers: Headers }) => (sessions[headers.get("x-who") || ""] ? { user: sessions[headers.get("x-who")!] } : null) } } as any;
const waits: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnCancel() {} } as unknown as ExecutionContext;
const env: any = { DB };
async function open(who: string | null, company = "ceu", on?: "1" | "0") {
  const url = new URL(`https://openpolsia.com/outside-eu/${company}`);
  const request = new Request(url, {
    method: on ? "POST" : "GET",
    headers: { ...(who ? { "x-who": who } : {}), ...(on ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
    ...(on ? { body: `on=${on}` } : {})
  });
  const res = (await handleOutsideEu(request, env, url, auth, ctx))!;
  return { status: res.status, location: res.headers.get("location"), text: await res.text() };
}

await test("the page: signed out to sign-in; not in the team, or not an EU company: nothing to do", async () => {
  fresh();
  const out = await open(null);
  assert.ok(out.status === 302 || out.status === 303, String(out.status));
  assert.match(String(out.location), /sign-in|login/);
  assert.equal((await open("other")).status, 404);
  const us = await open("owner", "cus");
  assert.equal(us.status, 200);
  assert.match(us.text, /Nothing to allow/);
  assert.doesNotMatch(us.text, /<form/);
});

await test("the page: the owner sees what leaves and to whom and allows it; an admin and a member can't; who and when shown after", async () => {
  fresh();
  const page = await open("owner");
  assert.equal(page.status, 200);
  assert.match(page.text, /Allow services outside the EU\?/);
  for (const w of ["AI models", "Workers AI", "Twilio, in the US", "Git repos", "Cloudflare Artifacts"]) assert.ok(page.text.includes(w), w);
  assert.match(page.text, /<form method="post" action="\/outside-eu\/ceu"><input type="hidden" name="on" value="1">/);
  const admin = await open("admin");
  assert.match(admin.text, /Only the company's owner allows this/);
  assert.doesNotMatch(admin.text, /<form/);
  assert.equal((await open("admin", "ceu", "1")).status, 403);
  assert.equal((await open("member", "ceu", "1")).status, 403);
  assert.equal((await outsideEuState(DB, "ceu")).on, false);
  const yes = await open("owner", "ceu", "1");
  assert.equal(yes.status, 200);
  assert.match(yes.text, /Allowed/);
  assert.equal((await outsideEuState(DB, "ceu")).on, true);
  assert.equal(await outsideEuRefusal(DB, "ceu", "phone"), null);
  assert.deepEqual(q(`SELECT via, actor_id AS a FROM company_audit WHERE company_id = 'ceu' AND action = 'company.outsideEu' ORDER BY rowid DESC LIMIT 1`)[0], { via: "page", a: "u1" });
  const now = await open("member");
  assert.match(now.text, /Services outside the EU are on/);
  assert.match(now.text, /Allowed by owner@example\.com on \d{4}-\d\d-\d\d/);
  assert.match(now.text, /Only the owner or an admin turns this off/);
  // The member can't turn it off; an admin can
  assert.equal((await open("member", "ceu", "0")).status, 403);
  const off = await open("admin", "ceu", "0");
  assert.equal(off.status, 200);
  assert.match(off.text, /Turned off/);
  assert.equal((await outsideEuState(DB, "ceu")).on, false);
  assert.deepEqual(q(`SELECT detail, actor_id AS a FROM company_audit WHERE company_id = 'ceu' AND action = 'company.outsideEu' ORDER BY rowid DESC LIMIT 1`)[0], { detail: "off", a: "u2" });
  // A bad body changes nothing
  const url = new URL("https://openpolsia.com/outside-eu/ceu");
  const res = (await handleOutsideEu(new Request(url, { method: "POST", headers: { "x-who": "owner", "content-type": "application/x-www-form-urlencoded" }, body: "on=yes" }), env, url, auth, ctx))!;
  assert.equal(res.status, 400);
  assert.equal((await outsideEuState(DB, "ceu")).on, false);
});

await test("the worker: the page is same-origin only for a POST, and routed", () => {
  const w = read("src/worker.ts");
  assert.match(w, /p\.startsWith\(OUTSIDE_EU_PATH \+ "\/"\)\)\) return false;/);
  assert.match(w, /await handleOutsideEu\(request, env, url, auth, ctx\)/);
});

// ---------- The yes in the chat ----------

const now = new Date().toISOString();
const grantOf = (id: string, userId: string) => {
  main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, NULL, 'full', 'cl', 'Claude', ?)`).run(id, userId, now);
  return q(`SELECT * FROM mcp_grant WHERE id = ?`, id)[0];
};
const refused = async (tool: string, args: Record<string, unknown>, grant: any, company = "ceu") =>
  offerConfirm(env, ctx, { grant, origin: "https://openpolsia.com", tool, args, company }, { content: [{ type: "text", text: JSON.stringify({ error: await outsideEuRefusal(DB, company, "phone") }) }], isError: true } as any);

await test("with Confirm in the chat on: the refused answer gets a code, the owner's yes there turns it on; off, or an admin: only the link", async () => {
  fresh();
  const g1 = grantOf("g1", "u1");
  // Off: as it came
  const plain = await refused("phoneNumber", { action: "buy", number: "+14155550123" }, g1);
  assert.equal((plain as any).content.length, 1);
  main.prepare(`INSERT INTO confirm_in_chat (user_id, agreed, on_at) VALUES ('u1', 'test', ?), ('u2', 'test', ?)`).run(now, now);
  const offered = (await refused("phoneNumber", { action: "buy", number: "+14155550123" }, g1)) as any;
  const extra = JSON.parse(offered.content[1].text).confirmInChat;
  assert.equal(extra.actions.length, 1);
  assert.match(extra.actions[0].what, /Allow services outside the EU for Acme EU/);
  assert.match(extra.actions[0].what, /Twilio, in the US/);
  // Another tool of ours that refuses: the same; a tool that isn't ours: none
  assert.equal((await refused("createRepo", { name: "x" }, g1) as any).content.length, 2);
  assert.equal((await refused("testApp", {}, g1) as any).content.length, 1);
  // An admin with it on: no code (only the owner says yes)
  const g2 = grantOf("g2", "u2");
  assert.equal((await refused("phone", { action: "on" }, g2) as any).content.length, 1);
  const done = (await runConfirmTool(env, ctx, { grant: g1, origin: "https://openpolsia.com" }, { code: extra.actions[0].code })) as any;
  assert.ok(!done.isError, done.content[0].text);
  assert.match(JSON.parse(done.content[0].text).result, /Services outside the EU are on for Acme EU/);
  assert.equal((await outsideEuState(DB, "ceu")).on, true);
  assert.deepEqual(q(`SELECT via, actor_id AS a, detail FROM company_audit WHERE company_id = 'ceu' AND action = 'company.outsideEu' ORDER BY rowid DESC LIMIT 1`)[0], { via: "chat", a: "u1", detail: "on" });
  // The code is used up
  const again = (await runConfirmTool(env, ctx, { grant: g1, origin: "https://openpolsia.com" }, { code: extra.actions[0].code })) as any;
  assert.ok(again.isError);
  await allow(false);
});

// ---------- The company page ----------

await test("the company page: one row for an EU company, Allow for the owner, Turn off for admins when on, nothing for other companies", () => {
  const company = (role: string) => ({ id: "ceu", name: "Acme EU", slug: "acme-eu", role, domains: [], parked: [], site: null, appsHost: "acme-eu.openpolsia.app", address: "acme-eu@openpolsia.app", apps: [], repos: [] }) as any;
  const pageOf = (role: string, outsideEu: { on: boolean; at: string | null } | null) => companyPageHTML({ email: "x@example.com", company: company(role), approvals: 0, outsideEu });
  const off = pageOf("owner", { on: false, at: null });
  assert.match(off, /<div class="card" id="outside-eu"><ul class="rows"><li><span class="name" title="AI models, phone and Git repos not yet stored in the EU">Services outside the EU<\/span><span class="end"><span class="pill off">Off<\/span><a href="\/outside-eu\/ceu">Allow<\/a><\/span><\/li><\/ul><\/div>/);
  assert.doesNotMatch(pageOf("admin", { on: false, at: null }), /Allow<\/a>/);
  assert.match(pageOf("admin", { on: true, at: now }), /<span class="pill">On<\/span><a href="\/outside-eu\/ceu">Turn off<\/a>/);
  assert.doesNotMatch(pageOf("member", { on: true, at: now }), /Turn off/);
  assert.doesNotMatch(pageOf("owner", null), /outside-eu/);
});

// ---------- After the yes: every copy forgets ----------

await test("the yes reaches the company's object at once: its copy of the switch (kept 30 s) is forgotten by /phone/changed, which the page and the chat wait for", async () => {
  fresh();
  // This isolate (the company's object) read it off and keeps that
  assert.equal((await outsideEuState(DB, "ceu")).on, false);
  // The yes, written by another isolate (the page's)
  main.prepare(`UPDATE "company" SET outside_eu_at = ?, outside_eu_by = 'u1' WHERE id = 'ceu'`).run(new Date().toISOString());
  assert.equal((await outsideEuState(DB, "ceu")).on, false, "still its own copy");
  // What /phone/changed does in the object: forgotten, read again
  const handler = read("src/platform/company-do.ts").match(/url\.pathname === "\/phone\/changed"[\s\S]{0,600}?return Response\.json\(\{ ok: true \}\);/)?.[0] ?? "";
  assert.match(handler, /forgetSwitch\(\);\s*forgetOutsideEu\(\);/);
  forgetOutsideEu();
  assert.equal((await outsideEuState(DB, "ceu")).on, true);
  // The page and the chat wait for it before they answer
  assert.match(read("src/platform/outside-eu-page.ts"), /if \(out\.changed\) await afterOutsideEuChange\(env, ctx, company\.id, out\.on\);/);
  assert.match(read("src/mcp/confirm-in-chat.ts"), /if \(out\.changed\) await afterOutsideEuChange\(env, x\.ctx, c\.id, out\.on\);/);
  assert.match(read("src/platform/outside-eu-page.ts"), /await Promise\.resolve\(\)\s*\.then\(\(\) => companyDo\(env, companyId\)\.fetch\(new Request\("https:\/\/do\/phone\/changed"/);
  await allow(false);
});

await test("no company id (an object that never stored its own: its 64-hex id, or \"unknown\"): never open", async () => {
  fresh();
  for (const id of ["", "unknown", "a".repeat(64)]) {
    const t = await outsideEuRefusal(DB, id, "repos");
    assert.ok(t && /couldn't be read/.test(t), `${id}: ${t}`);
  }
});

// ---------- Live captions in meetings ----------

await test("meetings: live captions (RealtimeKit's speech to text) refused in an EU company without the yes, in a new preset and a change; other presets and companies as before", async () => {
  fresh();
  const sent: string[] = [];
  let n = 0;
  const rtk = async (method: string, path: string) => (sent.push(`${method} ${path}`), { status: 200, json: { success: true, data: { id: `00000000-0000-4000-8000-00000000000${n++}` } } });
  const meet = (companyId: string) => new MeetProxy({ rtk, db: DB, files: {} as any, now: Date.now } as any, { companyId, app: "meet", env: "production", tier: "paid" } as any);
  const captions = { permissions: { transcription_enabled: true } };
  await assert.rejects(meet("ceu").createPreset("coach", captions), (e: any) => e.status === 403 && isOutsideEuRefusal(e.message) && /Live captions are speech to text, run by Cloudflare/.test(e.message));
  assert.equal(sent.length, 0, "RealtimeKit isn't asked");
  await meet("ceu").createPreset("plain", { permissions: { can_record: false } });
  await assert.rejects(meet("ceu").updatePreset("plain", captions), (e: any) => e.status === 403 && isOutsideEuRefusal(e.message));
  assert.ok(!sent.some((c) => c.startsWith("PATCH")), "not changed at RealtimeKit");
  await meet("ceu").updatePreset("plain", { permissions: { transcription_enabled: false } });
  await meet("cus").createPreset("coach", captions);
  await allow(true);
  await meet("ceu").createPreset("coach", captions);
  await allow(false);
});

// ---------- The other gates, in the source ----------

await test("the gates: readFile's images, meetings, the apps' phone key, an app's live source; a move's copy isn't refused", () => {
  assert.match(read("src/mcp/file-read.ts"), /kind === "image" \? await outsideEuRefusal\(ctx\.db, ctx\.companyId, "ai"\)/);
  const meet = read("src/capabilities/meet/meet-events.ts");
  assert.equal(meet.match(/outsideEuRefusalStrict\(db, meeting\.company_id, "ai"\)/g)?.length, 2, "transcript and summary");
  assert.match(read("src/capabilities/hosting/apps.ts"), /async phoneKey\(\)[\s\S]{0,900}!\(await outsideEuState\(this\.o\.env\.DB, companyId\)\)\.on/);
  const repos = read("src/capabilities/git/repos.ts");
  assert.match(repos, /export function commitSourceFiles\([\s\S]{0,800}const outside = await outsideEu\(ctx, found\.artifact_name\);/);
  assert.match(repos, /if \(input\.empty\) \{\s*const made = await makeRepo\(/);
  assert.match(read("src/capabilities/hosting/app-ai.ts"), /const eu = no\.includes\("\/outside-eu\/"\);\s*throw new AiError\(no, eu \? 403 : 402, eu \? "outside_eu" : "budget"\);/);
  // A phone app's env: an unread switch leaves the key out, never stops the build
  assert.match(read("src/capabilities/hosting/apps.ts"), /trusted \? await this\.phoneKey\(\)\.catch\(\(\) => null\) : null/);
  // An app's live source refused for it: not a try (published the moment they allow it)
  assert.match(read("src/capabilities/hosting/app-provenance.ts"), /if \(error && isOutsideEuRefusal\(error\)\) p\.sql\.exec\("UPDATE app_source SET tries = MAX\(tries - 1, 0\)/);
  // whoami: what is off is inside apps and our services, not the founder's own AI
  assert.match(read("src/mcp/tools/company.ts"), /const names = `AI models inside apps and our services, \$\{OUTSIDE_EU_LEAVES\.phone\.name\.toLowerCase\(\)\}, \$\{OUTSIDE_EU_LEAVES\.repos\.name\}`;/);
  // Incoming calls, texts and WhatsApp: refused at the hook, unread: Twilio tries again
  assert.match(read("src/capabilities/phone/phone-hook.ts"), /noDpa = \(await requireDpaStrict\(env\.DB, companyId, "twilio"\)\) \|\| \(await outsideEuRefusalStrict\(env\.DB, companyId, "phone"\)\);/);
});

await test("/security and research/eu-region.md say it", () => {
  assert.ok(read("public/security.html").includes(OUTSIDE_EU_RULE));
  assert.ok(read("research/eu-region.md").includes(OUTSIDE_EU_RULE));
});

await Promise.allSettled(waits);
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
