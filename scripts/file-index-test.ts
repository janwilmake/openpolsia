// Checks for the move of the file index out of the shared D1 into each
// company's Durable Object (src/capabilities/files/file-index.ts):
//   node scripts/check.mjs file-index
// - dual write ("d1" mode): every write through ScopedFiles lands in D1 (which
//   decides: the quota, the reads) and the same rows in the company's object
// - rows that were in D1 before the deploy are read from D1 until copied
// - the backfill: page by page, resumable, with writes, deletes, moves and
//   rollbacks in between and at the same time (also a move from a key not
//   copied yet to one copied already); afterwards the object's rows are D1's
// - a write whose read-back failed waits in redo: no switch until it is set
// - "do" mode: the object decides (the quota, reads; D1 changed behind its
//   back is ignored), D1 gets each change after it, in order, and its
//   file_total stays right
// - the cron (moveFileIndexes): nothing before migration 0148, a budget of
//   pages, done / gone / failed per company, the central row
// - a deleted company: D1 alone, its object gets no tables; a whole
//   company's cleanup doesn't wake its object
// - reconcile, a copy to another company (the move tool) and the trash in
//   "do" mode
// D1 and the object's SQLite are Node's SQLite; R2 is in memory.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { ScopedFiles, FILE_FREE_BYTES, moveObject, trashFileKey, runFilesCleanup, appFilesSize, usedBytes } from "../src/capabilities/files/files";
import { fileTrashHandler } from "../src/capabilities/files/files-api";
import { reconcileFileUsage, copyAppFilesPage } from "../src/capabilities/files/files-cron";
import { FileIndexObject, fileIndex, type FileIndexOp } from "../src/capabilities/files/file-index";
import * as move from "../src/capabilities/files/file-index-move";
import { backfillPageSql, moveFileIndexes } from "../src/capabilities/files/file-index-move";
import { FORGET_PREFIX_SQL, prefixEnd, lowerBound, rangeSql } from "../src/capabilities/files/file-index";
import { forgetCounts } from "../src/platform/file-total";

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

/** D1 on Node's SQLite, with every migration of the files: each statement
 *  waits a tick (other work runs in between, as over the network) */
