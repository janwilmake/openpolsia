// Measuring the setup plan (setup-measure.ts, migration 0209): savePlan's
// record of what came into a plan, left it and came back; the daily job
// (the type's default recorded, done_at once, open seen, evals and trials
// left out, the 14 days before and after kept, a database before the
// migration); the admin numbers (/admin/setup's Measured, from
// company_traffic_day and stripe_charge on both sides of done_at); the
// account export and the company's delete. D1 is Node's SQLite with the
// real migrations; a batch is one transaction, as D1's.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defaultPlan, savePlan } from "../src/platform/setup-plan";
import { AROUND_DAYS, forgetSetupItems, forgetSetupItemsWith, measureReport, measureSetup, median, recordPlan, type Around } from "../src/platform/setup-measure";
import { adminSetupHTML, measureHTML } from "../src/platform/pages/admin-setup";
import { buildExport } from "../src/platform/account";
import { SETUP_MEASURE_TERMS, measuringOn } from "../src/platform/measure-terms";
import { SCHEDULED_VERSIONS } from "../src/platform/terms-versions";
import { fileObjects } from "./file-index-fakes";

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

const conv = (a: unknown) => (a === undefined ? null : a);
/** D1 on SQLite: writes counted (a batch's statements, and each run); fail: a query that throws; beforeBatch: what happens meanwhile */
function fakeD1(db: DatabaseSync, o: { fail?: RegExp; beforeBatch?: () => void } = {}) {
  const seen = { batches: 0, statements: 0, runs: 0 };
  const check = (q: string) => {
    if (o.fail?.test(q)) throw new Error("D1_ERROR: down (test)");
  };
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      check(q);
      const r = (db.prepare(q).all(...args) as any[])[0];
      return r ? (col ? r[col] : { ...r }) : null;
    },
    all: async () => (check(q), { results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: {} }),
    run: async () => (check(q), seen.runs++, { success: true, results: [], meta: { changes: Number(db.prepare(q).run(...args).changes) } }),
    _exec: () => {
      check(q);
      if (/^\s*(UPDATE|INSERT|DELETE)/i.test(q)) return { results: [], meta: { changes: Number(db.prepare(q).run(...args).changes) } };
      return { results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), meta: {} };
    }
  });
  const DB = {
    prepare: (q: string) => stmt(q),
    batch: async (list: any[]) => {
      o.beforeBatch?.();
      seen.batches++;
      seen.statements += list.length;
      db.exec("BEGIN");
      try {
        const out = list.map((s) => s._exec());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }
  } as unknown as D1Database;
  return { DB, seen };
}
function migrated(before?: string) {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql") && (!before || f < before)).sort()) db.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
  return db;
}

const main = migrated();
const { DB, seen } = fakeD1(main);

/** A row with what it needs: NOT NULL columns not given get "" or 0 */
function put(table: string, row: Record<string, unknown>, db = main) {
  const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as any[];
  const all: Record<string, unknown> = {};
  for (const c of cols)
    if (c.name in row) all[c.name] = row[c.name];
    else if (c.notnull && c.dflt_value === null && !(c.pk && /INT/i.test(c.type))) all[c.name] = /INT|REAL/i.test(c.type) ? 0 : "";
  for (const k of Object.keys(row)) assert.ok(k in all, `${table}.${k}`);
  db.prepare(`INSERT INTO "${table}" (${Object.keys(all).map((k) => `"${k}"`).join(", ")}) VALUES (${Object.keys(all).map(() => "?").join(", ")})`).run(...(Object.values(all) as any[]));
}
const DAY = 86400_000;
// (after measuring started: measure-terms.ts)
const NOW = Date.parse("2027-01-06T12:00:00Z");
const at = (days: number, from = NOW) => new Date(from - days * DAY).toISOString();
const rowsOf = (company: string) => (main.prepare(`SELECT item, planned_at, position, source, done_at, removed_at, was_open, around FROM setup_item WHERE company_id = ? ORDER BY position, item`).all(company) as any[]).map((r) => ({ ...r }));
const one = (company: string, item: string) => rowsOf(company).find((r) => r.item === item);

