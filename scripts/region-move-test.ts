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
import { copyHostObject, regionMoveStep, type HostPort, type ObjectCursor, type RegionMoveObjectHost } from "../src/platform/region-move-object";
import { checksumsDiffer, countsDiffer, storageChecksum, storageCounts, storageExport, storageImport, storageSchema, type MoveStorage } from "../src/platform/region-move-storage";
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
  assert.equal((await runRegionMoveStep(w, "status", { company: "one", to: "us" })).status, 400);
  assert.deepEqual(w.calls, []);
  // (no row: status asks the old object whether a move left it there; a read)
  assert.equal((await runRegionMoveStep(w, "status", { company: "nobody" })).status, 404);
  assert.deepEqual(w.calls, ["old:status"]);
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
  assert.deepEqual(filesDiffer([o("a", 1, md5)], []), ["a: not in the copy"]);
  // By key, not by position: one key missing doesn't make every later one differ
  assert.deepEqual(filesDiffer([o("a", 1, md5), o("b", 1, md5), o("c", 1, md5)], [o("a", 1, md5), o("c", 1, md5), o("d", 1, md5)]), ["b: not in the copy", "d: only in the copy"]);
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
  const block = admin.slice(at, at + 1600);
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

// ---------- The review's fixes ----------

/** R2 in memory: list (prefix, startAfter, limit), get, head, put, delete */
function bucket(init: Record<string, { body: string; etag?: string; uploaded?: number }> = {}) {
  const m = new Map<string, { body: Uint8Array; etag: string; uploaded: Date }>();
  const md5ish = (b: Uint8Array) => {
    let h = 0;
    for (const x of b) h = (Math.imul(h, 31) + x) >>> 0;
    return h.toString(16).padStart(32, "0");
  };
  const set = (k: string, body: Uint8Array, etag?: string, uploaded?: number) => m.set(k, { body, etag: etag ?? md5ish(body), uploaded: new Date(uploaded ?? Date.now()) });
  for (const [k, v] of Object.entries(init)) set(k, new TextEncoder().encode(v.body), v.etag, v.uploaded);
  const obj = (k: string) => {
    const v = m.get(k)!;
    return { key: k, size: v.body.length, etag: v.etag, uploaded: v.uploaded, httpMetadata: {}, customMetadata: {} } as any;
  };
  const puts: string[] = [];
  return {
    m,
    puts,
    set,
    list: async (o: { prefix?: string; startAfter?: string; limit?: number; cursor?: string }) => {
      const keys = [...m.keys()].sort().filter((k) => (!o.prefix || k.startsWith(o.prefix)) && (!o.startAfter || k > o.startAfter));
      const page = keys.slice(0, o.limit ?? 1000);
      return { objects: page.map(obj), truncated: page.length < keys.length, cursor: page.length < keys.length ? "c" : undefined };
    },
    head: async (k: string) => (m.has(k) ? obj(k) : null),
    get: async (k: string) => {
      if (!m.has(k)) return null;
      const v = m.get(k)!;
      return { ...obj(k), body: new Blob([v.body]).stream(), text: async () => new TextDecoder().decode(v.body) };
    },
    put: async (k: string, body: ReadableStream | string) => {
      const bytes = typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(await new Response(body).arrayBuffer());
      puts.push(k);
      set(k, bytes);
    },
    delete: async (k: string | string[]) => void (Array.isArray(k) ? k : [k]).forEach((x) => m.delete(x))
  } as any;
}

