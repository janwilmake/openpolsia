// Checks for an EU company's block of AI and phone outside the EU (src/platform/
// outside-eu.ts, outside-eu-switch.ts, migration 0218; research/eu-region.md):
// node scripts/check.mjs outside-eu.
// Covered: they work by default, also for a company from before, whatever it
// had stored (yes, no, nothing); blocked, each path refuses before anyone
// outside is called: apps' AI (a Workers AI model too), readFile's images,
// meetings (captions that were on too), phone, WhatsApp, texting, paperwork
// (the hook, the check and calls: phone-test, phone-browser-test); other
// companies unchanged, their switch never read; before the migration; a read
// that fails (try again, never a guess); the switch (signed out, another
// site, the owner, an admin, a member, the passkey for off, used once, for
// this company alone; the activity); the card and what stops; the old
// address; no yes in the chat; the count query; no copy of the old rule left.
// D1 on Node's SQLite with every migration; RealtimeKit and Twilio faked.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resetCompanyRegions } from "../src/platform/company-region";
import { forgetOutsideEu, isOutsideEuRefusal, outsideEuRefusal, outsideEuState } from "../src/platform/outside-eu";
import { OUTSIDE_EU_HINT, OUTSIDE_EU_RULE, OUTSIDE_EU_SWITCH } from "../src/platform/dpa-waits-yes";
import { aiKeyName, handleOutsideEuSwitch, outsideEuOldAddress, outsideEuStops, phoneStillOff, setOutsideEuBlock } from "../src/platform/outside-eu-switch";
import { saveSecret } from "../src/platform/secrets";
import { forOutsideEu, passkeyFirst, stepupNext, verifyHref } from "../src/platform/stepup";
import { AiError, reserveAi } from "../src/capabilities/hosting/app-ai";
import { fakeCompany } from "./app-fakes";
import { stepupFor } from "./stepup-fake";
import { buyNumber, enablePhone } from "../src/capabilities/phone/phone";
import { phoneCompliance } from "../src/capabilities/phone/phone-compliance";
import { startTexting } from "../src/capabilities/phone/texting";
import { startSignup } from "../src/capabilities/phone/whatsapp";
import { offerConfirm } from "../src/mcp/confirm-in-chat";
import { companyPageHTML, type OutsideEuShown } from "../src/platform/pages/account-pages";
import { MeetProxy } from "../src/capabilities/meet/meet";
import { switchOffCaptions } from "../src/capabilities/meet/meet-events";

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
const by = { kind: "user", userId: "u1", label: "owner@example.com", via: "page", signedIn: "website" } as const;
/** The owner's block, as the card stores it, or off again */
const block = async (on: boolean) => {
  const out = await setOutsideEuBlock(DB, "ceu", on, by);
  assert.ok(!("error" in out), JSON.stringify(out));
};
const activity = () => q(`SELECT action, detail, actor_id AS actor, via FROM company_audit WHERE company_id = 'ceu' AND action = 'company.blockOutsideEu' ORDER BY rowid`);
fresh();

// ---------- The rule ----------

await test("an EU company: AI and phone work by default, also one from before that said yes, said no, or never answered", async () => {
  const before = q(`SELECT outside_eu_at AS at FROM "company" WHERE id = 'ceu'`)[0].at;
  for (const at of [null, "2026-12-25T00:00:00.000Z"]) {
    main.prepare(`UPDATE "company" SET outside_eu_at = ?, outside_eu_by = ? WHERE id = 'ceu'`).run(at, at && "u1");
    fresh();
    for (const s of ["ai", "phone"] as const) assert.equal(await outsideEuRefusal(DB, "ceu", s), null);
    const st = await outsideEuState(DB, "ceu");
    assert.deepEqual([st.eu, st.blocked, st.at], [true, false, null]);
  }
  main.prepare(`UPDATE "company" SET outside_eu_at = ?, outside_eu_by = NULL WHERE id = 'ceu'`).run(before);
  fresh();
});

await test("blocked by its owner: both refused, the answer naming who blocks and the card on the company page; off again: they work", async () => {
  fresh();
  await block(true);
  const row = q(`SELECT outside_eu_blocked_at AS at, outside_eu_blocked_by AS by FROM "company" WHERE id = 'ceu'`)[0];
  assert.equal(row.by, "u1");
  assert.ok(Date.now() - Date.parse(row.at) < 60_000);
  for (const [s, name] of [["ai", "AI models that don't run in the EU"], ["phone", "phone: calls, texts and WhatsApp"]] as const) {
    const t = (await outsideEuRefusal(DB, "ceu", s))!;
    assert.ok(isOutsideEuRefusal(t), t);
    assert.ok(t.startsWith(`Not done: the owner of Acme EU blocks AI and phone services outside the EU (${name}).`), t);
    assert.ok(t.endsWith("with their passkey: https://openpolsia.com/dashboard/ceu#outside-eu"), t);
    assert.ok(!t.includes("\n"));
  }
  // Again: nothing written
  await block(true);
  assert.deepEqual(activity().map((a) => [a.detail, a.actor, a.via]), [["on", "u1", "page"]]);
  await block(false);
  assert.deepEqual(q(`SELECT outside_eu_blocked_at AS at, outside_eu_blocked_by AS by FROM "company" WHERE id = 'ceu'`)[0], { at: null, by: null });
  assert.equal(await outsideEuRefusal(DB, "ceu", "phone"), null);
  assert.deepEqual(activity().map((a) => a.detail), ["on", "off"]);
});

/** The setting as the version before this one reads it (origin/main outside-eu.ts): allowed only with outside_eu_at */
const oldAllows = (id = "ceu") => !!q(`SELECT outside_eu_at AS at FROM "company" WHERE id = ?`, id)[0].at;
await test("a rollback of the worker lifts no block: turning it on clears the old setting's yes, which is all the version before reads", async () => {
  main.prepare(`UPDATE "company" SET outside_eu_at = '2026-12-25T00:00:00.000Z', outside_eu_by = 'u1' WHERE id = 'ceu'`).run();
  fresh();
  assert.equal(oldAllows(), true);
  await block(true);
  assert.equal(oldAllows(), false, "the version before keeps it blocked");
  assert.equal(q(`SELECT outside_eu_by AS by FROM "company" WHERE id = 'ceu'`)[0].by, null);
  await block(false);
  assert.equal(oldAllows(), false, "lifted here isn't a yes there");
});

await test("the company's brand: the link is on its own site", async () => {
  main.prepare(`UPDATE "company" SET brand = 'firmkit' WHERE id = 'ceu'`).run();
  await block(true);
  assert.ok((await outsideEuRefusal(DB, "ceu", "phone"))!.includes("https://firmkit.ai/dashboard/ceu#outside-eu"));
  await block(false);
  main.prepare(`UPDATE "company" SET brand = NULL WHERE id = 'ceu'`).run();
  fresh();
});

