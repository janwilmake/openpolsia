// Checks for files in R2 (no Cloudflare needed): node scripts/check.mjs files
// - path rules and URL parsing (files.ts)
// - prefix isolation: an app's env.FILES (AppFiles) reaches only its own
//   app and environment of its own company; company files can't be under
//   apps/; another company sees nothing
// - quota (D1 file_object rows: concurrent deletes and puts, rollback,
//   reconcile against R2) and daily caps (D1 daily_cap), streams with a size
// - env.FILES in the Worker Loader env of a worker app (apps.ts, fake loader)
// - the files API in the company DO (handleFilesApi, as mcp-files.ts calls
//   it): upload, download (binary exact), list, copy, delete into the trash
// - the founder's routes: sign-in, owner only, same-origin writes, upload
//   streamed with Content-Length, download as an attachment
// - cleanup of a deleted app (both envs) and company, resumable
// - the dashboard summary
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
  publicFilesResponse,
  cleanupFiles,
  cleanupPrefix,
  deleteFilesUnder,
  queueFilesCleanup,
  runFilesCleanup,
  reconcileFileUsage,
  sweepFileCleanups,
  usedBytes,
  FILE_FREE_BYTES,
  fileQuotaBytes,
  trashFileKey,
  copyAppFilesPage,
  storageBlocked,
  forgetBlocked,
  FILE_DAILY_OPS,
  MAX_FILE_BYTES,
  FILES_API_PATH
} from "../src/capabilities/files/files";
import { usageBuffer, companySink } from "../src/platform/usage";
import { forgetPaidAccounts, isPaidCompany } from "../src/platform/paid-limits";
import { COUNT_COMPANY_SQL, FILE_COMPANIES_SQL, companyFileBytes, countCompany, forgetCounts, recountCompany } from "../src/platform/file-total";
import * as script from "./file-total-backfill.mjs";
import { OneAtATime } from "../src/platform/one-at-a-time";
import { AppFiles, appFilesFor, paceFiles } from "../src/capabilities/hosting/app-files";
import { CompanyApps, ensureAppTables } from "../src/capabilities/hosting/apps";
import { CARD_TABLE_SQL } from "../src/platform/cards";
import { SECRET_TABLE_SQL, saveSecret } from "../src/platform/secrets";
import { TRASH_SQL, addTrash } from "../src/platform/trash";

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
  async list(opts: { prefix?: string; limit?: number; cursor?: string; startAfter?: string; delimiter?: string } = {}) {
    if (this.failList) throw new Error("R2 list failed");
    const prefix = opts.prefix || "";
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix) && k > (opts.startAfter || "")).sort();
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
const TOTALS = readFileSync("migrations/0120_file_total.sql", "utf8");
function d1(totals = true) {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE company (id TEXT, slug TEXT, name TEXT, user_id TEXT);
    CREATE TABLE user_billing (user_id TEXT, subscription_status TEXT);
    INSERT INTO company VALUES ('c1', 'acme', 'Acme', 'u1'), ('c2', 'other', 'Other', 'u2');
    INSERT INTO user_billing VALUES ('u1', 'active'), ('u2', 'canceled');`);
  raw.exec(readFileSync("migrations/0022_files.sql", "utf8"));
  raw.exec(readFileSync("migrations/0132_company_trash.sql", "utf8").split("-- The confirm links")[0]);
  if (totals) raw.exec(TOTALS);
  const stmt = (q: string, args: any[] = []) => ({
    bind: (...a: any[]) => stmt(q, a),
    first: async <T = any>() => ((raw.prepare(q).get(...args) as T) ?? null),
    run: async () => (raw.prepare(q).run(...args), { success: true }),
    all: async <T = any>() => ({ results: raw.prepare(q).all(...args) as T[] })
  });
  // batch: the statements in order (D1 runs them as one)
  const batch = async (stmts: any[]) => {
    const out = [];
    for (const s of stmts) out.push(await s.all());
    return out;
  };
  const trips = { n: 0 };
  return {
    raw,
    trips,
    prepare: (q: string) => stmt(q),
    batch: (stmts: any[]) => (trips.n++, batch(stmts))
  } as any;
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
for (const p of ["a.pdf", "reports/q3 plan.pdf", "Café/menu (v2).docx", "日本/計画.xlsx", "a+b,c=d@e~f_g-h.zip", ".env", "x/.hidden", "a/" + "b".repeat(255)]) ok(filePathError(p) === null, `valid path: ${p}`, filePathError(p));
for (const p of ["", "/a.pdf", "a/", "a//b", "../a", "a/../b", "./a", "a/./b", "a\\b", "a/b%2fc", "a?b", "a#b", "a<b>", 'a"b', "a'b", " a", "a ", "x\u0000y", "a\nb", "x".repeat(401), "a/" + "b".repeat(256), Array(13).fill("a").join("/")]) {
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
// An app in the trash: an upload that was running doesn't end in a stored file
{
  let trashed = false;
  let asked = 0;
  const company = { appTrashed: async () => (asked++, trashed), usageAdd() {}, addFiles() {} };
  const late = new AppFiles() as any;
  Object.assign(late, { env: { ...env, COMPANY_DO: { idFromName: (x: string) => x, get: () => company } }, ctx: { props: { companyId: "c1", app: "late", env: "production", tier: "paid" } } });
  const realNow = Date.now;
  try {
    await late.put("v.txt", "old");
    await late.put("w.txt", "old");
    ok(asked === 1, "the company is asked once in a while, not per file", asked);
    const slow = new ReadableStream({
      pull(c) {
        c.enqueue(new TextEncoder().encode("new"));
        c.close();
        // Deleted two minutes ago when the last byte arrives
        trashed = true;
        Date.now = () => realNow() + 120_000;
      }
    }, { highWaterMark: 0 });
    await throws(() => late.put("v.txt", slow, { size: 3 }), /app was deleted/, "an upload that ends after the delete is refused");
    ok(r2.text("c1/apps/late/production/v.txt") === "old", "what was there stays, for a restore");
    await throws(() => late.put("x.txt", "new"), /app was deleted/, "and one that starts after it");
    ok(!r2.objects.has("c1/apps/late/production/x.txt"), "nothing is stored");
    trashed = false;
    await late.put("x.txt", "new");
    ok(r2.text("c1/apps/late/production/x.txt") === "new", "restored, it stores again");
  } finally {
    Date.now = realNow;
  }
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
db.raw.prepare("INSERT INTO file_object (key, company_id, size, ver, updated_at) VALUES ('c2/files/filler', 'c2', ?, 'x', ?)").run(FILE_FREE_BYTES - 10, new Date().toISOString());
await throws(() => freeCo.put("a.bin", new Uint8Array(20)), /over 100 MB/, "a put over the quota is refused", 507);
try {
  await freeCo.put("a.bin", new Uint8Array(20));
} catch (e) {
  ok((e as FilesError).paywall === "storage", "the free plan's quota is a paywall (paywall.ts: the MCP answer carries the trial offer)");
}
ok(!r2.objects.has("c2/files/a.bin") && (await usedBytes(db, "c2")) === FILE_FREE_BYTES - 10, "nothing stored, usage unchanged");
await freeCo.put("a.bin", new Uint8Array(10));
ok((await usedBytes(db, "c2")) === FILE_FREE_BYTES, "a put that fits exactly is stored");
await freeCo.put("a.bin", new Uint8Array(4));
ok((await usedBytes(db, "c2")) === FILE_FREE_BYTES - 6, "a smaller replacement frees space even when full");
ok(fileQuotaBytes("paid") === null && fileQuotaBytes("free") === 100 * MB && FILE_FREE_BYTES === 100 * MB, "no fixed limit when paid (billed per MB-day), 100 MB free");
// Paid: past the old 1 GB, stored (billed per MB-day); while the month's
// budget has stopped the apps (company_usage budget_stopped, mirrored by the
// company DO) the files can't grow, a smaller replacement still works
const paidCo = scoped({ kind: "company" }, "c1", "paid");
db.raw.prepare("INSERT INTO file_object (key, company_id, size, ver, updated_at) VALUES ('c1/files/big-filler', 'c1', ?, 'x', ?)").run(2048 * MB, new Date().toISOString());
await paidCo.put("past-1gb.bin", new Uint8Array(20));
ok(r2.objects.has("c1/files/past-1gb.bin"), "a paid company stores past the old 1 GB");
db.raw.exec("CREATE TABLE IF NOT EXISTS company_usage (company_id TEXT NOT NULL, month TEXT NOT NULL, app TEXT NOT NULL, metric TEXT NOT NULL, amount REAL NOT NULL DEFAULT 0, updated_at TEXT, PRIMARY KEY (company_id, month, app, metric))");
const month = new Date().toISOString().slice(0, 7);
db.raw.prepare("INSERT INTO company_usage (company_id, month, app, metric, amount, updated_at) VALUES ('c1', ?, '', 'budget_stopped', 1, ?)").run(month, new Date().toISOString());
forgetBlocked(); // (a put trusts "may grow" 10 seconds)
await throws(() => paidCo.put("more.bin", new Uint8Array(20)), /monthly budget is used/, "budget stopped: a new file is refused", 507);
await throws(() => paidCo.put("past-1gb.bin", new Uint8Array(30)), /monthly budget is used/, "budget stopped: a larger replacement is refused", 507);
await paidCo.put("past-1gb.bin", new Uint8Array(5));
ok(r2.objects.get("c1/files/past-1gb.bin")!.bytes.byteLength === 5, "budget stopped: a smaller replacement works");
db.raw.prepare("UPDATE company_usage SET amount = 0 WHERE company_id = 'c1' AND metric = 'budget_stopped'").run();
// The storage guard (apps.ts guardStorage): more than the budget can pay to the month's end
db.raw.prepare("INSERT INTO company_usage (company_id, month, app, metric, amount, updated_at) VALUES ('c1', ?, '', 'storage_full', 1, ?)").run(month, new Date().toISOString());
await throws(() => paidCo.put("more.bin", new Uint8Array(20)), /storage can't grow this month.*Nothing is deleted/, "storage full: a new file is refused", 507);
await paidCo.put("past-1gb.bin", new Uint8Array(3));
ok(r2.objects.get("c1/files/past-1gb.bin")!.bytes.byteLength === 3, "storage full: a smaller replacement works");
// D1 unreadable: the stop last read stands (fail closed), logged
const realPrepare = db.prepare;
db.prepare = () => {
  throw new Error("D1 down");
};
ok((await storageBlocked(db, "c1")) === "full", "D1 down: the stop in force stays");
ok((await storageBlocked(db, "c2")) === null, "D1 down, nothing known: not blocked (the reservation needs D1 anyway)");
db.prepare = realPrepare;
db.raw.prepare("UPDATE company_usage SET amount = 0 WHERE company_id = 'c1' AND metric = 'storage_full'").run();
await paidCo.put("more.bin", new Uint8Array(20));
ok(r2.objects.has("c1/files/more.bin"), "the budget back: files grow again");
// Size changes go to the billing at once (onSize: + on a put, - on a delete)
const sizes: number[] = [];
const sized = new ScopedFiles({ bucket: r2 as any, db, companyId: "c1", tier: "paid", scope: { kind: "company" }, onSize: (d) => sizes.push(d) });
await sized.put("sized.bin", new Uint8Array(30));
await sized.put("sized.bin", new Uint8Array(10));
await sized.delete("sized.bin");
ok(JSON.stringify(sizes) === "[30,-20,-10]", "size changes reported", sizes);
// The company's total (file_total, migration 0120): one row, kept by triggers
const totalRow = (t: any, c: string) => t.raw.prepare("SELECT files, bytes FROM file_total WHERE company_id = ?").get(c) as { files: number; bytes: number } | undefined;
const realRow = (t: any, c: string) => ({ ...(t.raw.prepare("SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM file_object WHERE company_id = ?").get(c) as any) });
const wholeReads = /SUM\(|COUNT\(|DISTINCT/i;
{
  const t = d1();
  const b = new FakeR2();
  const row = (c: string) => ({ ...totalRow(t, c) });
  const f = new ScopedFiles({ bucket: b as any, db: t, companyId: "c1", tier: "paid", scope: { kind: "company" } });
  await f.put("a.bin", new Uint8Array(30));
  ok(totalRow(t, "c1") === undefined, "total: a company that isn't counted stays so (its files aren't 1 of 1)");
  ok((await companyFileBytes(t, "c1")) === 30 && row("c1").files === 1, "total: counted when it is read the first time", row("c1"));
  await f.put("a.bin", new Uint8Array(12));
  await f.put("b.bin", new Uint8Array(5));
  t.raw.exec("INSERT OR IGNORE INTO file_object VALUES ('c1/files/c.bin', 'c1', 7, 'v', 'x'); INSERT OR IGNORE INTO file_object VALUES ('c1/files/c.bin', 'c1', 900, 'v', 'x');");
  ok(JSON.stringify(row("c1")) === '{"files":3,"bytes":24}', "total: puts, a replacement and an ignored insert", row("c1"));
  await countCompany(t, "c2");
  t.raw.exec("INSERT INTO file_object VALUES ('c1/files/c.bin', 'c2', 8, 'v', 'x') ON CONFLICT(key) DO UPDATE SET company_id = excluded.company_id, size = excluded.size");
  await f.delete("b.bin");
  ok(JSON.stringify([row("c1"), row("c2")]) === '[{"files":1,"bytes":12},{"files":1,"bytes":8}]', "total: a file that changes company, a delete", [row("c1"), row("c2")]);
  b.failPut = true;
  await f.put("a.bin", new Uint8Array(99)).catch(() => {});
  await f.put("new.bin", new Uint8Array(99)).catch(() => {});
  b.failPut = false;
  ok((await companyFileBytes(t, "c1")) === 12 && (await companyFileBytes(t, "nobody")) === 0, "total: failed puts put back; a company without files: 0");

  // Moving a file over another (trash, restore): the replaced one's row leaves the total
  const id = "00000000-0000-4000-8000-00000000000";
  for (let i = 0; i < 4; i++) {
    await f.put("doc.bin", new Uint8Array(500 + i));
    t.raw.prepare("INSERT OR IGNORE INTO file_object VALUES (?, 'c1', 5000, 'old', 'x')").run(trashFileKey("c1", id + i));
    await f.trash("doc.bin", id + i);
  }
  ok(JSON.stringify(row("c1")) === JSON.stringify(realRow(t, "c1")) && !t.raw.prepare("SELECT 1 FROM file_object WHERE size = 5000").get(), "total: a file moved over another one", [row("c1"), realRow(t, "c1")]);
  b.objects.set("c1/files/norow.bin", { bytes: new Uint8Array(3), uploaded: new Date() });
  t.raw.exec(`INSERT INTO file_object VALUES ('${trashFileKey("c1", id + "9")}', 'c1', 4, 'v', 'x')`);
  await f.trash("norow.bin", id + "9");
  ok(!!t.raw.prepare("SELECT 1 FROM file_object WHERE size = 4").get() && JSON.stringify(row("c1")) === JSON.stringify(realRow(t, "c1")), "moving a file without a row removes no other row");

  // Once counted, nothing goes over a company's files: not a put, nor one that is refused
  const seen: string[] = [];
  const spy = { ...t, prepare: (q: string) => (seen.push(q), t.prepare(q)) };
  const many = new ScopedFiles({ bucket: b as any, db: spy as any, companyId: "c1", tier: "paid", scope: { kind: "company" } });
  t.raw.exec("CREATE TABLE company_usage (company_id TEXT, month TEXT, app TEXT, metric TEXT, amount REAL, updated_at TEXT)");
  forgetBlocked();
  for (let i = 0; i < 3; i++) await many.put(`m${i}.bin`, new Uint8Array(2));
  ok(seen.filter((q) => /company_usage/.test(q)).length === 1, "three puts: the budget's stop read once", seen.filter((q) => /company_usage/.test(q)));
  t.raw.prepare("INSERT INTO company_usage VALUES ('c1', ?, '', 'budget_stopped', 1, 'x')").run(month);
  forgetBlocked();
  for (let i = 0; i < 3; i++) await throws(() => many.put("no.bin", new Uint8Array(2)), /monthly budget is used/, "stopped: refused by the kept total", 507);
  ok(!seen.some((q) => wholeReads.test(q)), "no sum, count or distinct over file_object", seen.filter((q) => wholeReads.test(q)));

  // Not counted yet, and many writes at once: one count, and the limit holds
  t.raw.exec("DELETE FROM file_total");
  seen.length = 0;
  const tries = await Promise.all(Array.from({ length: 20 }, (_, i) => many.put(`at-once-${i}.bin`, new Uint8Array(2)).then(() => "stored", (e) => e.status)));
  ok(tries.every((x) => x === 507) && seen.filter((q) => wholeReads.test(q)).length === 1, "not counted yet: 20 refused puts share one count", [tries, seen.filter((q) => wholeReads.test(q)).length]);
  const free = new ScopedFiles({ bucket: b as any, db: spy as any, companyId: "c3", tier: "free", scope: { kind: "company" } });
  t.raw.prepare("INSERT INTO file_object VALUES ('c3/files/big', 'c3', ?, 'v', 'x')").run(FILE_FREE_BYTES - 10);
  await throws(() => free.put("w.bin", new Uint8Array(11)), /over 100 MB/, "not counted yet: the free limit isn't checked against 0", 507);
  await free.put("w.bin", new Uint8Array(10));
  ok(JSON.stringify({ ...totalRow(t, "c3") }) === JSON.stringify(realRow(t, "c3")), "and then it fits exactly");
  // The count fails: refused, and D1 isn't asked to count again for every put
  t.raw.exec("DELETE FROM file_total");
  seen.length = 0;
  const bad = { ...spy, prepare: (q: string) => (/INTO file_total/.test(q) ? (seen.push(q), { bind: () => ({ first: async () => { throw new Error("D1_ERROR: D1 DB is overloaded."); } }) }) : t.prepare(q)) };
  const worse = new ScopedFiles({ bucket: b as any, db: bad as any, companyId: "c3", tier: "free", scope: { kind: "company" } });
  for (let i = 0; i < 5; i++) await throws(() => worse.put("v.bin", new Uint8Array(1)), /couldn't be stored right now/, "the count fails: the put is refused", 503);
  ok(seen.length === 1, "... and counted again only after a few seconds", seen.length);
  forgetCounts();

  // The reconcile counts again: small companies each time, a large one once a day
  await reconcileFileUsage({ FILES: b as any, DB: t } as any, { companies: 9 });
  t.raw.exec("UPDATE file_total SET files = files + 5, bytes = bytes + 5000 WHERE company_id = 'c1'");
  const lines: string[] = [];
  const realError = console.error;
  console.error = (x: any) => lines.push(String(x));
  await reconcileFileUsage({ FILES: b as any, DB: t } as any, { companies: 9 });
  ok(lines.some((l) => l === '{"file_total_off":"c1","files":5,"bytes":5000}') && JSON.stringify(row("c1")) === JSON.stringify(realRow(t, "c1")), "reconcile: a total that is off is logged and right again", lines);
  t.raw.exec("UPDATE file_total SET bytes = bytes + 7 WHERE company_id IN ('c1', 'c3')");
  lines.length = 0;
  await reconcileFileUsage({ FILES: b as any, DB: t } as any, { companies: 9, maxObjects: 0 });
  ok(lines.length === 0, "reconcile: a large company counted less than a day ago isn't again", lines);
  await reconcileFileUsage({ FILES: b as any, DB: t } as any, { companies: 9, maxObjects: 0, now: Date.now() + 25 * 3600_000 });
  ok(lines.filter((l) => /file_total_off/.test(l)).length === 1, "reconcile: after a day it is, one large company per run", lines);
  // One company's count fails: said, and the run goes on (that company is done too)
  t.raw.exec("DELETE FROM file_reconcile");
  lines.length = 0;
  console.error = (...x: any[]) => lines.push(x.join(" "));
  const brokenCount = { prepare: (q: string) => t.prepare(q), batch: async (s: any[]) => (s[0].args?.[0] === "c1" || lines.length === 0 ? Promise.reject(new Error("D1_ERROR: D1 DB is overloaded.")) : (t as any).batch(s)) };
  const all = await reconcileFileUsage({ FILES: b as any, DB: brokenCount } as any, { companies: 9 });
  const marked = Number((t.raw.prepare("SELECT COUNT(*) AS n FROM file_reconcile").get() as any).n);
  ok(all.length > 1 && marked === all.length && lines.filter((l) => /total not counted/.test(l)).length === 1, "reconcile: a count that fails is logged, the company marked, the next ones handled", { all, marked, lines });
  console.error = realError;

  // Before the migration; the migration itself
  const old = d1(false);
  old.raw.exec("INSERT INTO file_object VALUES ('x', 'c1', 3, 'v', 'x'), ('y', 'c1', 4, 'v', 'x'), ('z', 'c2', 5, 'v', 'x')");
  ok((await companyFileBytes(old, "c1")) === 7, "before the migration: the sum");
  const oldFree = new ScopedFiles({ bucket: b as any, db: old, companyId: "c2", tier: "free", scope: { kind: "company" } });
  await oldFree.put("w.bin", new Uint8Array(6));
  old.raw.prepare("UPDATE file_object SET size = ? WHERE key = 'z'").run(FILE_FREE_BYTES - 10);
  await throws(() => oldFree.put("big.bin", new Uint8Array(5)), /over 100 MB/, "before the migration: the free limit still holds", 507);
  ok((await reconcileFileUsage({ FILES: b as any, DB: old } as any, { companies: 5 })).length === 2, "before the migration: the reconcile finds its companies");
  old.raw.exec("DELETE FROM file_object; INSERT INTO file_object VALUES ('x', 'c1', 3, 'v', 'x'), ('y', 'c1', 4, 'v', 'x')");
  old.raw.exec(TOTALS);
  old.raw.exec(TOTALS);
  ok(totalRow(old, "c1") === undefined && (await companyFileBytes(old, "c1")) === 7, "the migration (also run twice) counts nothing; the first read does");
}
// The script that counts them all (scripts/file-total-backfill.mjs)
{
  ok(script.COUNT_COMPANY_SQL === COUNT_COMPANY_SQL && script.FILE_COMPANIES_SQL === FILE_COMPANIES_SQL, "the script's statements are the code's");
  const t = d1();
  const add = t.raw.prepare("INSERT INTO file_object VALUES (?, ?, ?, 'v', 'x')");
  for (const [c, n] of [["big", 1500], ["mid", 40], ["one", 1], ["two", 2]] as const) for (let i = 0; i < n; i++) add.run(`${c}/files/${i}`, c, i + 1);
  let stopAt = Infinity;
  const ran: string[] = [];
  // Other companies' and its own writes go on between the statements
  let n = 0;
  const run = async (sql: string) => {
    if (ran.filter((x) => /INTO file_total/.test(x)).length >= stopAt && /INTO file_total/.test(sql)) throw new Error("D1: overloaded");
    ran.push(sql);
    const rows = t.raw.prepare(sql).all() as any[];
    for (const c of ["big", "mid", "one"]) add.run(`${c}/files/new-${n++}`, c, 100);
    t.raw.prepare("DELETE FROM file_object WHERE key = 'mid/files/' || ?").run(n % 40);
    return { rows, ms: 300 };
  };
  const slept: number[] = [];
  const o = { sleep: async (ms: number) => void slept.push(ms), log: () => {}, pauseMs: 1000 };
  // Nothing is counted before the migration is there, all of it
  for (const [drop, name] of [["TRIGGER file_total_update", /no trigger file_total_update\. Run migrations/], ["TABLE file_total", /no table file_total\. Run migrations/]] as const) {
    const part = d1();
    part.raw.exec(`INSERT INTO file_object VALUES ('x', 'c1', 3, 'v', 'x'); DROP ${drop}`);
    const asked: string[] = [];
    await throws(() => script.backfill(async (sql: string) => (asked.push(sql), { rows: part.raw.prepare(sql).all(), ms: 1 }), o) as any, name, `backfill: stops without ${drop.toLowerCase()}`);
    ok(asked.length === 1, "... before anything else");
  }
  stopAt = 2;
  await throws(() => script.backfill(run, o) as any, /overloaded/, "backfill: stops at a D1 error");
  ok(!!totalRow(t, "two") && !!totalRow(t, "one") && !totalRow(t, "mid") && !totalRow(t, "big"), "... the small ones done first");
  stopAt = Infinity;
  ran.length = 0;
  ok((await script.backfill(run, o)).done === 2, "run again: only what is left");
  const order = ran.filter((x) => /INTO file_total/.test(x)).map((x) => /'(\w+)', COUNT/.exec(x)![1]);
  ok(order.join() === "mid,big" && slept.every((ms) => ms === 3000), "the largest last, a rest of ten times each statement", [order, slept]);
  ok(["big", "mid", "one", "two"].every((c) => JSON.stringify({ ...totalRow(t, c) }) === JSON.stringify(realRow(t, c))), "every total right, with writes before, between and after the counts");
  ran.length = 0;
  let r = await script.backfill(run, { ...o, check: true });
  ok(r.done === 4 && r.off.length === 0 && !ran.some((x) => /INSERT|UPDATE|DELETE/.test(x)), "check: all right, nothing written", r);
  t.raw.exec("UPDATE file_total SET files = files + 1 WHERE company_id = 'mid'");
  r = await script.backfill(run, { ...o, check: true });
  ok(r.off.join() === "mid", "check: names the one that is off", r);
}
// Random work on three companies, many calls at once, counted at any moment: each total is its sum
{
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const realError = console.error;
  console.error = () => {};
  let checks = 0;
  let wrong: any = null;
  for (let round = 0; round < 25 && !wrong; round++) {
    const t = d1();
    const b = new FakeR2();
    const companies = ["f1", "f2", "f3"];
    const of = (c: string, app: number) => new ScopedFiles({ bucket: b as any, db: t, companyId: c, tier: c === "f3" ? "free" : "paid", scope: app ? { kind: "app", app: "shop", env: "production" } : { kind: "company" } });
    const trashed: { c: string; id: string }[] = [];
    const op = async () => {
      const c = companies[rnd(3)];
      const f = of(c, rnd(2));
      const path = `p${rnd(6)}.bin`;
      const size = rnd(5) === 0 ? 0 : rnd(900);
      switch (rnd(11)) {
        case 0: case 1: case 2: return f.put(path, new Uint8Array(size));
        case 3: return f.delete(path);
        case 4: {
          const id = `00000000-0000-4000-8000-${String(rnd(6)).padStart(12, "0")}`;
          trashed.push({ c, id });
          return f.trash(path, id);
        }
        case 5: return f.putMany(Array.from({ length: rnd(5) + 1 }, () => ({ path: `p${rnd(6)}.bin`, body: new Uint8Array(rnd(400)), size: 0 })).map((x) => ({ ...x, size: x.body.byteLength })));
        case 6: return copyAppFilesPage({ FILES: b as any, DB: t } as any, { from: c, to: companies[rnd(3)], app: "shop" });
        case 7: return f.copyFrom(of(c, rnd(2)), path, `p${rnd(6)}.bin`);
        case 8: b.failPut = rnd(3) === 0; return;
        case 9: return rnd(2) ? countCompany(t, c) : recountCompany(t, c);
        case 10: return rnd(4) ? companyFileBytes(t, c) : reconcileFileUsage({ FILES: b as any, DB: t } as any, { companies: 3, now: Date.now() + 20 * 60_000 });
      }
    };
    for (let i = 0; i < 40 && !wrong; i++) {
      await Promise.all(Array.from({ length: 1 + rnd(8) }, () => op().catch(() => {})));
      for (const c of companies) {
        const has = totalRow(t, c);
        if (!has) continue;
        checks++;
        if (JSON.stringify({ ...has }) !== JSON.stringify(realRow(t, c))) wrong = { round, i, c, has: { ...has }, real: realRow(t, c) };
      }
    }
    forgetCounts();
  }
  console.error = realError;
  ok(!wrong && checks > 1500, "random puts, replaces, deletes, moves, copies, bulk puts and counts: total = sum", wrong || checks);
}
// One read per key at a time: a slow one is waited for only so long, and still counts when it answers first
{
  const one = new OneAtATime<string>(40);
  const after = (ms: number, v: string) => () => new Promise<string>((r) => setTimeout(() => r(v), ms));
  const kept: unknown[] = [];
  const settled = (a: unknown) => void kept.push(a);
  let more = 0;
  const first = one.get("k", after(60, "slow"), { settled });
  const others = Array.from({ length: 10 }, () => one.get("k", () => (more++, after(500, "late")()), { settled }));
  const got = await Promise.race([Promise.all([first, ...others.slice(1)]), after(300, "nobody")()]);
  ok(Array.isArray(got) && got.every((x) => x === "slow") && more === 1, "one at a time: a read that takes long gets one more next to it; the first answer is everyone's", { got, more });
  await others[0];
  ok(JSON.stringify(kept) === '[{"value":"slow"}]', "... and is the only one kept", kept);
  const errors = await Promise.all([1, 2, 3].map(() => one.get("e", async () => Promise.reject(new Error("no"))).catch((e) => e.message)));
  ok(errors.join() === "no,no,no" && (await one.get("e", after(1, "yes"))) === "yes", "one at a time: an error is everyone's too, and isn't kept", errors);
  // However long it takes: everyone gets the first answer when it comes, one more read per turn at most
  const turn = 100;
  const runs = await Promise.all(
    [2.9, 3.1, 10].flatMap((turns) => [20, 500].map(async (n) => {
      const long = new OneAtATime<string>(turn);
      let reads = 0;
      const at = Date.now();
      const all = await Promise.all(Array.from({ length: n + 1 }, () => long.get("k", () => (reads++, after(turns * turn, "v")()))));
      return { turns, n, reads, took: (Date.now() - at) / turn, right: all.every((x) => x === "v") };
    }))
  );
  ok(runs.every((r) => r.right && r.reads <= Math.ceil(r.turns) + 1 && r.took < r.turns + 1.5), "one at a time: reads of 2.9, 3.1 and 10 turns, 20 and 500 waiting: one answer for all, a read per turn", runs);
  // An error only counts when nobody else is reading: the slow one still answers everyone
  const two = new OneAtATime<string>(40);
  const slow = two.get("k", after(100, "slow"));
  const rest = Array.from({ length: 5 }, () => two.get("k", async () => Promise.reject(new Error("no"))).catch((e) => e.message));
  const got2 = await Promise.all([slow, ...rest]);
  ok(got2[0] === "slow" && got2.filter((x) => x === "slow").length >= 4, "one at a time: a second read that fails doesn't take the first one's answer away", got2);
  // ... nor does a read that never answers keep the others waiting for good
  const hung = new OneAtATime<string>(10);
  hung.get("k", () => new Promise<string>(() => {})).catch(() => {});
  const last = await Promise.race([Promise.all([1, 2, 3].map(() => hung.get("k", async () => Promise.reject(new Error("no"))).catch((e) => e.message))), after(2000, "nobody")()]);
  ok(String(last) === "no,no,no", "one at a time: next to a read that never answers, errors still reach their callers", last);
  // One read hangs, the next fails once, then all is well: 3 seconds after the error, not a whole turn more (on a clock 50 times as fast)
  const realTimeout = globalThis.setTimeout;
  const realNow = Date.now;
  const t0 = realNow();
  (globalThis as any).setTimeout = (fn: any, ms?: number, ...a: any[]) => realTimeout(fn, (ms ?? 0) / 50, ...a);
  Date.now = () => t0 + (realNow() - t0) * 50;
  for (const alone of [30_000, 6_000]) {
    const one = new OneAtATime<string>(alone);
    let n = 0;
    let third = 0;
    const start = Date.now();
    const seen = await Promise.all(Array.from({ length: 20 }, () => one.get("k", () => (++n === 1 ? new Promise<string>(() => {}) : n === 2 ? Promise.reject(new Error("once")) : ((third = Date.now() - start), Promise.resolve("well")))).then((v) => v, (e) => e.message)));
    const took = Date.now() - start;
    ok(seen.filter((x) => x === "well").length >= 19 && n === 3 && third >= alone + 2_900 && third < alone + 5_500 && took < alone + 8_500, `one at a time: a hung read, then an error: the next one reads ${alone / 1000 + 3} s after the start, and even the hung one's caller gets that`, { seen, n, third, took });
  }
  globalThis.setTimeout = realTimeout;
  Date.now = realNow;
}
// One company's apps can't take the shared database: above the rate a put waits, then 503
{
  const waits: number[] = [];
  const sleep = async (ms: number) => void waits.push(ms);
  let free = 2;
  const rate = { limit: async ({ key }: { key: string }) => ({ success: key !== "c1" || free-- > 0 }) };
  await paceFiles(rate, "c1", undefined, sleep);
  await paceFiles(rate, "c1", undefined, sleep);
  ok(waits.length === 0, "pace: within the rate, no wait");
  const back = { limit: async () => ({ success: waits.length >= 2 }) };
  await paceFiles(back, "c1", undefined, sleep);
  ok(waits.length === 2, "pace: above it, the put waits its turn");
  await throws(() => paceFiles(rate, "c1", undefined, sleep), /store or delete more than 500 files in 10 seconds: try again/, "pace: then it is refused", 503);
  waits.length = 0;
  await paceFiles(rate, "c2", undefined, sleep);
  await paceFiles({ limit: async () => Promise.reject(new Error("no limiter")) }, "c1", undefined, sleep);
  await paceFiles(undefined, "c1", undefined, sleep);
  ok(waits.length === 0, "pace: another company isn't held up; nor anyone when the limiter fails or isn't there");
  // What waits is in memory: above 24 MB it is refused at once; a refused stream is cancelled
  const full = { limit: async () => ({ success: false }) };
  let release = () => {};
  const hold = new Promise<void>((r) => (release = r));
  const big = Array.from({ length: 3 }, () => paceFiles(full, "c1", new Uint8Array(10 * MB), () => hold).then(() => "in", (e) => e.status));
  ok((await Promise.race([big[2], new Promise((r) => setTimeout(() => r("waits"), 50))])) === 503, "pace: two bodies of 10 MB wait, the third is refused at once");
  release();
  ok((await Promise.all(big)).every((x) => x === 503), "... and the others after their tries");
  let cancelled = 0;
  await throws(() => paceFiles(full, "c1", new ReadableStream({ cancel: () => void cancelled++ }), async () => {}), /try again/, "pace: a refused stream", 503);
  ok(cancelled === 1, "... is cancelled");
  // env.FILES: a refused put or delete touches nothing and isn't metered; deletes are paced too
  const metered: string[] = [];
  const inst = (limit: () => Promise<{ success: boolean }>) => {
    const x: any = Object.create(AppFiles.prototype);
    x.env = { ...env, FILES_RATE: { limit } };
    x.ctx = { props: { companyId: "c1", app: "shop", env: "preview" }, waitUntil: () => {} };
    x.meter = (m: string) => metered.push(m);
    return x as AppFiles;
  };
  const realTimeout = globalThis.setTimeout;
  (globalThis as any).setTimeout = (fn: any, ms?: number) => realTimeout(fn, Math.min(ms ?? 0, 1));
  await shopPreview.put("paced.txt", "here");
  let asked = 0;
  const no = inst(async () => (asked++, { success: false }));
  await throws(() => no.put("paced.txt", "new"), /try again/, "env.FILES.put above the rate");
  await throws(() => no.delete("paced.txt"), /try again/, "env.FILES.delete above the rate");
  (globalThis as any).setTimeout = realTimeout;
  ok(asked === 12 && metered.length === 0 && r2.text("c1/apps/shop/preview/paced.txt") === "here", "... nothing changed, nothing metered", { asked, metered });
  const yes = inst(async () => ({ success: true }));
  await yes.put("paced.txt", "new");
  await yes.delete("paced.txt");
  ok(metered.join() === "r2_class_a" && !r2.objects.has("c1/apps/shop/preview/paced.txt"), "within the rate: both done, the put metered");
}
// putMany (bulk imports): the checks of put, the bookkeeping once for all
{
  const deltas: number[] = [];
  const imp = new ScopedFiles({ bucket: r2 as any, db, companyId: "c1", tier: "paid", scope: { kind: "app", app: "imp", env: "preview" }, onSize: (d) => deltas.push(d) });
  const capsBefore = capRow("files_write:c1");
  let batches = 0;
  const realBatch = db.batch;
  db.batch = async (s: any[]) => (batches++, realBatch(s));
  const res = await imp.putMany(
    [
      { path: "r2/b/a.txt", body: new TextEncoder().encode("aaaa"), size: 4, contentType: "text/plain" },
      { path: "r2/b/b.bin", body: new Response(new Uint8Array(6)).body!, size: 6 },
      { path: "r2/b/../x", body: new Uint8Array(1), size: 1 },
      { path: "r2/b/huge", body: new Uint8Array(1), size: MAX_FILE_BYTES + 1 },
      { path: "r2/b/c.txt", body: new TextEncoder().encode("c"), size: 1, contentType: "not a type" }
    ],
    { concurrency: 2 }
  );
  ok(res.map((x) => (x.ok ? "ok" : (x as any).error.status)).join() === "ok,ok,400,413,ok", "putMany: each path's own result", res.map((x) => (x.ok ? "ok" : (x as any).error.status)));
  ok(r2.text("c1/apps/imp/preview/r2/b/a.txt") === "aaaa" && r2.objects.get("c1/apps/imp/preview/r2/b/a.txt")!.contentType === "text/plain", "putMany: stored with its type");
  ok(r2.objects.get("c1/apps/imp/preview/r2/b/c.txt")!.contentType === "text/plain", "putMany: a bad content type is guessed from the path, not refused");
  ok(r2.objects.get("c1/apps/imp/preview/r2/b/b.bin")!.bytes.byteLength === 6, "putMany: a stream with its size");
  ok(batches === 2, "putMany: one D1 batch reads what the paths held, one writes the rows", batches);
  ok(JSON.stringify(deltas) === "[11]", "putMany: one size change for all", deltas);
  ok(capRow("files_write:c1") === capsBefore + 3, "putMany: the daily writes counted at once (an owner without a paid plan here; paid: lifted, not counted)", capRow("files_write:c1") - capsBefore);
  const rowSize = (p: string) => Number((db.raw.prepare("SELECT size FROM file_object WHERE key = ?").get("c1/apps/imp/preview/" + p) as any)?.size);
  ok(rowSize("r2/b/a.txt") === 4 && rowSize("r2/b/b.bin") === 6, "putMany: a row per file");
  // A replacement: what the path held comes back as old, the change is the difference
  const again = await imp.putMany([{ path: "r2/b/a.txt", body: new Uint8Array(1), size: 1 }]);
  ok(again[0].ok && (again[0] as any).old === 4 && deltas[1] === -3 && rowSize("r2/b/a.txt") === 1, "putMany: a smaller replacement", { again, deltas });
  // R2 down: nothing stored, the rows as they were, no size change
  r2.failPut = true;
  const down = await imp.putMany([{ path: "r2/b/a.txt", body: new Uint8Array(9), size: 9 }]);
  r2.failPut = false;
  ok(!down[0].ok && (down[0] as any).error.status === 500 && rowSize("r2/b/a.txt") === 1 && deltas.length === 2, "putMany: a failed put leaves its row");
  // held: the paths of that size that are really there
  db.raw.prepare("INSERT INTO file_object (key, company_id, size, ver, updated_at) VALUES ('c1/apps/imp/preview/r2/b/ghost', 'c1', 3, 'v', 'x')").run();
  const h = await imp.held([
    { path: "r2/b/a.txt", size: 1 },
    { path: "r2/b/b.bin", size: 7 },
    { path: "r2/b/ghost", size: 3 },
    { path: "r2/b/none", size: 1 }
  ]);
  ok([...h.files.keys()].join() === "r2/b/a.txt" && h.heads === 2, "held: the same size and in R2 (a row without its file isn't held)", { files: [...h.files], heads: h.heads });
  db.raw.prepare("DELETE FROM file_object WHERE key = 'c1/apps/imp/preview/r2/b/ghost'").run();
  // Storage full: the whole batch refused with put's 507 (the import
  // pauses), one D1 read for it: not put by put (each would sum the
  // company's files: hundreds of subrequests for one batch)
  db.raw.prepare("UPDATE company_usage SET amount = 1 WHERE company_id = 'c1' AND metric = 'storage_full'").run();
  const realPrepare = db.prepare;
  let queries = 0;
  db.prepare = (q: string) => (queries++, realPrepare(q));
  const full = await imp.putMany(
    Array.from({ length: 50 }, (_, i) => ({ path: `r2/b/new${i}.txt`, body: new Response(new Uint8Array(5)).body!, size: 5 })),
    { concurrency: 6 }
  );
  db.prepare = realPrepare;
  db.raw.prepare("UPDATE company_usage SET amount = 0 WHERE company_id = 'c1' AND metric = 'storage_full'").run();
  ok(full.every((x) => !x.ok && (x as any).error.status === 507 && /storage can't grow/.test((x as any).error.message)) && !r2.objects.has("c1/apps/imp/preview/r2/b/new0.txt"), "putMany: storage full refuses the batch, as put refuses growth", full[0]);
  ok(queries === 1, "putMany: storage full costs one D1 read for the batch, not a few per path", queries);
  db.batch = realBatch;
  for (const p of ["r2/b/a.txt", "r2/b/b.bin", "r2/b/c.txt"]) await imp.delete(p);
}
db.raw.prepare("INSERT INTO company_usage (company_id, month, app, metric, amount, updated_at) VALUES ('c1', '2000-01', '', 'budget_stopped', 1, ?)").run(new Date().toISOString());
await paidCo.put("more2.bin", new Uint8Array(1));
ok(r2.objects.has("c1/files/more2.bin"), "an old month's stop doesn't count");
await paidCo.delete("past-1gb.bin");
await paidCo.delete("more.bin");
await paidCo.delete("more2.bin");
db.raw.prepare("DELETE FROM file_object WHERE key = 'c1/files/big-filler'").run();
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

// ---------- A paid company: no write to the central D1 per operation ----------
{
  const pdb = d1();
  pdb.raw.exec(`INSERT INTO company VALUES ('p1', 'paid', 'Paid', 'up'), ('f1', 'free', 'Free', 'uf');
    CREATE TABLE wallet_ledger (user_id TEXT, kind TEXT, amount_micros INTEGER, ref TEXT, stripe_id TEXT, created_at TEXT);
    CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind));
    INSERT INTO wallet_ledger VALUES ('up', 'topup', 20000000, 'pi:1', 'pi_1', '2026-12-01');`);
  // Every statement sent to D1, and a switch to take D1 down
  const seen: string[] = [];
  let down = false;
  const counted = {
    ...pdb,
    prepare: (q: string) => {
      seen.push(q);
      if (down) throw new Error("D1_ERROR: overloaded");
      return pdb.prepare(q);
    }
  } as any;
  const bucket = new FakeR2();
  const usage: Record<string, number> = {};
  const COMPANY_DO = {
    idFromName: (id: string) => id,
    get: (id: string) => ({
      appEdgeReport: async (r: any) => {
        for (const u of r.usage) for (const [k, n] of Object.entries(u.m)) usage[`${id}:${u.app}:${k}`] = (usage[`${id}:${u.app}:${k}`] || 0) + Number(n);
        return { overLimit: false };
      }
    })
  };
  const appOf = (companyId: string) => {
    const a = new AppFiles() as any;
    const waits: Promise<unknown>[] = [];
    Object.assign(a, { env: { DB: counted, FILES: bucket, COMPANY_DO }, ctx: { props: { companyId, app: "shop", env: "production", tier: "paid" }, waitUntil: (p: Promise<unknown>) => waits.push(p) }, waits });
    return a;
  };
  const caps = (kind: string) => Number((pdb.raw.prepare("SELECT COALESCE(SUM(n), 0) AS n FROM daily_cap WHERE kind = ?").get(kind) as any).n);
  forgetPaidAccounts();
  await usageBuffer.flush(() => null); // what the tests above left
  const paid = appOf("p1");
  await paid.put("a.txt", "hello");
  seen.length = 0;
  for (let i = 0; i < 250; i++) await paid.get("a.txt");
  for (let i = 0; i < 250; i++) await paid.head("a.txt");
  await paid.list();
  ok(seen.length === 0, "paid: 501 reads send D1 nothing (the paid check is kept a minute)", seen.slice(0, 3));
  await paid.delete("a.txt");
  ok(!seen.some((q) => /daily_cap/.test(q)) && caps("files_read:p1") === 0 && caps("files_write:p1") === 0, "paid: no daily_cap row, for writes neither", seen);
  await Promise.all(paid.waits);
  await usageBuffer.flush(companySink({ COMPANY_DO } as any));
  ok(usage["p1:shop:r2_class_b"] === 500 && usage["p1:shop:r2_class_a"] === 2, "paid: every operation is still metered to the company's object", usage);
  // D1 down: a company known to have paid goes on, also past the minute
  const realNow = Date.now;
  await paid.put("b.txt", "x");
  down = true;
  Date.now = () => realNow() + 120_000;
  const quiet = console.error;
  console.error = () => {};
  ok(!!(await paid.head("b.txt")), "paid: D1 down doesn't answer 429 (the last paid check holds)");
  forgetPaidAccounts();
  await throws(() => paid.head("b.txt"), /daily limit/, "nothing known and D1 down: refused, as before");
  console.error = quiet;
  down = false;
  Date.now = realNow;
  ok(!!(await paid.head("b.txt")) && caps("files_read:p1") === 0, "a failed check isn't kept: paid again at once");
  // Not paid: counted and stopped as before, whatever the tier
  const free = appOf("f1");
  await free.put("a.txt", "hello");
  await free.get("a.txt");
  ok(caps("files_read:f1") === 1 && caps("files_write:f1") === 1, "not paid: counted per operation");
  pdb.raw.prepare("UPDATE daily_cap SET n = ? WHERE kind = 'files_read:f1'").run(FILE_DAILY_OPS.paid.read);
  await throws(() => free.get("a.txt"), /daily limit of 50000 file reads/, "not paid: stopped at the daily limit");
  // The limit and the read side by side: neither waits for the other, and a
  // refused read's body is let go
  {
    const order: string[] = [];
    const body = new ReadableStream({ cancel: () => void order.push("body let go") });
    const slow = { prepare: (q: string) => (order.push("D1"), pdb.prepare(q)) } as any;
    const at = (companyId: string) => new ScopedFiles({ bucket: { get: async () => (order.push("R2"), { key: "k", size: 1, uploaded: new Date(), body }) } as any, db: slow, companyId, tier: "paid", scope: { kind: "app", app: "shop", env: "production" } });
    await throws(() => at("f1").get("a.txt"), /daily limit/, "over the limit: refused, though the read had begun", 429);
    await new Promise((r) => setTimeout(r, 0));
    ok(order[0] === "R2" && order.at(-1) === "body let go", "what was read is let go", order);
    forgetPaidAccounts();
    order.length = 0;
    let trips = 0;
    let open = false;
    // Statements sent in one go are one trip there and back
    const trip = { prepare: (q: string) => ({ bind: (...a: unknown[]) => ({ first: async () => {
      if (!open) (open = true), trips++, setTimeout(() => (open = false), 5);
      await new Promise((r) => setTimeout(r, 10));
      return pdb.prepare(q).bind(...a).first();
    } }) }) } as any;
    ok((await isPaidCompany(trip, "p1")) && trips === 1, "whether a company has paid is one trip to D1", trips);
  }
  // A refund ends it within the minute
  pdb.raw.prepare("INSERT INTO wallet_ledger VALUES ('up', 'refund', -20000000, 'refund:1', 'pi_1', '2026-12-02')").run();
  Date.now = () => realNow() + 61_000;
  await paid.head("b.txt");
  Date.now = realNow;
  ok(caps("files_read:p1") === 1, "refunded: counted again after the minute");
  forgetPaidAccounts();
}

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
}

// ---------- The files API in the company DO (mcp-files.ts) ----------
console.log("files API");
{
  const sql = doSql();
  sql.exec(SECRET_TABLE_SQL);
  sql.exec(TRASH_SQL);
  let changed = 0;
  const API = "https://openpolsia.com" + FILES_API_PATH;
  const caller = (companyId: string, tier: "paid" | "free") => ({
    companyId,
    tier,
    hasApp: (n: string) => n === "shop" || n === "tool-pdf",
    onChange: () => void changed++,
    trash: (f: any) => addTrash(sql, { id: f.id, kind: "file", name: f.path, data: { scope: f.scope, path: f.path, key: f.key, size: f.size, contentType: f.contentType } })
  });
  const call = async (method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}, who = caller("c1", "paid")) => {
    const len = body === undefined ? undefined : typeof body === "string" ? new TextEncoder().encode(body).byteLength : (body as Uint8Array).byteLength;
    const res = await handleFilesApi(env, who, new Request(API + path, { method, body, duplex: "half", headers: { ...(len !== undefined ? { "content-length": String(len) } : {}), ...headers } } as RequestInit));
    const bytes = new Uint8Array(await res.arrayBuffer());
    const text = new TextDecoder().decode(bytes);
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, bytes, text, json };
  };

  let r = await call("PUT", "/notes/a.txt", "hello files");
  ok(r.json?.saved?.path === "notes/a.txt" && r.json.saved.size === 11 && r2.text("c1/files/notes/a.txt") === "hello files", "PUT uploads a company file", r.text);
  ok(changed === 1, "a company file upload tells the company");
  r = await call("PUT", "/bin/x.bin", PNG);
  ok(b64(r2.objects.get("c1/files/bin/x.bin")?.bytes || new Uint8Array()) === b64(PNG), "a binary upload is stored byte for byte", r.text);
  r = await call("GET", "/bin/x.bin");
  ok(b64(r.bytes) === b64(PNG), "a binary download is byte for byte");
  r = await call("GET", "/notes/a.txt");
  ok(r.text === "hello files", "a text download", r.text);
  r = await call("GET", "/");
  ok(JSON.stringify(r.json?.folders) === JSON.stringify(["bin/", "notes/", "reports/"]) && r.json.files.length === 0, "GET on / lists the top folder (subfolders)", r.json);
  r = await call("GET", "/?all=1");
  ok(r.json?.files.map((f: any) => f.path).join() === "bin/x.bin,notes/a.txt,reports/q3.pdf" && r.json.files[0].size === PNG.byteLength, "?all=1 lists every file below", r.json);
  r = await call("GET", "/notes/");
  ok(r.json?.files.map((f: any) => f.path).join() === "notes/a.txt", "a folder ending in / lists it");
  const changedBefore = changed;
  r = await call("PUT", "/apps/shop/preview/in/a.txt", "hello files");
  ok(r2.text("c1/apps/shop/preview/in/a.txt") === "hello files" && changed === changedBefore, "an app's files are reachable (no company change for those)", r.text);
  r = await call("PUT", "/apps/nope/preview/a.txt", "hello files");
  ok(/No app named/.test(r.text) && ![...r2.objects.keys()].some((k) => k.includes("/apps/nope/")), "an app that doesn't exist has no files", r.text);
  // Left there without an app: seen and deleted, nothing new stored
  await scoped({ kind: "app", app: "left", env: "production" }).put("old.txt", "left");
  r = await call("GET", "/apps/left/production/");
  ok(r.json?.files?.[0]?.path === "old.txt", "files under a name no app has are listed", r.text);
  r = await call("PUT", "/apps/left/production/new.txt", "hello files");
  ok(r.status === 404 && !r2.objects.has("c1/apps/left/production/new.txt"), "but none is stored there", r.text);
  r = await call("DELETE", "/apps/left/production/old.txt");
  ok(r.status === 200 && !r2.objects.has("c1/apps/left/production/old.txt"), "and they can be deleted", r.text);
  r = await call("GET", "/apps/left/production/");
  ok(/No app named/.test(r.text), "then the name has nothing", r.text);
  // The app is deleted while the upload arrives
  let there = true;
  const late = new ReadableStream({
    pull(c) {
      c.enqueue(new TextEncoder().encode("late"));
      c.close();
      there = false;
    }
  }, { highWaterMark: 0 });
  r = await call("PUT", "/apps/shop/preview/late.txt", late as any, { "content-length": "4" }, { ...caller("c1", "paid"), hasApp: () => there });
  ok(r.status === 409 && !r2.objects.has("c1/apps/shop/preview/late.txt"), "an upload for an app that was deleted meanwhile isn't stored", r.text);
  for (const bad of ["apps/shop/staging/a.txt", "a/%2e%2e/b", "a%2Fb", "apps/shop/"]) {
    r = await call("GET", "/" + bad);
    ok(/"error"/.test(r.text), `refused: ${bad}`, r.text);
  }
  // Copy on the server: from an app's preview folder to company files
  await scoped({ kind: "app", app: "tool-pdf", env: "preview" }).put("out/report.pdf", "%PDF report");
  r = await call("PUT", "/reports/report.pdf", undefined, { "x-copy-from": "apps/tool-pdf/preview/out/report.pdf" });
  ok(r2.text("c1/files/reports/report.pdf") === "%PDF report" && r2.objects.get("c1/files/reports/report.pdf")?.contentType === "application/pdf", "X-Copy-From copies an app's file into company files", r.text);
  r = await call("PUT", "/stolen.bin", undefined, { "x-copy-from": "../c2/files/a.bin" });
  ok(/"error"/.test(r.text) && !r2.objects.has("c1/files/stolen.bin"), "X-Copy-From can't leave the company", r.text);
  r = await call("PUT", "/x.bin", undefined, { "x-copy-from": "apps/nope/preview/x" });
  ok(/No app named/.test(r.text), "X-Copy-From from an app that doesn't exist is refused", r.text);
  // Delete
  r = await call("DELETE", "/notes/a.txt");
  const trashId = r.json?.trashed?.[0]?.id;
  ok(
    r.json?.deleted === "notes/a.txt" && trashId && r2.text(`c1/trash/${trashId}`) === "hello files" && !r2.objects.has("c1/files/notes/a.txt") && [...sql.exec("SELECT 1 FROM trash WHERE id = ?", trashId)].length === 1,
    "DELETE moves it to the trash (its id in the answer; trash.ts tests restore and purge)",
    r.text
  );
  r = await call("GET", "/notes/a.txt");
  ok(/No file notes\/a.txt/.test(r.text), "a GET then says it's gone", r.text);
  r = await call("DELETE", "/notes/");
  ok(/one by one/.test(r.text), "a folder can't be deleted at once");
  ok(capRow("files_write:c1") > 0, "it counts against the files caps");
  // Another company sees only its own files
  r = await call("GET", "/?all=1", undefined, {}, caller("c2", "free"));
  ok(r.json?.files.map((f: any) => f.path).join() === "a.bin", "another company lists only its own files", r.text);
  r = await call("GET", "/reports/report.pdf", undefined, {}, caller("c2", "free"));
  ok(/No file/.test(r.text), "and can't read c1's");
  ok((await publicFilesResponse()).status === 401, "from the internet the files API answers 401");
  const direct = await handleFilesApi({ DB: db } as any, { companyId: "c1", tier: "paid" }, new Request(API + "/x"));
  ok(direct.status === 503, "without the FILES binding: 503");
}