/** Node's SQLite as a Durable Object's storage, for regionMoveStep */
function nodeStorage() {
  const db = new DatabaseSync(":memory:");
  const kv = new Map<string, unknown>();
  let alarm: number | null = null;
  const sql = {
    exec: (q: string, ...b: unknown[]) => {
      const s = db.prepare(q);
      const rows = /^\s*(SELECT|PRAGMA|WITH)/i.test(q) ? (s.all(...(b as any[])) as any[]) : (s.run(...(b as any[])), []);
      return Object.assign(rows, { toArray: () => rows, one: () => rows[0] }) as any;
    }
  };
  const storage = {
    sql,
    get: async (k: string) => kv.get(k),
    put: async (k: any, v?: unknown) => (typeof k === "string" ? void kv.set(k, v) : void Object.entries(k).forEach(([a, x]) => kv.set(a, x))),
    delete: async (k: string) => kv.delete(k),
    list: async (o: { startAfter?: string; limit?: number; prefix?: string }) => {
      const keys = [...kv.keys()].sort().filter((k) => (o.startAfter === undefined || k > o.startAfter) && (!o.prefix || k.startsWith(o.prefix))).slice(0, o.limit);
      return new Map(keys.map((k) => [k, kv.get(k)]));
    },
    deleteAll: async () => kv.clear(),
    transactionSync: (fn: () => unknown) => fn(),
    getAlarm: async () => alarm,
    setAlarm: async (t: number) => void (alarm = t),
    deleteAlarm: async () => void (alarm = null)
  };
  return { db, kv, storage, sql };
}

function objectHost(o: { region?: "eu" | null; check?: () => any } = {}) {
  const s = nodeStorage();
  let hold: any = null;
  const h: RegionMoveObjectHost = {
    ctx: { id: { name: "c-1" }, storage: s.storage, waitUntil: () => {} } as any,
    env: {} as any,
    region: o.region ?? null,
    apps: () => ({ check: o.check ?? (() => ({ blockers: [], cronRuns: 0, importPages: 0, sweeps: 0, restorePoints: [] })), sweep: async () => {}, spec: async () => ({ error: "none" }), key: () => null }) as any,
    hasApps: () => !!o.check,
    hold: () => hold,
    setHold: async (x) => void (hold = x),
    trashed: () => false
  };
  return { h, s, hold: () => hold };
}

await test("must-fix 1: switched in D1 but the old object never told (the call failed): status says switch, not done; switch tells it; then rearm, done only after", async () => {
  const at = Date.now();
  const db = d1([{ id: "c-1", slug: "one", region: "eu" }]);
  let hold: any = { state: "frozen", to: "eu", moveId: "m" };
  let rec: any = { moveId: "m", verifiedAt: at - 5000, switchingAt: at - 1000 };
  const w = world(db, {
    "old:status": () => ({ hold, record: rec, objects: { verified: 1 } }),
    "old:switched": (i: any) => {
      assert.equal(i.moveId, "m");
      hold = { ...hold, state: "moved" };
      rec = { ...rec, switchedAt: i.at };
      return { ok: true };
    }
  }, at);
  let s = await runRegionMoveStep(w, "status", { company: "one" });
  assert.equal(s.body.next, "switch");
  assert.equal(s.body.done, false);
  const sw = await runRegionMoveStep(w, "switch", { company: "one" });
  assert.equal(sw.status, 200, JSON.stringify(sw.body));
  assert.equal(sw.body.told, true);
  assert.equal(rec.switchedAt, at - 1000, "the time the switch began, saved before the D1 update");
  assert.ok(w.calls.includes("old:switched"));
  s = await runRegionMoveStep(w, "status", { company: "one" });
  assert.equal(s.body.next, "rearm");
  assert.equal(s.body.done, false);
  // Moved, but rearm never ran (no switchedAt either): not done
  const w2 = world(db, { "old:status": { hold: { state: "moved" }, record: { moveId: "m" } } }, at);
  const s2 = await runRegionMoveStep(w2, "status", { company: "one" });
  assert.equal(s2.body.next, "rearm");
  assert.equal(s2.body.done, false);
  // And switch itself saves switchingAt before it changes the row
  const db3 = d1([{ id: "c-1", slug: "one", moving: new Date(at - REGION_MOVE_WAIT_MS - 1).toISOString() }]);
  const order: string[] = [];
  const w3 = world(db3, {
    "old:status": { hold: { state: "frozen" }, record: { moveId: "m", verifiedAt: at, near: { regions: 1, errors: [] } }, objects: {} },
    "eu:near": () => (order.push("near"), { ok: true }),
    "old:record": (i: any) => (order.push("record " + Object.keys(i.set).join()), { record: {} }),
    "old:switched": () => (order.push("switched"), { ok: true })
  }, at);
  assert.equal((await runRegionMoveStep(w3, "switch", { company: "one" })).status, 200);
  assert.deepEqual(order, ["near", "record switchingAt", "switched"]);
});

