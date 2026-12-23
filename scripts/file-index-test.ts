// Checks for the file index in each company's Durable Object and its totals
// in D1 (src/capabilities/files/file-index.ts, file-total.ts):
//   node scripts/check.mjs file-index
// - the object decides: every write through ScopedFiles is one call to it
//   (the quota check and the row), reads come from it; D1's own file_object
//   is gone (migration 0153), file_total stays
// - the object writes its count and bytes to file_total when they change:
//   in the background, one write at a time with what it holds then, again
//   after a write that failed (with the next change, or when it wakes);
//   not again when D1 has them
// - the same numbers as D1's triggers on file_object computed (0120): random
//   writes on three companies, each object's rows replayed into an old D1
//   with the triggers, file_total compared after every round
// - the admin's backfill, check (read only, against D1's frozen file_object)
//   and reconcile of a company of any size, in bounded calls
// - a deleted company: an empty index that takes nothing, no tables; an
//   object that doesn't know its company; another company's object
// - what the move left in an object (its mode, redo): reported, not used
// - reconcile, a copy to another company (the move tool) and the trash
// - a range walks the key (one lower bound)
// D1 and the objects' SQLite are Node's SQLite; R2 is in memory.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { ScopedFiles, FILE_FREE_BYTES, moveObject, trashFileKey, appFilesSize, usedBytes } from "../src/capabilities/files/files";
import { fileTrashHandler } from "../src/capabilities/files/files-api";
import { reconcileFileUsage, reconcileFilesPages, copyAppFilesPage, COPY_AT_ONCE, COPY_PAGE_BYTES } from "../src/capabilities/files/files-cron";
import { fileIndex, prefixEnd, lowerBound, rangeSql } from "../src/capabilities/files/file-index";
import { fileTotalsBackfill, fileTotalsCheck } from "../src/capabilities/files/file-index-cold";
import { fileObjects } from "./file-index-fakes";

let failures = 0;
function ok(cond: unknown, msg: string, detail?: unknown) {
  console.log((cond ? "  ok   " : "  FAIL ") + msg);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log("       " + String(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 800));
  }
}

// ---------- Fakes ----------

class FakeR2 {
  objects = new Map<string, { bytes: Uint8Array; contentType?: string; uploaded: Date }>();
  private meta(key: string, o: { bytes: Uint8Array; contentType?: string; uploaded: Date }) {
    return { key, size: o.bytes.byteLength, uploaded: o.uploaded, httpMetadata: { contentType: o.contentType } };
  }
  async head(key: string) {
    const o = this.objects.get(key);
    return o ? this.meta(key, o) : null;
  }
  async get(key: string) {
    const o = this.objects.get(key);
    return o ? { ...this.meta(key, o), body: new Response(o.bytes).body! } : null;
  }
  async put(key: string, value: any, opts?: { httpMetadata?: { contentType?: string }; onlyIf?: Headers }) {
    if (opts?.onlyIf?.get("If-None-Match") === "*" && this.objects.has(key)) return null;
    let bytes: Uint8Array;
    if (typeof value === "string") bytes = new TextEncoder().encode(value);
    else if (value instanceof Uint8Array) bytes = value.slice();
    else bytes = new Uint8Array(await new Response(value).arrayBuffer());
    const o = { bytes, contentType: opts?.httpMetadata?.contentType, uploaded: new Date() };
    this.objects.set(key, o);
    return this.meta(key, o);
  }
  async list(opts: { prefix?: string; limit?: number; cursor?: string; startAfter?: string } = {}) {
    const prefix = opts.prefix || "";
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix) && k > (opts.startAfter || "")).sort();
    const start = Number(opts.cursor || 0);
    const limit = Math.min(opts.limit || 1000, 1000);
    const page = keys.slice(start, start + limit).map((k) => this.meta(k, this.objects.get(k)!));
    const truncated = start + limit < keys.length;
    return { objects: page, truncated, ...(truncated ? { cursor: String(start + limit) } : {}), delimitedPrefixes: [] };
  }
  async delete(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.objects.delete(k);
  }
}

/** D1 on Node's SQLite as it is after migration 0153 (file_total, file_cleanup
 *  and file_reconcile; no file_object, no triggers): each statement waits a
 *  tick (other work runs in between, as over the network). old: before 0153. */