function d1(o: { index?: boolean } = {}) {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE company (id TEXT, slug TEXT, name TEXT, user_id TEXT);
    CREATE TABLE user_billing (user_id TEXT, subscription_status TEXT);
    CREATE TABLE company_usage (company_id TEXT, month TEXT, app TEXT, metric TEXT, amount REAL, updated_at TEXT);
    INSERT INTO company VALUES ('c1', 'acme', 'Acme', 'u1'), ('c2', 'other', 'Other', 'u2'), ('c3', 'third', 'Third', 'u3');`);
  raw.exec(readFileSync("migrations/0022_files.sql", "utf8"));
  raw.exec(readFileSync("migrations/0120_file_total.sql", "utf8"));
  raw.exec(readFileSync("migrations/0132_company_trash.sql", "utf8").split("-- The confirm links")[0]);
  if (o.index !== false) raw.exec(readFileSync("migrations/0148_file_index.sql", "utf8"));
  const fail = { readBack: 0, all: false, copy: false, del: false, delayMs: 0, hang: null as null | { match: RegExp; release: Promise<void> } };
  const tick = async (q = "") => {
    await new Promise((r) => setTimeout(r, fail.delayMs));
    const h = fail.hang;
    if (h && h.match.test(q)) {
      fail.hang = null;
      await h.release;
    }
  };
  const stmt = (q: string, args: any[] = []): any => ({
    q,
    args,
    bind: (...a: any[]) => stmt(q, a),
    first: async <T = any>() => {
      await tick(q);
      if (fail.all) throw new Error("D1 down");
      return (raw.prepare(q).get(...args) as T) ?? null;
    },
    run: async () => {
      await tick(q);
      if (fail.all || (fail.del && /^DELETE FROM file_object/.test(q))) throw new Error("D1 down");
      const r = raw.prepare(q).run(...args);
      return { success: true, meta: { changes: Number(r.changes) } };
    },
    all: async <T = any>() => {
      await tick(q);
      if (fail.all || (fail.del && /^DELETE FROM file_object/.test(q))) throw new Error("D1 down");
      return { results: raw.prepare(q).all(...args) as T[] };
    }
  });
  const batch = async (stmts: any[]) => {
    await tick(stmts.map((s) => s.q).join("\n"));
    if (fail.all) throw new Error("D1 down");
    if (fail.copy && stmts.some((s) => /^INSERT INTO file_object/.test(s.q))) throw new Error("D1 write failed");
    if (fail.readBack && stmts.every((s) => /^SELECT key, size, ver, updated_at FROM file_object WHERE key IN/.test(s.q))) {
      fail.readBack--;
      throw new Error("D1 read failed");
    }
    // As one: all of it, or nothing
    raw.exec("SAVEPOINT b");
    try {
      const out = stmts.map((s) => ({ results: raw.prepare(s.q).all(...s.args) }));
      raw.exec("RELEASE b");
      return out;
    } catch (e) {
      raw.exec("ROLLBACK TO b");
      raw.exec("RELEASE b");
      throw e;
    }
  };
  return { raw, fail, prepare: (q: string) => stmt(q), batch } as any;
}

/** The Durable Object's sql.exec on Node's SQLite. */
function doSql() {
  const db = new DatabaseSync(":memory:");
  return {
    db,
    exec(q: string, ...args: any[]) {
      const select = /^\s*(SELECT|WITH)/i.test(q);
      if (!select && !args.length) {
        db.exec(q);
        return Object.assign([], { toArray: () => [] });
      }
      const st = db.prepare(q);
      const rows = select ? (st.all(...args) as any[]) : (st.run(...args), []);
      return Object.assign(rows.map((r) => ({ ...r })), { toArray: () => rows });
    }
  };
}

/** COMPANY_DO: one object per company id, each with its own SQLite and the
 *  door CompanyDO has (FileIndexObject). Calls are counted, background work
 *  kept to wait for. */
function companies(db: any, turnMs?: number) {
  const objects = new Map<string, { sql: ReturnType<typeof doSql>; stored?: string; destroyed: boolean; door: FileIndexObject; wake: () => void; calls: number; pending: Promise<unknown>[]; broken: boolean }>();
  const object = (name: string) => {
    let o = objects.get(name);
    if (!o) {
      const sql = doSql();
      const pending: Promise<unknown>[] = [];
      const rec: any = { sql, stored: name, destroyed: false, calls: 0, pending, broken: false };
      // (also after an eviction: a new object on the same storage)
      rec.wake = () => (rec.door = new FileIndexObject({ sql, db, storedCompanyId: async () => rec.stored, destroyed: async () => rec.destroyed, background: (p: Promise<unknown>) => void pending.push(p), turnMs, move: async () => move }));
      rec.wake();
      objects.set(name, rec);
      o = rec;
    }
    return o!;
  };
  const ns = {
    idFromName: (name: string) => ({ name }),
    get: (id: { name: string }) => {
      const o = object(id.name);
      return {
        fileIndex: async (c: string, op: FileIndexOp) => {
          o.calls++;
          if (o.broken) throw new Error("object unreachable");
          // (an RPC: the arguments and the answer are copies)
          return structuredClone(await o.door.fileIndex(c, structuredClone(op)));
        },
        fileIndexBackfill: async (c: string, opts: any) => {
          o.calls++;
          if (o.broken) throw new Error("object unreachable");
          return o.door.fileIndexBackfill(c, opts);
        },
        fileIndexReset: async (c: string) => {
          o.calls++;
          if (o.broken) throw new Error("object unreachable");
          return o.door.fileIndexReset(c);
        }
      };
    }
  };
  const settle = async () => {
    for (const o of objects.values()) while (o.pending.length) await o.pending.shift();
  };
  return { ns: ns as any, objects, object, settle };
}

const rowsOf = (raw: DatabaseSync, q: string, ...a: any[]) => raw.prepare(q).all(...a).map((r: any) => ({ ...r }));
const d1Rows = (db: any, c: string) => rowsOf(db.raw, "SELECT key, size, ver, updated_at FROM file_object WHERE company_id = ? ORDER BY key", c);
const doRows = (o: { sql: ReturnType<typeof doSql> }) => rowsOf(o.sql.db, "SELECT key, size, ver, updated_at FROM file_object ORDER BY key");
const doSum = (o: { sql: ReturnType<typeof doSql> }) => ({ ...(o.sql.db.prepare("SELECT files, bytes FROM file_sum WHERE id = 1").get() as any) });
const d1Total = (db: any, c: string) => ({ ...(db.raw.prepare("SELECT files, bytes FROM file_total WHERE company_id = ?").get(c) as any) });
const realTotal = (rows: { size: number }[]) => ({ files: rows.length, bytes: rows.reduce((n, r) => n + Number(r.size), 0) });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const mode = (o: { sql: ReturnType<typeof doSql> }) => (o.sql.db.prepare("SELECT mode FROM file_index_state WHERE id = 1").get() as any)?.mode;

// ---------- Dual write ----------
console.log("dual write (D1 decides)");
{
  const db = d1();
  const r2 = new FakeR2();
  const co = companies(db);
  const env = { FILES: r2 as any, DB: db, COMPANY_DO: co.ns };
  const files = (c = "c1", tier: "free" | "paid" = "paid", scope: any = { kind: "company" }) => new ScopedFiles({ bucket: r2 as any, db, companies: co.ns, companyId: c, tier, scope });
  // Rows from before the deploy: D1 only
  db.raw.exec("INSERT INTO file_object VALUES ('c1/files/old-a', 'c1', 10, 'v0', '2026-01-01T00:00:00.000Z'), ('c1/files/old-b', 'c1', 20, 'v0', '2026-01-01T00:00:00.000Z')");
  await files().put("a.txt", "hello");
  await files().put("b.txt", "world!");
  await files().put("a.txt", "hello again");
  ok(same(doRows(co.object("c1")), d1Rows(db, "c1").filter((r: any) => !r.key.includes("old-"))), "each write lands in D1 and the same row in the company's object", [doRows(co.object("c1")), d1Rows(db, "c1")]);
  ok(mode(co.object("c1")) === "d1", "the object is in d1 mode");
  ok((await usedBytes(db, "c1", co.ns)) === 30 + 11 + 6, "the total is D1's (also the rows from before)", await usedBytes(db, "c1", co.ns));
  const held = await files().held([{ path: "old-a", size: 10 }, { path: "a.txt", size: 11 }]);
  ok(held.heads === 2, "rows from before are read from D1 (held)", held);
  // Free tier: D1's quota check decides
  const free = files("c2", "free");
  db.raw.prepare("INSERT INTO file_object VALUES ('c2/files/filler', 'c2', ?, 'x', 'x')").run(FILE_FREE_BYTES - 10);
  let refused = false;
  try {
    await free.put("big.bin", "x".repeat(20));
  } catch (e: any) {
    refused = e.status === 507;
  }
  ok(refused && !db.raw.prepare("SELECT 1 FROM file_object WHERE key = 'c2/files/big.bin'").get() && !doRows(co.object("c2")).length, "over the free quota: refused, in neither", doRows(co.object("c2")));
  await free.put("small.bin", "x".repeat(5));
  ok(doRows(co.object("c2")).length === 1, "within it: in both");
  // Delete, trash and back
  ok(await files().delete("b.txt"), "delete");
  ok(!doRows(co.object("c1")).some((r: any) => r.key === "c1/files/b.txt") && !d1Rows(db, "c1").some((r: any) => r.key === "c1/files/b.txt"), "a delete leaves it in neither");
  const trashed = await files().trash("a.txt", "11111111-2222-4333-8444-555555555555");
  const tk = trashFileKey("c1", "11111111-2222-4333-8444-555555555555");
  ok(trashed && doRows(co.object("c1")).some((r: any) => r.key === tk) && d1Rows(db, "c1").some((r: any) => r.key === tk), "into the trash: the row moves in both");
  const back = await fileTrashHandler(env, "c1", () => true).restore({ id: "11111111-2222-4333-8444-555555555555", data: JSON.stringify({ key: tk, scope: { kind: "company" }, path: "a.txt" }) } as any);
  ok((back as any).restored && same(doRows(co.object("c1")), d1Rows(db, "c1").filter((r: any) => !r.key.includes("old-"))), "restored: the same in both", back);
  // A move of a row not copied yet: the object gets what D1 has
  r2.objects.set("c1/files/old-b", { bytes: new Uint8Array(20), uploaded: new Date() });
  const moved = await moveObject(env, "c1/files/old-b", "c1/files/renamed-b");
  ok(moved && doRows(co.object("c1")).find((r: any) => r.key === "c1/files/renamed-b")?.size === 20, "a move of a row from before: the object has the moved row as D1 has it", doRows(co.object("c1")));
  // putMany (paid) and an app's files
  const app = files("c1", "paid", { kind: "app", app: "shop", env: "preview" });
  const res = await app.putMany([1, 2, 3].map((i) => ({ path: `p${i}.txt`, body: new TextEncoder().encode("x".repeat(i)), size: i })));
  ok(res.every((r) => r.ok) && doRows(co.object("c1")).filter((r: any) => r.key.startsWith("c1/apps/shop/")).length === 3, "putMany: its rows in both", res);
  ok(same(await appFilesSize(env, "c1", "shop"), { files: 3, bytes: 6 }), "an app's size");
  ok(same(doRows(co.object("c1")), d1Rows(db, "c1").filter((r: any) => !r.key.includes("old-a"))), "after all of it: the object has every row D1 has but the one never touched", [doRows(co.object("c1")), d1Rows(db, "c1")]);
  // A write whose read-back fails: redo
  db.fail.readBack = 1;
  await files().put("c.txt", "ccc");
  ok(!doRows(co.object("c1")).some((r: any) => r.key === "c1/files/c.txt") && !!co.object("c1").sql.db.prepare("SELECT 1 FROM file_index_redo WHERE key = 'c1/files/c.txt'").get(), "a write whose read-back failed: in D1, waiting in redo");
}

// ---------- The backfill ----------
console.log("backfill");
{
  const db = d1();
  const r2 = new FakeR2();
  const co = companies(db);
  const env = { FILES: r2 as any, DB: db, COMPANY_DO: co.ns };
  const files = (tier: "free" | "paid" = "paid") => new ScopedFiles({ bucket: r2 as any, db, companies: co.ns, companyId: "c1", tier, scope: { kind: "company" } });
  // 40 rows from before the deploy (and their objects in R2)
  for (let i = 0; i < 40; i++) {
    const key = `c1/files/f${String(i).padStart(2, "0")}`;
    db.raw.prepare("INSERT INTO file_object VALUES (?, 'c1', ?, 'v0', '2026-01-01T00:00:00.000Z')").run(key, i + 1);
    r2.objects.set(key, { bytes: new Uint8Array(i + 1), uploaded: new Date() });
  }
  // Another company's rows sort next to these: never copied here
  db.raw.exec("INSERT INTO file_object VALUES ('c10/files/x', 'c10', 5, 'v', 'x'), ('c1-x/files/y', 'c1-x', 6, 'v', 'x')");
  const door = co.object("c1").door;
  let a = await door.fileIndexBackfill("c1", { pages: 2, pageSize: 7 });
  ok(a.mode === "copy" && a.copied === 14 && doRows(co.object("c1")).length === 14, "two pages of seven", a);
  // Between pages: a write in the copied part, one past it, a delete in each,
  // and a move from the part not copied yet into the copied part
  await files().put("f03", "new three");
  await files().put("f30", "new thirty");
  await files().put("zz-new", "brand new");
  await files().delete("f05");
  await files().delete("f35");
  await moveObject(env, "c1/files/f20", "c1/files/f00b");
  a = await door.fileIndexBackfill("c1", { pages: 1, pageSize: 7 });
  ok(a.mode === "copy", "not through yet", a);
  // The rest, with writes running at the same time as the pages
  const writes = (async () => {
    for (let i = 0; i < 12; i++) {
      if (i % 3 === 0) await files().put(`f${10 + i}`, "w".repeat(i + 1));
      else if (i % 3 === 1) await files().delete(`f${10 + i}`);
      else await moveObject(env, `c1/files/f${10 + i}`, `c1/files/g${i}`);
    }
  })();
  const pages = (async () => {
    for (let i = 0; i < 20 && (a = await door.fileIndexBackfill("c1", { pages: 1, pageSize: 7 })).mode !== "do"; i++);
  })();
  await Promise.all([writes, pages]);
  if (a.mode !== "do") a = await door.fileIndexBackfill("c1", { pages: 5, pageSize: 7 });
  const o = co.object("c1");
  // (writes after the switch reach D1 in the background)
  await co.settle();
  ok(a.mode === "do" && mode(o) === "do", "through: the object decides from now on", a);
  ok(same(doRows(o), d1Rows(db, "c1")), "the object's rows are exactly D1's (writes, deletes and moves during the copy)", [doRows(o).length, d1Rows(db, "c1").length, doRows(o).filter((r: any) => !d1Rows(db, "c1").some((x: any) => same(x, r)))]);
  ok(same(doSum(o), realTotal(doRows(o))), "its total is right", [doSum(o), realTotal(doRows(o))]);
  ok(!doRows(o).some((r: any) => !r.key.startsWith("c1/")), "no other company's rows (c10, c1-x)");
  const again = await door.fileIndexBackfill("c1", { pages: 3 });
  ok(again.mode === "do" && again.pages === 0, "called again: nothing to do", again);

  // ---------- "do" mode ----------
  console.log('"do" mode (the object decides)');
  // D1's total counted (as the first quota check of a free company does):
  // its triggers keep it from here, also with D1's copy of each change
  await (await import("../src/platform/file-total")).countCompany(db, "c1");
  // D1 changed behind the object's back: not read any more
  db.raw.exec("UPDATE file_object SET size = 999999 WHERE key = 'c1/files/f00'");
  const before = doRows(o).find((r: any) => r.key === "c1/files/f00");
  ok(Number((await fileIndex(env, "c1").rows(["c1/files/f00"]))[0]?.size) === Number(before?.size), "reads come from the object", before);
  db.raw.exec(`UPDATE file_object SET size = ${Number(before?.size)} WHERE key = 'c1/files/f00'`);
  const d1Before = db.raw.prepare("SELECT COUNT(*) AS n FROM file_object").get() as any;
  const callsBefore = o.calls;
  await files().put("after.txt", "after the move");
  ok(o.calls === callsBefore + 1, "a put is one call to the object (the quota check and the row)");
  await co.settle();
  ok(Number((db.raw.prepare("SELECT COUNT(*) AS n FROM file_object").get() as any).n) === Number(d1Before.n) + 1, "D1 gets the row after it");
  // Many writes on one key, quickly: D1 ends as the object
  await Promise.all(Array.from({ length: 15 }, (_, i) => (i % 4 === 3 ? files().delete("hot.txt") : files().put("hot.txt", "h".repeat(i + 1)))));
  await files().put("hot.txt", "final");
  await co.settle();
  ok(same(doRows(o), d1Rows(db, "c1")) && same(d1Total(db, "c1"), doSum(o)), "D1 gets each change in order: the same rows, and its file_total the same", [doRows(o).find((r: any) => r.key === "c1/files/hot.txt"), d1Rows(db, "c1").find((r: any) => r.key === "c1/files/hot.txt")]);
  // The free quota is checked in the object
  const used = doSum(o).bytes;
  let refused = false;
  try {
    await files("free").put("toolarge.bin", new Uint8Array(FILE_FREE_BYTES - used + 1));
  } catch (e: any) {
    refused = e.status === 507;
  }
  ok(refused && !doRows(o).some((r: any) => r.key.endsWith("toolarge.bin")), "over the free quota: refused by the object");
  await files("free").put("fits.bin", new Uint8Array(FILE_FREE_BYTES - used));
  ok(doSum(o).bytes === FILE_FREE_BYTES, "exactly at it: stored");
  await files("free").put("fits.bin", new Uint8Array(10));
  ok(doSum(o).bytes === used + 10, "a smaller replacement always fits");
  // D1's copy fails: the object goes on; D1 is behind, and says so
  await co.settle();
  db.fail.copy = true;
  await files().put("while-d1-down.txt", "x");
  await co.settle();
  db.fail.copy = false;
  ok(doRows(o).some((r: any) => r.key === "c1/files/while-d1-down.txt") && Number((o.sql.db.prepare("SELECT d1_behind FROM file_index_state").get() as any).d1_behind) === 1 && !d1Rows(db, "c1").some((r: any) => r.key === "c1/files/while-d1-down.txt"), "D1's copy fails: the put still works, D1 is behind (counted)", (o.sql.db.prepare("SELECT d1_behind FROM file_index_state").get() as any));
  await files().put("next.txt", "y");
  await co.settle();
  ok(d1Rows(db, "c1").some((r: any) => r.key === "c1/files/while-d1-down.txt") && !o.sql.db.prepare("SELECT 1 FROM file_index_redo").get(), "the next copy to D1 carries the one that failed");
  ok(Number((o.sql.db.prepare("SELECT d1_behind FROM file_index_state").get() as any).d1_behind) === 0, "and D1 caught up: the count of failed copies back to 0");
  // The recount: the object's own time decides when a large one counts again
  const idx = fileIndex(env, "c1");
  const r1 = await idx.recount(86400_000);
  o.sql.db.exec("UPDATE file_sum SET counted_at = '2026-01-01T00:00:00.000Z'");
  const r2b = await idx.recount(86400_000);
  const r3 = await idx.recount(86400_000);
  ok(r1.skipped === true && !r2b.skipped && r3.skipped === true, "a large company's recount: once a day by the object's own time (D1's file_total no longer moves for it)", [r1, r2b, r3]);
  // Reconcile: the object's rows against R2, D1 follows
  r2.objects.delete("c1/files/after.txt");
  r2.objects.set("c1/files/only-in-r2", { bytes: new Uint8Array(7), uploaded: new Date() });
  o.sql.db.exec("UPDATE file_object SET updated_at = '2026-01-01T00:00:00.000Z'");
  forgetCounts();
  const rec = await reconcileFileUsage(env as any, { companies: 5, now: Date.now() });
  await co.settle();
  ok(rec.some((r) => r.company === "c1" && r.fixed >= 2) && !doRows(o).some((r: any) => r.key === "c1/files/after.txt") && doRows(o).some((r: any) => r.key === "c1/files/only-in-r2"), "reconcile fixes the object's rows from R2", rec);
  ok(same(doRows(o).map((r: any) => r.key), d1Rows(db, "c1").map((r: any) => r.key)) && same(doSum(o), realTotal(doRows(o))), "and D1 follows", [doSum(o), realTotal(doRows(o))]);
  // Copy an app to another company (the move tool): the rows go to that company's object
  for (const p of ["a", "b"]) r2.objects.set(`c1/apps/web/production/${p}`, { bytes: new Uint8Array(3), uploaded: new Date() });
  const o3 = co.object("c3");
  await o3.door.fileIndexBackfill("c3", { pages: 1 });
  ok(mode(o3) === "do", "a company without files: through at once");
  const page = await copyAppFilesPage(env as any, { from: "c1", fromApp: "web", to: "c3", app: "web" });
  await co.settle();
  ok(page.copied === 2 && doRows(o3).length === 2 && doRows(o3).every((r: any) => r.key.startsWith("c3/apps/web/production/")) && d1Rows(db, "c3").length === 2, "a copy to another company: its rows in that company's object (and D1)", doRows(o3));
}

// ---------- Redo before the switch ----------
console.log("redo");
{
  const db = d1();
  const r2 = new FakeR2();
  const co = companies(db);
  const files = new ScopedFiles({ bucket: r2 as any, db, companies: co.ns, companyId: "c1", tier: "paid", scope: { kind: "company" } });
  await files.put("a", "a");
  db.fail.readBack = 1;
  await files.put("b", "bb");
  const o = co.object("c1");
  ok(doRows(o).length === 1, "b waits in redo");
  let a = await o.door.fileIndexBackfill("c1", { pages: 1 });
  ok(a.mode !== "do" && a.redo === 0 && doRows(o).length === 2, "the backfill sets redo first, no switch in that turn", a);
  a = await o.door.fileIndexBackfill("c1", { pages: 5 });
  ok(a.mode === "do" && same(doRows(o), d1Rows(db, "c1")), "then through", a);
  // A D1 error on a write (it may have happened anyway): redo too
  const db2 = d1();
  const co2 = companies(db2);
  const f2 = new ScopedFiles({ bucket: r2 as any, db: db2, companies: co2.ns, companyId: "c1", tier: "paid", scope: { kind: "company" } });
  await f2.put("x", "x");
  const o2 = co2.object("c1");
  await o2.door.fileIndexBackfill("c1", { pages: 1, pageSize: 1 });
  db2.fail.del = true;
  await f2.delete("x");
  db2.fail.del = false;
  ok(!!o2.sql.db.prepare("SELECT 1 FROM file_index_redo WHERE key = 'c1/files/x'").get(), "a write D1 failed: its key waits in redo");
  a = await o2.door.fileIndexBackfill("c1", { pages: 5 });
  ok(a.mode === "do" && same(doRows(o2), d1Rows(db2, "c1")), "and is set before the switch", [doRows(o2), d1Rows(db2, "c1")]);
}

// ---------- A turn that hangs ----------
console.log("a turn that hangs");
{
  const db = d1();
  const r2 = new FakeR2();
  const co = companies(db, 40);
  const files = new ScopedFiles({ bucket: r2 as any, db, companies: co.ns, companyId: "c1", tier: "paid", scope: { kind: "company" } });
  for (let i = 0; i < 6; i++) db.raw.prepare("INSERT INTO file_object VALUES (?, 'c1', 1, 'v0', 'x')").run(`c1/files/k${i}`);
  const o = co.object("c1");
  await o.door.fileIndexBackfill("c1", { pages: 1, pageSize: 2 });
  // The next page's read hangs; a delete in its range goes on meanwhile
  let release!: () => void;
  db.fail.hang = { match: /^SELECT key, size, ver, updated_at FROM file_object WHERE key >=? \?/, release: new Promise<void>((r) => (release = r)) };
  const page = o.door.fileIndexBackfill("c1", { pages: 1, pageSize: 2 });
  await new Promise((r) => setTimeout(r, 80));
  await files.delete("k2");
  ok(!d1Rows(db, "c1").some((r: any) => r.key === "c1/files/k2"), "while a page hangs, a write goes on after its time");
  release();
  const a = await page;
  await new Promise((r) => setTimeout(r, 10));
  ok(a.mode !== "do" && mode(o) === "d1" && !doRows(o).some((r: any) => r.key === "c1/files/k2"), "the late page isn't applied, and the copy starts over", [a, mode(o), doRows(o)]);
  let b = a;
  for (let i = 0; i < 10 && b.mode !== "do"; i++) b = await o.door.fileIndexBackfill("c1", { pages: 5, pageSize: 2 });
  ok(b.mode === "do" && same(doRows(o), d1Rows(db, "c1")), "then through, exactly D1's rows", [doRows(o), d1Rows(db, "c1")]);
}

// ---------- The page query's plan ----------
console.log("the page query walks the primary key");
{
  const db = d1();
  const add = db.raw.prepare("INSERT INTO file_object VALUES (?, ?, ?, 'v', 'x')");
  for (let i = 0; i < 3000; i++) add.run(`big/files/${String(i).padStart(5, "0")}`, "big", i % 7);
  for (let i = 0; i < 300; i++) add.run(`small${i % 30}/files/${i}`, `small${i % 30}`, 1);
  // (no ANALYZE: as on D1, without statistics)
  const planOf = (q: string) => rowsOf(db.raw, "EXPLAIN QUERY PLAN " + q, "big/", "big0", "big", 500).map((r: any) => String(r.detail));
  const plan = planOf(backfillPageSql("big/", ""));
  ok(plan.some((d) => /USING (INTEGER )?PRIMARY KEY|sqlite_autoindex_file_object_1/.test(d)) && !plan.some((d) => /file_object_company|TEMP B-TREE/.test(d)), "a page walks the key (not file_object_company, no sort)", plan);
  const plain = planOf(backfillPageSql("big/", "").replace("+company_id", "company_id"));
  ok(plain.some((d) => /file_object_company|TEMP B-TREE/.test(d)), "(with a plain company_id = ? it would take file_object_company and sort: what + avoids)", plain);
  // Rows SQLite looks at per page: seen() runs once for each row it reads
  let seen = 0;
  db.raw.function("seen", () => (seen++, 1));
  const visited = (q: string, ...a: unknown[]) => {
    seen = 0;
    const n = db.raw.prepare(q.replace(" WHERE ", " WHERE seen() AND ")).all(...(a as any[])).length;
    return { n, seen };
  };
  const cursor = "big/files/02500";
  const deep = visited(backfillPageSql("big/", cursor), lowerBound("big/", cursor).key, "big0", "big", 100);
  ok(deep.n === 100 && deep.seen <= 101, "a page deep into a company reads its page, not every row before the cursor", deep);
  const old = visited("SELECT key FROM file_object WHERE key >= ?1 AND key < ?2 AND key > ?3 AND +company_id = ?4 ORDER BY key LIMIT ?5", "big/", "big0", cursor, "big", 100);
  ok(old.seen > 2000, "(two lower bounds read every row from the start: what one avoids)", old);
  const list = visited(rangeSql("big/files/", cursor), lowerBound("big/files/", cursor).key, "big/files0", 100);
  ok(list.n === 100 && list.seen <= 101, "a listing page after a key: the same", list);
  ok(lowerBound("a/", "").op === ">=" && lowerBound("a/", "a/x").op === ">" && lowerBound("b/", "a/x").key === "b/", "the lower bound: from, or the key after once past it");
}

// ---------- The cleanup's delete in D1 ----------
console.log("a cleanup's delete walks the key range, and deletes exactly the prefix");
{
  const db = d1();
  const add = db.raw.prepare("INSERT INTO file_object VALUES (?, ?, ?, 'v', ?)");
  for (let i = 0; i < 3000; i++) add.run(`big/files/${String(i).padStart(5, "0")}`, "big", 1, "2026-01-01");
  add.run("big/files0", "big", 1, "2026-01-01");
  add.run("big/filesX/a", "big", 1, "2026-01-01");
  add.run("big/files/late", "big", 1, "2026-12-01");
  add.run("big/other/a", "big", 1, "2026-01-01");
  ok(prefixEnd("big/files/") === "big/files0" && prefixEnd("c1/") === "c10", "the end of a prefix: its last character one up");
  const plan = rowsOf(db.raw, "EXPLAIN QUERY PLAN " + FORGET_PREFIX_SQL, "big/files/", prefixEnd("big/files/"), "big", "2026-06-01").map((r: any) => String(r.detail));
  ok(plan.some((d) => /USING (INTEGER )?PRIMARY KEY|sqlite_autoindex_file_object_1/.test(d)) && !plan.some((d) => /file_object_company/.test(d)), "the delete walks the key (not every row of the company)", plan);
  db.raw.prepare(FORGET_PREFIX_SQL).run("big/files/", prefixEnd("big/files/"), "big", "2026-06-01");
  const left = rowsOf(db.raw, "SELECT key FROM file_object WHERE company_id = ? ORDER BY key", "big").map((r: any) => String(r.key));
  ok(same(left, ["big/files/late", "big/files0", "big/filesX/a", "big/other/a"]), "only rows under the prefix and not newer than until", left);
}

// ---------- A cleanup still waiting when the backfill comes ----------
console.log("a cleanup waiting in redo: the backfill does it on both sides and goes on");
{
  const db = d1();
  const co = companies(db, 40);
  for (let i = 0; i < 4; i++) db.raw.prepare("INSERT INTO file_object VALUES (?, 'c1', 1, 'v0', '2026-01-01')").run(`c1/apps/x1/k${i}`);
  for (let i = 0; i < 4; i++) db.raw.prepare("INSERT INTO file_object VALUES (?, 'c1', 1, 'v0', '2026-01-01')").run(`c1/files/k${i}`);
  const o = co.object("c1");
  await o.door.fileIndexBackfill("c1", { pages: 1, pageSize: 3 });
  o.sql.db.prepare("INSERT INTO file_index_redo_prefix (prefix, until) VALUES (?, ?)").run("c1/apps/x1/", "9");
  let b: any = null;
  let err = "";
  try {
    for (let i = 0; i < 10 && b?.mode !== "do"; i++) b = await o.door.fileIndexBackfill("c1", { pages: 5, pageSize: 3 });
  } catch (e) {
    err = String(e);
  }
  const waiting = (o.sql.db.prepare("SELECT COUNT(*) AS n FROM file_index_redo_prefix").get() as any).n;
  ok(!err && b?.mode === "do" && waiting === 0, "no error, nothing left waiting, the copy finished", { err, b, waiting });
  ok(!d1Rows(db, "c1").some((r: any) => r.key.startsWith("c1/apps/x1/")) && same(doRows(o), d1Rows(db, "c1")), "the prefix gone on both sides, the rest exactly D1's", [doRows(o), d1Rows(db, "c1")]);
}

// ---------- A queue of writes (the turn's time counts from its start) ----------
console.log("a queue of writes");
{
  const db = d1();
  const r2 = new FakeR2();
  const co = companies(db, 300);
  const files = new ScopedFiles({ bucket: r2 as any, db, companies: co.ns, companyId: "c1", tier: "paid", scope: { kind: "company" } });
  for (let i = 0; i < 30; i++) db.raw.prepare("INSERT INTO file_object VALUES (?, 'c1', 1, 'v', 'x')").run(`c1/files/${String(i).padStart(3, "0")}`);
  const o = co.object("c1");
  await o.door.fileIndexBackfill("c1", { pages: 2, pageSize: 10 });
  const cursor = (o.sql.db.prepare("SELECT cursor FROM file_index_state").get() as any).cursor;
  // Each statement 20 ms: a write about 60 ms, the 40th waits about 2.4 s
  db.fail.delayMs = 20;
  const errors: string[] = [];
  const err = console.error;
  console.error = (...m: unknown[]) => void errors.push(String(m[0]));
  await Promise.all(Array.from({ length: 40 }, (_, i) => fileIndex({ DB: db, COMPANY_DO: co.ns }, "c1").put([{ key: `c1/files/new-${i}`, size: 1, ver: "x" }])));
  await new Promise((r) => setTimeout(r, 400));
  console.error = err;
  db.fail.delayMs = 0;
  const s = o.sql.db.prepare("SELECT mode, cursor FROM file_index_state").get() as any;
  ok(!errors.some((e) => e.includes("file_index_turn_late")) && s.mode === "copy" && s.cursor === cursor && !o.sql.db.prepare("SELECT 1 FROM file_index_redo").get(), "40 writes in a queue, each 60 ms, a turn of 300 ms: none late, nothing in redo, the copy goes on", [s, errors.filter((e) => e.includes("late")).length]);
  ok(doRows(o).filter((r: any) => r.key.includes("new-")).length === 40, "and every one in the object");
  void files;
}

// ---------- An eviction in the middle of a change ----------
console.log("an eviction in the middle of a change");
{
  // "d1" mode: D1 has the change, the object is gone before it heard of it
  const db = d1();
  const r2 = new FakeR2();
  const co = companies(db);
  const files = new ScopedFiles({ bucket: r2 as any, db, companies: co.ns, companyId: "c1", tier: "paid", scope: { kind: "company" } });
  await files.put("a", "a");
  const o = co.object("c1");
  db.fail.hang = { match: /^SELECT key, size, ver, updated_at FROM file_object WHERE key IN/, release: new Promise<void>(() => {}) };
  void files.put("b", "bb");
  await new Promise((r) => setTimeout(r, 30));
  o.wake();
  ok(!!d1Rows(db, "c1").find((r: any) => r.key === "c1/files/b") && !doRows(o).find((r: any) => r.key === "c1/files/b") && !!o.sql.db.prepare("SELECT 1 FROM file_index_redo WHERE key = 'c1/files/b'").get(), "d1 mode: the key was noted before D1, so it waits in redo after the eviction");
  let a = await o.door.fileIndexBackfill("c1", { pages: 5 });
  ok(a.mode === "do" && same(doRows(o), d1Rows(db, "c1")), "the backfill sets it, then through", [doRows(o), d1Rows(db, "c1")]);
  // "do" mode: the object has the change, D1's copy is cut off
  o.pending.length = 0;
  db.fail.hang = { match: /^INSERT INTO file_object/, release: new Promise<void>(() => {}) };
  await files.put("c", "ccc");
  await new Promise((r) => setTimeout(r, 30));
  o.pending.length = 0;
  o.wake();
  ok(!d1Rows(db, "c1").find((r: any) => r.key === "c1/files/c") && !!o.sql.db.prepare("SELECT 1 FROM file_index_redo WHERE key = 'c1/files/c'").get(), "do mode: the change and its note for D1 together; the note outlives the eviction");
  a = await o.door.fileIndexBackfill("c1", { pages: 1 });
  await co.settle();
  ok(a.mode === "do" && a.redo === 0 && same(doRows(o), d1Rows(db, "c1")), "the cron's call flushes it to D1", [a, doRows(o), d1Rows(db, "c1")]);
  // The same for a cleanup of a prefix in "do" mode
  r2.objects.clear();
  db.fail.copy = true;
  await fileIndex({ DB: db, COMPANY_DO: co.ns }, "c1").forgetPrefix("c1/files/", "9");
  await co.settle();
  db.fail.copy = false;
  const behind = rowsOf(db.raw, "SELECT 1 FROM file_object WHERE company_id = 'c1'").length;
  db.fail.all = true;
  await co.settle();
  db.fail.all = false;
  a = await o.door.fileIndexBackfill("c1", { pages: 1 });
  await co.settle();
  ok(!doRows(o).length && !d1Rows(db, "c1").length && a.redo === 0, "a cleanup's D1 copy that failed is flushed later too", [behind, d1Rows(db, "c1")]);
}

// ---------- D1's own count before the switch ----------
console.log("D1's own count before the switch");
{
  const db = d1();
  const co = companies(db);
  for (let i = 0; i < 9; i++) db.raw.prepare("INSERT INTO file_object VALUES (?, 'c1', 2, 'v', 'x')").run(`c1/files/${i}`);
  const o = co.object("c1");
  await o.door.fileIndexBackfill("c1", { pages: 2, pageSize: 3 });
  // Changed in D1 behind the object's back, in the part already copied
  db.raw.exec("UPDATE file_object SET size = 50 WHERE key = 'c1/files/0'");
  const errors: string[] = [];
  const err = console.error;
  console.error = (...m: unknown[]) => void errors.push(String(m[0]));
  let a = await o.door.fileIndexBackfill("c1", { pages: 2, pageSize: 3 });
  console.error = err;
  ok(a.mode !== "do" && errors.some((e) => e.includes("file_index_count_off")) && mode(o) === "d1", "a difference with D1's count: no switch, the copy starts over", [a, errors]);
  for (let i = 0; i < 10 && a.mode !== "do"; i++) a = await o.door.fileIndexBackfill("c1", { pages: 5, pageSize: 3 });
  ok(a.mode === "do" && same(doRows(o), d1Rows(db, "c1")), "copied again: through, the same as D1");
}

// ---------- The rollback ----------
console.log("the rollback (state reset)");
{
  const db = d1();
  const r2 = new FakeR2();
  const co = companies(db);
  const env = { DB: db, COMPANY_DO: co.ns };
  const files = new ScopedFiles({ bucket: r2 as any, db, companies: co.ns, companyId: "c1", tier: "paid", scope: { kind: "company" } });
  await files.put("a", "a");
  await moveFileIndexes(env);
  const o = co.object("c1");
  ok(mode(o) === "do", "moved");
  // D1's copies fail for a while: the reset waits for them
  db.fail.copy = true;
  await files.put("b", "bb");
  await co.settle();
  db.raw.exec("UPDATE file_index SET state = 'reset'");
  let r = await moveFileIndexes(env);
  await co.settle();
  ok(r.some((x) => x.company === "c1" && x.mode === "reset") && mode(o) === "do" && rowsOf(db.raw, "SELECT state FROM file_index")[0].state === "reset", "D1 can't get what it lacks: the object keeps deciding, the reset waits", r);
  db.fail.copy = false;
  r = await moveFileIndexes(env);
  await co.settle();
  ok(mode(o) === "d1" && rowsOf(db.raw, "SELECT state FROM file_index")[0].state === "held" && same(d1Rows(db, "c1").map((x: any) => x.key), ["c1/files/a", "c1/files/b"]), "then: D1 has everything, the object is back to D1 deciding, held", [mode(o), rowsOf(db.raw, "SELECT state FROM file_index")]);
  await files.put("c", "ccc");
  ok(!!d1Rows(db, "c1").find((x: any) => x.key === "c1/files/c"), "writes go to D1 first again (a revert of the code is safe)");
  await moveFileIndexes(env);
  ok(mode(o) === "d1", "held: not copied again");
  db.raw.exec("UPDATE file_index SET state = 'copying' WHERE state = 'held'");
  await moveFileIndexes(env);
  ok(mode(o) === "do" && same(doRows(o), d1Rows(db, "c1")), "set to copying by hand: copied again from the start, through");
}

// ---------- The rollback with the stop row (the runbook) ----------
console.log("the rollback: the stop row");
{
  const db = d1();
  const r2 = new FakeR2();
  const co = companies(db);
  const env = { DB: db, COMPANY_DO: co.ns };
  const filesOf = (c: string) => new ScopedFiles({ bucket: r2 as any, db, companies: co.ns, companyId: c, tier: "paid", scope: { kind: "company" } });
  const state = () => Object.fromEntries(rowsOf(db.raw, "SELECT company_id, state FROM file_index ORDER BY company_id").map((x: any) => [x.company_id, x.state]));
  const safe = () => state()["*"] === "held" && Number((db.raw.prepare("SELECT COUNT(*) AS n FROM file_index WHERE company_id != '*' AND state NOT IN ('held', 'gone')").get() as any).n) === 0;
  await filesOf("c1").put("a", "a");
  await moveFileIndexes(env);
  ok(mode(co.object("c1")) === "do", "c1 moved");
  // c2 gets files after that run (no row yet); then the stop row
  await filesOf("c2").put("x", "xxxxx");
  db.raw.prepare("INSERT INTO file_index (company_id, state, copied, updated_at) VALUES ('*', 'held', 0, ?) ON CONFLICT(company_id) DO UPDATE SET state = 'held'").run(new Date().toISOString());
  await moveFileIndexes(env);
  await co.settle();
  ok(mode(co.object("c1")) === "d1" && state().c1 === "held" && state().c2 === undefined && mode(co.object("c2")) === "d1", "stopped: c1 back to D1 deciding (held); c2 never copied, not even started", state());
  ok(safe(), "the gate: the stop row held and no row but held or gone: safe to revert", state());
  for (let i = 0; i < 3; i++) await moveFileIndexes(env);
  ok(mode(co.object("c2")) === "d1" && state().c2 === undefined, "while stopped, nothing is copied");
  // The old code (reverted) writes D1 alone
  db.raw.exec("INSERT INTO file_object VALUES ('c2/files/y', 'c2', 1000, 'v', 'x'), ('c1/files/z', 'c1', 7, 'v', 'x')");
  // Roll forward: the stop row goes, held to copying
  db.raw.exec("DELETE FROM file_index WHERE company_id = '*'; UPDATE file_index SET state = 'copying' WHERE state = 'held'");
  ok((await fileIndex(env, "c2").total()) === 1005 && (await fileIndex(env, "c1").total()) === 8, "rolled forward: each total is D1's, with what the old code wrote");
  for (let i = 0; i < 3; i++) await moveFileIndexes(env);
  ok(mode(co.object("c1")) === "do" && mode(co.object("c2")) === "do" && same(doRows(co.object("c1")), d1Rows(db, "c1")) && same(doRows(co.object("c2")), d1Rows(db, "c2")), "copied again from the start: both moved, the same as D1");

  // A cron run going on while a company is reset: the reset wins, no switch
  db.raw.exec("UPDATE file_index SET state = 'copying' WHERE company_id = 'c1'");
  co.object("c1").sql.db.exec("UPDATE file_index_state SET mode = 'd1', cursor = NULL, copied = 0");
  let release!: () => void;
  db.fail.hang = { match: /^SELECT COUNT\(\*\) AS n, COALESCE\(SUM\(size\), 0\) AS b FROM file_object WHERE company_id/, release: new Promise<void>((r) => (release = r)) };
  const running = moveFileIndexes(env);
  await new Promise((r) => setTimeout(r, 30));
  db.raw.exec("UPDATE file_index SET state = 'reset' WHERE company_id = 'c1'");
  release();
  await running;
  ok(mode(co.object("c1")) !== "do" && state().c1 === "reset", "a reset while the cron was switching it: no switch, and the row stays reset (not done)", [mode(co.object("c1")), state()]);
  await moveFileIndexes(env);
  ok(state().c1 === "held", "the next run holds it");

  // An unplanned revert: the code went back while c2's object decided,
  // the old code wrote D1 alone; before this code is back, the stop row
  db.raw.exec("INSERT INTO file_object VALUES ('c2/files/w', 'c2', 50, 'v', 'x')");
  db.raw.prepare("INSERT INTO file_index (company_id, state, copied, updated_at) VALUES ('*', 'held', 0, ?) ON CONFLICT(company_id) DO UPDATE SET state = 'held'").run(new Date().toISOString());
  co.object("c2").wake();
  ok(mode(co.object("c2")) === "do" && (await fileIndex(env, "c2").total()) === 1055 && mode(co.object("c2")) === "d1", "this code back with the stop row: the object checks on waking and goes back to D1 deciding before it answers");
}

// ---------- The cron ----------
console.log("the cron (moveFileIndexes)");
{
  const before = d1({ index: false });
  const co0 = companies(before);
  before.raw.exec("INSERT INTO file_object VALUES ('c1/files/a', 'c1', 1, 'v', 'x')");
  ok((await moveFileIndexes({ DB: before, COMPANY_DO: co0.ns })).length === 0 && co0.objects.size === 0, "before migration 0148: nothing, no object woken");

  const db = d1();
  const co = companies(db);
  for (let i = 0; i < 30; i++) db.raw.prepare("INSERT INTO file_object VALUES (?, 'c1', 1, 'v', 'x')").run(`c1/files/${String(i).padStart(2, "0")}`);
  db.raw.exec("INSERT INTO file_object VALUES ('c2/files/a', 'c2', 2, 'v', 'x'), ('gone1/files/a', 'gone1', 3, 'v', 'x'), ('broken/files/a', 'broken', 4, 'v', 'x'), ('c3/files/a', 'c3', 5, 'v', 'x')");
  co.object("gone1").stored = undefined;
  // c3 exists (the company table), but its object never stored its id
  co.object("c3").stored = undefined;
  co.object("broken").broken = true;
  const env = { DB: db, COMPANY_DO: co.ns };
  let r = await moveFileIndexes(env, { pages: 4, perCompany: 2, pageSize: 5 });
  const state = () => Object.fromEntries(rowsOf(db.raw, "SELECT company_id, state FROM file_index ORDER BY company_id").map((x: any) => [x.company_id, x.state]));
  ok(r.length >= 2 && state().broken === "failed" && state().c1 === "copying", "a budget of pages: c1 two pages, a broken object failed", [r, state()]);
  for (let i = 0; i < 10 && Object.values(state()).some((s) => s !== "done" && s !== "gone" && s !== "failed"); i++) r = await moveFileIndexes(env, { pages: 4, perCompany: 2, pageSize: 5 });
  co.object("broken").broken = false;
  for (let i = 0; i < 5 && state().broken !== "done"; i++) await moveFileIndexes(env, { pages: 4, perCompany: 2, pageSize: 5 });
  ok(same(state(), { broken: "done", c1: "done", c2: "done", c3: "failed", gone1: "gone" }), "in time: every company done, the deleted one gone, one whose object doesn't know it failed (tried again)", state());
  co.object("c3").stored = "c3";
  await moveFileIndexes(env);
  ok(state().c3 === "done", "and once it does: done");
  ok(!rowsOf(co.object("gone1").sql.db, "SELECT name FROM sqlite_master WHERE type = 'table'").length, "the deleted company's object got no tables");
  ok(same(doRows(co.object("c1")), d1Rows(db, "c1")) && rowsOf(db.raw, "SELECT files FROM file_index WHERE company_id = 'c1'")[0]?.files === 30, "c1's rows copied, its central row counts them");
  const calls = [...co.objects.values()].reduce((n, o) => n + o.calls, 0);
  ok((await moveFileIndexes(env)).length === 0 && [...co.objects.values()].reduce((n, o) => n + o.calls, 0) === calls, "nothing left: no object woken");
}

// ---------- A deleted company ----------
console.log("a deleted company");
{
  const db = d1();
  const r2 = new FakeR2();
  const co = companies(db);
  const env = { FILES: r2 as any, DB: db, COMPANY_DO: co.ns };
  const files = new ScopedFiles({ bucket: r2 as any, db, companies: co.ns, companyId: "c2", tier: "paid", scope: { kind: "company" } });
  await files.put("a", "aaa");
  await co.object("c2").door.fileIndexBackfill("c2", { pages: 2 });
  ok(mode(co.object("c2")) === "do", "c2 moved");
  await files.put("b", "bb");
  await co.settle();
  // Deleted: the company row goes, the object is wiped
  db.raw.exec("DELETE FROM company WHERE id = 'c2'");
  co.object("c2").stored = undefined;
  const calls = co.object("c2").calls;
  const out = await runFilesCleanup(env as any, "c2/");
  ok(out.done && out.deleted === 2 && !d1Rows(db, "c2").length && co.object("c2").calls === calls, "the whole company's cleanup: D1's rows go, its object isn't woken", [out, co.object("c2").calls - calls]);
  ok((await fileIndex(env, "c2").total()) === 0, "asked anyway: D1 alone answers");
}

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
