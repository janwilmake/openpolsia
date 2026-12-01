// Checks for files in R2 (no Cloudflare needed): node scripts/check.mjs files
// - path rules and URL parsing (files.ts)
// - prefix isolation: an app's env.FILES (AppFiles) reaches only its own
//   app and environment of its own company; company files can't be under
//   apps/; another company sees nothing
// - quota (D1 file_object rows: concurrent deletes and puts, rollback,
//   reconcile against R2) and daily caps (D1 daily_cap), streams with a size
// - env.FILES in the Worker Loader env of a worker app (apps.ts, fake loader)
// - the AI's files API through the real bash, guard and route (bash-routes):
//   upload, download (binary exact), list, copy, delete, untrusted answers
// - the founder's routes: sign-in, owner only, same-origin writes, upload
//   streamed with Content-Length, download as an attachment
// - cleanup of a deleted app (both envs) and company, resumable
// - the dashboard summary and what the AI is told
// Everything runs against fakes: an in-memory R2 and Node's SQLite for D1
// and the Durable Object. Not run in workerd: R2 itself, FixedLengthStream,
// and RPC between an app and AppFiles are not exercised here.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  ScopedFiles,
  FilesError,
  filePathError,
  folderError,
  parseFilesTarget,
  handleFilesApi,
  handleOwnerFilesRoute,
  publicFilesResponse,
  filesSummary,
  cleanupFiles,
  cleanupPrefix,
  deleteFilesUnder,
  queueFilesCleanup,
  runFilesCleanup,
  reconcileFileUsage,
  sweepFileCleanups,
  usedBytes,
  FILE_QUOTA_BYTES,
  FILE_DAILY_OPS,
  MAX_FILE_BYTES,
  FILES_API_PATH
} from "../src/files";
import { AppFiles, appFilesFor } from "../src/app-files";
import { CompanyApps, ensureAppTables, fileWorkGuide } from "../src/apps";
import { CARD_TABLE_SQL } from "../src/cards";
import { createCompanyBash, DOC_REV_SQL, NET_LOG_TABLE_SQL, documentSource } from "../src/bash-routes";
import { SECRET_TABLE_SQL, saveSecret } from "../src/secrets";
import { TRASH_SQL } from "../src/trash";

let failures = 0;
function ok(cond: unknown, msg: string, detail?: unknown) {
  console.log((cond ? "  ok   " : "  FAIL ") + msg);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log("       " + String(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 600));
  }
}
async function throws(fn: () => Promise<unknown>, re: RegExp, msg: string, status?: number) {
  try {
    await fn();
    ok(false, msg, "did not throw");
  } catch (e) {
    const m = String((e as Error)?.message || e);
    ok(re.test(m) && (status === undefined || (e as FilesError).status === status), msg, `${(e as FilesError).status} ${m}`);
  }
}

// ---------- Fakes ----------

/** An in-memory R2 bucket with the parts files.ts uses. Every key written
 *  is remembered, so the tests can check nothing lands outside a prefix. */
class FakeR2 {
  objects = new Map<string, { bytes: Uint8Array; contentType?: string; uploaded: Date }>();
  written: string[] = [];
  failPut = false;
  failList = false;
  gets = 0;
  private meta(key: string, o: { bytes: Uint8Array; contentType?: string; uploaded: Date }) {
    return { key, size: o.bytes.byteLength, uploaded: o.uploaded, httpMetadata: { contentType: o.contentType } };
  }
  async head(key: string) {
    const o = this.objects.get(key);
    return o ? this.meta(key, o) : null;
  }
  async get(key: string, opts?: { range?: { offset?: number; length?: number; suffix?: number } }) {
    this.gets++;
    const o = this.objects.get(key);
    if (!o) return null;
    let bytes = o.bytes;
    if (opts?.range) {
      const r = opts.range;
      bytes = r.suffix !== undefined ? bytes.slice(bytes.length - r.suffix) : bytes.slice(r.offset || 0, r.length !== undefined ? (r.offset || 0) + r.length : undefined);
    }
    return { ...this.meta(key, o), body: new Response(bytes).body!, range: opts?.range };
  }
  async put(key: string, value: any, opts?: { httpMetadata?: { contentType?: string } }) {
    if (this.failPut) throw new Error("R2 is down");
    let bytes: Uint8Array;
    if (typeof value === "string") bytes = new TextEncoder().encode(value);
    else if (value instanceof Uint8Array) bytes = value.slice();
    else bytes = new Uint8Array(await new Response(value).arrayBuffer());
    const o = { bytes, contentType: opts?.httpMetadata?.contentType, uploaded: new Date("2026-11-30T10:15:00Z") };
    this.objects.set(key, o);
    this.written.push(key);
    return this.meta(key, o);
  }
  async list(opts: { prefix?: string; limit?: number; cursor?: string; delimiter?: string } = {}) {
    if (this.failList) throw new Error("R2 list failed");
    const prefix = opts.prefix || "";
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    const objects: any[] = [];
    const prefixes = new Set<string>();
    for (const k of keys) {
      const rest = k.slice(prefix.length);
      if (opts.delimiter && rest.includes(opts.delimiter)) prefixes.add(prefix + rest.slice(0, rest.indexOf(opts.delimiter) + 1));
      else objects.push(this.meta(k, this.objects.get(k)!));
    }
    const start = Number(opts.cursor || 0);
    const limit = Math.min(opts.limit || 1000, 1000);
    const page = objects.slice(start, start + limit);
    const truncated = start + limit < objects.length;
    return { objects: page, truncated, ...(truncated ? { cursor: String(start + limit) } : {}), delimitedPrefixes: [...prefixes] };
  }
  async delete(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.objects.delete(k);
  }
  text(key: string) {
    const o = this.objects.get(key);
    return o ? new TextDecoder().decode(o.bytes) : null;
  }
}