function founder(u: string, c: string, o: { email?: string; usedDaysAgo?: number; type?: string } = {}) {
  put("user", { id: u, name: u, email: o.email ?? `${u}@example.com`, createdAt: at(60), updatedAt: at(60) });
  put("company", { id: c, user_id: u, name: c, method: "describe", slug: c, created_at: at(60), last_used_at: at(o.usedDaysAgo ?? 1) });
  if (o.type) put("business_fit", { company_id: c, type_id: o.type, at: at(60) });
}

await test("migration 0209: one of that number; the table, its key and indexes", () => {
  const files = readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort();
  assert.equal(files.filter((f) => f.startsWith("0209_")).length, 1);
  assert.ok(files.includes("0209_setup_item.sql"));
  const cols = (main.prepare(`PRAGMA table_info(setup_item)`).all() as any[]).map((c) => c.name);
  assert.deepEqual(cols, ["company_id", "item", "planned_at", "position", "source", "done_at", "removed_at", "was_open", "around"]);
  const idx = (main.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'setup_item' AND sql IS NOT NULL ORDER BY name`).all() as any[]).map((r) => r.name);
  assert.deepEqual(idx, ["setup_item_due", "setup_item_item"]);
  // The job's query on the done rows uses its index
  const plan = (main.prepare(`EXPLAIN QUERY PLAN SELECT company_id FROM setup_item WHERE around IS NULL AND was_open = 1 AND done_at IS NOT NULL AND done_at <= '2026' ORDER BY done_at LIMIT 5`).all() as any[]).map((r) => r.detail).join(" ");
  assert.match(plan, /setup_item_due/);
});

await test("nothing is measured before the privacy version that names it is in force (measure-terms.ts): no row from a save, no job run", async () => {
  founder("u0", "c0", { type: "salon" });
  const before = Date.parse(SETUP_MEASURE_TERMS.effectiveAt) - 1;
  assert.deepEqual(await savePlan(DB, "c0", ["site", "booking"], "founder", before), { ok: true }, "the plan is saved");
  assert.deepEqual(rowsOf("c0"), []);
  assert.equal(await measureSetup({ DB }, { now: before }), null);
  assert.deepEqual(rowsOf("c0"), []);
  assert.ok(measuringOn(Date.parse(SETUP_MEASURE_TERMS.effectiveAt)) && !measuringOn(before));
  assert.equal(SCHEDULED_VERSIONS.find((v) => v.id === SETUP_MEASURE_TERMS.id)?.effectiveAt, SETUP_MEASURE_TERMS.effectiveAt, "the version that names it, on the same date");
  main.exec(`DELETE FROM business_fit WHERE company_id = 'c0'; DELETE FROM "company" WHERE id = 'c0'; DELETE FROM "user" WHERE id = 'u0'`);
});

await test("savePlan records: each new item with now, its place and who; one that left before it was done gets removed_at, back again clears it; done ones stay", async () => {
  founder("u1", "c1", { type: "salon" });
  assert.deepEqual(await savePlan(DB, "c1", ["site", { item: "booking", why: "customers book by phone" }, "phone"], "founder", NOW), { ok: true });
  assert.deepEqual(
    rowsOf("c1").map((r) => [r.item, r.position, r.source, r.planned_at, r.done_at, r.removed_at, r.was_open]),
    [
      ["site", 1, "founder", at(0), null, null, 1],
      ["booking", 2, "founder", at(0), null, null, 1],
      ["phone", 3, "founder", at(0), null, null, 1]
    ],
    "not done when planned (our data, read at the save): open"
  );
  // A routine writes it again a day later: phone out, whatsapp in, booking moved up
  main.exec(`UPDATE setup_item SET done_at = '${at(0.5)}' WHERE company_id = 'c1' AND item = 'site'`);
  assert.deepEqual(await savePlan(DB, "c1", ["booking", "whatsapp"], "routine", NOW + DAY), { ok: true });
  assert.deepEqual(
    rowsOf("c1").map((r) => [r.item, r.position, r.source, r.planned_at, r.removed_at]),
    [
      ["site", 1, "founder", at(0), null],
      ["booking", 2, "founder", at(0), null],
      ["whatsapp", 2, "routine", at(-1), null],
      ["phone", 3, "founder", at(0), at(-1)]
    ],
    "first time: kept; site done, so not removed; phone left; whatsapp at its place then"
  );
  // The same plan again changes nothing: no write at all
  const before = seen.statements;
  await savePlan(DB, "c1", ["booking", "whatsapp"], "routine", NOW + 2 * DAY);
  assert.equal(seen.statements, before, "no row that wouldn't change");
  // phone back (a teammate): removed_at cleared, its first time kept
  await savePlan(DB, "c1", ["phone", "booking", "whatsapp"], "teammate", NOW + 3 * DAY);
  assert.deepEqual([one("c1", "phone").removed_at, one("c1", "phone").planned_at, one("c1", "phone").source, one("c1", "phone").position], [null, at(0), "founder", 3]);
  // Back to the default (null): its items come in as the default's
  await savePlan(DB, "c1", null, "founder", NOW + 4 * DAY);
  const salon = defaultPlan("salon").map((p) => p.item);
  for (const item of salon) assert.ok(one("c1", item) && !one("c1", item).removed_at, item);
  assert.equal(one("c1", "form").source, "default");
  assert.equal(one("c1", "form").position, salon.indexOf("form") + 1);
  assert.equal(one("c1", "whatsapp").removed_at, at(-4), "whatsapp isn't in a salon's default");
  // [] (a holding): everything not done leaves
  await savePlan(DB, "c1", [], "founder", NOW + 5 * DAY);
  assert.deepEqual(rowsOf("c1").filter((r) => !r.removed_at && !r.done_at).map((r) => r.item), []);
  assert.equal(one("c1", "site").removed_at, null, "done: not removed");
  // A refused plan records nothing
  const n = rowsOf("c1").length;
  assert.match(((await savePlan(DB, "c1", ["fax"], "founder", NOW)) as any).error, /isn't on the menu/);
  assert.equal(rowsOf("c1").length, n);
  main.exec(`DELETE FROM setup_item; UPDATE "company" SET setup_plan = NULL, setup_source = NULL, setup_at = NULL`);
});

await test("savePlan never fails on the record: a database before migration 0209, or a setup_item write that throws", async () => {
  const old = migrated("0209");
  old.exec(`ALTER TABLE company_member ADD COLUMN socials_wait_at TEXT`); // (0221: what a plan reads needs it)
  put("user", { id: "u", name: "U", email: "u@example.com", createdAt: "", updatedAt: "" }, old);
  put("company", { id: "c", user_id: "u", name: "C", method: "describe", slug: "c", created_at: "" }, old);
  const errors: string[] = [];
  const was = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  try {
    assert.deepEqual(await savePlan(fakeD1(old).DB, "c", ["site", "form"], "founder", NOW), { ok: true });
    assert.equal(JSON.parse(String((old.prepare(`SELECT setup_plan FROM company`).get() as any).setup_plan)).length, 2, "the plan is saved");
    assert.deepEqual(errors, [], "before 0209: nothing to say");
    assert.equal(await measureSetup({ DB: fakeD1(old).DB }, { now: NOW }), null, "the job: off");
    assert.equal((await measureReport(fakeD1(old).DB)).on, false);
    await forgetSetupItems(fakeD1(old).DB, "c");
    // A write that fails: the plan saved, the failure logged
    founder("u9", "c9");
    const down = fakeD1(main, { fail: /setup_item/ });
    assert.deepEqual(await savePlan(down.DB, "c9", ["site"], "founder", NOW), { ok: true });
    assert.equal(JSON.parse(String((main.prepare(`SELECT setup_plan FROM company WHERE id = 'c9'`).get() as any).setup_plan))[0].item, "site");
    assert.equal(errors.length, 1);
    assert.match(errors[0], /setup plan not measured/);
    await recordPlan(down.DB, "nope", "founder", NOW);
  } finally {
    console.error = was;
  }
  main.exec(`DELETE FROM company WHERE id = 'c9'; DELETE FROM "user" WHERE id = 'u9'`);
});

await test("the daily job: the type's default recorded as 'default', done_at once (and only when done), open seen, no write that wouldn't change; evals, trials and companies not used lately left out", async () => {
  founder("u2", "c2", { type: "salon" });
  founder("u3", "c3", { usedDaysAgo: 40 });
  put("eval_company", { id: "c4", tier: "x", created_at: at(5) });
  founder("u4", "c4");
  founder("u5", "c5", { email: "trial-x@trial.invalid" });
  // c1 has its own plan: site (live already) and booking (not yet)
  put("company_app", { company_id: "c1", name: "site", live: 1 });
  await savePlan(DB, "c1", ["site", "booking"], "founder", NOW - 3 * DAY);
  // An eval company's save records nothing
  assert.deepEqual(await savePlan(DB, "c4", ["site"], "founder", NOW), { ok: true });
  assert.deepEqual(rowsOf("c4"), [], "an eval: no rows from savePlan");
  const r1 = (await measureSetup({ DB }, { now: NOW }))!;
  assert.deepEqual([r1.companies, r1.capped], [2, false], "c1 and c2; not c3 (used 40 days ago), c4 (an eval), c5 (a trial)");
  assert.deepEqual(
    rowsOf("c2").map((r) => [r.item, r.position, r.source, r.planned_at, r.done_at, r.was_open]),
    defaultPlan("salon").map((p, i) => [p.item, i + 1, "default", at(0), null, 1])
  );
  assert.deepEqual(rowsOf("c3"), []);
  assert.deepEqual(rowsOf("c4"), []);
  assert.deepEqual(rowsOf("c5"), []);
  // c1: site done when the plan was saved (done already), booking open
  assert.deepEqual([one("c1", "site").done_at, one("c1", "site").was_open], [at(3), 0]);
  assert.deepEqual([one("c1", "booking").done_at, one("c1", "booking").was_open, one("c1", "booking").source], [null, 1, "founder"]);
  // The next day, nothing changed: no write
  const before = seen.batches;
  const r2 = (await measureSetup({ DB }, { now: NOW + DAY }))!;
  assert.deepEqual([r2.planned, r2.done, r2.opened, r2.removed, r2.back, r2.counted], [0, 0, 0, 0, 0, 0]);
  assert.equal(seen.batches, before, "no batch at all");
  // The booking page goes live: done_at the day the job sees it, once
  put("company_app", { company_id: "c1", name: "book", live: 1 });
  assert.equal((await measureSetup({ DB }, { now: NOW + 2 * DAY }))!.done, 1);
  assert.equal(one("c1", "booking").done_at, at(-2));
  // ... and taken down again: done_at stays (the first time)
  main.exec(`DELETE FROM company_app WHERE company_id = 'c1' AND name = 'book'`);
  await measureSetup({ DB }, { now: NOW + 3 * DAY });
  assert.equal(one("c1", "booking").done_at, at(-2));
  // A plan the job sees first (moved in, or saved before 0209): the AI's, from when it was written.
  // It keeps booking of the default's: the AI's now, its first time kept; the rest of the default's left (replaced)
  assert.ok(defaultPlan("salon").some((p) => p.item === "booking") && !defaultPlan("salon").some((p) => p.item === "phone"));
  main.exec(`UPDATE "company" SET setup_plan = '[{"item":"phone"},{"item":"booking"}]', setup_source = 'routine', setup_at = '${at(1)}' WHERE id = 'c2'`);
  const r3 = (await measureSetup({ DB }, { now: NOW + 3 * DAY }))!;
  assert.deepEqual([r3.planned, r3.adopted], [1, 1]);
  assert.deepEqual([one("c2", "phone").source, one("c2", "phone").planned_at, one("c2", "phone").position], ["routine", at(1), 1]);
  assert.deepEqual([one("c2", "booking").source, one("c2", "booking").planned_at, one("c2", "booking").removed_at], ["routine", at(0), null]);
  assert.ok(rowsOf("c2").filter((r) => r.item !== "phone" && r.item !== "booking").every((r) => r.removed_at === at(-3) && r.source === "default"), "the default's other items left the plan");
  // socials: done by its channels, as the plan's line says (not by any account that works); first-customer: a live payment kept
  main.exec(`UPDATE "company" SET setup_plan = '[{"item":"socials","channels":[{"channel":"instagram","need":"company"}]},{"item":"first-customer"}]' WHERE id = 'c2'`);
  put("founder_step", { user_id: "u2", milestones: "{}", companies: JSON.stringify({ c2: { m: { posted: at(1) } } }), updated_at: at(0) });
  put("social_account", { company_id: "user:u2", network: "x", account_id: "x2", account_key: "k", owner_kind: "user", connected_at: at(2), updated_at: at(2) });
  await measureSetup({ DB }, { now: NOW + 3 * DAY });
  assert.deepEqual([one("c2", "socials").done_at, one("c2", "first-customer").done_at], [null, null], "a personal X is no Instagram of the salon's");
  put("social_account", { company_id: "c2", network: "instagram", account_id: "ig2", account_key: "k2", connected_at: at(2), updated_at: at(2) });
  put("stripe_charge", { charge_id: "chc2", company_id: "c2", mode: "live", currency: "eur", captured: 500, created_at: at(1), updated_at: at(1) });
  await measureSetup({ DB }, { now: NOW + 3 * DAY });
  assert.deepEqual([one("c2", "socials").done_at, one("c2", "first-customer").done_at], [at(-3), at(-3)]);
  main.exec(`DELETE FROM stripe_charge; DELETE FROM social_account; DELETE FROM founder_step; DELETE FROM setup_item WHERE company_id = 'c2' AND item = 'first-customer'; UPDATE "company" SET setup_plan = '[{"item":"phone"},{"item":"booking"}]' WHERE id = 'c2'; UPDATE setup_item SET done_at = NULL, removed_at = '${at(-3)}' WHERE company_id = 'c2' AND item = 'socials'; UPDATE setup_item SET removed_at = NULL WHERE company_id = 'c2' AND item IN ('phone', 'booking')`);
  // At most limit companies a run, the ones used last
  assert.equal((await measureSetup({ DB }, { now: NOW + 3 * DAY, limit: 1 }))!.capped, true);
  // The facts are D1's only: privacy, mobile-app, newsletter and fix never done here
  assert.ok(!readFileSync(join(ROOT, "src/platform/setup-measure.ts"), "utf8").match(/readSetupFacts\([^)]*object/), "readSetupFacts without the object");
});

await test("the 14 days before and after: kept once they are over, from company_traffic_day and live stripe_charge; test charges and other days left out", async () => {
  // booking done at NOW-2d (as the job saw it); counted from done+14 days
  const done = Date.parse(one("c1", "booking").done_at);
  const day = (d: number) => new Date(done + d * DAY).toISOString().slice(0, 10);
  for (const [d, v, s] of [[-15, 1000, 100], [-14, 3, 1], [-1, 4, 0], [0, 10, 2], [13, 20, 3], [14, 1000, 100]] as const)
    put("company_traffic_day", { company_id: "c1", day: day(d), visitors: v, signups: s, updated_at: at(0) });
  const charge = (id: string, d: number, o: Record<string, unknown> = {}) => put("stripe_charge", { charge_id: id, company_id: "c1", mode: "live", currency: "EUR", captured: 1000, created_at: new Date(done + d * DAY).toISOString(), updated_at: at(0), ...o });
  charge("ch1", -3);
  charge("ch2", -14.5);
  charge("ch3", 1, { refunded: 400 });
  charge("ch4", 2, { currency: "usd", captured: 500 });
  charge("ch5", 3, { mode: "test" });
  charge("ch6", 14.1);
  // Not yet: 14 days after (the last day's visitors may still come in)
  assert.equal((await measureSetup({ DB }, { now: done + 14 * DAY }))!.counted, 0);
  assert.equal(one("c1", "booking").around, null);
  const r = (await measureSetup({ DB }, { now: done + 15 * DAY }))!;
  assert.equal(r.counted, 1, "booking only: site was done already when it came in");
  const a: Around = JSON.parse(one("c1", "booking").around);
  assert.deepEqual(a, {
    before: { visitors: 7, signups: 1, payments: 1, paid: { eur: 1000 } },
    after: { visitors: 30, signups: 5, payments: 2, paid: { eur: 600, usd: 500 } }
  });
  assert.equal(one("c1", "site").around, null);
  // Kept: the traffic pruned later changes nothing, and it isn't written again
  main.exec(`DELETE FROM company_traffic_day WHERE company_id = 'c1'`);
  const n = seen.statements;
  assert.equal((await measureSetup({ DB }, { now: done + 20 * DAY }))!.counted, 0);
  assert.equal(one("c1", "booking").around, JSON.stringify(a));
  assert.equal(seen.statements, n, "nothing written: kept, and the rest unchanged");
});

await test("the admin numbers: per item planned (AI or default), dropped, done, done already, median days, the 14 days' medians and payment sums; not ours, not evals; the page says which are medians and sums, and that the numbers are small", async () => {
  // A second company with booking done 4 days after it was planned, and its 14 days
  founder("u6", "c6");
  put("setup_item", { company_id: "c6", item: "booking", planned_at: at(40), position: 1, source: "routine", done_at: at(36), was_open: 1, around: JSON.stringify({ before: { visitors: 1, signups: 0, payments: 0, paid: {} }, after: { visitors: 5, signups: 1, payments: 1, paid: { eur: 2000 } } }) });
  // Ours (leaveOut) and an eval's: not counted
  founder("u7", "c7", { email: "ops+test@example.com" });
  put("setup_item", { company_id: "c7", item: "booking", planned_at: at(40), position: 1, source: "founder", done_at: at(39), was_open: 1 });
  put("setup_item", { company_id: "c4", item: "booking", planned_at: at(40), position: 1, source: "founder" });
  // One whose days before reached past what was kept: done, not in the before and after
  put("setup_item", { company_id: "c6", item: "phone", planned_at: at(90), position: 2, source: "founder", done_at: at(80), was_open: 1, around: JSON.stringify({ before: { visitors: 9, signups: 9, payments: 9, paid: {} }, after: { visitors: 9, signups: 9, payments: 9, paid: {} }, cut: true }) });
  const m = await measureReport(DB, { leaveOut: ["OPS+test@example.com"] });
  assert.equal(m.on, true);
  const b = m.items.booking;
  assert.deepEqual([b.planned, b.byAi, b.byDefault, b.removed, b.replaced, b.done, b.doneAlready, b.counted], [3, 3, 0, 0, 0, 2, 0, 2], "c1, c6, and c2's default kept by its AI; not c4 (an eval) nor c7 (ours)");
  const c1Days = (Date.parse(one("c1", "booking").done_at) - Date.parse(one("c1", "booking").planned_at)) / DAY;
  assert.equal(b.medianDays, Math.round(((c1Days + 4) / 2) * 10) / 10);
  assert.deepEqual(b.visitors, { before: 4, after: 17.5 }, "medians: (7 + 1) / 2 and (30 + 5) / 2");
  assert.deepEqual(b.signups, { before: 0.5, after: 3 });
  assert.deepEqual(b.payments, { before: 1, after: 3 }, "sums");
  assert.deepEqual(b.paid, { before: { eur: 1000 }, after: { eur: 2600, usd: 500 } });
  const site = m.items.site;
  assert.deepEqual([site.done, site.doneAlready, site.medianDays, site.counted, site.visitors], [1, 1, null, 0, null], "done already: no days, no before and after");
  assert.deepEqual([site.planned, site.byAi, site.byDefault, site.removed, site.replaced], [2, 1, 1, 0, 1]);
  assert.deepEqual([m.items.form.planned, m.items.form.byDefault, m.items.form.removed, m.items.form.replaced], [1, 1, 0, 1], "c2's default, replaced when its AI wrote a plan: not dropped");
  assert.equal(m.items.phone.removed, 0);
  assert.deepEqual([m.items.phone.done, m.items.phone.counted], [1, 0], "cut: not counted");
  assert.ok(m.items.phone.byAi >= 1);
  assert.equal(m.since, at(90));
  assert.deepEqual([median([]), median([3]), median([1, 9, 2]), median([4, 1, 3, 2])], [null, 3, 2, 2.5]);
  // The page
  const html = measureHTML(m);
  assert.match(html, /The numbers are small: read them, don't chase them/);
  assert.match(html, /<td>booking<\/td><td class="n">3<\/td><td class="n">3<\/td><td class="n">0<\/td>/);
  assert.match(html, /<td>form<\/td><td class="n">1<\/td><td class="n">0<\/td><td class="n">1<\/td><td class="n">0<\/td><td class="n">1<\/td>/, "form: replaced, not dropped");
  assert.ok(html.includes("4 → 17.5") && html.includes("€10.00 → €26.00 + $5.00"), html.slice(0, 400));
  assert.match(html, /median company/);
  assert.match(html, /summed over the companies/);
  assert.match(measureHTML(null), /Not available/);
  assert.match(measureHTML({ ...m, on: false }), /migration 0209/);
  assert.equal(measureHTML(undefined), "");
  assert.ok(adminSetupHTML(null, m).includes("<h2>Measured</h2>"));
  assert.ok(!adminSetupHTML(null).includes("Measured"), "not asked: not shown");
  // The route: admin-only and audited like /admin/api/setup, without our emails
  const admin = readFileSync(join(ROOT, "src/platform/admin.ts"), "utf8");
  assert.match(admin, /path === "\/admin\/api\/setup\/measure" && method === "GET"\) \{\n\s+await audit\(env, actor, request\);\n\s+const r = await measureReport\(env\.DB, \{ leaveOut: await ourEmails\(env\) \}\)/);
  assert.ok(admin.indexOf("/admin/api/setup/measure") > admin.indexOf("const actor"), "after the admin check");
  // The job: once a day in the hourly cron
  assert.match(readFileSync(join(ROOT, "src/worker.ts"), "utf8"), /getUTCHours\(\) === 6\) ctx\.waitUntil\(measureSetup\(env\)/);
});

await test("the account export has the rows; the company's delete for good removes them (and only its)", async () => {
  // (the company's object: its file index, and its documents not asked here)
  const files = fileObjects(DB);
  const COMPANY_DO = { idFromName: (n: string) => n, get: (id: string) => ({ ...files.door(id), accountExport: async () => ({}) }) };
  const out = await buildExport({ DB, COMPANY_DO } as any, "u6", NOW);
  const c6 = (out.companies as any[]).find((c) => c.company.id === "c6");
  assert.deepEqual(
    c6.setupItems.map((r: any) => [r.item, r.source]),
    [
      ["phone", "founder"],
      ["booking", "routine"]
    ]
  );
  assert.equal(JSON.stringify(out).includes("c1"), false, "only the account's own companies");
  // The delete for good: in the batch that deletes the company row (forgetSetupItemsWith), only its rows
  const del = await forgetSetupItemsWith(DB, "c6");
  assert.equal(del.length, 1);
  await DB.batch([...del, DB.prepare(`DELETE FROM "company" WHERE id = ?`).bind("c6")]);
  assert.deepEqual(rowsOf("c6"), []);
  assert.ok(rowsOf("c1").length > 0, "another company's stay");
  assert.deepEqual(await forgetSetupItemsWith(fakeD1(migrated("0209")).DB, "c6"), [], "before 0209: nothing in the batch, the delete goes on");
  const companies = readFileSync(join(ROOT, "src/platform/companies.ts"), "utf8");
  assert.match(companies, /const setupItems = await forgetSetupItemsWith\(env\.DB, companyId\)[^]*?await env\.DB\.batch\(\[\n\s+env\.DB\.prepare\(`DELETE FROM "company" WHERE id = \? AND user_id = \?`\)[^\]]*?\.\.\.setupItems\n\s+\]\);/);
  // The eval companies' deletes (admin.ts): the undo of a failed eval-init and DELETE /admin/api/eval/company/<id>
  const admin = readFileSync(join(ROOT, "src/platform/admin.ts"), "utf8");
  assert.match(admin, /await forgetSetupItems\(env\.DB, id\)\.catch\(\(\) => \{\}\);\n\s+await env\.DB\.batch\(\[\n\s+env\.DB\.prepare\(`DELETE FROM "company" WHERE id = \? AND user_id IN/);
  assert.match(admin, /await forgetSetupItems\(env\.DB, row\.id\)/);
  // Not moved with moveToCompany: the before and after are the old company's
  assert.ok(!readFileSync(join(ROOT, "src/mcp/mcp-move-company.ts"), "utf8").includes("setup_item"));
});

