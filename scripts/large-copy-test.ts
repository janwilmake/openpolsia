// A large stored file on its way to another key (copy-object.ts): the trash
// and back, copyFile, a move to another company. The buckets here refuse to
// stream a body over 25 MB, as the company's object does by running out of
// memory (25 Dec 2026: deleteFile of 1 GB); parts that R2 copies itself
// (s3-fakes.ts) and parts of a body work. node scripts/check.mjs files
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileObjects, doSql } from "./file-index-fakes";
import { openUploads, s3Error, s3Parts } from "./s3-fakes";
import { regionEnv } from "../src/platform/region-files";
import { fileTrashHandler, handleFilesApi } from "../src/capabilities/files/files-api";
import { copyCompanyFilesPage, copyDocFilesPage, trashDocumentsAndFiles, trashFolder, unlistedTrash, withDocFiles } from "../src/capabilities/files/doc-files";
import { moveObject } from "../src/capabilities/files/copy-object";
import { forgetRunning, oneAtATime } from "../src/capabilities/shell/queue";
import { copyAppFilesPage, reconcileFileUsage } from "../src/capabilities/files/files-cron";
import { CompanyTrash, DOCUMENT_TRASH, addTrash, TRASH_SQL, forgetBusy } from "../src/platform/trash";
import { DOC_REV_SQL } from "../src/platform/doc-store";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 6).join("\n  "));
  }
}
console.error = () => {};
const MB = 1024 * 1024;
const GB = 1024 * MB;
const MAX_STREAM = 25 * MB;

// ---------- R2: two buckets, and its S3 API ----------