await test("must-fix 2: switch refuses while a region near visitors didn't confirm the forget (status: freeze again); the new copy's record numbers go on past the old ones", async () => {
  const at = Date.now();
  const db = d1([{ id: "c-1", slug: "one", moving: new Date(at - REGION_MOVE_WAIT_MS - 1).toISOString() }]);
  const st = { hold: { state: "frozen" }, record: { moveId: "m", company: { done: true }, files: { done: true }, verifiedAt: at, near: { regions: 2, errors: ["weur: timed out"] } }, objects: { verified: 1 } };
  const w = world(db, { "old:status": st }, at);
  const r = await runRegionMoveStep(w, "switch", { company: "one" });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /didn't confirm.*weur: timed out.*Run freeze again/);
  assert.ok(!w.calls.includes("eu:near"));
  assert.equal((db as any)._db.prepare("SELECT region FROM company").get().region, null);
  assert.equal((await runRegionMoveStep(world(db, { "old:status": st }, at), "status", { company: "one" })).body.next, "freeze");
  // The new copy's near step: numbers kept and one up, no stamp, no copies;
  // who was told and what was owed emptied; restore points gone (not copied)
  const { h, s } = objectHost({ region: "eu" });
  s.sql.exec("CREATE TABLE app_near (app TEXT, env TEXT, n INTEGER, stamp TEXT, code TEXT, files TEXT, PRIMARY KEY (app, env))");
  s.sql.exec("CREATE TABLE app_region (region TEXT, app TEXT, env TEXT, stamp TEXT, at INTEGER)");
  s.sql.exec("CREATE TABLE app_near_owed (id INTEGER PRIMARY KEY, changes INTEGER)");
  s.sql.exec("CREATE TABLE app_code_old (id TEXT, app TEXT, env TEXT, at INTEGER, tried INTEGER)");
  s.sql.exec("CREATE TABLE app_script_run (id TEXT PRIMARY KEY, backup_id TEXT)");
  s.sql.exec("INSERT INTO app_near VALUES ('web', 'production', 41, 'st-41', 'code-1', 'files-1')");
  s.sql.exec("INSERT INTO app_region VALUES ('weur', 'web', 'production', 'st-41', 1)");
  s.sql.exec("INSERT INTO app_near_owed VALUES (1, 3)");
  s.sql.exec("INSERT INTO app_script_run VALUES ('r1', 'b1')");
  await s.storage.put("regionMove:in", "m");
  assert.deepEqual(await regionMoveStep(h, "near", { companyId: "c-1", moveId: "m", to: "eu" }), { ok: true });
  assert.deepEqual({ ...s.sql.exec("SELECT n, stamp, code, files FROM app_near").toArray()[0] }, { n: 42, stamp: "", code: null, files: null });
  assert.equal(s.sql.exec("SELECT COUNT(*) AS n FROM app_region").toArray()[0].n, 0);
  assert.equal(s.sql.exec("SELECT COUNT(*) AS n FROM app_near_owed").toArray()[0].n, 0);
  assert.equal(s.sql.exec("SELECT backup_id FROM app_script_run").toArray()[0].backup_id, null);
  // (a region holding record 41 from the old copy takes the new one: its next is 43)
});

