// The region move's logic in Node (region-move.ts, region-move-object.ts,
// region-move-storage.ts; the same steps in workerd: region-move-workerd-
// test): what status says to run next, the wait, refusals that change
// nothing, the counts' and the R2 lists' comparison, an app object's copy
// started over after an error, the old copy's texts, and the source (the
// move is no MCP tool; the admin route writes the audit).
//
// Run: node scripts/check.mjs region-move
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runRegionMoveStep, filesDiffer, REGION_OLD_KEEP_MS, type MoveWorld } from "../src/platform/region-move";
import { copyHostObject, type HostPort, type ObjectCursor } from "../src/platform/region-move-object";
import { countsDiffer, storageCounts, storageExport, storageImport, storageSchema, type MoveStorage } from "../src/platform/region-move-storage";
import { CompanyMovingError, REGION_MOVE_WAIT_MS, movedAwayError } from "../src/platform/company-region";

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

/** A company row in a D1 stand-in (Node's SQLite) */
function d1(rows: { id: string; slug: string; region?: string | null; moving?: string | null }[]): D1Database {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE "company" (id TEXT PRIMARY KEY, slug TEXT, region TEXT, region_moving_at TEXT)`);
  for (const r of rows) db.prepare(`INSERT INTO "company" VALUES (?, ?, ?, ?)`).run(r.id, r.slug, r.region ?? null, r.moving ?? null);
  const stmt = (q: string, b: unknown[] = []): any => ({
    bind: (...v: unknown[]) => stmt(q, v),
    first: async () => (db.prepare(q).get(...(b as any[])) as any) ?? null,
    run: async () => ({ meta: { changes: Number(db.prepare(q).run(...(b as any[])).changes) } })
  });
  return { prepare: (q: string) => stmt(q), _db: db } as any;
}

/** An object that answers status with a hold and a record */
function world(db: D1Database, answers: Record<string, any>, now = Date.now()): MoveWorld & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    db,
    object: (_id, region) => ({
      regionMove: async (op: string, input: Record<string, unknown>) => {
        calls.push(`${region ?? "old"}:${op}`);
        const a = answers[`${region ?? "old"}:${op}`] ?? answers[op];
        return typeof a === "function" ? a(input) : (a ?? { error: "no answer in this test" });
      }
    }),
    buckets: null,
    canBeEu: true,
    now: () => now
  };
}

await test("an unknown step or company, another region: refused (4xx), nothing asked", async () => {
  const db = d1([{ id: "c-1", slug: "one" }]);
  const w = world(db, {});
  assert.equal((await runRegionMoveStep(w, "teleport", { company: "one" })).status, 404);
  assert.equal((await runRegionMoveStep(w, "status", { company: "nobody" })).status, 404);
  assert.equal((await runRegionMoveStep(w, "status", { company: "one", to: "us" })).status, 400);
  assert.deepEqual(w.calls, []);
});

await test("status: the next step from the row, the hold and the record", async () => {
  const at = Date.now();
  const iso = new Date(at).toISOString();
  const cases: [Parameters<typeof d1>[0][0], any, string | null][] = [
    [{ id: "c-1", slug: "one" }, { hold: null }, "preflight"],
    [{ id: "c-1", slug: "one", moving: iso }, { hold: null }, "abort"],
    [{ id: "c-1", slug: "one" }, { hold: { state: "draining" }, record: { moveId: "m" } }, "drain"],
    [{ id: "c-1", slug: "one" }, { hold: { state: "frozen" }, record: { moveId: "m" } }, "freeze"],
    [{ id: "c-1", slug: "one", moving: iso }, { hold: { state: "frozen" }, record: { moveId: "m" }, objects: { listed: 2 } }, "freeze-objects"],
    [{ id: "c-1", slug: "one", moving: iso }, { hold: { state: "frozen" }, record: { moveId: "m" }, objects: { out: 2 } }, "wait"],
    [{ id: "c-1", slug: "one", moving: new Date(at - REGION_MOVE_WAIT_MS - 1).toISOString() }, { hold: { state: "frozen" }, record: { moveId: "m" }, objects: { out: 2 } }, "copy-company"],
    [{ id: "c-1", slug: "one", moving: new Date(at - REGION_MOVE_WAIT_MS - 1).toISOString() }, { hold: { state: "frozen" }, record: { moveId: "m", company: { done: true } }, objects: { out: 2 } }, "copy-objects"],
    [{ id: "c-1", slug: "one", moving: new Date(at - REGION_MOVE_WAIT_MS - 1).toISOString() }, { hold: { state: "frozen" }, record: { moveId: "m", company: { done: true } }, objects: { copied: 2 } }, "copy-files"],
    [{ id: "c-1", slug: "one", moving: new Date(at - REGION_MOVE_WAIT_MS - 1).toISOString() }, { hold: { state: "frozen" }, record: { moveId: "m", company: { done: true }, files: { done: true } }, objects: { copied: 2 } }, "verify"],
    [{ id: "c-1", slug: "one", moving: new Date(at - REGION_MOVE_WAIT_MS - 1).toISOString() }, { hold: { state: "frozen" }, record: { moveId: "m", company: { done: true }, files: { done: true }, verifiedAt: at }, objects: { verified: 2 } }, "switch"],
    [{ id: "c-1", slug: "one", region: "eu" }, { hold: { state: "moved" }, record: { moveId: "m", switchedAt: at } }, "rearm"],
    [{ id: "c-1", slug: "one", region: "eu" }, { hold: { state: "moved" }, record: { moveId: "m", switchedAt: at, rearmedAt: at } }, null]
  ];
  for (const [row, st, next] of cases) {
    const r = await runRegionMoveStep(world(d1([row]), { "old:status": st }, at), "status", { company: "one" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.next, next, JSON.stringify({ row, st }));
  }
  const done = await runRegionMoveStep(world(d1([{ id: "c-1", slug: "one", region: "eu" }]), { "old:status": { hold: { state: "moved" }, record: { moveId: "m", switchedAt: at, rearmedAt: at } } }, at), "status", { company: "one" });
  assert.equal(done.body.done, true);
  assert.equal(done.body.deleteOldFrom, new Date(at + REGION_OLD_KEEP_MS).toISOString());
});

await test("copy steps wait REGION_MOVE_WAIT_MS from region_moving_at (the constant, the seconds left); switch needs every object verified", async () => {
  const at = Date.now();
  const db = d1([{ id: "c-1", slug: "one", moving: new Date(at - 1000).toISOString() }]);
  for (const s of ["copy-company", "copy-objects", "copy-files", "verify", "switch"]) {
    const r = await runRegionMoveStep(world(db, {}, at), s, { company: "one" });
    assert.equal(r.status, 409, s);
    assert.match(r.body.error, new RegExp(`Waiting ${Math.ceil((REGION_MOVE_WAIT_MS - 1000) / 1000)} s more`));
  }
  const db2 = d1([{ id: "c-1", slug: "one", moving: new Date(at - REGION_MOVE_WAIT_MS - 1).toISOString() }]);
  const r = await runRegionMoveStep(world(db2, { "old:status": { hold: { state: "frozen" }, record: { moveId: "m", verifiedAt: at }, objects: { verified: 3, out: 1 } } }, at), "switch", { company: "one" });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /App objects not verified: 1 out/);
  assert.equal((db2 as any)._db.prepare("SELECT region FROM company").get().region, null);
});

await test("drain refuses before anything changes: the EU object's jurisdiction isn't eu, or it holds data; no bucket router", async () => {
  const db = d1([{ id: "c-1", slug: "one" }]);
  const w = world(db, { "old:status": { hold: null }, "eu:probe": { jurisdiction: null, data: false } });
  const r = await runRegionMoveStep(w, "drain", { company: "one" });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /jurisdiction is null/);
  assert.ok(!w.calls.includes("old:drain"));
  const w2 = world(db, { "old:status": { hold: null }, "eu:probe": { jurisdiction: "eu", data: true } });
  assert.match((await runRegionMoveStep(w2, "drain", { company: "one" })).body.error, /holds data/);
  const w3 = world(db, { "old:status": { hold: null }, "eu:probe": { jurisdiction: "eu", data: false } });
  assert.match((await runRegionMoveStep(w3, "drain", { company: "one" })).body.error, /No EU bucket/);
  assert.ok(!w3.calls.includes("old:drain"));
});

await test("preflight lists every blocker and changes nothing (no namespace in the EU, no bucket router)", async () => {
  const db = d1([{ id: "c-1", slug: "one" }]);
  const w = { ...world(db, {}), canBeEu: false };
  const r = await runRegionMoveStep(w, "preflight", { company: "one" });
  assert.equal(r.body.ok, false);
  assert.equal(r.body.blockers.length, 2);
  assert.deepEqual(w.calls, []);
});

await test("abort after the switch: refused; delete-old before the switch or within a day: refused", async () => {
  const at = Date.now();
  const eu = d1([{ id: "c-1", slug: "one", region: "eu" }]);
  assert.equal((await runRegionMoveStep(world(eu, {}), "abort", { company: "one" })).status, 409);
  const def = d1([{ id: "c-1", slug: "one" }]);
  assert.match((await runRegionMoveStep(world(def, {}), "delete-old", { company: "one" })).body.error, /only runs after the switch/);
  const w = world(eu, { "old:status": { hold: { state: "moved" }, record: { moveId: "m", switchedAt: at - 1000, rearmedAt: at } } }, at);
  assert.match((await runRegionMoveStep(w, "delete-old", { company: "one" })).body.error, /stay until/);
});

await test("counts and R2 lists: what differs, said per table and key", () => {
  const a = { tables: { t: { rows: 2, bytes: 10 }, u: { rows: 1, bytes: 1 } }, kv: 3 };
  assert.deepEqual(countsDiffer(a, structuredClone(a)), []);
  assert.deepEqual(countsDiffer(a, { tables: { t: { rows: 2, bytes: 9 } }, kv: 2 }), ["t: 2 rows (10 bytes), the copy 2 (9)", "u: missing in the copy", "keys: 3, the copy 2"]);
  const o = (key: string, size: number, etag: string) => ({ key, size, etag }) as R2Object;
  const md5 = "0123456789abcdef0123456789abcdef";
  assert.deepEqual(filesDiffer([o("a", 1, md5)], [o("a", 1, md5)]), []);
  assert.deepEqual(filesDiffer([o("a", 1, md5)], [o("a", 2, md5)]), ["a: 1 bytes, the copy 2"]);
  assert.deepEqual(filesDiffer([o("a", 1, md5)], [o("a", 1, md5.replace("0", "f"))]).length, 1);
  // A multipart etag isn't an MD5 of the bytes: only the size counts
  assert.deepEqual(filesDiffer([o("a", 1, md5 + "-2")], [o("a", 1, md5)]), []);
  assert.deepEqual(filesDiffer([o("a", 1, md5)], []), ["a / (none)"]);
});

await test("an app object's copy: an error throws (the caller starts it over from begin); a resumed copy doesn't begin again", async () => {
  let pages = 0;
  const steps: string[] = [];
  const port = (failAt: number): HostPort => ({
    exportPage: async (cursor) => {
      if (!cursor) return { schema: { tables: [{ name: "t" }], others: [], seq: [] }, cursor: 1 };
      if (++pages === failAt) throw new Error("gone");
      return { rows: [{ table: "t", rows: [[cursor]] }], kv: [], cursor: (cursor as number) < 3 ? (cursor as number) + 1 : null };
    },
    importStep: async (b) => {
      steps.push(String(b.phase));
      return b.phase === "finish" ? { tables: { t: { rows: 3, bytes: 3 } }, kv: 0 } : { ok: true };
    },
    counts: async () => ({ tables: { t: { rows: 3, bytes: 3 } }, kv: 0 })
  });
  let saved: ObjectCursor | null = null;
  await assert.rejects(copyHostObject(port(2), null, Date.now() + 10_000, (c) => (saved = c)), /gone/);
  assert.deepEqual(steps, ["begin", "tables", "rows"]);
  steps.length = 0;
  pages = 10;
  const r = await copyHostObject(port(0), saved, Date.now() + 10_000, (c) => (saved = c));
  assert.equal(r.done, true);
  assert.ok(!steps.includes("begin"));
  // Counts that differ at the end: an error
  const bad: HostPort = { ...port(0), counts: async () => ({ tables: { t: { rows: 4, bytes: 4 } }, kv: 0 }) };
  await assert.rejects(copyHostObject(bad, null, Date.now() + 10_000, () => {}), /counts differ/);
});

await test("a company object's storage (Node's SQLite): schema, pages, import and counts; the move's own keys and table stay behind", async () => {
  const mk = (): MoveStorage & { kv: Map<string, unknown> } => {
    const db = new DatabaseSync(":memory:");
    const kv = new Map<string, unknown>();
    const sql = { exec: (q: string, ...b: unknown[]) => { const s = db.prepare(q); const rows = /^\s*(SELECT|PRAGMA|WITH)/i.test(q) ? (s.all(...(b as any[])) as any[]) : (s.run(...(b as any[])), []); return Object.assign(rows, { toArray: () => rows }) as any; } };
    return {
      kv,
      sql: sql as any,
      list: async (o) => {
        const keys = [...kv.keys()].sort().filter((k) => (o.startAfter === undefined || k > o.startAfter) && (!o.prefix || k.startsWith(o.prefix))).slice(0, o.limit);
        return new Map(keys.map((k) => [k, kv.get(k)]));
      },
      put: async (e) => void Object.entries(e).forEach(([k, v]) => kv.set(k, v)),
      get: async (k) => kv.get(k),
      deleteAll: async () => kv.clear(),
      transactionSync: (fn) => fn()
    };
  };
  const a = mk();
  a.sql.exec("CREATE TABLE doc (id INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT)");
  a.sql.exec("CREATE INDEX doc_t ON doc (t)");
  a.sql.exec("CREATE TABLE region_move_object (id INTEGER PRIMARY KEY)");
  for (let i = 0; i < 1100; i++) a.sql.exec("INSERT INTO doc (t) VALUES (?)", "x" + i);
  a.sql.exec("DELETE FROM doc WHERE id = 5");
  await a.put({ companyId: "c-1", "regionMove:state": { state: "frozen" }, z: [1] });
  const b = mk();
  const { schema, cursor } = storageSchema(a);
  assert.deepEqual(schema.tables.map((t) => t.name), ["doc"]);
  await storageImport(b, { phase: "begin", moveId: "m" });
  await storageImport(b, { phase: "tables", moveId: "m", tables: schema.tables });
  let cur: any = cursor;
  let n = 0;
  while (cur) {
    const page = await storageExport(a, cur, 4000);
    if (page.rows.length) await storageImport(b, { phase: "rows", moveId: "m", rows: page.rows });
    if (page.kv.length) await storageImport(b, { phase: "kv", moveId: "m", kv: page.kv });
    cur = page.cursor;
    n++;
  }
  assert.ok(n > 3, `${n} pages`);
  const fin = await storageImport(b, { phase: "finish", moveId: "m", others: schema.others, seq: schema.seq });
  assert.deepEqual(countsDiffer(await storageCounts(a), fin.counts!), []);
  assert.equal(fin.counts!.tables.doc.rows, 1099);
  assert.deepEqual([...b.kv.keys()].sort(), ["companyId", "regionMove:in", "z"]);
  assert.equal((b.sql.exec("SELECT seq FROM sqlite_sequence WHERE name = 'doc'").toArray()[0] as any).seq, 1100);
  assert.equal(b.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'doc_t'").toArray().length, 1);
  // Another move's or no move's data in the new object: begin refuses
  await assert.rejects(storageImport(b, { phase: "begin", moveId: "other" }), /isn't this move's/);
  await assert.rejects(storageImport(mk(), { phase: "rows", moveId: "m", rows: [] }), /begin first/);
});

await test("the old copy's texts: moving (try again in a minute) while frozen, moved after the switch", () => {
  assert.ok(movedAwayError("c-1", { state: "frozen", to: "eu", moveId: "m" }) instanceof CompanyMovingError);
  assert.match(movedAwayError("c-1", { state: "moved", to: "eu", moveId: "m" }).message, /moved to the eu region: refused\. Try again/);
});

await test("the source: the move is operator only (no MCP tool names it), its admin route writes the company's activity", () => {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts")) files.push(p);
    }
  };
  walk(join(ROOT, "src/mcp"));
  for (const f of files) assert.ok(!/region-move|regionMove/.test(readFileSync(f, "utf8")), f);
  const admin = readFileSync(join(ROOT, "src/platform/admin.ts"), "utf8");
  const at = admin.indexOf(`path.startsWith("/admin/api/region-move/")`);
  assert.ok(at > 0);
  const block = admin.slice(at, at + 800);
  assert.match(block, /await audit\(env, actor, request, target\?\.id \?\? null\)/);
  assert.match(block, /companyAdminAudit\(/);
});

await test("the source: the members of CompanyApps and CompanyDO the move reads by name (private there) are still there, as it reads them", () => {
  const apps = readFileSync(join(ROOT, "src/capabilities/hosting/apps.ts"), "utf8");
  for (const m of [
    /\n  private get sql\(\)/,
    /constructor\(private o: AppsHostOptions\)/,
    /\n  readonly moveOut: MoveOut;/,
    /\n  private app\(name: string\): AppRow \| undefined/,
    /\n  private version\(id: string \| null\): VersionRow \| undefined/,
    /\n  private metaOf\(v: VersionRow\): \{ files: string\[\]; serverModules: string\[\]; classes: string\[\]/,
    /\n  private async specFor\(a: AppRow, env: AppEnv, v: VersionRow, cls: string, name: string, script\?: SandboxScript\): Promise<HostSpec>/,
    /\n  private async sandboxCode\(name: string, env: AppEnv, v: VersionRow, companyId: string, script\?: SandboxScript\): Promise<SandboxCode>/,
    /\n  async sweepObjects\(\): Promise<void>/
  ])
    assert.match(apps, m);
  const move = readFileSync(join(ROOT, "src/capabilities/hosting/app-move.ts"), "utf8");
  for (const m of [/\n  get moving\(\): Map<string, number>/, /\n  isMoving\(name: string\)/, /\n  jobNextAt\(\): number \| null/]) assert.match(move, m);
  const co = readFileSync(join(ROOT, "src/platform/company-do.ts"), "utf8");
  for (const m of [/\n  private region\(\): CompanyRegion \| undefined/, /\n  private get apps\(\): CompanyApps/, /\n  private hasApps\(alsoTrashed = false\): boolean/, /\n  private inTrash\(\): boolean/, /\n  private moveHold: RegionMoveHold \| null \| undefined;/, /\n  private moveHoldAlarmGone = false;/])
    assert.match(co, m);
  // While it drains: no cron run or import page starts
  assert.match(co, /runDueCrons: \(\) => \(this\.regionDraining\(\) \?/);
  assert.match(co, /runTasks: \(\) => \(this\.regionDraining\(\) \?/);
  assert.match(co, /if \(this\.regionDraining\(\)\) return \{ wait: 30_000 \};/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