interface Obj {
  size: number;
  etag: string;
  uploaded: Date;
  httpMetadata: { contentType?: string };
  customMetadata?: Record<string, string>;
  /** Which bytes these are, whatever the etag says */
  content?: number;
}
let clock = Date.parse("2026-12-25T21:00:00Z");
let etags = 0;
class Bucket {
  objects = new Map<string, Obj>();
  /** The bodies that were read whole, and the largest part of one */
  largestRead = 0;
  uploads = 0;
  aborted = 0;
  failDelete = false;
  set(key: string, size: number, type = "video/mp4", more: Partial<Obj> = {}) {
    const o = { size, etag: `etag${++etags}`, uploaded: new Date((clock += 1000)), httpMetadata: { contentType: type }, content: etags, ...more };
    this.objects.set(key, o);
    return o;
  }
  private meta(key: string) {
    const o = this.objects.get(key);
    return o ? { ...o, key, httpEtag: `"${o.etag}"` } : null;
  }
  async head(key: string) {
    return this.meta(key);
  }
  async get(key: string, opts: any = {}) {
    const o = this.meta(key);
    if (!o) return null;
    if (opts?.onlyIf?.etagMatches && opts.onlyIf.etagMatches !== o.etag) return o;
    const n = opts?.range ? opts.range.length : o.size;
    const read = () => {
      if (n > MAX_STREAM) throw new Error("Durable Object's isolate exceeded its memory limit and was reset.");
      this.largestRead = Math.max(this.largestRead, n);
      return new Uint8Array(n);
    };
    return { ...o, body: new ReadableStream({ pull: (c) => { try { c.enqueue(read()); c.close(); } catch (e) { c.error(e); } } }, { highWaterMark: 0 }) };
  }
  async put(key: string, value: any, opts: any = {}) {
    const size = value instanceof Uint8Array ? value.byteLength : (await new Response(value).arrayBuffer()).byteLength;
    if (opts.onlyIf?.get("If-None-Match") === "*" && this.objects.has(key)) return null;
    this.set(key, size, opts.httpMetadata?.contentType, { customMetadata: opts.customMetadata });
    return this.meta(key);
  }
  async createMultipartUpload(key: string, opts: any = {}) {
    this.uploads++;
    const sizes: number[] = [];
    return {
      uploadPart: async (n: number, b: ArrayBuffer) => ((sizes[n - 1] = b.byteLength), { partNumber: n, etag: "p" + n }),
      complete: async (parts: any[]) => {
        assert.ok(sizes.slice(0, -1).every((s) => s === sizes[0] && s >= 5 * MB), "R2's parts are the same size, 5 MB or more");
        assert.equal(parts.length, sizes.length);
        this.set(key, sizes.reduce((a, b) => a + b, 0), opts.httpMetadata?.contentType, { etag: `etag${++etags}-${parts.length}`, customMetadata: opts.customMetadata });
      },
      abort: async () => void this.aborted++
    };
  }
  async list(o: any = {}) {
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(o.prefix || "") && k > (o.startAfter || "")).sort();
    return { objects: keys.slice(0, o.limit || 1000).map((k) => this.meta(k)!), truncated: false };
  }
  async delete(keys: string | string[]) {
    if (this.failDelete) throw new Error("the object was reset");
    for (const k of [keys].flat()) this.objects.delete(k);
  }
  keys() {
    return [...this.objects.keys()].sort();
  }
}
const def = new Bucket();
const eu = new Bucket();
let copies = 0;
/** During a copy, before it lands */
let during: (() => void) | null = null;
/** Right before a copy lands, after every look of ours */
let landing: (() => void) | null = null;
/** How the next copy goes wrong: "lost", made but its answer never comes; "500"; "short", half of it is there */
let wrong: "lost" | "500" | "short" | null = null;
const R2 = { R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", R2_BUCKET: "files-test", R2_BUCKET_EU: "files-eu-test", R2_ACCESS_KEY_ID: "AKTEST", R2_SECRET_ACCESS_KEY: "test-secret-not-real" };
globalThis.fetch = (async (input: any, init: any = {}) => {
  const u = new URL(String(input));
  const h = new Headers(init.headers);
  const [, bucket, ...rest] = decodeURIComponent(u.pathname).split("/");
  if (h.has("x-amz-copy-source")) assert.equal(decodeURIComponent(h.get("x-amz-copy-source")!).split("/")[1], bucket, "a copy stays in its bucket");
  assert.equal(u.hostname.includes(".eu."), bucket === R2.R2_BUCKET_EU);
  assert.ok(init.signal instanceof AbortSignal, "every request has a timeout");
  const b = bucket === R2.R2_BUCKET_EU ? eu : def;
  const last = init.method === "POST" && u.searchParams.has("uploadId");
  if (init.method === "PUT") {
    during?.();
    during = null;
  }
  if (last) {
    landing?.();
    landing = null;
  }
  const w = last ? wrong : null;
  if (last) wrong = null;
  if (w === "500") return s3Error(500, "InternalError");
  const store = {
    get: (k: string) => b.objects.get(k),
    set: (k: string, o: any) => {
      copies++;
      b.set(k, w === "short" ? o.size / 2 : o.size, o.contentType, { etag: o.etag, customMetadata: o.customMetadata, content: b.objects.get(o.from)?.content });
    }
  };
  const res = s3Parts(store, rest.join("/"), init.method, u, h, init.body)!;
  if (w === "lost") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  return res;
}) as typeof fetch;

// ---------- D1, the companies ----------

const raw = new DatabaseSync(":memory:");
raw.exec(`CREATE TABLE company (id TEXT, slug TEXT, name TEXT, user_id TEXT, region TEXT, region_moving_at TEXT);
  CREATE TABLE company_trash (company_id TEXT, company TEXT);
  INSERT INTO company VALUES ('c1', 'one', 'One', 'u1', NULL, NULL), ('c2', 'two', 'Two', 'u1', NULL, NULL), ('e1', 'eu', 'Eu', 'u1', 'eu', NULL);`);
for (const m of ["0013_daily_caps", "0022_files", "0120_file_total"]) raw.exec(readFileSync(`migrations/${m}.sql`, "utf8"));
raw.exec("CREATE TABLE mcp_upload_part (trash_id TEXT)");
raw.exec("CREATE TABLE company_usage (company_id TEXT, month TEXT, app TEXT, metric TEXT, amount REAL)");
const stmt = (q: string, args: any[] = []): any => ({
  bind: (...a: any[]) => stmt(q, a),
  first: async () => raw.prepare(q).get(...args) ?? null,
  run: async () => ({ success: true, meta: { changes: Number(raw.prepare(q).run(...args).changes) } }),
  all: async () => ({ results: raw.prepare(q).all(...args) })
});
const DB = { prepare: (q: string) => stmt(q), batch: async (s: any[]) => Promise.all(s.map((x) => x.all())) } as any;
const index = fileObjects(DB);
const env = regionEnv({ DB, FILES: def, FILES_EU: eu, COMPANY_DO: index.ns, ...R2 } as any) as any;
const bucketOf = (id: string) => (id === "e1" ? eu : def);
const sqls = new Map<string, any>();
const sqlOf = (id: string) => {
  let s = sqls.get(id);
  if (!s) {
    s = doSql();
    s.exec("CREATE TABLE document (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)");
    s.exec("CREATE TABLE document_source (id TEXT PRIMARY KEY, host TEXT, saved_at TEXT)");
    s.exec(DOC_REV_SQL);
    s.exec(TRASH_SQL);
    sqls.set(id, s);
  }
  return s;
};
/** A stored file, counted */
const store = (id: string, path: string, size: number, type?: string) => {
  const key = `${id}/files/${path}`;
  index.rows(id).set({ key, size, ver: "v" + ++etags, updated_at: "2026-12-25" });
  return bucketOf(id).set(key, size, type);
};
const rows = (id: string) => (index.rows(id).range("", "\uffff", 1000) as any[]).map((r) => [r.key, Number(r.size)]);
const api = async (id: string, method: string, path: string, headers: Record<string, string> = {}) => {
  const caller = { companyId: id, tier: "paid" as const, trash: (f: any) => addTrash(sqlOf(id), { id: f.id, kind: "file", name: f.path, data: { scope: f.scope, path: f.path, key: f.key, size: f.size, contentType: f.contentType } }) };
  const r = await handleFilesApi(env, caller, new Request("https://files.internal/api/files/" + path, { method, headers }));
  return { status: r.status, ...((await r.json().catch(() => ({}))) as any) };
};
const trash = (id: string) => {
  const sql = sqlOf(id);
  return new CompanyTrash(sql, { file: fileTrashHandler(env, id, () => true), document: withDocFiles(DOCUMENT_TRASH(sql), sql, env, id) } as any);
};
const fresh = () => {
  def.objects.clear();
  eu.objects.clear();
  for (const id of ["c1", "c2", "e1"]) {
    sqls.delete(id);
    for (const [k] of rows(id)) index.rows(id).drop(k);
  }
  copies = def.largestRead = eu.largestRead = def.uploads = eu.uploads = def.aborted = eu.aborted = 0;
  def.failDelete = eu.failDelete = false;
  during = landing = wrong = null;
};

// ---------- The trash ----------

for (const [id, size] of [["c1", 4_900_000_000], ["e1", 1200 * MB], ["c1", 26 * MB]] as const) {
  await test(`deleteFile and back: ${Math.round(size / MB)} MB in ${id === "e1" ? "the EU" : "the default bucket"}, R2 copies it, no byte of it comes here`, async () => {
    fresh();
    const b = bucketOf(id);
    const was = store(id, "media/film.mp4", size);
    const d = await api(id, "DELETE", "media/film.mp4");
    assert.equal(d.status, 200, JSON.stringify(d));
    const key = `${id}/trash/${d.trashed[0].id}`;
    assert.deepEqual(b.keys(), [key]);
    assert.deepEqual(rows(id), [[key, size]]);
    const r: any = await trash(id).restore(d.trashed[0].id);
    assert.ok(!r.error, r.error);
    assert.deepEqual(b.keys(), [`${id}/files/media/film.mp4`]);
    const back = b.objects.get(`${id}/files/media/film.mp4`)!;
    assert.deepEqual([back.content, back.httpMetadata.contentType], [was.content, "video/mp4"]);
    assert.deepEqual(rows(id), [[`${id}/files/media/film.mp4`, size]]);
    assert.deepEqual([copies, b.largestRead], [2, 0]);
  });
}

await test("a small one still streams: no S3 request", async () => {
  fresh();
  store("c1", "a.mp4", 3 * MB);
  assert.equal((await api("c1", "DELETE", "a.mp4")).status, 200);
  assert.deepEqual([copies, def.largestRead], [0, 3 * MB]);
});

await test("deleteDocuments, a folder's replacement and back: large files too", async () => {
  fresh();
  store("c1", "media/a.mp4", GB);
  store("c1", "media/b.zip", 2 * GB, "application/zip");
  const d = { sql: sqlOf("c1"), env, companyId: "c1" };
  const one: any = await trashDocumentsAndFiles(d, { paths: ["media/a.mp4"] }, "mcp");
  assert.deepEqual([one.files, one.filesError], [["media/a.mp4"], undefined], JSON.stringify(one));
  assert.ok(!((await trash("c1").restore(one.trashed[0].id)) as any).error);
  store("c1", "pics/c.png", 300 * MB, "image/png");
  const f: any = await trashFolder(d, "pics", { by: "mcp", name: "pics/" });
  assert.deepEqual(f.files, ["pics/c.png"]);
  // Another one there now: aside first, then the old one back
  store("c1", "pics/c.png", 200 * MB, "image/png");
  const r: any = await trash("c1").restore(f.id);
  assert.match(r.filesNote, /in the trash/);
  assert.equal(def.objects.get("c1/files/pics/c.png")!.size, 300 * MB);
  assert.equal(rows("c1").reduce((n, x) => n + x[1], 0), 3 * GB + 500 * MB);
  assert.equal(def.largestRead, 0);
});

await test("a file replaced while it is copied stays, with its row, and no copy of the old one is left", async () => {
  fresh();
  store("c1", "a.mp4", GB);
  during = () => void store("c1", "a.mp4", 2 * GB);
  const d = await api("c1", "DELETE", "a.mp4");
  assert.equal(d.status, 409, JSON.stringify(d));
  assert.deepEqual(def.keys(), ["c1/files/a.mp4"]);
  assert.deepEqual(rows("c1"), [["c1/files/a.mp4", 2 * GB]]);
});

await test("a copy that fails, or is there but not whole: the file stays where it is", async () => {
  for (const w of ["500", "short"] as const) {
    fresh();
    store("c1", "a.mp4", GB);
    wrong = w;
    assert.equal((await api("c1", "DELETE", "a.mp4")).status, 500, w);
    assert.equal(def.objects.get("c1/files/a.mp4")!.size, GB, w);
    assert.deepEqual(rows("c1"), [["c1/files/a.mp4", GB]], w);
    // and the next try does it
    assert.equal((await api("c1", "DELETE", "a.mp4")).status, 200, w);
    assert.deepEqual([def.keys().length, def.objects.get(def.keys()[0])!.size], [1, GB], w);
  }
});

await test("cut off after the copy (a restart, a lost answer): the next try goes on with that copy, nothing twice", async () => {
  fresh();
  store("c1", "a.mp4", GB);
  wrong = "lost";
  assert.equal((await api("c1", "DELETE", "a.mp4")).status, 500);
  assert.equal(def.keys().length, 2);
  def.failDelete = true;
  assert.equal((await api("c1", "DELETE", "a.mp4")).status, 500);
  def.failDelete = false;
  const d = await api("c1", "DELETE", "a.mp4");
  assert.equal(d.status, 200, JSON.stringify(d));
  assert.equal(copies, 1);
  assert.deepEqual(rows("c1"), [[`c1/trash/${d.trashed[0].id}`, GB]]);
  assert.equal(def.keys().length, 1);
  // The way back, cut off the same way: its own name, not "a (2).mp4"
  wrong = "lost";
  assert.match(((await trash("c1").restore(d.trashed[0].id)) as any).error, /failed/);
  const r: any = await trash("c1").restore(d.trashed[0].id);
  assert.equal(r.path, "a.mp4", JSON.stringify(r));
  assert.deepEqual([def.keys(), rows("c1"), copies], [["c1/files/a.mp4"], [["c1/files/a.mp4", GB]], 2]);
});

await test("restored where another file is now, also one that came during the copy: beside it, never over it", async () => {
  fresh();
  store("c1", "a.mp4", GB);
  const d = await api("c1", "DELETE", "a.mp4");
  during = () => void store("c1", "a.mp4", 7 * MB);
  const r: any = await trash("c1").restore(d.trashed[0].id);
  assert.equal(r.path, "a (2).mp4", JSON.stringify(r));
  assert.deepEqual(rows("c1"), [["c1/files/a (2).mp4", GB], ["c1/files/a.mp4", 7 * MB]]);
});

await test("the same path and bytes deleted twice, with an upload between: two entries", async () => {
  fresh();
  const o = store("c1", "a.mp4", GB);
  const one = await api("c1", "DELETE", "a.mp4");
  store("c1", "a.mp4", GB);
  def.objects.get("c1/files/a.mp4")!.etag = o.etag;
  const two = await api("c1", "DELETE", "a.mp4");
  assert.notEqual(one.trashed[0].id, two.trashed[0].id);
  assert.equal(def.keys().length, 2);
});

// ---------- Two calls at once, and what is left behind ----------

const entriesOf = (id: string) => ([...sqlOf(id).exec("SELECT id FROM trash")] as { id: string }[]).map((e) => e.id);
/** An index call that fails, n times */
const failIndex = (id: string, op: string, times = 1) => {
  const o: any = index.object(id);
  const run = o.door.fileIndex.bind(o.door);
  let n = 0;
  o.door.fileIndex = async (c: any, x: any) => {
    if (x.op === op && n++ < times) throw new Error("object unreachable");
    return run(c, x);
  };
  return () => void (o.door.fileIndex = run);
};
const DAYS = 86400_000;
/** The company's object asked by the reconcile */
const unlisted = async (id: string, days: number) => {
  const lines: any[] = [];
  const log = console.log;
  console.log = (x: any) => void lines.push(JSON.parse(x));
  try {
    return { ids: await unlistedTrash({ sql: sqlOf(id), env, companyId: id }, clock + days * DAYS), lines };
  } finally {
    console.log = log;
  }
};
/** The 20 seconds of a queue, and the 30 of the reconcile, as 20 ms */
const soon = async <T>(work: () => Promise<T>): Promise<T> => {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((f: any, ms: any, ...a: any[]) => real(f, ms === 20_000 || ms === 30_000 ? 20 : ms, ...a)) as any;
  try {
    return await work();
  } finally {
    globalThis.setTimeout = real;
  }
};

for (const size of [GB, 1000]) {
  await test(`two deletes of one file at once (${size} bytes), its row missing, the index failing: one has it, listed and counted, and it comes back`, async () => {
    for (const how of ["row", "no row", "put", "rollback"]) {
      fresh();
      store("c1", "a.mp4", size);
      if (how === "no row") index.rows("c1").drop("c1/files/a.mp4");
      const heal = how === "put" || how === "rollback" ? failIndex("c1", how) : () => {};
      const out = await Promise.all([api("c1", "DELETE", "a.mp4"), api("c1", "DELETE", "a.mp4")]);
      heal();
      assert.equal(out.filter((o) => o.status === 200).length, 1, how + JSON.stringify(out));
      const [id] = entriesOf("c1");
      assert.deepEqual(def.keys(), [`c1/trash/${id}`], how);
      assert.ok(rows("c1").some(([k, n]) => k === `c1/trash/${id}` && n === size), how);
      const r: any = await trash("c1").restore(id);
      assert.equal(r.path, "a.mp4", JSON.stringify(r));
      assert.deepEqual(def.keys(), ["c1/files/a.mp4"]);
    }
  });
}

await test("a delete that waited while the file went and an older one came back: the first one's copy isn't written over", async () => {
  fresh();
  store("c1", "a.mp4", 357);
  const old = (await api("c1", "DELETE", "a.mp4")).trashed[0].id;
  store("c1", "a.mp4", GB);
  // The second delete looks before the first one is done, and has its turn after the restore
  const [first, back, second] = await Promise.all([api("c1", "DELETE", "a.mp4"), trash("c1").restore(old), api("c1", "DELETE", "a.mp4")]);
  assert.ok(!(back as any).error);
  // (either one may be first)
  assert.ok([first, second].every((d) => [200, 404, 409].includes(d.status)));
  const has = [first, second].flatMap((d) => d.trashed ?? []).map((t: any) => t.id);
  assert.ok(has.some((id) => def.objects.get(`c1/trash/${id}`)?.size === GB && entriesOf("c1").includes(id)), def.keys().join());
});

await test("no row at the trash key, no delete: the file stays, in words anyone understands", async () => {
  fresh();
  store("c1", "a.mp4", GB);
  const heal = failIndex("c1", "put");
  const d = await api("c1", "DELETE", "a.mp4");
  heal();
  assert.deepEqual([d.status, d.error], [500, "The file couldn't be moved right now. Try again."]);
  assert.ok(def.objects.has("c1/files/a.mp4"));
  wrong = "500";
  const c = await api("c1", "PUT", "b.mp4", { "x-copy-from": "a.mp4" });
  assert.equal(c.error, "The file couldn't be copied right now. Try again.");
});

await test("written after the copy was made and counted: the new file stays, the old one is in the trash", async () => {
  fresh();
  store("c1", "a.mp4", GB);
  const head = def.head.bind(def);
  // The last look but one is at the copy
  let n = 0;
  def.head = async (k: string) => {
    if (k.startsWith("c1/trash/") && ++n === 3) store("c1", "a.mp4", 5 * MB);
    return head(k);
  };
  const d = await api("c1", "DELETE", "a.mp4");
  def.head = head;
  assert.equal(n, 3);
  assert.equal(d.status, 409, JSON.stringify(d));
  const [id] = entriesOf("c1");
  assert.deepEqual(rows("c1"), [["c1/files/a.mp4", 5 * MB], [`c1/trash/${id}`, GB]]);
  assert.equal(((await trash("c1").restore(id)) as any).path, "a (2).mp4");
});

await test("an upload that lands right before R2 finishes a restore's copy stays (If-None-Match)", async () => {
  fresh();
  store("c1", "a.mp4", GB);
  const d = await api("c1", "DELETE", "a.mp4");
  landing = () => void store("c1", "a.mp4", 7 * MB);
  assert.equal(((await trash("c1").restore(d.trashed[0].id)) as any).path, "a (2).mp4");
  assert.equal(def.objects.get("c1/files/a.mp4")!.size, 7 * MB);
  assert.equal(openUploads(), 0, "no upload left open");
});

await test("a small file whose etag its copies don't keep: a restore cut off goes on with its own copy", async () => {
  fresh();
  store("c1", "a.mp4", 9 * MB);
  const d = await api("c1", "DELETE", "a.mp4");
  def.failDelete = true;
  assert.ok(((await trash("c1").restore(d.trashed[0].id)) as any).error);
  def.failDelete = false;
  assert.equal(((await trash("c1").restore(d.trashed[0].id)) as any).path, "a.mp4");
  assert.deepEqual(rows("c1"), [["c1/files/a.mp4", 9 * MB]]);
});

await test("onto its own name: refused, nothing deleted", async () => {
  fresh();
  store("c1", "a.mp4", GB);
  await assert.rejects(moveObject(env, "c1/files/a.mp4", "c1/files/a.mp4"), /that name already/);
  assert.deepEqual(def.keys(), ["c1/files/a.mp4"]);
});

await test("deleteDocuments with a lost answer: a copy in its entry stays listed; one nobody lists is logged after 8 days and stays; what an entry or an upload has isn't logged", async () => {
  fresh();
  store("c1", "m/a.mp4", GB);
  const d = { sql: sqlOf("c1"), env, companyId: "c1" };
  wrong = "lost";
  const one: any = await trashDocumentsAndFiles(d, { paths: ["m/a.mp4"] }, "mcp");
  assert.match(one.error, /Try again\. The trash may have a copy/);
  const two: any = await trashDocumentsAndFiles(d, { paths: ["m/a.mp4"] }, "mcp");
  assert.deepEqual(two.files, ["m/a.mp4"], JSON.stringify(two));
  const listed = entriesOf("c1");
  assert.ok(def.keys().every((k) => listed.includes(k.split("/")[2])), "all listed");
  const kept = def.keys();
  const [stray, upload] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
  for (const id of [stray, upload]) {
    index.rows("c1").set({ key: `c1/trash/${id}`, size: 5, ver: "v", updated_at: "2026-12-25" });
    def.set(`c1/trash/${id}`, 5);
  }
  raw.prepare("INSERT INTO mcp_upload_part VALUES (?)").run("!" + upload);
  // (one in an entry's folder: its path isn't logged)
  const folder = "33333333-3333-4333-8333-333333333333";
  def.set(`c1/trash/${folder}/m/secret-name.pdf`, 7);
  assert.deepEqual(await unlisted("c1", 7), { ids: [], lines: [] });
  const there = def.keys(), counted = rows("c1");
  const u = await unlisted("c1", 9);
  assert.deepEqual(u.ids, [stray, folder]);
  assert.deepEqual(u.lines, [
    { trash_unlisted: "c1", key: `c1/trash/${stray}`, files: 1, bytes: 5, days: 9 },
    { trash_unlisted: "c1", key: `c1/trash/${folder}`, files: 1, bytes: 7, days: 9 },
    { trash_unlisted_total: "c1", copies: 2, files: 2, bytes: 12, entries: listed.length }
  ]);
  sqlOf("c1").exec("DELETE FROM trash");
  assert.equal((await unlisted("c1", 9)).lines.at(-1).entries, 0);
  assert.deepEqual([def.keys(), rows("c1")], [there, counted], "nothing deleted");
  assert.ok(kept.every((k) => there.includes(k)));
  raw.exec("DELETE FROM mcp_upload_part");
});

await test("R2 never answers a delete: the next ones say busy, none runs beside it, and the path works again once it ends", async () => {
  fresh();
  store("c1", "a.mp4", GB);
  const head = def.head.bind(def);
  let hung: (() => void) | null = null;
  def.head = async (k: string) => {
    // (the move's own first look, not trash()'s)
    if (k.startsWith("c1/trash/") && !hung) await new Promise<void>((r) => (hung = r));
    return head(k);
  };
  try {
    const first = api("c1", "DELETE", "a.mp4");
    while (!hung) await new Promise((r) => setImmediate(r));
    await soon(async () => {
      for (let i = 0; i < 3; i++) {
        const next = await api("c1", "DELETE", "a.mp4");
        assert.equal(next.status, 409);
        assert.match(JSON.stringify(next), /busy.*try again/);
      }
    });
    assert.deepEqual([def.keys(), copies], [["c1/files/a.mp4"], 0], "nothing was done");
    (hung as any)();
    assert.equal((await first).status, 200);
    store("c1", "a.mp4", GB + 1);
    assert.equal((await api("c1", "DELETE", "a.mp4")).status, 200);
    assert.equal(entriesOf("c1").length, 2);
  } finally {
    def.head = head;
  }
});

await test("a queue that gave up waiting: the next one still waits for the work that runs", async () => {
  let go!: () => void;
  let running = 0, most = 0;
  const work = (until?: Promise<void>) => async () => {
    most = Math.max(most, ++running);
    await until;
    running--;
    return true;
  };
  const first = oneAtATime("k", work(new Promise<void>((r) => (go = r))));
  assert.equal(await oneAtATime("k", work(), 5), null);
  assert.equal(await oneAtATime("k", work(), 5), null);
  const last = oneAtATime("k", work());
  go();
  assert.deepEqual([await first, await last, most], [true, true, 1]);
});

await test("the reconcile: a company whose object never answers about its trash is checked, and the next one too", async () => {
  fresh();
  store("c1", "a.txt", 5);
  store("c2", "a.txt", 5);
  raw.exec("DELETE FROM file_reconcile");
  const asked: string[] = [];
  const ns = {
    ...index.ns,
    idFromName: (n: string) => index.ns.idFromName(n),
    get: (id: any) => {
      const stub: any = index.ns.get(id);
      return { fileIndex: (c: any, x: any) => stub.fileIndex(c, x), unlistedTrash: (c: string) => (asked.push(c), c === "c1" ? new Promise(() => {}) : Promise.resolve([])) };
    }
  };
  const done = await soon(() => reconcileFileUsage({ ...env, COMPANY_DO: ns } as any, { only: ["c1", "c2"] }));
  assert.deepEqual(done.map((r) => r.company), ["c1", "c2"]);
  assert.deepEqual(asked, ["c1", "c2"]);
  assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM file_reconcile WHERE checked_at IS NOT NULL").get() as any).n, 2);
});

await test("the reconcile: a company whose index never answers is logged and marked checked, and the next one is checked", async () => {
  fresh();
  store("c1", "a.txt", 5);
  store("c2", "a.txt", 5);
  raw.exec("DELETE FROM file_reconcile");
  const ns = { ...index.ns, idFromName: (n: string) => index.ns.idFromName(n), get: (id: any) => ({ fileIndex: (c: any, x: any) => (c === "c1" ? new Promise(() => {}) : (index.ns.get(id) as any).fileIndex(c, x)) }) };
  const done = await soon(() => reconcileFileUsage({ ...env, COMPANY_DO: ns } as any, { only: ["c1", "c2"] }));
  assert.deepEqual(done.map((r) => r.company), ["c2"]);
  assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM file_reconcile WHERE checked_at IS NOT NULL").get() as any).n, 2);
});

await test("a delete while an upload to the path is counted and not stored yet: the upload keeps its row", async () => {
  fresh();
  store("c1", "a.mp4", GB);
  const row = { key: "c1/files/a.mp4", size: 77, ver: "upload", updated_at: "2026-12-26" };
  index.rows("c1").set(row);
  const d = await api("c1", "DELETE", "a.mp4");
  assert.equal(d.status, 200);
  def.set(row.key, 77);
  assert.deepEqual(rows("c1"), [["c1/files/a.mp4", 77], [`c1/trash/${entriesOf("c1")[0]}`, GB]]);
});

await test("400 random storms (fixed seed): deletes, folder deletes, restores and uploads at once, lost answers, failures, missing rows, restarts: no file lost or unlisted, and every entry comes back", async () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const pick = <T>(a: T[]) => a[Math.floor(rnd() * a.length)];
  /** The object an op runs in; a restart ends all it was doing */
  const life = new AsyncLocalStorage<{ over: boolean }>();
  const wait = async () => {
    for (let i = Math.floor(rnd() * 9); i > 0; i--) await new Promise((r) => setImmediate(r));
    if (life.getStore()?.over) await new Promise(() => {});
  };
  const P = "c1/files/m/a.mp4";
  let faults = 0;
  const keep: any = {};
  for (const m of ["head", "get", "put", "delete", "list"]) keep[m] = (def as any)[m].bind(def);
  // The one gap there is: an upload between the last look at the path and
  // the request that deletes it. The fake adds no wait there; one that still
  // slips in is known by the delete taking what no look had seen
  let seen = 0;
  const inTheGap = new Set<number>();
  for (const m of ["head", "get", "put", "list"])
    (def as any)[m] = async (...a: any[]) => {
      await wait();
      if (m === "head" && a[0] === P) seen = def.objects.get(P)?.size ?? 0;
      return await keep[m](...a);
    };
  (def as any).delete = async (k: any) => {
    const how = rnd();
    if (how < faults / 2) throw new Error("delete failed");
    const at = [k].flat().includes(P) ? def.objects.get(P)?.size : undefined;
    if (at !== undefined && at !== seen) inTheGap.add(at);
    await keep.delete(k);
    await wait();
    if (how < faults) throw new Error("the answer was lost");
  };
  const net = globalThis.fetch;
  globalThis.fetch = (async (i: any, n: any) => {
    await wait();
    const how = rnd();
    if (how < faults / 2) return s3Error(500, "InternalError");
    const r = await net(i, n);
    await wait();
    if (how < faults) throw new DOMException("timeout", "TimeoutError");
    return r;
  }) as typeof fetch;
  const o: any = index.object("c1");
  const run = o.door.fileIndex.bind(o.door);
  o.door.fileIndex = async (c: any, x: any) => {
    if (rnd() < faults / 2) throw new Error("object unreachable");
    const r = await run(c, x);
    if (rnd() < faults / 2) throw new Error("the answer was lost");
    return r;
  };
  let restored = 0, trashedRuns = 0, size = 0;
  try {
    for (let k = 0; k < 400; k++) {
      fresh();
      faults = 0;
      /** Each version by its size; the ones an upload itself replaced */
      const versions: number[] = [];
      const replaced = new Set<number>();
      const upload = async () => {
        await wait();
        size++;
        const n = (rnd() < 0.7 ? GB : 100) + size;
        const was = def.objects.get(P);
        if (was) replaced.add(was.size);
        versions.push(n);
        store("c1", "m/a.mp4", n);
      };
      await upload();
      if (rnd() < 0.2) index.rows("c1").drop(P);
      const d = { sql: sqlOf("c1"), env, companyId: "c1" };
      const box = trash("c1");
      const ops: Record<string, () => Promise<unknown>> = {
        delete: () => api("c1", "DELETE", "m/a.mp4"),
        docs: () => trashDocumentsAndFiles(d, { paths: ["m/a.mp4"] }, "mcp"),
        folder: () => trashFolder(d, "m", { by: "mcp", name: "m/" }),
        restore: async () => (await wait(), entriesOf("c1").length ? box.restore(pick(entriesOf("c1"))) : null),
        upload
      };
      if (rnd() < 0.5) await ops[pick(["delete", "docs"])]();
      faults = pick([0, 0.1, 0.25]);
      const restart = k % 4 === 0;
      const names = Array.from({ length: 2 + Math.floor(rnd() * 3) }, () => pick(restart ? ["delete", "docs", "folder", "upload"] : ["delete", "delete", "docs", "folder", "restore", "restore", "upload"]));
      const here = { over: false };
      const all = life.run(here, () => Promise.all(names.map((n) => ops[n]().catch(() => null))));
      if (restart) {
        for (let i = Math.floor(rnd() * 60); i > 0; i--) await new Promise((r) => setImmediate(r));
        here.over = true;
        // (what was on its way lands or not)
        for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
        forgetRunning();
        forgetBusy();
        await ops.delete().catch(() => null);
      } else await all;
      faults = 0;
      const at = `storm ${k}: ${names.join(", ")}`;
      const safe = () => new Set([...def.objects].filter(([key]) => key.startsWith("c1/files/") || entriesOf("c1").includes(key.split("/")[2])).map(([, x]) => x.size));
      for (const v of versions) if (!replaced.has(v) && !inTheGap.has(v)) assert.ok(safe().has(v), `${at}: ${v} lost or unlisted; ${def.keys()}`);
      // Every entry comes back or says its file is back already, and nothing is lost by that
      const before = safe();
      for (const id of entriesOf("c1")) {
        const r: any = await trash("c1").restore(id);
        if (!r.error) restored++;
        else assert.match(r.error, /isn't in the trash anymore/, `${at}: ${r.error} ${def.keys()}`);
      }
      trashedRuns += before.size ? 1 : 0;
      for (const v of before) assert.ok(safe().has(v), `${at}: ${v} lost by a restore`);
      // What nobody lists is logged, all of it and nothing else, and stays
      const keys = def.keys();
      const strays = keys.filter((x) => x.startsWith("c1/trash/")).map((x) => x.split("/")[2]).filter((id) => !entriesOf("c1").includes(id));
      assert.deepEqual((await unlisted("c1", 9)).ids.sort(), [...new Set(strays)].sort(), at);
      assert.deepEqual(def.keys(), keys, at);
    }
  } finally {
    Object.assign(def, keep);
    globalThis.fetch = net;
    o.door.fileIndex = run;
  }
  assert.ok(inTheGap.size <= 4, `${inTheGap.size} uploads in the gap`);
  assert.ok(restored > 200 && trashedRuns === 400, `${restored} restored`);
});

// ---------- copyFile ----------

await test("copyFile of a large file: counted, the source stays; not copied, nothing counted", async () => {
  fresh();
  store("c1", "a.mp4", 3 * GB);
  const c = await api("c1", "PUT", "b.mp4", { "x-copy-from": "a.mp4" });
  assert.deepEqual([c.status, c.saved?.size, c.saved?.contentType], [200, 3 * GB, "video/mp4"], JSON.stringify(c));
  wrong = "500";
  assert.equal((await api("c1", "PUT", "c.mp4", { "x-copy-from": "a.mp4" })).status, 500);
  assert.equal((await api("c1", "PUT", "c.mp4", { "x-copy-from": "no.mp4" })).status, 404);
  assert.deepEqual(rows("c1"), [["c1/files/a.mp4", 3 * GB], ["c1/files/b.mp4", 3 * GB]]);
  assert.equal(def.largestRead, 0);
});

// ---------- To another company ----------

await test("a move to another company in the same bucket: R2 copies the large ones", async () => {
  fresh();
  store("c1", "a.mp4", GB);
  store("c1", "apps/shop/b.png", 40 * MB, "image/png");
  def.set("c1/apps/shop/production/c.bin", 90 * MB);
  assert.equal((await copyCompanyFilesPage(env, { from: "c1", to: "c2" })).copied, 1);
  assert.equal((await copyDocFilesPage(env, { from: "c1", fromFolder: "apps/shop", to: "c2", folder: "apps/shop" })).copied, 1);
  assert.equal((await copyAppFilesPage(env, { from: "c1", fromApp: "shop", to: "c2", app: "shop" })).copied, 1);
  assert.deepEqual([copies, def.largestRead], [3, 0]);
  assert.equal(rows("c2").length, 3);
});

await test("into the EU (another bucket, which R2 can't copy to): parts of 16 MB; the same file counts as there already; one written meanwhile is copied again", async () => {
  fresh();
  store("c1", "a.mp4", 100 * MB);
  const p = await copyCompanyFilesPage(env, { from: "c1", to: "e1" });
  assert.deepEqual([p.copied, p.bytes, copies, def.largestRead], [1, 100 * MB, 0, 16 * MB]);
  const there = eu.objects.get("e1/files/a.mp4")!;
  assert.deepEqual([there.size, there.httpMetadata.contentType], [100 * MB, "video/mp4"]);
  const again = await copyCompanyFilesPage(env, { from: "c1", to: "e1" });
  assert.deepEqual([again.copied, again.already, again.conflicts], [0, 1, []]);
  // Changed after the second part
  store("c1", "b.mp4", 60 * MB);
  let n = 0;
  const get = def.get.bind(def);
  def.get = async (k: string, o: any) => {
    if (k.endsWith("b.mp4") && ++n === 3) store("c1", "b.mp4", 70 * MB);
    return get(k, o);
  };
  const c = await copyCompanyFilesPage(env, { from: "c1", to: "e1" });
  def.get = get;
  assert.deepEqual([c.copied, eu.objects.get("e1/files/b.mp4")!.size, eu.aborted], [1, 70 * MB, 1]);
});

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