await test("must-fix 3: delete-old refuses an old key written after the freeze unless the EU copy has it as it is; one from before goes", async () => {
  const at = Date.now();
  const frozenAt = at - 30 * 3600_000;
  const switchedAt = at - 26 * 3600_000;
  const db = d1([{ id: "c-1", slug: "one", region: "eu" }]);
  const from = bucket({
    "c-1/early.txt": { body: "early", uploaded: frozenAt - 60_000 },
    "c-1/late.txt": { body: "late write", uploaded: frozenAt + 10_000 }
  });
  const to = bucket({ "c-1/early.txt": { body: "early" } });
  const answers = { "old:status": { hold: { state: "moved" }, record: { moveId: "m", frozenAt, switchedAt, rearmedAt: switchedAt } }, "old:delete-old": { ok: true, left: 0 } };
  const w = { ...world(db, answers, at), buckets: { from, to } };
  const r = await runRegionMoveStep(w, "delete-old", { company: "one" });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /written after the freeze.*c-1\/late\.txt/);
  assert.ok(!r.body.error.includes("early"));
  assert.equal(from.m.size, 2, "nothing deleted");
  // In the EU copy with the same bytes: deleted with the rest
  to.set("c-1/late.txt", from.m.get("c-1/late.txt").body, from.m.get("c-1/late.txt").etag);
  const r2 = await runRegionMoveStep({ ...world(db, answers, at), buckets: { from, to } }, "delete-old", { company: "one" });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(from.m.size, 0);
});