await test("other companies: no change, their switch is never read, and they can't be blocked", async () => {
  fresh();
  asked.length = 0;
  for (const s of ["ai", "phone"] as const) assert.equal(await outsideEuRefusal(DB, "cus", s), null);
  // A company with no row (a test's, a deleted one's call): as before
  assert.equal(await outsideEuRefusal(DB, "nope", "ai"), null);
  assert.equal(await outsideEuRefusal(undefined, "ceu", "ai"), null, "no database: as before");
  assert.ok(!asked.some((s) => /outside_eu/.test(s)), asked.join("\n"));
  const out = await setOutsideEuBlock(DB, "cus", true, by);
  assert.ok("error" in out && /isn't in the EU/.test(out.error));
  assert.equal(q(`SELECT outside_eu_blocked_at AS at FROM "company" WHERE id = 'cus'`)[0].at, null);
});

await test("before migration 0218: as it was, off without the owner's yes, and the block can't be stored (said, not swallowed)", async () => {
  const OLD = d1(database("0218"));
  fresh();
  assert.match((await outsideEuRefusal(OLD, "ceu", "ai"))!, /waits for its owner's yes/);
  const out = await setOutsideEuBlock(OLD, "ceu", true, by);
  assert.ok("error" in out && /isn't available yet/.test(out.error));
  fresh();
});

await test("the switch can't be read, or no company id: 'try again', neither a refusal nor a yes", async () => {
  fresh();
  const BAD = d1(main, { fail: /outside_eu_blocked_at/ });
  const t = await outsideEuRefusal(BAD, "ceu", "phone");
  assert.ok(t && !isOutsideEuRefusal(t) && /couldn't be read just now/.test(t), String(t));
  fresh();
  assert.equal(await outsideEuRefusal(BAD, "cus", "phone"), null, "other companies don't read it");
  // An object that never stored its own id: its 64-hex id, or "unknown"
  for (const id of ["", "unknown", "a".repeat(64)]) assert.match(String(await outsideEuRefusal(DB, id, "ai")), /couldn't be read/);
  fresh();
});

// ---------- Each path ----------

await test("apps' AI: works by default; blocked, the company's hold refuses every model (Workers AI's too: no model is named), a 403 for the app; other companies as before", async () => {
  fresh();
  const eu = fakeCompany({ companyId: "ceu" });
  const us = fakeCompany({ companyId: "cus" });
  try {
    eu.workerEnv.DB = DB;
    us.workerEnv.DB = DB;
    // (past the switch: here there is no such app)
    const other = await us.apps.aiHold("chat", "production", "h1", 10);
    assert.ok(other && /turned off or no longer here/.test(other), String(other));
    assert.equal(await eu.apps.aiHold("chat", "production", "h2", 10), other);
    await block(true);
    const no = await eu.apps.aiHold("chat", "production", "h3", 10);
    assert.ok(no && isOutsideEuRefusal(no), String(no));
    assert.equal(await us.apps.aiHold("chat", "production", "h4", 10), other);
    // The app's side: a 403 with the link, not the budget's 402
    const refusedBy = async (text: string) => {
      const budget = { hold: async () => text, settle: async () => {} };
      const e: any = await reserveAi({ db: DB, budget } as any, { companyId: "ceu", tier: "paid" }, 10).catch((x) => x);
      assert.ok(e instanceof AiError, String(e));
      return [e.status, e.code];
    };
    assert.deepEqual(await refusedBy(no!), [403, "outside_eu"]);
    assert.deepEqual(await refusedBy("The monthly budget is used up."), [402, "budget"]);
    await block(false);
    assert.equal(await eu.apps.aiHold("chat", "production", "h5", 10), other);
    // Unread: the hold throws (the app: "try again"), never a yes
    fresh();
    eu.workerEnv.DB = d1(main, { fail: /outside_eu_blocked_at/ });
    await assert.rejects(eu.apps.aiHold("chat", "production", "h6", 10), /couldn't be read/);
  } finally {
    eu.cleanup();
    us.cleanup();
    fresh();
  }
});

await test("phone: blocked, turning it on, buying a number, WhatsApp, texting and new paperwork are refused before Twilio is called; off, and other companies: as ever", async () => {
  const twilioEnv: any = { DB, TWILIO_ACCOUNT_SID: "AC" + "0".repeat(32), TWILIO_API_KEY_SID: "SK" + "0".repeat(32), TWILIO_API_KEY_SECRET: "secret", TWILIO_AUTH_TOKEN: "token" };
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = (async () => (fetched++, new Response("{}", { status: 500 }))) as typeof fetch;
  try {
    const buy = async (id: string) => ((await buyNumber(twilioEnv, id, { number: "+14155550123" })) as { error: string }).error;
    const us = await buy("cus");
    assert.ok(us && !isOutsideEuRefusal(us), us);
    assert.equal(await buy("ceu"), us, "by default: the same next check as any company");
    await block(true);
    fetched = 0;
    main.prepare(`INSERT INTO phone_account (company_id, user_id, status, account_sid, created_at, updated_at) VALUES ('ceu', 'u1', 'active', ?, ?, ?)`).run("AC" + "1".repeat(32), new Date().toISOString(), new Date().toISOString());
    const wa = await startSignup(twilioEnv, "ceu", "u1", "+14155550123", "Acme");
    const texting = await startTexting(twilioEnv, "ceu", "u1", {} as any, {} as any, 0);
    const paper = await phoneCompliance(twilioEnv, "ceu", "address", { fields: { customerName: "Acme" } });
    const on = await enablePhone(twilioEnv, "ceu");
    for (const t of [await buy("ceu"), (wa as any).error, (texting as any).error, (paper as any).error, (on as any).error]) assert.ok(isOutsideEuRefusal(String(t)), String(t));
    assert.equal(fetched, 0, "Twilio isn't called");
    // Looking, and taking something away there, still work
    for (const action of ["requirements", "remove"] as const) assert.ok(!isOutsideEuRefusal(String(((await phoneCompliance(twilioEnv, "ceu", action, { country: "NL", type: "local", sid: "x" })) as any).error)));
    assert.equal(await buy("cus"), us);
  } finally {
    main.exec(`DELETE FROM phone_account WHERE company_id = 'ceu'`);
    globalThis.fetch = realFetch;
    await block(false);
  }
});

await test("meetings: live captions work by default; blocked: refused in a new preset, a change and for a new person, and presets that had them go off at RealtimeKit (tried again by the cron); other companies keep theirs", async () => {
  fresh();
  const sent: { call: string; body: any }[] = [];
  let n = 0;
  let status = 200;
  const rtk = async (method: string, path: string, body?: unknown) => (sent.push({ call: `${method} ${path}`, body }), { status, json: { success: true, data: { id: `00000000-0000-4000-8000-00000000000${n++}` } } }) as any;
  const meet = (companyId: string) => new MeetProxy({ rtk, db: DB, files: {} as any, now: Date.now } as any, { companyId, app: "meet", env: "production", tier: "paid" } as any);
  const captions = { permissions: { transcription_enabled: true } };
  await meet("ceu").createPreset("coach", captions);
  await meet("cus").createPreset("coach", captions);
  const on = () => q(`SELECT company_id AS c FROM meet_preset WHERE captions = 1 ORDER BY 1`).map((r) => r.c);
  await switchOffCaptions(DB, rtk);
  assert.deepEqual(on(), ["ceu", "cus"], "nobody blocks: nothing changed");
  await block(true);
  sent.length = 0;
  await assert.rejects(meet("ceu").createPreset("two", captions), (e: any) => e.status === 403 && isOutsideEuRefusal(e.message.replace(/ Live captions are.*/, "")));
  await assert.rejects((meet("ceu") as any).presetName("coach"), (e: any) => e.status === 403);
  assert.equal(sent.length, 0, "RealtimeKit isn't asked");
  // It fails there: tried again by the cron
  status = 500;
  await switchOffCaptions(DB, rtk, "ceu");
  assert.deepEqual(on(), ["ceu", "cus"]);
  status = 200;
  sent.length = 0;
  await switchOffCaptions(DB, rtk);
  assert.deepEqual(on(), ["cus"]);
  assert.deepEqual(sent.map((s) => s.call), ["PATCH /presets/00000000-0000-4000-8000-000000000000"]);
  assert.deepEqual(sent[0].body, { permissions: { transcription_enabled: false } });
  assert.equal((await (meet("ceu") as any).presetName("coach")).captions, false, "people join, without captions");
  await assert.rejects(meet("ceu").updatePreset("coach", captions), (e: any) => e.status === 403);
  await block(false);
  await meet("ceu").updatePreset("coach", captions);
  assert.deepEqual(on(), ["ceu", "cus"]);
  assert.match(read("src/capabilities/meet/meet-events.ts"), /export async function meetCron[\s\S]{0,1400}await switchOffCaptions\(db, d\.rtk\)/);
});

await test("the other gates, in the source: readFile's images, transcripts and summaries, an AI on the phone, the apps' phone key, calls from the browser, incoming calls and texts, a phone that moves in", () => {
  assert.match(read("src/mcp/file-read.ts"), /kind === "image" \? await outsideEuRefusal\(ctx\.db, ctx\.companyId, "ai"\)/);
  assert.equal(read("src/capabilities/meet/meet-events.ts").match(/outsideEuRefusalStrict\(db, meeting\.company_id, "ai"\)/g)?.length, 2, "transcript and summary");
  assert.match(read("src/capabilities/phone/phone-ai.ts"), /outsideEuRefusalStrict\(env\.DB, companyId, "ai"\)[\s\S]{0,700}if \(eu\) return \{ why:/);
  const apps = read("src/capabilities/hosting/apps.ts");
  assert.match(apps, /async phoneKey\(\)[\s\S]{0,900}\(await outsideEuState\(this\.o\.env\.DB, companyId\)\)\.blocked\)/);
  // A phone app's env: an unread switch leaves the key out, never stops the build
  assert.match(apps, /trusted \? await this\.phoneKey\(\)\.catch\(\(\) => null\) : null/);
  // Incoming: refused at the hook, unread: Twilio tries again
  for (const f of ["phone-hook", "phone-browser"]) assert.match(read(`src/capabilities/phone/${f}.ts`), /\(await requireDpaStrict\(env\.DB, companyId, "twilio"\)\) \|\| \(await outsideEuRefusalStrict\(env\.DB, companyId, "phone"\)\);/, f);
  assert.match(read("src/capabilities/phone/phone-move.ts"), /await outsideEuRefusal\(env\.DB, to\.id, "phone"\)/);
});

// ---------- The switch ----------

const AUTH = "test-secret";
const sessions: Record<string, { id: string; email: string }> = {
  owner: { id: "u1", email: "owner@example.com" },
  admin: { id: "u2", email: "admin@example.com" },
  member: { id: "u3", email: "member@example.com" },
  other: { id: "u4", email: "other@example.com" }
};
const auth = { api: { getSession: async ({ headers }: { headers: Headers }) => (sessions[headers.get("x-who") || ""] ? { user: sessions[headers.get("x-who")!] } : null) } } as any;
const waits: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnCancel() {} } as unknown as ExecutionContext;
/** What the company's object is asked, and its apps */
const objectAsked: string[] = [];
let uses: any = async () => ({ ai: ["helper"], meet: [], secrets: [] });
const stub = { fetch: async (r: Request) => (objectAsked.push(new URL(r.url).pathname), Response.json({ ok: true })), appsWithModels: () => uses() };
const COMPANY_DO: any = { idFromName: (x: string) => x, get: () => stub, jurisdiction: () => COMPANY_DO };
const env: any = { DB, BETTER_AUTH_SECRET: AUTH, COMPANY_DO };
async function press(who: string | null, body: unknown, o: { company?: string; origin?: string | null; cookie?: string; method?: string } = {}) {
  const url = new URL(`https://openpolsia.com/api/company/${o.company ?? "ceu"}/outside-eu`);
  const origin = o.origin === undefined ? url.origin : o.origin;
  const request = new Request(url, {
    method: o.method ?? "POST",
    headers: { "content-type": "application/json", ...(who ? { "x-who": who } : {}), ...(origin ? { origin } : {}), ...(o.cookie ? { cookie: o.cookie } : {}) },
    ...(o.method === "GET" ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) })
  });
  const res = (await handleOutsideEuSwitch(request, env, url, auth, ctx))!;
  return { status: res.status, cookie: res.headers.get("set-cookie"), ...((await res.json()) as any) };
}
const blocked = async () => (fresh(), (await outsideEuState(DB, "ceu")).blocked);

await test("the switch, on: the owner alone, from our own page; the company's object hears it before the answer", async () => {
  assert.equal((await press(null, { block: true })).status, 401);
  assert.equal((await press("owner", { block: true }, { origin: null })).status, 403, "no origin");
  assert.equal((await press("owner", { block: true }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await press("owner", "", { method: "GET" })).status, 405);
  assert.equal((await press("other", { block: true })).status, 404);
  for (const who of ["admin", "member"]) {
    const r = await press(who, { block: true });
    assert.deepEqual([r.status, r.error], [403, "Only the company's owner changes this."]);
  }
  for (const bad of ["block=1", { block: "yes" }, {}]) assert.equal((await press("owner", bad)).status, 400);
  assert.equal((await press("owner", { block: true }, { company: "cus" })).status, 400, "not an EU company");
  assert.equal(await blocked(), false);
  const seen = activity().length;
  objectAsked.length = 0;
  const yes = await press("owner", { block: true });
  assert.deepEqual([yes.status, yes.blocked], [200, true]);
  assert.deepEqual(objectAsked, ["/phone/changed"]);
  assert.equal(await blocked(), true);
  assert.deepEqual(activity().slice(seen).map((a) => [a.detail, a.actor, a.via]), [["on", "u1", "page"]]);
});

await test("the switch, off: the owner with a passkey check for this company alone, used once", async () => {
  for (const who of ["admin", "member"]) assert.equal((await press(who, { block: false }, { cookie: await stepupFor(main, AUTH, sessions[who].id, { purpose: forOutsideEu("ceu") }) })).status, 403, who);
  const without = await press("owner", { block: false });
  assert.deepEqual([without.status, without.purpose, without.verify], [403, "outside-eu-ceu", verifyHref("/outside-eu/ceu", "outside-eu-ceu")]);
  // A check for something else, for another company, or a general one: not this
  for (const purpose of ["chat", forOutsideEu("cus"), undefined]) assert.equal((await press("owner", { block: false }, { cookie: await stepupFor(main, AUTH, "u1", { purpose }) })).status, 403, String(purpose));
  assert.equal(await blocked(), true);
  const cookie = await stepupFor(main, AUTH, "u1", { purpose: forOutsideEu("ceu") });
  const off = await press("owner", { block: false }, { cookie });
  assert.deepEqual([off.status, off.blocked], [200, false]);
  assert.match(String(off.cookie), /Max-Age=0/);
  assert.equal(await blocked(), false);
  assert.equal(activity().at(-1)!.detail, "off");
  await press("owner", { block: true });
  assert.equal((await press("owner", { block: false }, { cookie })).status, 403, "the same check again");
  assert.equal(await blocked(), true);
  await block(false);
  // The passkey's page comes back to the card, by the old address
  assert.equal(stepupNext("/outside-eu/ceu"), "/outside-eu/ceu");
  assert.equal(stepupNext("/outside-eu/ceu?x=//evil"), "/approvals");
});

await test("the old address leads to the card and changes nothing, whatever is sent; the worker asks for the session as the company page does", () => {
  const at = (p: string) => outsideEuOldAddress(new URL("https://openpolsia.com" + p));
  assert.equal(at("/outside-eu/ceu"), "/dashboard/ceu#outside-eu");
  assert.equal(at("/outside-eu/ceu?on=1"), "/dashboard/ceu#outside-eu");
  for (const p of ["/outside-eu", "/outside-eu/", "/outside-eu/a/b", "/outside-eu/%2F%2Fevil.example", "/dashboard/ceu"]) assert.equal(at(p), null, p);
  const w = read("src/worker.ts");
  assert.match(w, /if \(oldOutsideEu\) \{[\s\S]{0,400}return firstVisit\(request, env, ctx, url, signInRedirect\(request, url\.pathname\)\);\s*return new Response\(null, \{ status: 303, headers: \{ Location: oldOutsideEu/);
  assert.match(w, /await handleOutsideEuSwitch\(request, env, url, auth, ctx\)/);
});

await test("no yes in the chat: a refusal gives the AI no code, also with Confirm in the chat on", async () => {
  const now = new Date().toISOString();
  main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES ('g1', 'u1', NULL, 'full', 'cl', 'Claude', ?)`).run(now);
  main.prepare(`INSERT INTO confirm_in_chat (user_id, agreed, on_at) VALUES ('u1', 'test', ?)`).run(now);
  await block(true);
  const grant = q(`SELECT * FROM mcp_grant WHERE id = 'g1'`)[0] as any;
  for (const [tool, args] of [["phone", { action: "on" }], ["phoneNumber", { action: "buy", number: "+14155550123" }], ["readFile", { path: "a.png" }]] as const) {
    const out = (await offerConfirm(env, ctx, { grant, origin: "https://openpolsia.com", tool, args, company: "ceu" }, { content: [{ type: "text", text: JSON.stringify({ error: await outsideEuRefusal(DB, "ceu", "phone") }) }], isError: true } as any)) as any;
    assert.equal(out.content.length, 1, tool);
  }
  await block(false);
});

// ---------- The card ----------

const cardOf = (role: string, outsideEu: OutsideEuShown | null) => {
  const company = { id: "ceu", name: "Acme EU", slug: "acme-eu", role, domains: [], parked: [], site: null, appsHost: "acme-eu.openpolsia.app", address: "acme-eu@openpolsia.app", apps: [], repos: [] } as any;
  const page = companyPageHTML({ email: "x@example.com", company, approvals: 0, outsideEu });
  return { page, card: page.match(/<section id="outside-eu"[\s\S]*?<span class="hint" id="outside-eu-say" role="status"><\/span><\/div><\/section>/)?.[0] ?? "" };
};
const none = { numbers: [], ai: [], meet: [], own: [] };

await test("the card: the switch and what it does, in full, for everyone in an EU company; only the owner's works; nothing for other companies", () => {
  const { card, page } = cardOf("owner", { blocked: false, stops: none });
  const plain = card.replace(/&#39;/g, "'");
  assert.ok(plain.includes(OUTSIDE_EU_SWITCH) && plain.includes(OUTSIDE_EU_HINT), card);
  assert.match(card, /onchange="outsideEuAsk\(this\.checked\)"/);
  assert.ok(!/class="[^"]*\bname\b/.test(card), "not in a row that cuts its text");
  // (its script parses)
  for (const m of page.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) if (m[1].includes("outsideEuSet")) new Function(m[1]);
  assert.match(page, /function outsideEuSet/);
  assert.match(cardOf("owner", { blocked: true }).card, / checked onchange="outsideEuSet\(false\)"/);
  for (const role of ["admin", "member"]) {
    for (const on of [true, false]) {
      const x = cardOf(role, { blocked: on });
      assert.match(x.card, on ? / checked disabled/ : /line" disabled/);
      assert.match(x.card, /Only the owner changes this\./);
      assert.doesNotMatch(x.page, /outsideEuSet|outside-eu-ask/);
    }
  }
  assert.doesNotMatch(cardOf("owner", null).page, /id="(outside-eu|stricter-privacy)|outsideEuSet/);
  // One card for both switches, each with its own anchor; a member sees this one alone
  const both = (role: string) => companyPageHTML({ email: "x@example.com", company: { id: "ceu", name: "Acme EU", slug: "acme-eu", role, domains: [], parked: [], site: null, appsHost: "a.openpolsia.app", address: "a@openpolsia.app", apps: [], repos: [] } as any, approvals: 0, outsideEu: { blocked: false }, customerData: { on: true, since: "x", off: ["WhatsApp"], attested: [] } });
  assert.match(both("admin"), /<div class="card" id="stricter-privacy"><h2>Stricter privacy<\/h2><section id="customer-data"[\s\S]*?<\/section><section id="outside-eu"[\s\S]*?<\/section><\/div>/);
  assert.match(both("member"), /<div class="card" id="stricter-privacy"><h2>Stricter privacy<\/h2><section id="outside-eu"/);
});

await test("before it is turned on, the owner reads what stops in this company, only what there is; not known: said", async () => {
  const some = cardOf("owner", { blocked: false, stops: { numbers: ["+14155550100"], ai: ["helper", "<b>x"], meet: ["meet"], own: [] } }).card;
  assert.match(some, /id="outside-eu-ask" class="ask" hidden>/);
  assert.match(some, /\+14155550100<\/b>: calls, texts and WhatsApp stop, also planned ones/);
  assert.match(some, /monthly fee goes on/);
  assert.match(some, /helper, &lt;b&gt;x<\/b>: the AI in these apps stops answering/);
  assert.match(some, /meet<\/b>: video calls go on, without live captions/);
  const bare = cardOf("owner", { blocked: false, stops: none }).card;
  assert.doesNotMatch(bare, /This stops|<li>/);
  assert.match(bare, /takes your passkey/);
  assert.match(cardOf("owner", { blocked: false, stops: null }).card, /couldn(&#39;|')t read just now which apps and numbers this stops/);
  // From the data: a live phone's numbers, the object's apps; a paused phone stops nothing more
  const at = new Date().toISOString();
  main.prepare(`INSERT INTO phone_account (company_id, user_id, status, account_sid, created_at, updated_at) VALUES ('ceu', 'u1', 'active', ?, ?, ?)`).run("AC" + "1".repeat(32), at, at);
  main.prepare(`INSERT INTO phone_number (sid, company_id, number, country, type, monthly_micros, created_at, paid_until, updated_at) VALUES ('PN1', 'ceu', '+14155550100', 'US', 'local', 1, ?, ?, ?)`).run(at, "2099-01-01", at);
  assert.deepEqual(await outsideEuStops(env, "ceu"), { numbers: ["+14155550100"], ai: ["helper"], meet: [], own: [] });
  main.exec(`UPDATE phone_account SET status = 'suspended', suspend_reason = 'wallet' WHERE company_id = 'ceu'`);
  assert.deepEqual((await outsideEuStops(env, "ceu"))!.numbers, []);
  uses = async () => {
    throw new Error("away");
  };
  assert.equal(await outsideEuStops(env, "ceu"), null);
  main.exec(`DELETE FROM phone_number WHERE sid = 'PN1'; DELETE FROM phone_account WHERE company_id = 'ceu'`);
});

await test("own keys: the card and /security say they aren't blocked; an app that lists an AI maker's key is never said to stop", () => {
  assert.match(OUTSIDE_EU_HINT, /Services your apps use through your own keys aren't blocked\.$/);
  assert.match(read("public/security.html"), /Services its apps use through the company's own keys aren't blocked\./);
  const { card } = cardOf("owner", { blocked: false, stops: { numbers: [], ai: ["chat", "helper"], meet: [], own: ["chat"] } });
  assert.match(card, /<b>helper<\/b>: the AI in this app stops answering\./);
  assert.match(card, /<b>chat<\/b>: our AI models stop\. What this app does with your own key goes on\./);
  assert.doesNotMatch(card, /chat[^<]*<\/b>: the AI in/);
  for (const n of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "MY_OPENAI_KEY", "GEMINI_API_KEY", "HF_TOKEN", "OPENROUTER_API_KEY"]) assert.ok(aiKeyName(n), n);
  for (const n of ["STRIPE_KEY", "MAIL_TOKEN", "API_KEY", "TWILIO_AUTH_TOKEN", "FAIR_KEY", "GOOGLE_CLIENT_SECRET"]) assert.ok(!aiKeyName(n), n);
});

await test("what stops comes from the live apps: those with \"ai\": true, and of them the ones with an AI maker's key that is set", async () => {
  const c = fakeCompany({ companyId: "ceu", tier: "paid" });
  try {
    await saveSecret(c.sql, "test-auth-secret", "ceu", { name: "OPENAI_API_KEY", value: "sk-test-value-1234567890" });
    await saveSecret(c.sql, "test-auth-secret", "ceu", { name: "ANTHROPIC_API_KEY", value: "sk-test-value-1234567890" });
    for (const [name, settings] of [["chat", '{"ai": true, "secrets": ["OPENAI_API_KEY"]}'], ["helper", '{"ai": true}'], ["plain", '{"secrets": ["OPENAI_API_KEY"]}'], ["unset", '{"ai": true, "secrets": ["ANTHROPIC_API_KEY"]}']]) {
      c.write(`apps/${name}/index.js`, "export default { fetch: () => new Response('x') }");
      c.write(`apps/${name}/openpolsia.json`, settings);
      const r = (await c.apps.deploy({ name, goLive: true }, "acme")) as any;
      assert.ok(!r.error, r.error);
    }
    // Listed, and deleted since: its own key does nothing
    c.sql.exec("DELETE FROM company_secret WHERE name = 'ANTHROPIC_API_KEY'");
    const was = uses;
    uses = async () => c.apps.appsWithModels();
    const stops = await outsideEuStops(env, "ceu");
    uses = was;
    assert.deepEqual(stops, { numbers: [], ai: ["chat", "helper", "unset"], meet: [], own: ["chat"] });
  } finally {
    c.cleanup();
  }
});

await test("before it is turned on: an owner without a passkey, or with one that waits, reads what turning it off takes", async () => {
  const say = (passkey: any) => cardOf("owner", { blocked: false, stops: none, passkey }).card;
  assert.match(say(null), /takes your passkey\.<\/p>/);
  assert.match(say(undefined), /takes your passkey\.<\/p>/);
  assert.match(say({ none: "24 hours" }), /takes your passkey\. <b>You have none yet: a new one works 24 hours after you add it\.<\/b>/);
  assert.match(say({ from: "30 Dec 2026, 10:00 UTC" }), /Yours works from 30 Dec 2026, 10:00 UTC\./);
  const now = Date.now();
  assert.deepEqual(await passkeyFirst(DB, "u4", now), { none: "24 hours" });
  main.prepare(`INSERT INTO account_passkey_hold (user_id, removed_at) VALUES ('u4', ?)`).run(new Date(now).toISOString());
  assert.deepEqual(await passkeyFirst(DB, "u4", now), { none: "7 days" });
  main.prepare(`INSERT INTO account_passkey (id, user_id, rp_id, public_key, created_at, ready_at) VALUES ('new4', 'u4', 'openpolsia.com', 'x', ?, ?)`).run(new Date(now).toISOString(), now + 3_600_000);
  assert.ok("from" in ((await passkeyFirst(DB, "u4", now)) as any));
  assert.equal(await passkeyFirst(DB, "u4", now + 3_600_001), null);
  main.exec(`DELETE FROM account_passkey WHERE user_id = 'u4'; DELETE FROM account_passkey_hold WHERE user_id = 'u4'`);
});

await test("a phone still paused by the rule before the block: the owner's card says it is off and how to turn it on; no other company's, and not while blocked", async () => {
  assert.ok(cardOf("owner", { blocked: false, stops: none, phoneOff: true }).card.includes("Your company's phone is off. To turn it on, ask your AI: &quot;Turn on our phone.&quot;"));
  assert.doesNotMatch(cardOf("owner", { blocked: false, stops: none, phoneOff: false }).card, /phone is off/);
  const at = new Date().toISOString();
  const row = (reason: string | null, status = "suspended", old: string | null = null) => {
    main.prepare(`INSERT OR REPLACE INTO phone_account (company_id, user_id, status, suspend_reason, eu_paused_at, created_at, updated_at) VALUES ('ceu', 'u1', ?, ?, ?, ?, ?)`).run(status, reason, old, at, at);
    return phoneStillOff(env, "ceu");
  };
  try {
    assert.equal(await phoneStillOff(env, "nobody"), false);
    assert.deepEqual([await row("eu"), await row("wallet", "suspended", at), await row("plan", "suspended", at)], [true, true, true]);
    assert.deepEqual([await row("wallet"), await row("block"), await row("admin", "suspended", at), await row(null, "active")], [false, false, false, false]);
  } finally {
    main.exec(`DELETE FROM phone_account WHERE company_id = 'ceu'`);
  }
  assert.match(read("src/worker.ts"), /s\.blocked\) return \{ blocked: s\.blocked, waits: s\.waits \};[\s\S]{0,250}phoneStillOff\(env, company\.id\)/);
});

await test("a setting that can't be read is said on the card, with no switch to press, for the owner and the team", () => {
  for (const role of ["owner", "admin", "member"]) {
    const page = cardOf(role, "unread").page;
    const card = page.match(/<section id="outside-eu"[\s\S]*?<\/section>/)?.[0] ?? "";
    assert.ok(card.includes(OUTSIDE_EU_SWITCH), role);
    assert.match(card, /We couldn't read just now whether this is on\. Reload the page to see\./);
    assert.doesNotMatch(card, /<input|outsideEuSet/);
    assert.doesNotMatch(page, /function outsideEuSet/);
  }
  assert.match(read("src/worker.ts"), /outsideEuState\(env\.DB, company\.id\)[\s\S]{0,700}\.catch\(\(\) => "unread" as const\)/);
});

await test("the block reaches the company's object at once: its copy of the switch (kept 30 s) is forgotten by /phone/changed", async () => {
  fresh();
  assert.equal((await outsideEuState(DB, "ceu")).blocked, false);
  // Written by another isolate (the page's)
  main.prepare(`UPDATE "company" SET outside_eu_blocked_at = ?, outside_eu_blocked_by = 'u1' WHERE id = 'ceu'`).run(new Date().toISOString());
  assert.equal((await outsideEuState(DB, "ceu")).blocked, false, "still its own copy");
  const handler = read("src/platform/company-do.ts").match(/url\.pathname === "\/phone\/changed"[\s\S]{0,600}?return Response\.json\(\{ ok: true \}\);/)?.[0] ?? "";
  assert.match(handler, /forgetSwitch\(\);\s*forgetOutsideEu\(\);\s*forgetDpaWaits\(\);\s*this\.apps\.phoneChanged\(\);/);
  forgetOutsideEu();
  assert.equal((await outsideEuState(DB, "ceu")).blocked, true);
  await block(false);
});

// ---------- The count before the release ----------

const at = new Date().toISOString();
/** An EU company with its old setting's entries: "on", "off", or [what, who] */
function withOld(db: DatabaseSync, id: string, owner: string, o: { yes?: boolean; log?: (string | [string, string])[]; region?: string | null; trash?: boolean; paused?: string; paidUntil?: string } = {}) {
  const region = o.region === undefined ? "eu" : o.region;
  db.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active, region, outside_eu_at) VALUES (?, ?, ?, ?, 'describe', ?, 1, ?, ?)`).run(id, owner, id, id, at, region, o.yes ? at : null);
  for (const d of o.log ?? []) {
    const [what, who] = typeof d === "string" ? [d, owner] : d;
    db.prepare(`INSERT INTO company_audit (company_id, at, actor_kind, actor_id, via, action, detail) VALUES (?, ?, 'user', ?, 'page', 'company.outsideEu', ?)`).run(id, at, who, what);
  }
  if (o.trash) {
    // As company-trash.ts puts it there
    const row = db.prepare(`SELECT * FROM "company" WHERE id = ?`).get(id);
    db.prepare(`INSERT INTO company_trash (company_id, user_id, name, company, deleted_at, purge_at) VALUES (?, ?, ?, ?, ?, '2099-01-01T00:00:00.000Z')`).run(id, owner, id, JSON.stringify(row), at);
    db.prepare(`DELETE FROM "company" WHERE id = ?`).run(id);
  }
  if (o.paused) {
    db.prepare(`INSERT INTO phone_account (company_id, user_id, status, suspend_reason, account_sid, created_at, updated_at) VALUES (?, ?, 'suspended', ?, ?, ?, ?)`).run(id, owner, o.paused, "AC" + id, at, at);
    db.prepare(`INSERT INTO phone_number (sid, company_id, number, country, type, monthly_micros, created_at, paid_until, updated_at) VALUES (?, ?, ?, 'US', 'local', 1, ?, ?, ?)`).run("PN" + id, id, "+1415555" + id, at, o.paidUntil ?? "2099-01-01T00:00:00.000Z", at);
  }
}

await test("scripts/eu-block-count.sql: one read; EU companies per old state, the founder's own apart from others', the trash apart, and the phones the old rule paused", () => {
  const db = database();
  const code = read("scripts/eu-block-count.sql").replace(/--.*$/gm, "").trim();
  assert.match(code, /^WITH\b[^;]*;$/);
  assert.doesNotMatch(code, /\b(INSERT|UPDATE|DELETE|DROP|ALTER|REPLACE)\b/i);
  withOld(db, "a", "u1", { yes: true, log: ["on"] });
  withOld(db, "b", "u4", { yes: true, log: ["on", "off", "on"] });
  withOld(db, "c", "u4", { log: ["on", "off"], paused: "eu", paidUntil: "2026-01-01T00:00:00.000Z" });
  withOld(db, "d", "u4", { paused: "eu" });
  withOld(db, "e", "u4", { region: null });
  withOld(db, "f", "u4", { log: [["on", "u2"], ["off", "u2"]] });
  withOld(db, "g", "u4", { log: ["on", "off"], trash: true });
  withOld(db, "h", "u4", { paused: "wallet" });
  const rows = (db.prepare(code.replace(/:own_user_id/g, "'u1'")).all() as any[]).map((r) => Object.values(r).join(" "));
  // owner, place, state, companies, phone_paused, phone_overdue, phone_unpaid
  assert.deepEqual(rows, ["other live allowed 1 0 0 0", "other live never_answered 2 1 0 1", "other live turned_off 1 1 1 0", "other live turned_off_before 1 0 0 0", "other trash turned_off 1 0 0 0", "own live allowed 1 0 0 0", "own live never_answered 1 0 0 0"]);
});

await test("scripts/eu-block-carry-over.sql: blocks only what the present owner turned off themselves, the trash too, with an entry in the activity; a second run changes nothing, also after a lift", () => {
  const db = database();
  const sql = read("scripts/eu-block-carry-over.sql");
  withOld(db, "yes", "u4", { yes: true, log: ["on"] });
  withOld(db, "again", "u4", { yes: true, log: ["on", "off", "on"] });
  withOld(db, "off", "u4", { log: ["on", "off"] });
  withOld(db, "never", "u4");
  withOld(db, "earlier", "u4", { log: [["on", "u2"], ["off", "u2"]] });
  withOld(db, "usa", "u4", { region: null, log: ["on", "off"] });
  withOld(db, "binned", "u4", { log: ["on", "off"], trash: true });
  withOld(db, "binned-never", "u4", { trash: true });
  const blockedNow = () => [
    ...(db.prepare(`SELECT id, outside_eu_blocked_by AS by FROM "company" WHERE outside_eu_blocked_at IS NOT NULL ORDER BY id`).all() as any[]),
    ...(db.prepare(`SELECT company_id AS id, json_extract(company, '$.outside_eu_blocked_by') AS by FROM company_trash WHERE json_extract(company, '$.outside_eu_blocked_at') IS NOT NULL ORDER BY 1`).all() as any[])
  ].map((r) => `${r.id} ${r.by}`);
  const entries = () => (db.prepare(`SELECT company_id AS id, actor_kind AS kind, detail FROM company_audit WHERE action = 'company.blockOutsideEu' ORDER BY company_id`).all() as any[]).map((r) => `${r.id} ${r.kind} ${r.detail}`);
  db.exec(sql);
  assert.deepEqual(blockedNow(), ["off u4", "binned u4"]);
  assert.deepEqual(entries(), ["binned system on", "off system on"]);
  const all = () => JSON.stringify(["company", "company_trash", "company_audit"].map((t) => db.prepare(`SELECT * FROM "${t}"`).all()));
  const once = all();
  db.exec(sql);
  assert.equal(all(), once, "a second run changes nothing");
  // The owner lifted it in the new version, and it is run again: not blocked again
  db.exec(`UPDATE "company" SET outside_eu_blocked_at = NULL, outside_eu_blocked_by = NULL WHERE id = 'off'`);
  db.exec(sql);
  assert.deepEqual(blockedNow(), ["binned u4"]);
  // The time reads as the app's own
  const t = (db.prepare(`SELECT json_extract(company, '$.outside_eu_blocked_at') AS t FROM company_trash WHERE company_id = 'binned'`).get() as any).t;
  assert.equal(new Date(t).toISOString(), t);
});

// ---------- Every text says the new rule ----------

await test("the texts: /security, /for/teams and research say it; the skill too", () => {
  assert.ok(read("public/security.html").includes(OUTSIDE_EU_RULE));
  assert.ok(read("research/eu-region.md").includes(OUTSIDE_EU_RULE));
  // Git repos in the EU (#1062): said so that it is true before, during and after the move of the older ones
  assert.match(read("public/security.html"), /Cloudflare Artifacts: in the EU for EU companies \(older ones once moved, below\)/);
  assert.match(read("skills/compliance-pack/SKILL.md"), /an EU company's Git repos are stored there too, older ones once they have been moved/);
  assert.match(read("src/platform/pages/for-teams.ts"), /AI models and phone may process or keep data outside the EU; the owner can block them/);
  assert.match(read("skills/compliance-pack/SKILL.md"), /AI models and phone may process or keep data outside the EU, unless its owner blocks them, or hasn't allowed them yet in an older one/);
  // Companies from before: the same in both, with the release's day (set-legal-date.mjs)
  for (const f of ["dpa", "security"]) assert.match(read(`public/${f}.html`).replace(/\s+/g, " "), /They work unless the owner blocks them on the company's page\. In an EU company that existed before \d+ \w+ \d{4} and whose owner hadn't allowed them by then, they work only after the owner's yes\. Services/);
});

// ---------- Companies from before: they wait for the owner's yes (migration 0223) ----------

/** The database right before 0223, with what `fill` puts in it, then 0223 */
function through(fill: (db: DatabaseSync) => void) {
  const db = database("0223");
  fill(db);
  db.exec(read("migrations/0223_owner_yes.sql"));
  return db;
}
const say = (db: DatabaseSync) => {
  const refusal = (id: string) => (fresh(), outsideEuRefusal(d1(db), id, "ai"));
  return { refusal, row: (id: string) => ({ ...(db.prepare(`SELECT * FROM "company" WHERE id = ?`).get(id) as any) }) };
};

await test("0223: an EU company without a yes waits, one with a yes or outside the EU works, one made later works; also through the trash; who joined earlier is marked, not mailed", async () => {
  const db = through((x) => {
    withOld(x, "yes", "u4", { yes: true });
    withOld(x, "never", "u4");
    withOld(x, "us", "u4", { region: null });
    withOld(x, "binned", "u4", { trash: true });
    x.prepare(`UPDATE "company" SET customer_data_at = ? WHERE id = 'yes'`).run(at);
    x.prepare(`INSERT INTO claude_org_person (trust_id, user_id, company_id, joined, first_at, last_at) VALUES ('t', 'u2', 'ceu', 1, ?, ?), ('t', 'u3', 'ceu', 0, ?, ?)`).run(at, at, at, at);
  });
  withOld(db, "later", "u4");
  const { refusal, row } = say(db);
  assert.match((await refusal("never"))!, /^Not done: never is an EU company, and AI models[^.]* outside the EU, so this waits for its owner's yes\. .*one click.*\/dashboard\/never#outside-eu$/);
  assert.doesNotMatch((await refusal("never"))!, /block/);
  assert.ok(isOutsideEuRefusal((await refusal("never"))!));
  for (const id of ["yes", "us", "later"]) assert.equal(await refusal(id), null, id);
  assert.ok(JSON.parse((db.prepare(`SELECT company FROM company_trash WHERE company_id = 'binned'`).get() as any).company).outside_eu_waits_at);
  assert.ok(row("yes").dpa_waits_at && !row("never").dpa_waits_at);
  assert.deepEqual((db.prepare(`SELECT told_at FROM claude_org_person ORDER BY user_id`).all() as any[]).map((r) => r.told_at), ["before", null]);
  // A yes given in the version before, between the migration and the release, counts
  db.prepare(`UPDATE "company" SET outside_eu_at = ?, outside_eu_by = 'u4' WHERE id = 'never'`).run(at);
  assert.equal(await refusal("never"), null);
  // A state that can't be read: try again, never a guess
  fresh();
  assert.doesNotMatch((await outsideEuRefusal(d1(db, { fail: /outside_eu/ }), "later", "ai")) ?? "null", /^null$|owner's yes/);
  fresh();
});

await test("the owner's yes: one click without a passkey, only the owner; stored so that the version before keeps it; the activity; blocking after it needs the passkey again to lift", async () => {
  const wait = () => main.prepare(`UPDATE "company" SET outside_eu_waits_at = ?, outside_eu_at = NULL, outside_eu_by = NULL WHERE id = 'ceu'`).run(at);
  wait();
  fresh();
  const post = async (user: string | null, body: unknown) => {
    const url = new URL("https://openpolsia.com/api/company/ceu/outside-eu");
    const auth = { api: { getSession: async () => (user ? { user: { id: user, email: `${user}@example.com` } } : null) } } as any;
    const changed: string[] = [];
    const e = { ...env, DB, COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ fetch: async (r: Request) => (changed.push(new URL(r.url).pathname), new Response("{}")) }) } } as any;
    const r = (await handleOutsideEuSwitch(new Request(url, { method: "POST", headers: { origin: url.origin, "content-type": "application/json" }, body: JSON.stringify(body) }), e, url, auth, { waitUntil: (p: Promise<unknown>) => void waits.push(p) } as any))!;
    return { status: r.status, body: (await r.json()) as any };
  };
  try {
    for (const u of ["u2", "u3"]) assert.equal((await post(u, { block: false })).status, 403, u);
    assert.equal((await post(null, { block: false })).status, 401);
    fresh();
    assert.equal((await outsideEuState(DB, "ceu")).waits, true);
    const yes = await post("u1", { block: false });
    assert.deepEqual([yes.status, yes.body.ok, yes.body.blocked], [200, true, false]);
    const r = q(`SELECT outside_eu_at AS at, outside_eu_by AS by, outside_eu_waits_at AS waits FROM "company" WHERE id = 'ceu'`)[0];
    assert.ok(r.at && r.by === "u1" && r.waits === null);
    assert.deepEqual(activity().at(-1), { action: "company.blockOutsideEu", detail: "allowed", actor: "u1", via: "page" });
    // Now a choice: lifting a block takes the passkey, and leaves no wait behind
    await block(true);
    assert.equal((await post("u1", { block: false })).body.verify !== undefined, true);
    wait();
    main.prepare(`UPDATE "company" SET outside_eu_blocked_at = ? WHERE id = 'ceu'`).run(at);
    fresh();
    const both = await outsideEuState(DB, "ceu");
    assert.deepEqual([both.blocked, both.waits], [true, false], "their own no goes before the wait");
    assert.equal((await post("u1", { block: false })).body.ok, undefined, "no yes past a block");
    await block(false);
    assert.equal((await outsideEuState(DB, "ceu")).blocked, false);
  } finally {
    main.exec(`UPDATE "company" SET outside_eu_waits_at = NULL, outside_eu_at = NULL, outside_eu_by = NULL, outside_eu_blocked_at = NULL WHERE id = 'ceu'`);
    fresh();
  }
});

await test("the card while it waits: the owner has the button, the others read that it waits; no switch", () => {
  const owner = cardOf("owner", { blocked: true, waits: true }).card;
  assert.ok(owner.includes("Turn on AI and phone") && owner.includes("Off until the owner says yes") && !owner.includes("<input"));
  const member = cardOf("member", { blocked: true, waits: true }).card;
  assert.ok(!member.includes("<button") && member.includes("Only the owner changes this."));
});

await test("the founder's own companies: on at once, but not one they turned off; nobody else's; the counts before and after", () => {
  const own = (f: string) => read(`scripts/${f}.sql`).replaceAll(":own_user_id", "'u1'").replaceAll(":released_at", "'2099-01-01T00:00:00.000Z'");
  let before: any[] = [];
  const db = through((x) => {
    withOld(x, "mine", "u1");
    withOld(x, "mineoff", "u1", { log: ["on", "off"] });
    withOld(x, "minebin", "u1", { trash: true });
    withOld(x, "theirs", "u4");
    x.prepare(`UPDATE "company" SET customer_data_at = ? WHERE id = 'theirs'`).run(at);
    before = x.prepare(own("owner-yes-before")).all() as any[];
  });
  assert.deepEqual(before.map((r) => [r.owner, r.eu_no_yes, r.switch_on, r.joined_through_claude]), [["other", 1, 1, 0], ["own", 4, 0, 0]]);
  db.exec(read("scripts/eu-block-carry-over.sql"));
  for (let i = 0; i < 2; i++) db.exec(own("eu-own-companies-on"));
  const check = () => (db.prepare(own("owner-yes-check")).all() as any[]).map((r) => [r.owner, r.eu, r.eu_yes, r.eu_blocked, r.eu_waits, r.eu_missed, r.dpa_waits, r.dpa_missed]);
  assert.deepEqual(check(), [["other", 1, 0, 0, 1, 0, 1, 0], ["own", 4, 3, 1, 0, 0, 0, 0]]);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM company_audit WHERE detail = 'allowed'`).get() as any).n, 2, "once each");
  // Made by the version before, after the migration; and the switch turned on in it, one in the trash by now
  withOld(db, "gap", "u4");
  db.prepare(`UPDATE "company" SET customer_data_at = ? WHERE id = 'gap'`).run(at);
  withOld(db, "gapbin", "u4", { trash: true });
  db.exec(`UPDATE company_trash SET company = json_set(company, '$.customer_data_at', '${at}') WHERE company_id = 'gapbin'`);
  withOld(db, "noswitch", "u4", { region: null });
  assert.deepEqual(check()[0], ["other", 3, 0, 0, 1, 2, 1, 2]);
  const forward = () => (db.prepare(own("owner-yes-check")).all() as any[])[0].forward_missed;
  const columns = (id: string) => {
    const r = (db.prepare(`SELECT * FROM "company" WHERE id = ?`).get(id) ?? JSON.parse((db.prepare(`SELECT company FROM company_trash WHERE company_id = ?`).get(id) as any).company)) as any;
    return [r.outside_eu_waits_at, r.dpa_waits_at, r.forward_waits_at, r.forward_rules_wait_at].map((v) => !!v);
  };
  assert.equal(forward(), 3, "theirs too: its switch went on after 0220");
  // Before the deploy (the time: now), and again after it: forwarding waits too, for the owner and by rule
  const log = (action: string, detail: string, when: string) => db.prepare(`INSERT INTO company_audit (company_id, at, actor_kind, actor_id, via, action, detail) VALUES ('gap', ?, 'user', 'u4', 'page', ?, ?)`).run(when, action, detail);
  log("company.forwardMail", "on", at); // in the version before: not the yes it waits for
  const missed = (released: string) => db.exec(read("scripts/owner-yes-missed.sql").replaceAll(":own_user_id", "'u1'").replaceAll(":released_at", `'${released}'`));
  missed("2098-01-01T00:00:00.000Z");
  assert.deepEqual(check()[0], ["other", 3, 0, 0, 3, 0, 3, 0]);
  assert.equal(forward(), 0);
  for (const id of ["gap", "gapbin"]) assert.deepEqual(columns(id), [true, true, true, true], id);
  assert.deepEqual(columns("noswitch"), [false, false, false, false]);
  assert.ok(columns("minebin").every((v) => !v), "the founder's own, in the trash, stays as it is");
  // A yes after the release stays one when it runs again; the other one still waits
  db.exec(`UPDATE "company" SET forward_waits_at = NULL WHERE id = 'gap'`);
  log("company.forwardMail", "on", "2098-01-01T00:05:00.000Z");
  missed("2098-01-01T00:00:00.000Z");
  assert.deepEqual(columns("gap"), [true, true, false, true]);
  db.exec(`UPDATE "company" SET forward_rules_wait_at = NULL WHERE id = 'gap'`);
  log("company.forwardRules", "on: a@x.example to b@y.example", "2098-01-01T00:06:00.000Z");
  missed("2098-01-01T00:00:00.000Z");
  assert.deepEqual(columns("gap"), [true, true, false, false]);
});

await test("no copy of the old rule is left (allowed only after a yes), nor of its page and code", () => {
  const OLD = [
    /only (after|once|with) (the|their) (founder|owner)'s yes(?=[^.]{0,60}(outside|EU))/i,
    /(outside the EU|phone|Git repos|AI models)[^.\n]{0,80} (work|works) only (after|once)/i,
    /without the (founder's )?yes(?=[^.]{0,60}(outside|EU))/i,
    /(allow|allows|allowed|allowing) services outside the EU/i,
    /services outside the EU are off/i,
    /outside-eu-page|setOutsideEu\b|handleOutsideEu\b|OUTSIDE_EU_LEAVES|outsideEuRow|outside_eu_(at|by)\b/
  ];
  // Where the old one may be named: the history, the count of it, this check
  const history = new Set(["migrations/0197_company_outside_eu.sql", "migrations/0218_outside_eu_block.sql", "scripts/eu-block-count.sql", "scripts/eu-block-carry-over.sql", "scripts/outside-eu-test.ts",
    // ... and the wait for a yes in companies from before (migration 0223)
    "migrations/0223_owner_yes.sql", "scripts/eu-own-companies-on.sql", "scripts/owner-yes-check.sql", "scripts/owner-yes-before.sql", "scripts/owner-yes-missed.sql", "src/platform/outside-eu.ts", "src/platform/outside-eu-switch.ts"]);
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      const f = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(f);
      else if (/\.(ts|mjs|js|html|md|sql|txt|json|yml)$/.test(e.name)) files.push(f);
    }
  };
  for (const dir of ["src", "public", "skills", "scripts", "research", "docs", "migrations"]) walk(dir);
  assert.ok(files.length > 500);
  // (the sentence about companies from before on the two pages, and the captions of who waits)
  const text = (f: string) =>
    read(f)
      .replace(/whose owner\s+hadn't allowed them by then, they work only after the owner's\s+yes/g, "")
      .replace("OR (c.outside_eu_waits_at IS NOT NULL AND c.outside_eu_at IS NULL)", "");
  const left = files.filter((f) => !history.has(f)).flatMap((f) => text(f).split("\n").flatMap((line, i) => (OLD.some((re) => re.test(line)) ? [`${f}:${i + 1}: ${line.trim().slice(0, 200)}`] : [])));
  assert.deepEqual(left, []);
  // The check finds the old ones
  for (const old of ["In an EU company, AI models outside the EU, phone and Git repos not yet stored in the EU work only after the founder's yes.", "An EU company: Twilio only after the founder's yes (outside-eu.ts)", "Only the founder allows services outside the EU, once"]) assert.ok(OLD.some((re) => re.test(old)), old);
});

await Promise.allSettled(waits);
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