/** D1 on Node's SQLite (no files tables: files.ts makes them on first use). */
function d1() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE company (id TEXT, slug TEXT, name TEXT, user_id TEXT);
    CREATE TABLE user_billing (user_id TEXT, subscription_status TEXT);
    INSERT INTO company VALUES ('c1', 'acme', 'Acme', 'u1'), ('c2', 'other', 'Other', 'u2');
    INSERT INTO user_billing VALUES ('u1', 'active'), ('u2', 'canceled');`);
  raw.exec(readFileSync("migrations/0022_files.sql", "utf8"));
  const stmt = (q: string, args: any[] = []) => ({
    bind: (...a: any[]) => stmt(q, a),
    first: async <T = any>() => ((raw.prepare(q).get(...args) as T) ?? null),
    run: async () => (raw.prepare(q).run(...args), { success: true }),
    all: async <T = any>() => ({ results: raw.prepare(q).all(...args) as T[] })
  });
  return { raw, prepare: (q: string) => stmt(q) } as any;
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

const bytesOf = async (body: ReadableStream | null | undefined) => new Uint8Array(await new Response(body).arrayBuffer());
const text = async (body: ReadableStream | null | undefined) => new TextDecoder().decode(await bytesOf(body));
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 256 }, (_, i) => i), 0xff, 0xfe, 0x00, 0xc3, 0x28]);
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const MB = 1024 * 1024;

const r2 = new FakeR2();
const db = d1();
const env = { FILES: r2 as any, DB: db, BETTER_AUTH_SECRET: "test" } as any;
const scoped = (scope: any, companyId = "c1", tier: "free" | "paid" = "paid") => new ScopedFiles({ bucket: r2 as any, db, companyId, tier, scope });
const capRow = (key: string) => Number((db.raw.prepare("SELECT n FROM daily_cap WHERE kind = ?").get(key) as any)?.n || 0);

// ---------- Paths ----------
console.log("paths");
for (const p of ["a.pdf", "reports/q3 plan.pdf", "Café/menu (v2).docx", "日本/計画.xlsx", "a+b,c=d@e~f_g-h.zip", ".env", "x/.hidden"]) ok(filePathError(p) === null, `valid path: ${p}`, filePathError(p));
for (const p of ["", "/a.pdf", "a/", "a//b", "../a", "a/../b", "./a", "a/./b", "a\\b", "a/b%2fc", "a?b", "a#b", "a<b>", 'a"b', "a'b", " a", "a ", "x\u0000y", "a\nb", "x".repeat(401), "a/" + "b".repeat(121), Array(13).fill("a").join("/")]) {
  ok(filePathError(p) !== null, `invalid path refused: ${JSON.stringify(p.slice(0, 40))}`);
}
ok(folderError("") === null && folderError("reports/") === null && folderError("reports") !== null && folderError("../") !== null, "folders: empty or ending in /");
const t1 = parseFilesTarget("/apps/shop/production/videos/intro%20v2.mp4");
ok(!("error" in t1) && t1.scope.kind === "app" && (t1.scope as any).app === "shop" && (t1.scope as any).env === "production" && t1.path === "videos/intro v2.mp4" && !t1.folder, "URL: app file", t1);
const t2 = parseFilesTarget("/reports/");
ok(!("error" in t2) && t2.scope.kind === "company" && t2.path === "reports/" && t2.folder, "URL: company folder", t2);
const t3 = parseFilesTarget("/");
ok(!("error" in t3) && t3.folder && t3.path === "", "URL: the top folder", t3);
for (const raw of ["/a%2Fb", "/a/%2e%2e/b", "/apps/shop/staging/x", "/apps/shop/", "/apps/Shop/preview/x", "/apps/a--b/preview/x", "/%E0%A4%A", "/a/./b"]) {
  ok("error" in parseFilesTarget(raw), `URL refused: ${raw}`);
}

// ---------- Prefix isolation ----------
console.log("prefix isolation");
const shopPreview = scoped({ kind: "app", app: "shop", env: "preview" });
const shopProd = scoped({ kind: "app", app: "shop", env: "production" });
const blog = scoped({ kind: "app", app: "blog", env: "preview" });
const company = scoped({ kind: "company" });
const otherCo = scoped({ kind: "app", app: "shop", env: "preview" }, "c2", "free");
await shopPreview.put("a.txt", "preview only");
ok(r2.text("c1/apps/shop/preview/a.txt") === "preview only", "an app's file is stored at <company>/apps/<app>/<env>/<path>");
ok((await shopProd.get("a.txt")) === null && (await blog.get("a.txt")) === null && (await otherCo.get("a.txt")) === null && (await company.get("a.txt")) === null, "other environments, apps, companies and company files don't see it");
for (const p of ["../production/a.txt", "../../blog/preview/a.txt", "/c1/files/x", "..", "a/../../../c2/files/x", "%2e%2e/x"]) {
  await throws(() => shopPreview.get(p), /path|characters|"\."/i, `app path refused: ${p}`, 400);
}
await throws(() => company.put("apps/shop/preview/x.txt", "x"), /apps\//, "company files can't be under apps/", 400);
await throws(() => company.put("apps", "x"), /apps\//, "nor be named apps", 400);
await throws(async () => scoped({ kind: "app", app: "../c2", env: "preview" }), /invalid app/i, "an app name with a path is refused");
await throws(async () => scoped({ kind: "app", app: "shop", env: "live" }), /invalid app or environment/i, "an unknown environment is refused");
await throws(async () => new ScopedFiles({ bucket: r2 as any, db, companyId: "c1/../c2", tier: "paid", scope: { kind: "company" } }), /invalid company/i, "a company id with a path is refused");
await throws(async () => new ScopedFiles({ bucket: r2 as any, db, companyId: "", tier: "paid", scope: { kind: "company" } }), /invalid company/i, "an empty company id is refused");
await blog.put("b.txt", "blog");
await company.put("reports/q3.pdf", "%PDF-1.7 fake");
const shopList = await shopPreview.list();
ok(shopList.files.map((f) => f.path).join() === "a.txt", "list shows only the app's own folder", shopList);
await throws(() => shopPreview.list({ prefix: "../" }), /path|"\."/i, "list with a parent prefix is refused", 400);
ok(r2.written.every((k) => /^c[12]\/(files\/|apps\/[a-z0-9-]+\/(preview|production)\/)/.test(k)), "every key written is inside a company and scope prefix", r2.written);

// AppFiles: the entrypoint behind env.FILES, scoped by its props
const ep = new AppFiles() as any;
Object.assign(ep, { env, ctx: { props: { companyId: "c1", app: "shop", env: "preview", tier: "paid" } } });
const got = await ep.get("a.txt");
ok(got && (await text(got.body)) === "preview only" && got.size === 12 && got.contentType === "text/plain", "AppFiles.get: body, size and type of its own file", got && { ...got, body: undefined });
ok((await ep.get("b.txt")) === null, "AppFiles doesn't see another app's file");
await ep.put("up/c.bin", new Uint8Array([1, 2, 3]), { contentType: "application/x-custom" });
ok(r2.objects.get("c1/apps/shop/preview/up/c.bin")?.contentType === "application/x-custom", "AppFiles.put stores in its own folder with the type");
const h = await ep.head("up/c.bin");
ok(h && h.size === 3 && h.path === "up/c.bin", "AppFiles.head", h);
const l = await ep.list({ prefix: "up/" });
ok(l.files.length === 1 && l.files[0].path === "up/c.bin", "AppFiles.list with a prefix", l);
ok((await ep.delete("up/c.bin")) === true && (await ep.delete("up/c.bin")) === false, "AppFiles.delete (true once)");
try {
  await ep.get("../production/a.txt");
  ok(false, "AppFiles refuses a parent path");
} catch (e) {
  ok(!(e instanceof FilesError) && /path/i.test(String((e as Error).message)), "AppFiles errors reach the app as a plain Error with the reason", String(e));
}
const noProps = new AppFiles() as any;
Object.assign(noProps, { env, ctx: { props: {} } });
await throws(() => noProps.get("a.txt"), /aren't available for this app/i, "AppFiles without props does nothing");
await throws(async () => appFilesFor({ DB: db } as any, { companyId: "c1", app: "shop", env: "preview" }), /aren't available here/i, "AppFiles without the FILES binding does nothing");
const rangeGot = await shopPreview.get("a.txt", { range: { offset: 0, length: 7 } });
ok(rangeGot && (await text(rangeGot.body)) === "preview", "get with a range");
await throws(() => shopPreview.get("a.txt", { range: { offset: -1 } as any }), /range/, "a bad range is refused", 400);

// ---------- Bodies, quota and daily caps ----------
console.log("quota and caps");
const stream = (b: Uint8Array) => new Response(b).body!;
await shopPreview.put("s.bin", stream(PNG), { size: PNG.byteLength });
ok(b64(r2.objects.get("c1/apps/shop/preview/s.bin")!.bytes) === b64(PNG) && r2.objects.get("c1/apps/shop/preview/s.bin")!.contentType === "application/octet-stream", "a stream with its size is stored byte for byte");
await throws(() => shopPreview.put("s2.bin", stream(PNG)), /size/, "a stream without a size is refused", 411);
const before = await usedBytes(db, "c1");
await throws(() => shopPreview.put("s3.bin", stream(PNG), { size: 10 }), /larger than the size/, "a stream longer than its size fails");
await throws(() => shopPreview.put("s4.bin", stream(PNG), { size: PNG.byteLength + 5 }), /not the size given/, "a stream shorter than its size fails");
ok((await usedBytes(db, "c1")) === before && !r2.objects.has("c1/apps/shop/preview/s3.bin"), "a failed put gives its bytes back to the quota", await usedBytes(db, "c1"));
await throws(() => shopPreview.put("big.bin", stream(new Uint8Array(1)), { size: MAX_FILE_BYTES + 1 }), /at most 100 MB/, "over 100 MB is refused before reading", 413);
await throws(() => shopPreview.put("x.txt", "x", { contentType: "text/html\r\nX-Evil: 1" }), /media type/, "a content type with a line break is refused", 400);
await throws(() => shopPreview.put("x.txt", { not: "a body" }), /takes text/, "an object body is refused", 400);
const sum = () => [...r2.objects.entries()].filter(([k]) => k.startsWith("c1/")).reduce((n, [, o]) => n + o.bytes.byteLength, 0);
ok((await usedBytes(db, "c1")) === sum(), "usage matches the bytes stored", { used: await usedBytes(db, "c1"), sum: sum() });
await shopPreview.put("a.txt", "x");
ok((await usedBytes(db, "c1")) === sum(), "replacing a file counts the difference", { used: await usedBytes(db, "c1"), sum: sum() });
await shopPreview.delete("a.txt");
ok((await usedBytes(db, "c1")) === sum(), "deleting gives the bytes back");
// Near the quota (free: 100 MB)
const freeCo = scoped({ kind: "company" }, "c2", "free");
db.raw.prepare("INSERT INTO file_object (key, company_id, size, ver, updated_at) VALUES ('c2/files/filler', 'c2', ?, 'x', ?)").run(FILE_QUOTA_BYTES.free - 10, new Date().toISOString());
await throws(() => freeCo.put("a.bin", new Uint8Array(20)), /over 100 MB/, "a put over the quota is refused", 507);
ok(!r2.objects.has("c2/files/a.bin") && (await usedBytes(db, "c2")) === FILE_QUOTA_BYTES.free - 10, "nothing stored, usage unchanged");
await freeCo.put("a.bin", new Uint8Array(10));
ok((await usedBytes(db, "c2")) === FILE_QUOTA_BYTES.free, "a put that fits exactly is stored");
await freeCo.put("a.bin", new Uint8Array(4));
ok((await usedBytes(db, "c2")) === FILE_QUOTA_BYTES.free - 6, "a smaller replacement frees space even when full");
ok(FILE_QUOTA_BYTES.paid === 1024 * MB && FILE_QUOTA_BYTES.free === 100 * MB, "quota: 1 GB paid, 100 MB free");
r2.failPut = true;
await throws(() => shopPreview.put("down.txt", "abc"), /couldn't be stored/, "an R2 failure is reported", 500);
r2.failPut = false;
ok((await usedBytes(db, "c1")) === sum(), "and its bytes are given back");
await shopPreview.put("keep.txt", "abc");
r2.failPut = true;
await throws(() => shopPreview.put("keep.txt", "x".repeat(500)), /couldn't be stored/, "a failed replacement is reported", 500);
r2.failPut = false;
ok((await usedBytes(db, "c1")) === sum() && r2.text("c1/apps/shop/preview/keep.txt") === "abc", "and the file it would replace counts as before", { used: await usedBytes(db, "c1"), sum: sum() });
// Concurrent writes can't move the usage away from what is stored
await company.put("race/ten.bin", new Uint8Array(10 * MB));
const beforeRace = await usedBytes(db, "c1");
const raced = await Promise.all([company.delete("race/ten.bin"), company.delete("race/ten.bin"), company.delete("race/ten.bin")]);
ok(raced.filter(Boolean).length >= 1 && (await usedBytes(db, "c1")) === beforeRace - 10 * MB && (await usedBytes(db, "c1")) === sum(), "three parallel deletes of a 10 MB file give back 10 MB once", { raced, before: beforeRace, after: await usedBytes(db, "c1") });
await Promise.all([company.put("race/p.bin", new Uint8Array(5)), company.put("race/p.bin", new Uint8Array(500)), company.put("race/p.bin", new Uint8Array(50))]);
const afterPuts = await usedBytes(db, "c1");
ok(afterPuts - beforeRace + 10 * MB <= 500, "parallel puts of one path count one file, not their sum", afterPuts - (beforeRace - 10 * MB));
await reconcileFileUsage(env, { companies: 10, now: Date.now() + 11 * 60_000 });
ok((await usedBytes(db, "c1")) === sum(), "the reconcile cron makes it exact again", { used: await usedBytes(db, "c1"), sum: sum() });
// A put that crashed after its reservation, an object without a row
db.raw.prepare("INSERT INTO file_object (key, company_id, size, ver, updated_at) VALUES ('c1/files/crashed.bin', 'c1', 999, 'x', ?)").run(new Date(Date.now() - 3600_000).toISOString());
db.raw.prepare("INSERT INTO file_object (key, company_id, size, ver, updated_at) VALUES ('c1/files/running.bin', 'c1', 77, 'x', ?)").run(new Date().toISOString());
r2.objects.set("c1/files/orphan.bin", { bytes: new Uint8Array(33), uploaded: new Date() });
db.raw.prepare("DELETE FROM file_reconcile").run();
const rec = await reconcileFileUsage(env, { companies: 10 });
ok(
  !db.raw.prepare("SELECT 1 FROM file_object WHERE key = 'c1/files/crashed.bin'").get() &&
    !!db.raw.prepare("SELECT 1 FROM file_object WHERE key = 'c1/files/running.bin'").get() &&
    Number((db.raw.prepare("SELECT size FROM file_object WHERE key = 'c1/files/orphan.bin'").get() as any)?.size) === 33,
  "reconcile: a crashed reservation goes, a recent one stays (its put may be running), an object without a row is counted",
  rec
);
db.raw.prepare("DELETE FROM file_object WHERE key = 'c1/files/running.bin'").run();
r2.objects.delete("c1/files/orphan.bin");
db.raw.prepare("DELETE FROM file_object WHERE key = 'c1/files/orphan.bin'").run();
await company.delete("race/p.bin");
ok((await usedBytes(db, "c1")) === sum(), "(usage exact again)");
// Keys: at most 850 bytes in UTF-8, paths in NFC
await throws(() => company.put(["日".repeat(100), "日".repeat(100), "日".repeat(100)].join("/"), "x"), /too long/, "a path over 850 bytes in UTF-8 is refused (though under 400 characters)", 400);
await company.put("Cafe\u0301.txt", "nfc");
ok(r2.objects.has("c1/files/Caf\u00e9.txt") && (await company.get("Caf\u00e9.txt")) !== null, "paths are stored in NFC (é typed two ways is one file)");
await company.delete("Caf\u00e9.txt");
// Daily caps
db.raw.prepare("UPDATE daily_cap SET n = ? WHERE kind = ?").run(FILE_DAILY_OPS.paid.write, "files_write:c1");
await throws(() => shopPreview.put("cap.txt", "x"), /daily limit of 5000 file writes/, "the daily write cap stops puts", 429);
await throws(() => shopPreview.delete("s.bin"), /daily limit/, "and deletes", 429);
ok(!!(await shopPreview.get("s.bin")), "reads go on");
db.raw.prepare("UPDATE daily_cap SET n = ? WHERE kind = ?").run(FILE_DAILY_OPS.paid.read, "files_read:c1");
await throws(() => shopPreview.get("s.bin"), /daily limit of 50000 file reads/, "the daily read cap stops gets", 429);
await throws(() => shopPreview.list(), /daily limit/, "and lists", 429);
ok(capRow("files_read:c2") > 0 && capRow("files_write:c2") > 0, "the caps are counted per company");
db.raw.prepare("DELETE FROM daily_cap WHERE kind LIKE 'files_%:c1'").run();

// ---------- env.FILES in a worker app's sandbox ----------
console.log("env.FILES of worker apps");
{
  const sql = doSql();
  sql.exec("CREATE TABLE document (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)");
  sql.exec(CARD_TABLE_SQL);
  ensureAppTables(sql);
  sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('d1', 'apps/shop/index.js', ?, '2026-11-30')", "export default { async fetch(request, env) { return new Response('hi') } }");
  const codes: any[] = [];
  const made: any[] = [];
  const loader = {
    get: (id: string, getCode: () => any) => {
      // getCode may be async (secrets are decrypted in it)
      codes.push({ id, code: Promise.resolve(getCode()) });
      return { getEntrypoint: () => ({ fetch: async () => new Response("hi") }), getDurableObjectClass: () => null };
    }
  };
  const state = { exports: { AppGateway: (o: any) => ({ gateway: o }), AppFiles: (o: any) => (made.push(o.props), { files: o.props }) } };
  const appsWith = (e: any) => new CompanyApps({ sql, state: state as any, env: e, companyId: async () => "c1", isPaid: async () => true });
  const apps = appsWith({ LOADER: loader, FILES: r2, DB: db });
  const dep = await apps.deploy({ name: "shop" }, "acme");
  ok(!dep.error, "a worker app deploys", dep);
  await apps.serve("shop", "preview", new Request("https://shop--preview-x--acme.openpolsia.app/"));
  const pv = { id: codes[codes.length - 1].id, code: await codes[codes.length - 1].code };
  ok(pv.code.env.FILES && JSON.stringify(pv.code.env.FILES.files) === JSON.stringify({ companyId: "c1", app: "shop", env: "preview", tier: "paid" }), "the preview sandbox gets env.FILES for c1/shop/preview", pv.code.env);
  ok(pv.id.includes("c1:shop:preview:"), "its loader id has company, app and environment (one sandbox per scope)", pv.id);
  apps.promote("shop", "acme");
  await apps.serve("shop", "production", new Request("https://shop--acme.openpolsia.app/"));
  const pr = { id: codes[codes.length - 1].id, code: await codes[codes.length - 1].code };
  ok(pr.code.env.FILES?.files?.env === "production" && pr.id.includes(":production:"), "the live sandbox gets the production folder", pr.code.env);
  // With secrets (openpolsia.json): both in env, and FILES stays the binding
  sql.exec(SECRET_TABLE_SQL);
  await saveSecret(sql, "test", "c1", { name: "RESEND_KEY", value: "re_test_123456" });
  const filesSecret = await saveSecret(sql, "test", "c1", { name: "FILES", value: "not-the-binding" });
  ok("error" in filesSecret && /env\.FILES/.test(filesSecret.error), "a secret can't be named FILES", filesSecret);
  sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('d2', 'apps/mailer/index.js', ?, '2026-11-30')", "export default { async fetch(request, env) { return new Response('hi') } }");
  sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('d3', 'apps/mailer/openpolsia.json', ?, '2026-11-30')", '{"secrets": ["RESEND_KEY"]}');
  const withSecrets = appsWith({ LOADER: loader, FILES: r2, DB: db, BETTER_AUTH_SECRET: "test" });
  const dep2 = await withSecrets.deploy({ name: "mailer" }, "acme");
  ok(!dep2.error, "a worker app with secrets deploys", dep2);
  await withSecrets.serve("mailer", "preview", new Request("https://mailer--preview-x--acme.openpolsia.app/"));
  const ms = await codes[codes.length - 1].code;
  ok(ms.env.RESEND_KEY === "re_test_123456" && ms.env.FILES?.files?.app === "mailer", "an app gets its secrets and env.FILES together", Object.keys(ms.env));
  // A new app can't take the name of one whose folder is still being deleted
  await queueFilesCleanup(db, cleanupPrefix("c1", "reborn"));
  sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('d4', 'apps/reborn/index.html', '<h1>hi</h1>', '2026-11-30')");
  const blocked = await withSecrets.deploy({ name: "reborn" }, "acme");
  ok(/still being deleted/.test(String(blocked.error)), "deploying an app whose old folder is still being deleted is refused", blocked);
  db.raw.prepare("DELETE FROM file_cleanup WHERE prefix = 'c1/apps/reborn/'").run();
  const reborn = await withSecrets.deploy({ name: "reborn" }, "acme");
  ok(!reborn.error, "once the cleanup is done it deploys", reborn);
  const bare = appsWith({ LOADER: loader, DB: db });
  codes.length = 0;
  await bare.serve("shop", "preview", new Request("https://shop--preview-x--acme.openpolsia.app/p2"));
  const bareCode = codes.length === 1 ? await codes[0].code : null;
  ok(bareCode && !("FILES" in bareCode.env), "without the FILES binding an app gets no env.FILES", bareCode?.env);
  const prompt = apps.promptSection("acme", true);
  ok(prompt.includes("env.FILES.get(\"videos/intro.mp4\")") && prompt.includes("new Response(f.body") && prompt.includes("Nothing is public"), "the app guide shows serving a file with env.FILES.get");
  const freeApps = new CompanyApps({ sql, state: state as any, env: { LOADER: loader, FILES: r2, DB: db } as any, companyId: async () => "c1", isPaid: async () => false });
  ok(!freeApps.promptSection("acme", false).includes("env.FILES"), "the free plan's app guide doesn't offer env.FILES (worker apps are paid)");
}

// ---------- The AI's files API (real bash, guard and route) ----------
console.log("files API from bash");
{
  const sql = doSql();
  sql.exec("CREATE TABLE document (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)");
  sql.exec(DOC_REV_SQL);
  sql.exec(SECRET_TABLE_SQL);
  sql.exec(NET_LOG_TABLE_SQL);
  sql.exec(TRASH_SQL);
  let changed = 0;
  const appsFake = { hasApp: (n: string) => n === "shop" || n === "tool-pdf", serveForCompany: async () => new Response("app") } as any;
  const { sandbox } = createCompanyBash({ sql, env, companyId: "c1", tier: "paid", apps: appsFake, onFilesChanged: () => changed++ });
  const run = (c: string) => sandbox.exec(c);
  const API = "https://openpolsia.com" + FILES_API_PATH;

  let r = await run(`printf 'hello files' > /tmp/a.txt && curl -sS -T /tmp/a.txt ${API}/notes/a.txt`);
  let j = JSON.parse(r.stdout || "{}");
  ok(j.saved?.path === "notes/a.txt" && j.saved.size === 11 && r2.text("c1/files/notes/a.txt") === "hello files" && /dashboard/.test(j.note), "curl -T uploads a company file (and says the founder sees it on the dashboard)", r);
  ok(changed === 1, "a company file upload refreshes the dashboard");
  ok(r.responses > 0, "the answer counts as a response from outside (bash output gets wrapped as untrusted)");
  r = await run(`printf '${b64(PNG)}' | base64 -d > /tmp/x.bin && curl -sS -T /tmp/x.bin ${API}/bin/x.bin`);
  ok(b64(r2.objects.get("c1/files/bin/x.bin")?.bytes || new Uint8Array()) === b64(PNG), "a binary upload is stored byte for byte", r.stderr);
  r = await run(`curl -sS -o /tmp/y.bin ${API}/bin/x.bin && base64 /tmp/y.bin`);
  ok(r.stdout.replace(/\s/g, "") === b64(PNG), "a binary download (curl -o) is byte for byte", r);
  r = await run(`curl -sS ${API}/notes/a.txt`);
  ok(r.stdout === "hello files" && r.responses > 0, "a text download", r);
  r = await run(`curl -sS ${API}/`);
  j = JSON.parse(r.stdout || "{}");
  ok(JSON.stringify(j.folders) === JSON.stringify(["bin/", "notes/", "reports/"]) && j.files.length === 0, "GET on / lists the top folder (subfolders)", j);
  r = await run(`curl -sS '${API}/?all=1'`);
  j = JSON.parse(r.stdout || "{}");
  ok(j.files.map((f: any) => f.path).join() === "bin/x.bin,notes/a.txt,reports/q3.pdf" && j.files[0].size === PNG.byteLength, "?all=1 lists every file below", j);
  r = await run(`curl -sS ${API}/notes/`);
  ok(JSON.parse(r.stdout).files.map((f: any) => f.path).join() === "notes/a.txt", "a folder ending in / lists it");
  const changedBefore = changed;
  r = await run(`curl -sS -T /tmp/a.txt ${API}/apps/shop/preview/in/a.txt`);
  ok(r2.text("c1/apps/shop/preview/in/a.txt") === "hello files" && changed === changedBefore, "an app's files are reachable (no dashboard refresh for those)", r);
  r = await run(`curl -sS -T /tmp/a.txt ${API}/apps/nope/preview/a.txt`);
  ok(/No app named/.test(r.stdout) && ![...r2.objects.keys()].some((k) => k.includes("/apps/nope/")), "an app that doesn't exist has no files", r);
  for (const bad of ["apps/shop/staging/a.txt", "a/%2e%2e/b", "a%2Fb", "apps/shop/"]) {
    r = await run(`curl -sS '${API}/${bad}'`);
    ok(/"error"/.test(r.stdout), `refused: ${bad}`, r.stdout);
  }
  r = await run(`curl -sS ${API}/../admin`);
  ok(/Blocked by OpenPolsia/.test(r.stderr + r.stdout), "a /.. URL leaves the files API and is blocked", r);
  // Copy on the server: from an app's preview folder to company files
  await scoped({ kind: "app", app: "tool-pdf", env: "preview" }).put("out/report.pdf", "%PDF report");
  r = await run(`curl -sS -X PUT -H 'X-Copy-From: apps/tool-pdf/preview/out/report.pdf' ${API}/reports/report.pdf`);
  ok(r2.text("c1/files/reports/report.pdf") === "%PDF report" && r2.objects.get("c1/files/reports/report.pdf")?.contentType === "application/pdf", "X-Copy-From copies an app's file into company files", r);
  r = await run(`curl -sS -X PUT -H 'X-Copy-From: ../c2/files/a.bin' ${API}/stolen.bin`);
  ok(/"error"/.test(r.stdout) && !r2.objects.has("c1/files/stolen.bin"), "X-Copy-From can't leave the company", r.stdout);
  r = await run(`curl -sS -X PUT -H 'X-Copy-From: apps/nope/preview/x' ${API}/x.bin`);
  ok(/No app named/.test(r.stdout), "X-Copy-From from an app that doesn't exist is refused", r.stdout);
  // Multipart (-F)
  r = await run(`curl -sS -F 'file=@/tmp/x.bin' ${API}/bin/form.bin`);
  ok(b64(r2.objects.get("c1/files/bin/form.bin")?.bytes || new Uint8Array()) === b64(PNG), "curl -F file=@ uploads the file itself", r);
  // A downloaded file saved under /docs is marked as from outside
  r = await run(`curl -sS -o /docs/notes/copy.txt ${API}/notes/a.txt`);
  ok(r.saved.length === 1 && documentSource(sql, r.saved[0].id) === "openpolsia.com", "a file downloaded into /docs is recorded as downloaded (read back wrapped)", r);
  // Delete
  r = await run(`curl -sS -X DELETE ${API}/notes/a.txt`);
  j = JSON.parse(r.stdout || "{}");
  const trashId = j.trashed?.[0]?.id;
  ok(
    j.deleted === "notes/a.txt" && trashId && r2.text(`c1/trash/${trashId}`) === "hello files" && !r2.objects.has("c1/files/notes/a.txt") && [...sql.exec("SELECT 1 FROM trash WHERE id = ?", trashId)].length === 1,
    "DELETE moves it to the trash (its id in the answer; trash.ts tests restore and purge)",
    r.stdout
  );
  r = await run(`curl -sS ${API}/notes/a.txt`);
  ok(/No file notes\/a.txt/.test(r.stdout), "a GET then says it's gone", r.stdout);
  r = await run(`curl -sS -X DELETE ${API}/notes/`);
  ok(/one by one/.test(r.stdout), "a folder can't be deleted at once");
  const log = sql.exec("SELECT host, path, kind, status FROM bash_net_log ORDER BY id") as any[];
  ok(log.length > 5 && log.every((e) => e.kind === "files" || e.kind === "blocked") && log.some((e) => e.path === "/api/files/bin/x.bin"), "every files API request is logged with kind files", log.slice(0, 3));
  ok(capRow("bash_fetch:c1") > 0 && capRow("files_write:c1") > 0, "it counts against the bash and the files caps");
  // Another company's bash sees only its own files
  const other = createCompanyBash({ sql: (() => { const s = doSql(); s.exec("CREATE TABLE document (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)"); s.exec(DOC_REV_SQL); s.exec(SECRET_TABLE_SQL); s.exec(NET_LOG_TABLE_SQL); return s; })(), env, companyId: "c2", tier: "free" });
  r = await other.sandbox.exec(`curl -sS '${API}/?all=1'`);
  ok(JSON.parse(r.stdout).files.map((f: any) => f.path).join() === "a.bin", "another company's bash lists only its own files", r.stdout);
  r = await other.sandbox.exec(`curl -sS ${API}/reports/report.pdf`);
  ok(/No file/.test(r.stdout), "and can't read c1's");
  ok((await publicFilesResponse()).status === 401, "from the internet the files API answers 401");
  const direct = await handleFilesApi({ DB: db } as any, { companyId: "c1", tier: "paid" }, new Request(API + "/x"));
  ok(direct.status === 503, "without the FILES binding: 503");
}

// ---------- The founder's routes ----------
console.log("dashboard routes");
{
  const origin = "https://openpolsia.com";
  const session = (id: string | null) => async () => (id ? { user: { id } } : null);
  const call = (path: string, init: RequestInit & { site?: string } = {}, who: string | null = "u1") => {
    const headers = new Headers(init.headers);
    if (init.site) headers.set("sec-fetch-site", init.site);
    const req = new Request(origin + path, { ...init, headers, ...(init.body ? { duplex: "half" } : {}) } as RequestInit);
    return handleOwnerFilesRoute(env, req, new URL(req.url), session(who));
  };
  ok((await call("/api/company/c1/data")) === null, "other company routes are left alone");
  ok((await call("/api/company/c1/files/reports/report.pdf", {}, null))!.status === 401, "not signed in: 401");
  ok((await call("/api/company/c2/files/a.bin"))!.status === 404, "another founder's company: 404");
  ok((await call("/api/company/c1/files/reports/report.pdf", {}, "u2"))!.status === 404, "the other founder can't read c1's file");
  let res = (await call("/api/company/c1/files/reports/report.pdf"))!;
  ok(
    res.status === 200 &&
      (await res.text()) === "%PDF report" &&
      /^attachment; filename="report.pdf"/.test(res.headers.get("content-disposition") || "") &&
      res.headers.get("x-content-type-options") === "nosniff" &&
      /sandbox/.test(res.headers.get("content-security-policy") || "") &&
      res.headers.get("content-type") === "application/pdf" &&
      res.headers.get("cross-origin-resource-policy") === "same-origin",
    "download: attachment, nosniff, sandboxed, same-origin only (CORP), its type",
    Object.fromEntries(res.headers)
  );
  await scoped({ kind: "app", app: "shop", env: "production" }).put("videos/intro v2.mp4", "MP4");
  res = (await call("/api/company/c1/files/apps/shop/production/videos/intro%20v2.mp4"))!;
  ok(res.status === 200 && (await res.text()) === "MP4" && /filename\*=UTF-8''intro%20v2.mp4/.test(res.headers.get("content-disposition") || ""), "download of a live app's file");
  res = (await call("/api/company/c1/files"))!;
  const listed = (await res.json()) as any;
  ok(res.status === 200 && listed.files.some((f: any) => f.path === "reports/report.pdf") && listed.quotaBytes === FILE_QUOTA_BYTES.paid && listed.usedBytes > 0, "the company files as JSON, with usage", listed);
  const body = new TextEncoder().encode("my upload");
  const put = (path: string, extra: any = {}, who: string | null = "u1") =>
    call(path, { method: "PUT", body: new Response(body).body, headers: { "content-length": String(body.byteLength), "content-type": "text/plain", ...(extra.headers || {}) }, site: extra.site ?? "same-origin" }, who);
  const getsBefore = r2.gets;
  res = (await call("/api/company/c1/files/reports/report.pdf", { method: "HEAD" }))!;
  ok(res.status === 200 && res.headers.get("content-length") === "11" && r2.gets === getsBefore && !(await res.text()), "HEAD answers from head(), without reading the file");
  await company.put("uploads/my (1).txt", "p");
  res = (await call("/api/company/c1/files/uploads/my%20(1).txt"))!;
  ok(/filename\*=UTF-8''my%20%281%29\.txt/.test(res.headers.get("content-disposition") || ""), "filename* encodes ( and )", res.headers.get("content-disposition"));
  await company.delete("uploads/my (1).txt");
  res = (await call("/api/company/c1/files/uploads/empty.txt", { method: "PUT", site: "same-origin", headers: { "content-length": "0" } }))!;
  ok(res.status === 200 && r2.objects.get("c1/files/uploads/empty.txt")?.bytes.byteLength === 0, "an empty file can be uploaded", res.status);
  const notified: string[] = [];
  const putNotify = (path: string) => {
    const req = new Request(origin + path, { method: "PUT", body: new Response(body).body, headers: { "content-length": String(body.byteLength), "sec-fetch-site": "same-origin" }, duplex: "half" } as RequestInit);
    return handleOwnerFilesRoute(env, req, new URL(req.url), session("u1"), async (c) => void notified.push(c));
  };
  res = (await putNotify("/api/company/c1/files/uploads/dup.txt?rename=1"))!;
  const second = (await (await putNotify("/api/company/c1/files/uploads/dup.txt?rename=1"))!.json()) as any;
  const third = (await (await putNotify("/api/company/c1/files/uploads/dup.txt?rename=1"))!.json()) as any;
  ok(second.saved?.path === "uploads/dup (2).txt" && third.saved?.path === "uploads/dup (3).txt" && r2.text("c1/files/uploads/dup.txt") === "my upload", "an upload with ?rename=1 never replaces a file: name (2), (3)", [second, third]);
  ok(notified.length === 3 && notified.every((c) => c === "c1"), "each founder upload tells the company (dashboards refresh)", notified);
  res = (await put("/api/company/c1/files/uploads/my%20notes.txt"))!;
  ok(res.status === 200 && r2.text("c1/files/uploads/my notes.txt") === "my upload" && r2.objects.get("c1/files/uploads/my notes.txt")?.contentType === "text/plain", "upload: streamed with its Content-Length", await res.clone().text());
  ok((await put("/api/company/c1/files/uploads/x.txt", { site: "cross-site" }))!.status === 403, "a cross-site upload is refused");
  ok((await put("/api/company/c1/files/uploads/x.txt", { site: "same-site" }))!.status === 403, "an upload from a company site (same-site) is refused");
  ok((await call("/api/company/c1/files/uploads/x.txt", { method: "PUT", body: "x", headers: { origin: "https://evil.openpolsia.com" } }))!.status === 403, "an upload with another Origin is refused");
  ok(!r2.objects.has("c1/files/uploads/x.txt"), "(nothing stored)");
  res = (await call("/api/company/c1/files/uploads/x.txt", { method: "PUT", body: new Response(body).body, site: "same-origin" }))!;
  ok(res.status === 411, "an upload without Content-Length is refused", res.status);
  res = (await call("/api/company/c1/files/uploads/x.txt", { method: "PUT", body: new Response(body).body, site: "same-origin", headers: { "content-length": String(MAX_FILE_BYTES + 1) } }))!;
  ok(res.status === 413, "over 100 MB is refused from its Content-Length", res.status);
  res = (await call("/api/company/c1/files/uploads/x.txt", { method: "PUT", body: new Response(body).body, site: "same-origin", headers: { "content-length": "3" } }))!;
  ok(res.status >= 400 && !r2.objects.has("c1/files/uploads/x.txt"), "a body longer than its Content-Length isn't stored", res.status);
  ok((await put("/api/company/c1/files/apps/shop/production/x.txt"))!.status === 405, "the founder can't write into an app's folder here");
  res = (await put("/api/company/c1/files/%2e%2e/%2e%2e/c2/files/x.txt"))!;
  ok(res.status === 404 && !r2.objects.has("c2/files/x.txt"), "a .. path (normalized by the URL parser) can't reach another company", res.status);
  ok((await put("/api/company/c2/files/x.txt"))!.status === 404, "nor upload to another founder's company");
  res = (await call("/api/company/c1/files/uploads/my%20notes.txt", { method: "DELETE", site: "cross-site" }))!;
  ok(res.status === 403 && r2.objects.has("c1/files/uploads/my notes.txt"), "a cross-site delete is refused");
  res = (await call("/api/company/c1/files/uploads/my%20notes.txt", { method: "DELETE", site: "same-origin" }))!;
  ok(res.status === 200 && !r2.objects.has("c1/files/uploads/my notes.txt"), "delete");
  res = (await call("/api/company/c1/files/uploads/my%20notes.txt", { method: "DELETE", site: "same-origin" }))!;
  ok(res.status === 404, "a second delete: 404");
}

// ---------- The dashboard summary ----------
console.log("dashboard summary");
{
  const s = await filesSummary(env, "c1", "paid", ["shop", "blog"]);
  ok(
    !!s && s.company.some((f) => f.path === "reports/report.pdf" && /^2026-11-30T/.test(f.uploaded)) && s.quotaBytes === FILE_QUOTA_BYTES.paid && s.usedBytes === (await usedBytes(db, "c1")),
    "company files, usage and quota",
    s
  );
  ok(!!s && s.apps.length === 1 && s.apps[0].app === "shop" && s.apps[0].files.map((f) => f.path).join() === "videos/intro v2.mp4", "only live apps with live files (not preview files)", s?.apps);
  ok((await filesSummary({ DB: db } as any, "c1", "paid", [])) === null, "no summary without the FILES binding");
}

// ---------- Cleanup ----------
console.log("cleanup");
{
  await scoped({ kind: "app", app: "shop", env: "production" }).put("keep-until-delete.txt", "x");
  await scoped({ kind: "app", app: "shopper", env: "preview" }).put("other-app.txt", "y");
  const c1Keys = () => [...r2.objects.keys()].filter((k) => k.startsWith("c1/"));
  const usage0 = await usedBytes(db, "c1");
  const shopBytes = [...r2.objects.entries()].filter(([k]) => k.startsWith("c1/apps/shop/")).reduce((n, [, o]) => n + o.bytes.byteLength, 0);
  await cleanupFiles(env, cleanupPrefix("c1", "shop"));
  ok(!c1Keys().some((k) => k.startsWith("c1/apps/shop/")), "deleting an app deletes its folder (both environments)");
  ok(c1Keys().some((k) => k.startsWith("c1/apps/shopper/")) && c1Keys().some((k) => k.startsWith("c1/files/")) && r2.objects.has("c2/files/a.bin"), "an app with a longer name, company files and other companies stay");
  ok((await usedBytes(db, "c1")) === usage0 - shopBytes, "its bytes are given back", { before: usage0, after: await usedBytes(db, "c1"), shopBytes });
  ok(!(db.raw.prepare("SELECT 1 FROM file_cleanup").get()), "the queue entry is gone once done");
  // Resumable: more objects than one batch, interrupted after one
  for (let i = 0; i < 2500; i++) r2.objects.set(`c1/apps/big/preview/f${String(i).padStart(4, "0")}`, { bytes: new Uint8Array(1), uploaded: new Date() });
  await queueFilesCleanup(db, cleanupPrefix("c1", "big"));
  let out = await runFilesCleanup(env, cleanupPrefix("c1", "big"), { maxBatches: 1 });
  ok(!out.done && out.deleted === 1000 && !!db.raw.prepare("SELECT 1 FROM file_cleanup WHERE prefix = 'c1/apps/big/'").get(), "an interrupted cleanup stays queued", out);
  await sweepFileCleanups(env);
  ok(!c1Keys().some((k) => k.startsWith("c1/apps/big/")) && !(db.raw.prepare("SELECT 1 FROM file_cleanup").get()), "the cron sweep finishes it");
  out = await runFilesCleanup(env, cleanupPrefix("c1", "big"));
  ok(out.done && out.deleted === 0, "running it again is harmless");
  // An error: the entry waits (backoff), the sweep skips it until then
  await scoped({ kind: "app", app: "flaky", env: "preview" }).put("f.txt", "f");
  await queueFilesCleanup(db, cleanupPrefix("c1", "flaky"));
  r2.failList = true;
  await sweepFileCleanups(env);
  r2.failList = false;
  const flaky = db.raw.prepare("SELECT attempts, next_at FROM file_cleanup WHERE prefix = 'c1/apps/flaky/'").get() as any;
  ok(flaky?.attempts === 1 && Date.parse(flaky.next_at) > Date.now() + 10 * 60_000, "a failed cleanup counts an attempt and waits", flaky);
  await sweepFileCleanups(env);
  ok(r2.objects.has("c1/apps/flaky/preview/f.txt"), "the sweep leaves it alone until then");
  db.raw.prepare("UPDATE file_cleanup SET next_at = ? WHERE prefix = 'c1/apps/flaky/'").run(new Date(Date.now() - 1000).toISOString());
  await sweepFileCleanups(env);
  ok(!r2.objects.has("c1/apps/flaky/preview/f.txt") && !db.raw.prepare("SELECT 1 FROM file_cleanup").get(), "then it is finished");
  // A company: never while its company row exists
  await cleanupFiles(env, cleanupPrefix("c1"));
  ok(c1Keys().length > 0 && !db.raw.prepare("SELECT 1 FROM file_cleanup").get(), "a company that still exists keeps its files (the queue entry is dropped)");
  await queueFilesCleanup(db, cleanupPrefix("c1"));
  await sweepFileCleanups(env);
  ok(c1Keys().length > 0, "the sweep doesn't delete them either");
  db.raw.prepare("DELETE FROM company WHERE id = 'c1'").run();
  await cleanupFiles(env, cleanupPrefix("c1"));
  ok(c1Keys().length === 0 && r2.objects.has("c2/files/a.bin"), "deleting a company deletes everything under its prefix, nothing of others");
  ok(!db.raw.prepare("SELECT 1 FROM file_object WHERE company_id = 'c1'").get() && (await usedBytes(db, "c1")) === 0, "and its usage rows");
  for (const bad of ["", "c1/../c2", "*"]) {
    let refused = false;
    try {
      cleanupPrefix(bad);
    } catch {
      refused = true;
    }
    ok(refused, `cleanupPrefix refuses company ${JSON.stringify(bad)}`);
  }
  for (const bad of ["/", "", "c2/files/", "c2/apps/", "c2/apps/x/preview/", "c2/apps/../"]) {
    let refused = false;
    try {
      await deleteFilesUnder(env, bad);
    } catch {
      refused = true;
    }
    ok(refused, `deleteFilesUnder refuses prefix ${JSON.stringify(bad)}`);
  }
  ok(r2.objects.has("c2/files/a.bin"), "(c2 untouched)");
}

// ---------- What the AI is told ----------
console.log("AI guidance");
{
  const paid = fileWorkGuide(true, "acme");
  const free = fileWorkGuide(false, "acme");
  ok(paid.includes("company files") && paid.includes(FILES_API_PATH) && paid.includes("X-Copy-From") && paid.includes("env.FILES.put") && !paid.includes("give them that link"), "paid: a tool app's output goes to company files, not a preview link", paid);
  ok(free.includes("company files") && free.includes(FILES_API_PATH) && !free.includes("env.FILES"), "free: files for the founder go to company files", free);
}

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