await test("should-fix 5 and 10: copy-files runs again without refusing (keys with the same size and etag skipped, a different one copied again), a byte cap per call", async () => {
  const at = Date.now();
  const db = d1([{ id: "c-1", slug: "one", moving: new Date(at - REGION_MOVE_WAIT_MS - 1).toISOString() }]);
  const files: Record<string, { body: string }> = {};
  for (let i = 0; i < 10; i++) files[`c-1/f${i}`] = { body: "x".repeat(100 + i) };
  const from = bucket(files);
  const to = bucket({ "c-1/f0": { body: "x".repeat(100) }, "c-1/f1": { body: "y".repeat(101) } });
  let rec: any = { moveId: "m" };
  const answers = {
    "old:status": () => ({ hold: { state: "frozen" }, record: rec }),
    "old:record": (i: any) => ((rec = { ...rec, ...i.set }), { record: rec })
  };
  const r = await runRegionMoveStep({ ...world(db, answers, at), buckets: { from, to } }, "copy-files", { company: "one" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.done, true);
  assert.equal(r.body.keys, 10);
  assert.equal(r.body.skipped, 1, "f0 the same; f1 differs: copied");
  assert.ok(!to.puts.includes("c-1/f0"));
  assert.ok(to.puts.includes("c-1/f1"));
  assert.equal(new TextDecoder().decode(to.m.get("c-1/f1").body), "x".repeat(101));
  // The byte cap: a call stops after its group that passed it, and the next goes on from there
  const { MOVE_STEP } = await import("../src/platform/region-move");
  const was = MOVE_STEP.r2BytesPerStep;
  (MOVE_STEP as any).r2BytesPerStep = 1;
  try {
    rec = { moveId: "m" };
    const to2 = bucket();
    let calls = 0;
    for (;;) {
      const x = await runRegionMoveStep({ ...world(db, answers, at), buckets: { from, to: to2 } }, "copy-files", { company: "one" });
      assert.equal(x.status, 200, JSON.stringify(x.body));
      calls++;
      if (x.body.done) break;
      assert.ok(calls < 20);
    }
    assert.ok(calls >= 2, `${calls} calls`);
    assert.equal(to2.m.size, 10);
    assert.equal(rec.files.keys, 10);
  } finally {
    (MOVE_STEP as any).r2BytesPerStep = was;
  }
});

await test("should-fix 6: a checksum per table and of the keys sees a value changed to one of the same length; paged", async () => {
  const mk = () => {
    const s = nodeStorage();
    s.sql.exec("CREATE TABLE doc (id INTEGER PRIMARY KEY, t TEXT, b BLOB)");
    s.sql.exec("CREATE TABLE pair (a TEXT, b TEXT, PRIMARY KEY (a, b)) WITHOUT ROWID");
    for (let i = 0; i < 1200; i++) s.sql.exec("INSERT INTO doc VALUES (?, ?, ?)", i, "row " + i, new Uint8Array([i % 256]));
    for (let i = 0; i < 30; i++) s.sql.exec("INSERT INTO pair VALUES (?, ?)", "a" + i, "b" + i);
    s.kv.set("k", { a: 1, list: [1, 2] });
    s.kv.set("regionMove:record", { moveId: "m" });
    return s;
  };
  const full = async (st: any, page?: number) => {
    let r = await storageChecksum(st, null, page);
    let n = 1;
    while (r.cursor) {
      r = await storageChecksum(st, r.cursor, page);
      n++;
    }
    return { sums: r.sums, n };
  };
  const a = mk();
  const b = mk();
  b.kv.set("regionMove:in", "m");
  const x = await full(a.storage as any);
  const y = await full(b.storage as any, 300);
  assert.ok(y.n > 3, `${y.n} pages`);
  assert.deepEqual(Object.keys(x.sums).sort(), ["doc", "kv", "pair"]);
  assert.deepEqual(checksumsDiffer(x.sums, y.sums), [], "the same data (the move's own keys left out), in pages or not");
  b.sql.exec("UPDATE doc SET t = 'row X' WHERE id = 7");
  assert.deepEqual(checksumsDiffer(x.sums, (await full(b.storage as any)).sums), ["doc"]);
  b.sql.exec("UPDATE doc SET t = 'row 7' WHERE id = 7");
  b.kv.set("k", { a: 2, list: [1, 2] });
  assert.deepEqual(checksumsDiffer(x.sums, (await full(b.storage as any)).sums), ["kv"]);
  // Counts can't see either
  assert.deepEqual(countsDiffer(await storageCounts(a.storage as any), await storageCounts(b.storage as any)), []);
});

await test("should-fix 10: the keys' export stops at maxBytes too; a page imported twice is the same rows (a copy resumes, no restart)", async () => {
  const a = nodeStorage();
  a.sql.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  for (let i = 0; i < 50; i++) a.sql.exec("INSERT INTO t VALUES (?, ?)", i, "v" + i);
  for (let i = 0; i < 10; i++) a.kv.set("big" + i, "z".repeat(50_000));
  const st = a.storage as unknown as MoveStorage;
  const { schema, cursor } = storageSchema(st);
  let cur: any = cursor;
  let kvPages = 0;
  const b = nodeStorage();
  const bs = b.storage as unknown as MoveStorage;
  await storageImport(bs, { phase: "begin", moveId: "m" });
  await storageImport(bs, { phase: "tables", moveId: "m", tables: schema.tables });
  while (cur) {
    const page = await storageExport(st, cur, 150_000);
    if (page.kv.length) {
      kvPages++;
      assert.ok(page.kv.length <= 2, `${page.kv.length} keys of 100 kB in a page of 150 kB`);
      await storageImport(bs, { phase: "kv", moveId: "m", kv: page.kv });
    }
    if (page.rows.length) {
      await storageImport(bs, { phase: "rows", moveId: "m", rows: page.rows });
      // The same page again (its answer lost): no UNIQUE error, the same rows
      await storageImport(bs, { phase: "rows", moveId: "m", rows: page.rows });
    }
    cur = page.cursor;
  }
  assert.ok(kvPages >= 5, `${kvPages} pages of keys`);
  const fin = await storageImport(bs, { phase: "finish", moveId: "m", others: schema.others, seq: schema.seq });
  assert.deepEqual(countsDiffer(await storageCounts(st), fin.counts!), []);
});

await test("should-fix 10: copy-company resumes after a failed page (from the last saved cursor, no new begin); an error at the end starts over", async () => {
  const at = Date.now();
  const db = d1([{ id: "c-1", slug: "one", moving: new Date(at - REGION_MOVE_WAIT_MS - 1).toISOString() }]);
  let rec: any = { moveId: "m" };
  let fail = 2;
  const imports: string[] = [];
  const answers = {
    "old:status": () => ({ hold: { state: "frozen" }, record: rec }),
    "old:record": (i: any) => ((rec = { ...rec, ...i.set }), { record: rec }),
    "old:export": (i: any) => (i.cursor === null ? { schema: { tables: [], others: [], seq: [] }, cursor: 1 } : { rows: [{ table: "t", rows: [[i.cursor]] }], kv: [], cursor: i.cursor < 4 ? i.cursor + 1 : null }),
    "eu:import": (i: any) => {
      imports.push(i.step.phase);
      if (i.step.phase === "rows" && --fail === 0) return { error: "network" };
      return i.step.phase === "finish" ? { ok: true, counts: { tables: {}, kv: 0 } } : { ok: true };
    },
    "old:counts": { counts: { tables: {}, kv: 0 } }
  };
  const r1 = await runRegionMoveStep(world(db, answers, at), "copy-company", { company: "one" });
  assert.equal(r1.status, 409);
  assert.match(r1.body.error, /resumes next time/);
  assert.equal(rec.company.cursor, 2);
  imports.length = 0;
  const r2 = await runRegionMoveStep(world(db, answers, at), "copy-company", { company: "one" });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.ok(!imports.includes("begin"));
  assert.deepEqual(imports, ["rows", "rows", "rows", "finish"]);
  // pageBytes asked of the export: never above one page's limit
  let asked = 0;
  rec = { moveId: "m" };
  const w = world(db, { ...answers, "old:export": (i: any) => ((asked = Math.max(asked, Number(i.maxBytes) || 0)), (answers as any)["old:export"](i)), "eu:import": { ok: true, counts: { tables: {}, kv: 0 } } }, at);
  await runRegionMoveStep(w, "copy-company", { company: "one", pageBytes: 1e12 });
  assert.equal(asked, 2_000_000);
});

await test("should-fix 4: live restore points stop the preflight and the drain (unless dropped); should-fix 9: a drain that doesn't end is undone", async () => {
  const at = Date.now();
  const points = [{ app: "web", run: "run-1", startedAt: new Date(at - 3600_000).toISOString() }];
  const check = { blockers: [], cronRuns: 0, importPages: 0, sweeps: 0, restorePoints: points };
  const { h, hold } = objectHost({ check: () => check });
  const r = await regionMoveStep(h, "drain", { companyId: "c-1", moveId: "m", to: "eu" });
  assert.match(String(r.error), /1 restore point\(s\).*web: run run-1.*dropRestorePoints/);
  assert.equal(hold(), null, "nothing changed");
  // Dropped: drains; something still runs past drainMaxMs: undone, crons on again
  const busy = { ...check, cronRuns: 1 };
  const o = objectHost({ check: () => busy });
  const d1r = await regionMoveStep(o.h, "drain", { companyId: "c-1", moveId: "m", to: "eu", dropRestorePoints: true });
  assert.equal(d1r.ready, false);
  assert.equal(o.hold()?.state, "draining");
  const rec = (await o.s.storage.get("regionMove:record")) as any;
  await o.s.storage.put("regionMove:record", { ...rec, startedAt: Date.now() - 31 * 60_000 });
  const d2 = await regionMoveStep(o.h, "drain", { companyId: "c-1", moveId: "m", to: "eu" });
  assert.match(String(d2.error), /Not drained within 30 minutes: the drain is undone/);
  assert.equal(o.hold(), null);
  assert.equal(await o.s.storage.get("regionMove:record"), undefined);
  assert.ok((await o.s.storage.getAlarm())! > 0, "its alarm runs what came due");
  // A new blocker while draining: undone at once
  const b = { ...check, restorePoints: [], blockers: ["An app is being moved to another company."], cronRuns: 1 };
  const o2 = objectHost({ check: () => (o2calls++ < 2 ? { ...b, blockers: [] } : b) });
  let o2calls = 0;
  await regionMoveStep(o2.h, "drain", { companyId: "c-1", moveId: "m", to: "eu" });
  assert.equal(o2.hold()?.state, "draining");
  const d3 = await regionMoveStep(o2.h, "drain", { companyId: "c-1", moveId: "m", to: "eu" });
  assert.match(String(d3.error), /being moved to another company.*the drain is undone/);
  assert.equal(o2.hold(), null);
  // The admin side's preflight lists them too
  const db = d1([{ id: "c-1", slug: "one" }]);
  const pw = { ...world(db, { "old:probe": { hold: null, jurisdiction: null }, "eu:probe": { jurisdiction: "eu", data: false }, "old:sizes": { ...check, counts: {}, objects: [], cannot: [] } }), buckets: { from: bucket(), to: bucket() } };
  const pf = await runRegionMoveStep(pw, "preflight", { company: "one" });
  assert.equal(pf.body.ok, false);
  assert.match(pf.body.blockers.join(" "), /restore point/);
  const pf2 = await runRegionMoveStep(pw, "preflight", { company: "one", dropRestorePoints: true });
  assert.equal(pf2.body.ok, true, JSON.stringify(pf2.body.blockers));
});

await test("should-fix 8: a company in the trash or deleted after the switch: status and delete-old find it (its old copies still go); other steps don't", async () => {
  const at = Date.now();
  const db = d1([]);
  (db as any)._db.exec(`CREATE TABLE company_trash (company_id TEXT PRIMARY KEY, company TEXT)`);
  (db as any)._db.prepare(`INSERT INTO company_trash VALUES ('c-9', ?)`).run(JSON.stringify({ id: "c-9", slug: "nine" }));
  const switchedAt = at - 26 * 3600_000;
  const answers = { "old:status": { hold: { state: "moved", to: "eu", moveId: "m" }, record: { moveId: "m", switchedAt, frozenAt: switchedAt - 1000 } }, "old:delete-old": { ok: true, left: 0 } };
  const w = { ...world(db, answers, at), buckets: { from: bucket({ "c-9/a": { body: "a", uploaded: switchedAt - 5000 } }), to: bucket() } };
  const s = await runRegionMoveStep(w, "status", { company: "nine" });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(s.body.gone, true);
  assert.equal(s.body.company, "c-9");
  assert.equal(s.body.next, null, "no rearm for a company that isn't there");
  const d = await runRegionMoveStep(w, "delete-old", { company: "nine" });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.equal(w.buckets.from.m.size, 0);
  // Deleted (not in the trash either): by its id, as the old object's hold says
  const gone = await runRegionMoveStep(world(d1([]), answers, at), "status", { company: "c-5" });
  assert.equal(gone.body.gone, true);
  assert.equal((await runRegionMoveStep(world(d1([]), answers, at), "abort", { company: "c-5" })).status, 404);
  // An object without a move: not found
  assert.equal((await runRegionMoveStep(world(d1([]), { "old:status": { hold: null } }, at), "status", { company: "c-6" })).status, 404);
});

await test("should-fix 7: an app object's arm without an alarm takes the one it kept at out (host_moved.alarm_at)", () => {
  const src = readFileSync(join(ROOT, "src/capabilities/hosting/app-host.ts"), "utf8");
  const at = src.indexOf('if (op === "arm") {');
  const block = src.slice(at, at + 700);
  assert.match(block, /if \(arg\.alarm == null\) at = Number\(\(st\.sql\.exec\("SELECT alarm_at FROM host_moved"\)/);
  assert.ok(block.indexOf("SELECT alarm_at FROM host_moved") < block.indexOf('DELETE FROM host_moved'), "read before the row goes");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