await test("a company deleted while a save or a run is under way gets no row again: a new row needs the company there", async () => {
  founder("u8", "c8");
  // The company row goes between the plan's read and the write (its delete's batch)
  const racing = fakeD1(main, { beforeBatch: () => main.exec(`DELETE FROM setup_item WHERE company_id = 'c8'; DELETE FROM "company" WHERE id = 'c8'`) });
  await recordPlan(racing.DB, "c8", "founder", NOW);
  assert.equal(racing.seen.batches, 1, "it wrote");
  assert.deepEqual(rowsOf("c8"), [], "no row for a company that is gone");
  // The job: the same
  founder("u10", "c10");
  const job = fakeD1(main, { beforeBatch: () => main.exec(`DELETE FROM "company" WHERE id = 'c10'`) });
  await measureSetup({ DB: job.DB }, { now: NOW });
  assert.deepEqual(rowsOf("c10"), []);
  assert.ok(rowsOf("c1").length > 0);
});

await test("a fact source that fails: the job writes nothing for those companies that day (not \"not done\"); savePlan records the plan alone", async () => {
  founder("u11", "c11");
  main.exec(`UPDATE "company" SET last_used_at = '${at(0)}' WHERE id = 'c11'`);
  const errors: string[] = [];
  const was = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  try {
    const down = fakeD1(main, { fail: /FROM company_app/ });
    const r = (await measureSetup({ DB: down.DB }, { now: NOW }))!;
    assert.equal(r.skipped, 1);
    assert.equal(down.seen.batches, 0, "nothing written");
    assert.deepEqual(rowsOf("c11"), [], "c11's default not recorded today");
    assert.ok(errors.some((e) => /setup measure facts not read/.test(e)));
    // savePlan: the plan recorded without facts (was_open not known yet: 0)
    assert.deepEqual(await savePlan(down.DB, "c11", ["site", "form"], "founder", NOW), { ok: true });
    assert.deepEqual(rowsOf("c11").map((r) => [r.item, r.was_open, r.done_at]), [["site", 0, null], ["form", 0, null]]);
    // The next day with the source back: open seen
    await measureSetup({ DB }, { now: NOW + DAY });
    assert.deepEqual(rowsOf("c11").map((r) => r.was_open), [1, 1]);
  } finally {
    console.error = was;
  }
});

await test("planned and done the same day: done after it was planned, in the days to done", async () => {
  founder("u12", "c12");
  main.exec(`UPDATE "company" SET last_used_at = '${at(0)}' WHERE id = 'c12'`);
  await savePlan(DB, "c12", ["support"], "founder", NOW);
  assert.equal(one("c12", "support").was_open, 1, "not there when planned");
  put("company_app", { company_id: "c12", name: "support", live: 1 });
  await measureSetup({ DB }, { now: NOW + 3 * 3600_000 });
  assert.deepEqual([one("c12", "support").done_at, one("c12", "support").was_open], [new Date(NOW + 3 * 3600_000).toISOString(), 1]);
  const m = await measureReport(DB);
  assert.deepEqual([m.items.support.done, m.items.support.doneAlready, m.items.support.medianDays], [1, 0, 0.1]);
});

console.log(`\n${passed} passed, ${failed} failed (the ${AROUND_DAYS} days before and after)`);
if (failed) process.exit(1);
