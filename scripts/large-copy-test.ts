// A large stored file on its way to another key (copy-object.ts): the trash
// and back, copyFile, a move to another company. The buckets here refuse to
// stream a body over 25 MB, as the company's object does by running out of
// memory (25 Dec 2026: deleteFile of 1 GB); R2's own copy (S3 CopyObject,
// with its conditions) and parts of a body work. node scripts/check.mjs files
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileObjects, doSql } from "./file-index-fakes";
import { regionEnv } from "../src/platform/region-files";
import { fileTrashHandler, handleFilesApi } from "../src/capabilities/files/files-api";
import { copyCompanyFilesPage, copyDocFilesPage, trashDocumentsAndFiles, trashFolder, withDocFiles } from "../src/capabilities/files/doc-files";
import { copyAppFilesPage } from "../src/capabilities/files/files-cron";
import { CompanyTrash, DOCUMENT_TRASH, addTrash, TRASH_SQL } from "../src/platform/trash";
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
    const o = { size, etag: `etag${++etags}`, uploaded: new Date((clock += 1000)), httpMetadata: { contentType: type }, ...more };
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
/** How the next copy goes wrong: "lost", made but its answer never comes; "500"; "short", half of it is there */
let wrong: "lost" | "500" | "short" | null = null;
const R2 = { R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", R2_BUCKET: "files-test", R2_BUCKET_EU: "files-eu-test", R2_ACCESS_KEY_ID: "AKTEST", R2_SECRET_ACCESS_KEY: "test-secret-not-real" };
globalThis.fetch = (async (input: any, init: any = {}) => {
  const u = new URL(String(input));
  const h = new Headers(init.headers);
  const [, bucket, ...rest] = decodeURIComponent(u.pathname).split("/");
  const [, source, ...src] = decodeURIComponent(h.get("x-amz-copy-source") || "").split("/");
  assert.equal(source, bucket, "a copy stays in its bucket");
  assert.equal(u.hostname.includes(".eu."), bucket === R2.R2_BUCKET_EU);
  for (const n of ["x-amz-copy-source-if-match", "cf-copy-destination-if-none-match"]) if (h.has(n)) assert.ok(u.searchParams.get("X-Amz-SignedHeaders")!.split(";").includes(n), n + " is signed");
  const b = bucket === R2.R2_BUCKET_EU ? eu : def;
  const [from, to] = [src.join("/"), rest.join("/")];
  const no = (status: number, code: string) => new Response(`<Error><Code>${code}</Code></Error>`, { status });
  const o = b.objects.get(from);
  if (!o) return no(404, "NoSuchKey");
  if (h.has("x-amz-copy-source-if-match") && h.get("x-amz-copy-source-if-match") !== `"${o.etag}"`) return no(412, "PreconditionFailed");
  during?.();
  during = null;
  const w = wrong;
  wrong = null;
  if (w === "500") return no(500, "InternalError");
  if (h.get("cf-copy-destination-if-none-match") === "*" && b.objects.has(to)) return no(412, "PreconditionFailed");
  copies++;
  b.objects.set(to, { ...o, uploaded: new Date((clock += 1000)), ...(w === "short" ? { size: o.size / 2 } : {}) });
  if (w === "lost") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  return new Response("<CopyObjectResult></CopyObjectResult>");
}) as typeof fetch;

// ---------- D1, the companies ----------

const raw = new DatabaseSync(":memory:");
raw.exec(`CREATE TABLE company (id TEXT, slug TEXT, name TEXT, user_id TEXT, region TEXT, region_moving_at TEXT);
  CREATE TABLE company_trash (company_id TEXT, company TEXT);
  INSERT INTO company VALUES ('c1', 'one', 'One', 'u1', NULL, NULL), ('c2', 'two', 'Two', 'u1', NULL, NULL), ('e1', 'eu', 'Eu', 'u1', 'eu', NULL);`);
for (const m of ["0013_daily_caps", "0022_files", "0120_file_total"]) raw.exec(readFileSync(`migrations/${m}.sql`, "utf8"));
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
  during = wrong = null;
};

// ---------- The trash ----------

for (const [id, size] of [["c1", 4_900_000_000], ["e1", 1.2 * GB], ["c1", 26 * MB]] as const) {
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
    assert.equal(b.objects.get(`${id}/files/media/film.mp4`)!.etag, was.etag);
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