function d1(o: { old?: boolean } = {}) {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE company (id TEXT, slug TEXT, name TEXT, user_id TEXT);
    CREATE TABLE company_usage (company_id TEXT, month TEXT, app TEXT, metric TEXT, amount REAL, updated_at TEXT);
    INSERT INTO company VALUES ('c1', 'acme', 'Acme', 'u1'), ('c2', 'other', 'Other', 'u2'), ('c3', 'third', 'Third', 'u3');`);
  raw.exec(readFileSync("migrations/0022_files.sql", "utf8"));
  raw.exec(readFileSync("migrations/0120_file_total.sql", "utf8"));
  raw.exec(readFileSync("migrations/0132_company_trash.sql", "utf8").split("-- The confirm links")[0]);
  raw.exec(readFileSync("migrations/0148_file_index.sql", "utf8"));
  if (!o.old) raw.exec(readFileSync("migrations/0153_drop_file_object.sql", "utf8"));
  const fail = { total: 0, delayMs: 0 };
  const writes: string[] = [];
  const tick = () => new Promise((r) => setTimeout(r, fail.delayMs));
  const stmt = (q: string, args: any[] = []): any => ({
    q,
    args,
    bind: (...a: any[]) => stmt(q, a),
    first: async <T = any>() => (await tick(), (raw.prepare(q).get(...args) as T) ?? null),
    run: async () => {
      await tick();
      if (/INTO file_total/.test(q)) {
        if (fail.total) {
          fail.total--;
          throw new Error("D1 overloaded");
        }
        writes.push(JSON.stringify(args));
      }
      const r = raw.prepare(q).run(...args);
      return { success: true, meta: { changes: Number(r.changes) } };
    },
    all: async <T = any>() => (await tick(), { results: raw.prepare(q).all(...args) as T[] })
  });
  const batch = async (stmts: any[]) => {
    await tick();
    return stmts.map((s) => ({ results: raw.prepare(s.q).all(...s.args) }));
  };
  return { raw, fail, writes, prepare: (q: string) => stmt(q), batch } as any;
}

const rowsOf = (raw: DatabaseSync, q: string, ...a: any[]) => raw.prepare(q).all(...a).map((r: any) => ({ ...r }));
const tables = (raw: DatabaseSync) => rowsOf(raw, "SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger') ORDER BY name").map((r: any) => r.name);
const d1Total = (db: any, c: string) => {
  const r = db.raw.prepare("SELECT files, bytes FROM file_total WHERE company_id = ?").get(c) as any;
  return r ? { files: Number(r.files), bytes: Number(r.bytes) } : null;
};
const realTotal = (rows: { size: number }[]) => ({ files: rows.length, bytes: rows.reduce((n, r) => n + Number(r.size), 0) });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ---------- The object decides ----------
console.log("the object decides (D1's file_object gone)");
{
  const db = d1();
  ok(!tables(db.raw).some((t: string) => /^file_object|^file_index$|^file_total_(insert|update|delete)$/.test(t)) && tables(db.raw).includes("file_total") && tables(db.raw).includes("file_cleanup") && tables(db.raw).includes("file_reconcile"), "after 0153: no file_object, file_index or triggers; file_total, file_cleanup and file_reconcile kept", tables(db.raw));
  const r2 = new FakeR2();
  const co = fileObjects(db);
  const env = { FILES: r2 as any, DB: db, COMPANY_DO: co.ns };
  const files = (c = "c1", tier: "free" | "paid" = "paid", scope: any = { kind: "company" }) => new ScopedFiles({ bucket: r2 as any, db, companies: co.ns, companyId: c, tier, scope });
  const o = co.object("c1");
  await files().put("a.txt", "hello");
  const calls = o.calls;
  await files().put("b.txt", "world!");
  ok(o.calls === calls + 1, "a put is one call to the object (the quota check and the row)");
  await files().put("a.txt", "hello again");
  ok(same(co.list("c1").map((r) => [r.key, r.size]), [["c1/files/a.txt", 11], ["c1/files/b.txt", 6]]), "the rows: in the object", co.list("c1"));
  ok((await usedBytes(db, "c1", co.ns)) === 17, "the total: the object's");
  // Free tier: the object's quota check
  const free = files("c2", "free");
  co.rows("c2").set({ key: "c2/files/filler", size: FILE_FREE_BYTES - 10, ver: "x", updated_at: "x" });
  let refused = false;
  try {
    await free.put("big.bin", "x".repeat(20));
  } catch (e: any) {
    refused = e.status === 507;
  }
  ok(refused && !co.rows("c2").get("c2/files/big.bin"), "over the free quota: refused", co.list("c2"));
  await free.put("small.bin", "x".repeat(10));
  ok((await usedBytes(db, "c2", co.ns)) === FILE_FREE_BYTES, "exactly at it: stored");
  await free.put("small.bin", "x".repeat(4));
  ok((await usedBytes(db, "c2", co.ns)) === FILE_FREE_BYTES - 6, "a smaller replacement always fits");
  // Delete, trash and back
  ok(await files().delete("b.txt"), "delete");
  ok(!co.rows("c1").get("c1/files/b.txt"), "a delete removes the row");
  const tid = "11111111-2222-4333-8444-555555555555";
  const tk = trashFileKey("c1", tid);
  ok((await files().trash("a.txt", tid)) && !!co.rows("c1").get(tk) && !co.rows("c1").get("c1/files/a.txt"), "into the trash: the row moves (still counted)");
  const back = await fileTrashHandler(env, "c1", () => true).restore({ id: tid, data: JSON.stringify({ key: tk, scope: { kind: "company" }, path: "a.txt" }) } as any);
  ok((back as any).restored && !!co.rows("c1").get("c1/files/a.txt") && !co.rows("c1").get(tk), "restored", back);
  r2.objects.set("c1/files/m", { bytes: new Uint8Array(20), uploaded: new Date() });
  co.rows("c1").set({ key: "c1/files/m", size: 20, ver: "v", updated_at: "x" });
  ok((await moveObject(env, "c1/files/m", "c1/files/renamed")) && co.rows("c1").get("c1/files/renamed")?.size === 20 && !co.rows("c1").get("c1/files/m"), "a move: its row with it");
  const app = files("c1", "paid", { kind: "app", app: "shop", env: "preview" });
  const res = await app.putMany([1, 2, 3].map((i) => ({ path: `p${i}.txt`, body: new TextEncoder().encode("x".repeat(i)), size: i })));
  ok(res.every((r) => r.ok) && same(await appFilesSize(env, "c1", "shop"), { files: 3, bytes: 6 }), "putMany: an app's files, its size", res);
  const held = await files().held([{ path: "a.txt", size: 11 }]);
  ok(held.files.size === 1, "held: read from the object", held);
  ok(same(co.list("c1").map((r) => r.key), [...r2.objects.keys()].filter((k) => k.startsWith("c1/")).sort()), "after all of it: a row for every stored file", [co.list("c1").map((r) => r.key), [...r2.objects.keys()]]);
  // Without the object's door (a binding missing): refused, never D1
  await new ScopedFiles({ bucket: r2 as any, db, companyId: "c1", tier: "paid", scope: { kind: "company" } }).put("x.txt", "x").then(
    () => ok(false, "without COMPANY_DO: refused"),
    (e) => ok(/couldn't be stored/.test(String(e?.message)), "without COMPANY_DO: refused, never D1", String(e))
  );
}

// ---------- Its totals in D1 ----------
console.log("its totals in D1's file_total");
{
  const db = d1();
  const r2 = new FakeR2();
  const co = fileObjects(db);
  const files = new ScopedFiles({ bucket: r2 as any, db, companies: co.ns, companyId: "c1", tier: "paid", scope: { kind: "company" } });
  const o = co.object("c1");
  const sum = () => ({ ...(o.sql.db.prepare("SELECT files, bytes FROM file_sum WHERE id = 1").get() as any) });
  await files.put("a", "aaa");
  await co.settle();
  ok(same(d1Total(db, "c1"), { files: 1, bytes: 3 }), "a put: file_total has it", d1Total(db, "c1"));
  // Many writes at once: one write at a time, the last with what is there
  db.fail.delayMs = 2;
  db.writes.length = 0;
  await Promise.all(Array.from({ length: 30 }, (_, i) => files.put(`m${i}`, "x".repeat(i + 1))));
  await co.settle();
  db.fail.delayMs = 0;
  ok(same(d1Total(db, "c1"), sum()) && same(sum(), realTotal(co.list("c1"))), "30 puts at once: file_total ends as the object", [d1Total(db, "c1"), sum()]);
  ok(db.writes.length < 30, "... in fewer writes than puts (one at a time, with what is there then)", db.writes.length);
  // A read writes nothing; a write that changes nothing neither
  db.writes.length = 0;
  await fileIndex({ DB: db, COMPANY_DO: co.ns }, "c1").rows(["c1/files/a"]);
  await usedBytes(db, "c1", co.ns);
  await co.settle();
  ok(db.writes.length === 0, "reads: no write to D1");
  // D1's write fails: the put still works; the next change carries it
  db.fail.total = 1;
  const quiet = console.error;
  const errors: string[] = [];
  console.error = (x: any) => errors.push(String(x));
  await files.put("while-down", "1234");
  await co.settle();
  console.error = quiet;
  ok(!!co.rows("c1").get("c1/files/while-down") && !same(d1Total(db, "c1"), sum()) && errors.some((e) => e.includes("file_total_not_written")), "D1's write fails: the put still works, said in the log", errors);
  await files.delete("m0");
  await co.settle();
  ok(same(d1Total(db, "c1"), sum()), "the next change writes what is there now");
  // ... or when the object wakes, without a change (an eviction meanwhile)
  db.fail.total = 1;
  console.error = () => {};
  await files.put("again", "5");
  await co.settle();
  console.error = quiet;
  ok(!same(d1Total(db, "c1"), sum()), "(D1 behind)");
  o.wake();
  await fileIndex({ DB: db, COMPANY_DO: co.ns }, "c1").total();
  await co.settle();
  ok(same(d1Total(db, "c1"), sum()), "woken: what D1 lacks goes at once");
  // An object from before (no file_total_sent): writes once when it wakes
  o.sql.db.exec("DROP TABLE file_total_sent");
  db.raw.exec("UPDATE file_total SET files = 0, bytes = 0");
  db.writes.length = 0;
  o.wake();
  await fileIndex({ DB: db, COMPANY_DO: co.ns }, "c1").total();
  await fileIndex({ DB: db, COMPANY_DO: co.ns }, "c1").total();
  await co.settle();
  ok(same(d1Total(db, "c1"), sum()) && db.writes.length === 1, "an object from before this: its totals go once when it wakes", db.writes);
  // The recount sets the kept total: file_total follows, with its time
  // A kept total that drifted reached D1 too (with a change that changed nothing)
  o.sql.db.exec("UPDATE file_sum SET bytes = bytes + 99");
  await fileIndex({ DB: db, COMPANY_DO: co.ns }, "c1").forget(["c1/files/none"]);
  await co.settle();
  ok(d1Total(db, "c1")?.bytes === sum().bytes, "(the drifted total in D1)");
  const r = await fileIndex({ DB: db, COMPANY_DO: co.ns }, "c1").recount();
  await co.settle();
  const counted = (db.raw.prepare("SELECT counted_at FROM file_total WHERE company_id = 'c1'").get() as any).counted_at;
  ok(!r.skipped && same(r.off, { files: 0, bytes: 99 }) && same(d1Total(db, "c1"), sum()) && counted === (o.sql.db.prepare("SELECT counted_at FROM file_sum").get() as any).counted_at, "a recount: file_total follows, counted_at the object's", [r, counted]);
}

// ---------- The same numbers as D1's triggers ----------
console.log("the same numbers as D1's triggers on file_object (0120)");
{
  let seed = 11;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const quiet = console.error;
  console.error = () => {};
  let checks = 0;
  let wrong: any = null;
  for (let round = 0; round < 12 && !wrong; round++) {
    const db = d1();
    // The old D1: file_object with its triggers; each company counted from 0
    const old = d1({ old: true });
    old.raw.exec("INSERT INTO file_total VALUES ('f1', 0, 0, 'x'), ('f2', 0, 0, 'x'), ('f3', 0, 0, 'x')");
    const b = new FakeR2();
    const co = fileObjects(db);
    const companies = ["f1", "f2", "f3"];
    const env = { FILES: b as any, DB: db, COMPANY_DO: co.ns } as any;
    const of = (c: string, app: number) => new ScopedFiles({ bucket: b as any, db, companies: co.ns, companyId: c, tier: c === "f3" ? "free" : "paid", scope: app ? { kind: "app", app: "shop", env: "production" } : { kind: "company" } });
    /** The object's rows into the old D1, one plain statement per change
     *  (as D1 got them: never REPLACE), so its triggers count */
    const replay = (c: string) => {
      const now = new Map(co.list(c).map((r) => [r.key, r]));
      const there = new Map((old.raw.prepare("SELECT key, size FROM file_object WHERE company_id = ?").all(c) as any[]).map((r) => [String(r.key), Number(r.size)]));
      for (const k of there.keys()) if (!now.has(k)) old.raw.prepare("DELETE FROM file_object WHERE key = ?").run(k);
      for (const [k, r] of now) {
        if (!there.has(k)) old.raw.prepare("INSERT INTO file_object (key, company_id, size, ver, updated_at) VALUES (?, ?, ?, ?, ?)").run(k, c, r.size, r.ver, r.updated_at);
        else if (there.get(k) !== r.size) old.raw.prepare("UPDATE file_object SET size = ?, ver = ?, updated_at = ? WHERE key = ?").run(r.size, r.ver, r.updated_at, k);
      }
    };
    const op = async () => {
      const c = companies[rnd(3)];
      const f = of(c, rnd(2));
      const path = `p${rnd(6)}.bin`;
      const size = rnd(5) === 0 ? 0 : rnd(900);
      switch (rnd(9)) {
        case 0: case 1: case 2: return f.put(path, new Uint8Array(size));
        case 3: return f.delete(path);
        case 4: return f.trash(path, `00000000-0000-4000-8000-${String(rnd(6)).padStart(12, "0")}`);
        case 5: return f.putMany(Array.from({ length: rnd(5) + 1 }, () => ({ path: `p${rnd(6)}.bin`, body: new Uint8Array(rnd(400)), size: 0 })).map((x) => ({ ...x, size: x.body.byteLength })));
        case 6: return copyAppFilesPage(env, { from: c, fromApp: "shop", to: companies[rnd(3)], app: "shop" });
        case 7: b.failPut = rnd(3) === 0; return;
        case 8: return reconcileFileUsage(env, { only: [c], now: Date.now() + 20 * 60_000 });
      }
    };
    (b as any).put = ((put) => async (...a: any[]) => {
      if ((b as any).failPut) throw new Error("R2 down");
      return put.apply(b, a);
    })(b.put);
    for (let i = 0; i < 30 && !wrong; i++) {
      await Promise.all(Array.from({ length: 1 + rnd(8) }, () => op().catch(() => {})));
      await co.settle();
      for (const c of companies) {
        replay(c);
        const byObject = d1Total(db, c) ?? { files: 0, bytes: 0 };
        const byTriggers = d1Total(old, c);
        const real = { ...(old.raw.prepare("SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM file_object WHERE company_id = ?").get(c) as any) };
        checks++;
        if (!same(byObject, byTriggers) || !same(byTriggers, real)) wrong = { round, i, c, byObject, byTriggers, real };
      }
    }
  }
  console.error = quiet;
  ok(!wrong && checks > 1000, "random puts, replaces, deletes, trash, bulk puts, copies and reconciles: file_total from the object = the triggers' = the rows' sum", wrong || checks);
}

// ---------- The admin's backfill, check and reconcile ----------
console.log("the admin's backfill, check and reconcile");
{
  // After the deploy, before 0153: D1's file_object as it was then
  // (frozen), file_total as the triggers left it
  const db = d1({ old: true });
  const co = fileObjects(db);
  const r2 = new FakeR2();
  const env = { DB: db, FILES: r2 as any, COMPANY_DO: co.ns } as any;
  for (const [c, n] of [["c1", 3], ["c2", 2]] as const) {
    for (let i = 0; i < n; i++) {
      const row = { key: `${c}/files/${i}`, size: 10 + i, ver: "v", updated_at: "2026-01-01T00:00:00.000Z" };
      co.rows(c).set(row);
      r2.objects.set(row.key, { bytes: new Uint8Array(row.size), uploaded: new Date() });
      db.raw.prepare("INSERT INTO file_object (key, company_id, size, ver, updated_at) VALUES (?, ?, ?, ?, ?)").run(row.key, c, row.size, row.ver, row.updated_at);
    }
    db.raw.exec(`INSERT INTO file_total (company_id, files, bytes, counted_at) SELECT '${c}', COUNT(*), SUM(size), 'x' FROM file_object WHERE company_id = '${c}'`);
  }
  // c2's object lacks a row D1 has (a copy that failed); c3: no files, no row
  co.rows("c2").drop("c2/files/1");
  // An object the move left in "d1" mode, with a key noted
  co.raw("c1").exec("UPDATE file_index_state SET mode = 'd1'; CREATE TABLE file_index_redo (key TEXT PRIMARY KEY, seq INTEGER); INSERT INTO file_index_redo VALUES ('c1/files/9', 1)");
  co.object("gone").destroyed = true;
  co.rows("c4");
  ok(rowsOf(co.raw("c4"), "SELECT mode FROM file_index_state")[0]?.mode === "do", "an object's index made now is in mode do (the code from before, after a revert, lets it decide)");
  db.writes.length = 0;
  let c = await fileTotalsCheck(env, ["c1", "c2", "c3", "gone"]);
  ok(c.against === "file_object" && c.same === 2 && same(c.differs, [{ company: "c2", object: { files: 1, bytes: 10 }, fileObject: { files: 2, bytes: 21 }, fileTotal: { files: 2, bytes: 21 }, mode: "do", redo: 0 }]), "check: against D1's file_object; c2's object differs; c1 the same; c3 without files and without a row the same", c);
  ok(same(c.fileTotalDiffers.map((x) => x.company), ["c2"]) && same(c.notMoved, [{ company: "c1", mode: "d1", redo: 1 }]) && same(c.noObject, ["gone"]) && !c.countOff.length && !c.failed.length && !c.changed.length, "check: file_total apart; an object the move left in d1 mode; a deleted company", c);
  await co.settle();
  ok(!db.writes.length && !co.raw("c2").prepare("SELECT 1 FROM file_total_sent").get() && !tables(co.raw("c3")).length, "check: no object writes file_total, none gets tables", db.writes);
  const again = await fileTotalsCheck(env, ["c1", "c2", "c3"]);
  ok(same(again.differs, c.differs), "run again: the same difference (it isn't cleared by running the check)", again);
  // A company whose files changed since the deploy: file_object no longer follows it
  await fileIndex(env, "c1").put([{ key: "c1/files/new", size: 5, ver: "v" }]);
  await co.settle();
  c = await fileTotalsCheck(env, ["c1"]);
  ok(c.same === 0 && !c.differs.length && c.changed.length === 1 && c.changed[0].company === "c1" && !c.fileTotalDiffers.length, "changed since the deploy: listed apart, not as a difference; its file_total written by the object", c);
  co.raw("c1").exec("UPDATE file_sum SET files = files + 1");
  c = await fileTotalsCheck(env, ["c1"]);
  ok(same(c.countOff, [{ company: "c1", kept: { files: 5, bytes: 38 }, real: { files: 4, bytes: 38 } }]), "check: a kept count that isn't its rows'", c);
  co.raw("c1").exec("UPDATE file_sum SET files = files - 1");
  // The backfill: every object's totals into file_total; c2 still differs from file_object
  const b = await fileTotalsBackfill(env, ["c1", "c2", "c3", "gone"]);
  ok(same(b, { files: 5, bytes: 48, noObject: ["gone"], failed: [] }), "backfill: each object writes its totals", b);
  ok(same(d1Total(db, "c2"), { files: 1, bytes: 10 }) && same(d1Total(db, "c3"), { files: 0, bytes: 0 }), "file_total is the objects' now (also 0 for a company without files)", [d1Total(db, "c2"), d1Total(db, "c3")]);
  c = await fileTotalsCheck(env, ["c1", "c2", "c3"]);
  ok(!c.fileTotalDiffers.length && same(c.differs.map((x) => x.company), ["c2"]), "check after it: file_total the same everywhere, c2 still differs from file_object (the backfill doesn't hide it)", c);
  // Reconcile from R2: c2 gets its row back
  const rc = await reconcileFilesPages(env, "c2", { now: Date.now() });
  await co.settle();
  c = await fileTotalsCheck(env, ["c1", "c2", "c3"]);
  ok(rc.next === null && rc.fixed === 1 && !c.differs.length && !c.fileTotalDiffers.length, "reconcile c2 from R2: no difference left", [rc, c]);
  // The migration after it: the check compares with file_total, the code goes on
  db.raw.exec(readFileSync("migrations/0153_drop_file_object.sql", "utf8"));
  db.raw.exec(readFileSync("migrations/0153_drop_file_object.sql", "utf8"));
  await new ScopedFiles({ bucket: r2 as any, db, companies: co.ns, companyId: "c1", tier: "paid", scope: { kind: "company" } }).put("after.txt", "after");
  await co.settle();
  c = await fileTotalsCheck(env, ["c1", "c2"]);
  ok(same(d1Total(db, "c1"), { files: 5, bytes: 43 }) && c.against === "file_total" && c.same === 2, "0153 (also twice): file_total kept and written; the check compares with it", [d1Total(db, "c1"), c]);
  // D1 failing in the backfill: said per company
  db.fail.total = 1;
  const quiet = console.error;
  console.error = () => {};
  const bf = await fileTotalsBackfill(env, ["c3", "c2"]);
  console.error = quiet;
  ok(same(bf.failed, ["c3"]) && bf.files === 2, "backfill: a D1 write that fails is reported, the next company goes on", bf);
}
// A company of any size, reconciled in bounded calls
{
  const db = d1();
  const co = fileObjects(db);
  const r2 = new FakeR2();
  const env = { DB: db, FILES: r2 as any, COMPANY_DO: co.ns } as any;
  const rows = co.rows("c1");
  const old = "2026-01-01T00:00:00.000Z";
  for (let i = 0; i < 2600; i++) {
    const key = `c1/files/${String(i).padStart(5, "0")}`;
    const size = (i % 9) + 1;
    r2.objects.set(key, { bytes: new Uint8Array(size), uploaded: new Date() });
    // The index: every 7th missing, every 11th the wrong size, every 13th a recent write (left alone)
    if (i % 7 === 0) continue;
    rows.set({ key, size: i % 11 === 0 ? size + 100 : size, ver: "v", updated_at: i % 13 === 0 ? new Date().toISOString() : old });
  }
  for (let i = 0; i < 40; i++) rows.set({ key: `c1/files/gone-${i}`, size: 3, ver: "v", updated_at: old });
  let calls = 0;
  let r: Awaited<ReturnType<typeof reconcileFilesPages>> = { checked: 0, fixed: 0, next: "" };
  for (let after: string | null = null; calls < 20; ) {
    r = await reconcileFilesPages(env, "c1", { after, pages: 1, limit: 1000 });
    calls++;
    if (!r.next) break;
    after = r.next;
  }
  const want = [...r2.objects.keys()].filter((k) => k.startsWith("c1/")).sort();
  const got = co.list("c1");
  const wrongSize = got.filter((x) => x.size !== r2.objects.get(x.key)?.bytes.byteLength && !(Date.now() - Date.parse(x.updated_at) < 600_000));
  ok(calls === 3 && same(got.map((x) => x.key), want) && !wrongSize.length, "2,600 keys in calls of 1,000: missing rows added, rows R2 doesn't have gone, sizes fixed (recent writes left alone)", { calls, got: got.length, want: want.length, wrongSize: wrongSize.slice(0, 3) });
  ok(r.next === null && r.off === null, "done: counted again, the kept total right", r);
}
// A write of the totals that throws at once doesn't stop the next ones
{
  const db = d1();
  const co = fileObjects(db);
  const realPrepare = db.prepare;
  let once = true;
  db.prepare = (q: string) => {
    if (once && /INTO file_total/.test(q)) {
      once = false;
      throw new Error("D1 binding gone");
    }
    return realPrepare(q);
  };
  const quiet = console.error;
  console.error = () => {};
  await fileIndex({ DB: db, COMPANY_DO: co.ns }, "c1").put([{ key: "c1/files/a", size: 4, ver: "v" }]);
  await co.settle();
  await fileIndex({ DB: db, COMPANY_DO: co.ns }, "c1").put([{ key: "c1/files/b", size: 6, ver: "v" }]);
  await co.settle();
  console.error = quiet;
  ok(same(d1Total(db, "c1"), { files: 2, bytes: 10 }), "a write that throws before it starts: the next change still goes", d1Total(db, "c1"));
}

// ---------- A deleted company, an object that doesn't know its company ----------
console.log("a deleted company; an object that doesn't know its company");
{
  const db = d1();
  const r2 = new FakeR2();
  const co = fileObjects(db);
  const env = { FILES: r2 as any, DB: db, COMPANY_DO: co.ns } as any;
  const idx = (c: string) => fileIndex(env, c);
  co.object("c9").destroyed = true;
  ok((await idx("c9").total()) === 0 && same(await idx("c9").rows(["c9/files/a"]), []) && same(await idx("c9").rangeTotal("c9/", "c90"), { files: 0, bytes: 0 }), "deleted: an empty index");
  await idx("c9").forget(["c9/files/a"]);
  await idx("c9").forgetPrefix("c9/", "9");
  let threw = "";
  await idx("c9").reserve("c9/files/a", 1, null, "v").catch((e) => (threw = String(e)));
  ok(/deleted/.test(threw) && !tables(co.raw("c9")).length, "it takes no new file, and gets no tables", threw);
  // Never /init'ed, but the company is in D1 (or its trash): its index
  co.object("c2").stored = undefined;
  await idx("c2").put([{ key: "c2/files/a", size: 5, ver: "v" }]);
  ok((await idx("c2").total()) === 5, "an object that doesn't know its company, which D1 has: the company it is named for");
  co.object("nobody").stored = undefined;
  threw = "";
  await idx("nobody").put([{ key: "nobody/files/a", size: 5, ver: "v" }]).catch((e) => (threw = String(e)));
  ok(/deleted/.test(threw) && !tables(co.raw("nobody")).length, "... a company D1 doesn't have: no index, no tables", threw);
  threw = "";
  await co.object("c1").door.fileIndex("c3", { op: "total" }).catch((e) => (threw = String(e)));
  ok(/not this company's object/.test(threw), "another company's object: refused", threw);
}

// ---------- Reconcile, a copy to another company, the leftovers of the move ----------
console.log("reconcile and a copy to another company");
{
  const db = d1();
  const r2 = new FakeR2();
  const co = fileObjects(db);
  const env = { FILES: r2 as any, DB: db, COMPANY_DO: co.ns } as any;
  const files = new ScopedFiles({ bucket: r2 as any, db, companies: co.ns, companyId: "c1", tier: "paid", scope: { kind: "company" } });
  await files.put("a", "aaa");
  await files.put("b", "bb");
  await co.settle();
  r2.objects.delete("c1/files/b");
  r2.objects.set("c1/files/only-in-r2", { bytes: new Uint8Array(7), uploaded: new Date() });
  co.raw("c1").exec("UPDATE file_object SET updated_at = '2026-01-01T00:00:00.000Z'");
  const rec = await reconcileFileUsage(env, { companies: 5 });
  await co.settle();
  ok(rec.some((r) => r.company === "c1" && r.fixed === 2) && same(co.list("c1").map((r) => r.key), ["c1/files/a", "c1/files/only-in-r2"]), "reconcile fixes the object's rows from R2", rec);
  ok(same(d1Total(db, "c1"), { files: 2, bytes: 10 }), "and file_total follows", d1Total(db, "c1"));
  for (const p of ["a", "b"]) r2.objects.set(`c1/apps/web/production/${p}`, { bytes: new Uint8Array(3), uploaded: new Date() });
  const page = await copyAppFilesPage(env, { from: "c1", fromApp: "web", to: "c3", app: "web" });
  await co.settle();
  ok(page.copied === 2 && co.list("c3").length === 2 && co.list("c3").every((r) => r.key.startsWith("c3/apps/web/production/")) && same(d1Total(db, "c3"), { files: 2, bytes: 6 }), "a copy to another company: its rows in that company's object, its file_total", co.list("c3"));
  // A page of many files: COPY_AT_ONCE at a time, their rows in one call
  // to the target's object; a failure half-way keeps the rows of what was
  // copied, and the page again copies the rest
  for (let i = 0; i < 60; i++) r2.objects.set(`c1/apps/big/production/f${String(i).padStart(2, "0")}`, { bytes: new Uint8Array(2), uploaded: new Date() });
  let busy = 0;
  let most = 0;
  const get = r2.get.bind(r2);
  (r2 as any).get = async (k: string, ...a: any[]) => {
    most = Math.max(most, ++busy);
    await new Promise((r) => setTimeout(r, 2));
    busy--;
    return get(k, ...a);
  };
  const callsBefore = co.object("c3").calls;
  const big = await copyAppFilesPage(env, { from: "c1", fromApp: "big", to: "c3", app: "big", limit: 60 });
  await co.settle();
  ok(big.copied === 60 && co.list("c3").filter((r) => r.key.startsWith("c3/apps/big/")).length === 60, "a page of 60 files: all copied, each with its row", big);
  ok(most > 1 && most <= COPY_AT_ONCE, "several at once, never more than COPY_AT_ONCE", most);
  ok(co.object("c3").calls - callsBefore === 1, "the page's rows in one call to the target's object", co.object("c3").calls - callsBefore);
  for (let i = 0; i < 30; i++) r2.objects.set(`c1/apps/half/production/f${String(i).padStart(2, "0")}`, { bytes: new Uint8Array(1), uploaded: new Date() });
  let n = 0;
  const put = r2.put.bind(r2);
  (r2 as any).put = async (k: string, ...a: any[]) => {
    if (k.startsWith("c3/apps/half/") && ++n === 20) throw new Error("R2 put failed");
    return put(k, ...a);
  };
  let failed = "";
  await copyAppFilesPage(env, { from: "c1", fromApp: "half", to: "c3", app: "half", limit: 30 }).catch((e) => (failed = String(e)));
  await co.settle();
  const halfRows = co.list("c3").filter((r) => r.key.startsWith("c3/apps/half/")).map((r) => r.key);
  const halfR2 = [...r2.objects.keys()].filter((k) => k.startsWith("c3/apps/half/"));
  ok(/R2 put failed/.test(failed) && halfR2.length > 0 && same(halfRows.sort(), halfR2.sort()), "a put that fails half-way: the error, and a row for each file copied before it (none without)", [halfRows.length, halfR2.length]);
  const again = await copyAppFilesPage(env, { from: "c1", fromApp: "half", to: "c3", app: "half", limit: 30, onlyChanged: true });
  await co.settle();
  ok(co.list("c3").filter((r) => r.key.startsWith("c3/apps/half/")).length === 30 && again.copied === 30 - halfR2.length, "the page again copies only the rest", again);
  (r2 as any).get = get;
  (r2 as any).put = put;
  ok(COPY_AT_ONCE * 2 <= 6, "within a call's six connections (each copy holds the source's body and the put)", COPY_AT_ONCE);
  // A file there without its row (a page cut off before its rows): the
  // later pass gives it its row and copies nothing
  r2.objects.set("c1/apps/lost/production/x", { bytes: new Uint8Array(4), uploaded: new Date(Date.now() - 1000) });
  r2.objects.set("c3/apps/lost/production/x", { bytes: new Uint8Array(4), uploaded: new Date() });
  const lost = await copyAppFilesPage(env, { from: "c1", fromApp: "lost", to: "c3", app: "lost", onlyChanged: true });
  await co.settle();
  ok(lost.copied === 0 && co.list("c3").some((r) => r.key === "c3/apps/lost/production/x" && r.size === 4), "a file there without its row gets its row on the later pass", [lost, co.list("c3").filter((r) => r.key.includes("/lost/"))]);
  // A page at most COPY_PAGE_BYTES: the rest from an "after:" cursor
  for (const k of ["a", "b", "c"]) r2.objects.set(`c1/apps/heavy/production/${k}`, { bytes: new Uint8Array(1), uploaded: new Date() });
  const realList = r2.list.bind(r2);
  (r2 as any).list = async (opt: any) => {
    const r = await realList(opt);
    if (String(opt.prefix).includes("/heavy/")) for (const x of r.objects as any[]) x.size = COPY_PAGE_BYTES / 2 + 1;
    return r;
  };
  const h1 = await copyAppFilesPage(env, { from: "c1", fromApp: "heavy", to: "c3", app: "heavy", limit: 10 });
  const h2 = await copyAppFilesPage(env, { from: "c1", fromApp: "heavy", to: "c3", app: "heavy", limit: 10, cursor: h1.cursor });
  const h3 = await copyAppFilesPage(env, { from: "c1", fromApp: "heavy", to: "c3", app: "heavy", limit: 10, cursor: h2.cursor });
  (r2 as any).list = realList;
  await co.settle();
  ok(h1.copied === 1 && h1.cursor === "after:c1/apps/heavy/production/a" && h2.copied === 1 && h3.copied === 1 && h3.cursor === null && co.list("c3").filter((r) => r.key.includes("/heavy/")).length === 3, "a page over COPY_PAGE_BYTES is cut; the rest comes after its last key, none twice", [h1, h2, h3]);
  // A large company's recount: once a day by the object's own time
  const idx = fileIndex(env, "c1");
  const r1 = await idx.recount(86400_000);
  co.raw("c1").exec("UPDATE file_sum SET counted_at = '2026-01-01T00:00:00.000Z'");
  const r2b = await idx.recount(86400_000);
  const r3 = await idx.recount(86400_000);
  ok(r1.skipped === true && !r2b.skipped && r3.skipped === true, "a large company's recount: once a day by the object's time", [r1, r2b, r3]);
}

// ---------- A range walks the key ----------
console.log("a range walks the key (one lower bound)");
{
  const co = fileObjects(d1());
  const rows = co.rows("big");
  for (let i = 0; i < 3000; i++) rows.set({ key: `big/files/${String(i).padStart(5, "0")}`, size: i % 7, ver: "v", updated_at: "2026-01-01T00:00:00.000Z" });
  const raw = co.raw("big");
  let seen = 0;
  raw.function("seen", () => (seen++, 1));
  const visited = (q: string, ...a: unknown[]) => {
    seen = 0;
    const n = raw.prepare(q.replace(" WHERE ", " WHERE seen() AND ")).all(...(a as any[])).length;
    return { n, seen };
  };
  const cursor = "big/files/02500";
  const deep = visited(rangeSql("big/", cursor), lowerBound("big/", cursor).key, "big0", 100);
  ok(deep.n === 100 && deep.seen <= 101, "a page after a key reads its page, not every row before it", deep);
  const old = visited("SELECT key FROM file_object WHERE key >= ?1 AND key < ?2 AND key > ?3 ORDER BY key LIMIT ?4", "big/", "big0", cursor, 100);
  ok(old.seen > 2000, "(two lower bounds read every row from the start: what one avoids)", old);
  ok(lowerBound("a/", "").op === ">=" && lowerBound("a/", "a/x").op === ">" && lowerBound("b/", "a/x").key === "b/", "the lower bound: from, or the key after once past it");
  ok(prefixEnd("big/files/") === "big/files0" && prefixEnd("c1/") === "c10", "the end of a prefix: its last character one up");
  await fileIndex({ DB: null as any, COMPANY_DO: co.ns }, "big").forgetPrefix("big/files/029", "9");
  ok(co.list("big").length === 2900 && !co.list("big").some((r) => r.key.startsWith("big/files/029")), "a cleanup of a prefix: exactly its rows", co.list("big").length);
}

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