// (The founder's dashboard routes for files went in step 9 of
// research/mcp-only.md; a live app's file, as the cleanup below expects)
await scoped({ kind: "app", app: "shop", env: "production" }).put("videos/intro v2.mp4", "MP4");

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
  // Stored since the app went (for the next app of its name): they stay, with their bytes
  for (let i = 0; i < 1500; i++) r2.objects.set(`c1/apps/next/preview/f${String(i).padStart(4, "0")}`, { bytes: new Uint8Array(1), uploaded: new Date(Date.now() - (i % 2 ? 0 : 3 * 86400_000)) });
  await scoped({ kind: "app", app: "next", env: "production" }).put("new.txt", "new");
  r2.objects.get("c1/apps/next/production/new.txt")!.uploaded = new Date();
  const before = await usedBytes(db, "c1");
  await cleanupFiles(env, cleanupPrefix("c1", "next"), new Date(Date.now() - 2 * 86400_000).toISOString());
  const left = c1Keys().filter((k) => k.startsWith("c1/apps/next/"));
  ok(left.length === 751 && left.includes("c1/apps/next/production/new.txt") && (await usedBytes(db, "c1")) === before, "a purge leaves the files stored after the app was deleted", left.length);
  ok(!db.raw.prepare("SELECT 1 FROM file_cleanup").get(), "and is done");
  for (const k of left) r2.objects.delete(k);
  db.raw.prepare("DELETE FROM file_object WHERE key LIKE 'c1/apps/next/%'").run();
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
  db.raw.prepare("INSERT INTO company_trash (company_id, user_id, name, company, deleted_at, purge_at) VALUES ('c1', 'u1', 'Acme', '{}', '', '')").run();
  await cleanupFiles(env, cleanupPrefix("c1"));
  ok(c1Keys().length > 0, "nor one in the trash");
  db.raw.prepare("DELETE FROM company_trash").run();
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

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
