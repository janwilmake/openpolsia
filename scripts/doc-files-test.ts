// The documents' binary files in R2 (doc-files.ts): node scripts/check.mjs files
// - an image, font, PDF or audio file is a company file at its document
//   path, also under apps/<app>/ (not apps/<app>/preview|production/); the
//   files API names it so; no daily operations counted for it
// - deployApp keeps the folder's files in the version as base64 (as a
//   document had them) and serves them; one too large for a version is
//   refused by name
// - the move of the base64 documents from before: copied, read back, the
//   document deleted only then and only unchanged; skipped paths stay
//   documents; an older copy goes to the trash; a failed or changed one
//   stays and leaves no copy that would shadow it; rerun moves nothing more;
//   the storage it moves is counted (index rows, onSize)
// - the cron: off as shipped, on with the row "*" at "run", a held company
//   or the stop is never called
// - the trash: a folder's documents and files as one entry, back in place
//   (what has a path since steps aside into an entry of its own), purged
//   for good; deleteDocuments with a file's path; a base64 document that
//   comes back from the trash becomes its file
// - deleteFile with a folder or paths (deleteDocuments): every company file
//   there, not only the documents' binary files (a zip, a .bin, a 2.4 MB
//   file), as one entry restored together; an app's own files stay; at
//   most a bash command's files and bytes a call (`more`: the next call
//   takes the rest); R2 failing midway; an upload or another delete
//   meanwhile (nothing lost, no second copy, no empty entry)
// - a move: a folder's files copied to another company, and into the trash again when it stops
// - the move of a document never overwrites a file an upload wrote meanwhile
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { ScopedFiles, parseFilesTarget, usedBytes, type FilesError } from "../src/capabilities/files/files";
import {
  DOC_FILES_SWITCH,
  copyDocFilesPage,
  docFilePathError,
  docFileBytes,
  docFiles,
  docToFile,
  folderDocFileSizes,
  folderDocFilesBase64,
  listDocFiles,
  moveDocFilesCron,
  moveDocFilesHere,
  trashDocumentsAndFiles,
  trashFolder,
  withDocFiles,
  TRASH_STEP_FILES,
  TRASH_STEP_BYTES
} from "../src/capabilities/files/doc-files";
import { CompanyTrash, DOCUMENT_TRASH, TRASH_SQL } from "../src/platform/trash";
import { MAX_FILE_STEPS, MAX_FILE_STEP_BYTES } from "../src/capabilities/shell/plan";
import { trashTools } from "../src/platform/trash-tools";
import { DOC_REV_SQL, MAX_IMAGE_BYTES } from "../src/platform/doc-store";
import { CompanyApps, ensureAppTables } from "../src/capabilities/hosting/apps";
import { CARD_TABLE_SQL } from "../src/platform/cards";
import { sqlShim } from "./app-fakes";
import { fileObjects } from "./file-index-fakes";

let failures = 0;
function ok(cond: unknown, msg: string, detail?: unknown) {
  console.log((cond ? "  ok   " : "  FAIL ") + msg);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log("       " + String(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 600));
  }
}
async function throws(fn: () => Promise<unknown>, re: RegExp, msg: string) {
  try {
    await fn();
    ok(false, msg, "did not throw");
  } catch (e) {
    ok(re.test(String((e as Error)?.message || e)), msg, `${(e as FilesError).status} ${String((e as Error)?.message || e)}`);
  }
}

// ---------- Fakes ----------

class FakeR2 {
  objects = new Map<string, { bytes: Uint8Array; contentType?: string; uploaded: Date }>();
  failPut = false;
  /** The nth put from now on throws (1: the next one); null: none */
  failPutAt: number | null = null;
  /** Sizes the listing reports instead (a large file without its bytes) */
  listedSize = new Map<string, number>();
  /** Called during a put, before it lands (a write that happens meanwhile) */
  duringPut: (() => void) | null = null;
  private meta(key: string, o: { bytes: Uint8Array; contentType?: string; uploaded: Date }) {
    return { key, size: o.bytes.byteLength, uploaded: o.uploaded, etag: `e${o.uploaded.getTime()}-${o.bytes.byteLength}`, httpEtag: `"e${o.uploaded.getTime()}-${o.bytes.byteLength}"`, httpMetadata: { contentType: o.contentType } };
  }
  async head(key: string) {
    const o = this.objects.get(key);
    return o ? this.meta(key, o) : null;
  }
  async get(key: string) {
    const o = this.objects.get(key);
    if (!o) return null;
    const bytes = o.bytes;
    return { ...this.meta(key, o), body: new Response(bytes.slice()).body!, arrayBuffer: async () => bytes.slice().buffer };
  }
  private clock = Date.parse("2026-12-15T10:00:00Z");
  async put(key: string, value: any, opts?: { httpMetadata?: { contentType?: string }; onlyIf?: Headers }) {
    if (this.failPut) throw new Error("R2 is down");
    if (this.failPutAt !== null && --this.failPutAt === 0) {
      this.failPutAt = null;
      throw new Error("R2 is down");
    }
    let bytes: Uint8Array;
    if (value instanceof Uint8Array) bytes = value.slice();
    else bytes = new Uint8Array(await new Response(value).arrayBuffer());
    this.duringPut?.();
    if (opts?.onlyIf?.get("If-None-Match") === "*" && this.objects.has(key)) return null;
    const o = { bytes, contentType: opts?.httpMetadata?.contentType, uploaded: new Date((this.clock += 1000)) };
    this.objects.set(key, o);
    return this.meta(key, o);
  }
  async list(opts: { prefix?: string; limit?: number; cursor?: string } = {}) {
    const prefix = opts.prefix || "";
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    const start = Number(opts.cursor || 0);
    const limit = Math.min(opts.limit || 1000, 1000);
    const page = keys.slice(start, start + limit).map((k) => ({ ...this.meta(k, this.objects.get(k)!), ...(this.listedSize.has(k) ? { size: this.listedSize.get(k)! } : {}) }));
    const truncated = start + limit < keys.length;
    return { objects: page, truncated, ...(truncated ? { cursor: String(start + limit) } : {}), delimitedPrefixes: [] };
  }
  async delete(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.objects.delete(k);
  }
  keys(prefix: string) {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
}

function d1() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE company (id TEXT, slug TEXT, name TEXT, user_id TEXT);
    INSERT INTO company VALUES ('c1', 'acme', 'Acme', 'u1'), ('c2', 'other', 'Other', 'u2'), ('c3', 'held', 'Held', 'u3');`);
  raw.exec(readFileSync("migrations/0013_daily_caps.sql", "utf8"));
  raw.exec(readFileSync("migrations/0022_files.sql", "utf8"));
  raw.exec(readFileSync("migrations/0120_file_total.sql", "utf8"));
  const stmt = (q: string, args: any[] = []) => ({
    bind: (...a: any[]) => stmt(q, a),
    first: async <T = any>() => ((raw.prepare(q).get(...args) as T) ?? null),
    run: async () => (raw.prepare(q).run(...args), { success: true }),
    all: async <T = any>() => ({ results: raw.prepare(q).all(...args) as T[] })
  });
  return { raw, prepare: (q: string) => stmt(q), batch: async (stmts: any[]) => Promise.all(stmts.map((s) => s.all())) } as any;
}

function doSql() {
  const sql = sqlShim(new DatabaseSync(":memory:")) as any;
  sql.exec("CREATE TABLE document (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)");
  sql.exec(DOC_REV_SQL);
  sql.exec(TRASH_SQL);
  return sql;
}
let at = 0;
const doc = (sql: any, id: string, title: string, content: string) =>
  sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", id, title, content, new Date(Date.parse("2026-12-01T00:00:00Z") + at++ * 1000).toISOString());
const titles = (sql: any) => (sql.exec("SELECT title FROM document ORDER BY title").toArray() as any[]).map((r) => String(r.title));
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 200 }, (_, i) => i)]);
const PNG2 = new Uint8Array([...PNG, 1, 2, 3]);
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...Array.from({ length: 100 }, (_, i) => 255 - i)]);
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const same = (a: Uint8Array | null | undefined, b: Uint8Array) => !!a && Buffer.from(a).equals(Buffer.from(b));

const r2 = new FakeR2();
const db = d1();
// The companies' file index: in their objects (file-index.ts)
const fobj = fileObjects(db);
const env = { FILES: r2 as any, DB: db, COMPANY_DO: fobj.ns } as any;
const cap = (kind: string) => Number((db.raw.prepare("SELECT SUM(n) AS n FROM daily_cap WHERE kind = ?").get(kind) as any)?.n || 0);

// ---------- Paths ----------
console.log("paths");
ok(docFilePathError("apps/site/images/hero.png") === null && docFilePathError("brand/logo.png") === null && docFilePathError("apps/site/favicon.ico") === null, "an app folder's image, and one elsewhere, can be company files at their paths");
ok(/own files/.test(String(docFilePathError("apps/site/preview/a.png"))) && /own files/.test(String(docFilePathError("apps/site/production/a.png"))), "not under apps/<app>/preview/ or production/ (the app's own files)");
ok(/directly in apps/.test(String(docFilePathError("apps/a.png"))), "not directly in apps/");
ok(docFilePathError("apps/site/l&co.png") !== null && docFilePathError("apps/site/it's.png") !== null, "a name a file can't have (a title may): refused");
const tA = parseFilesTarget("/apps/site/images/hero.png");
ok(!("error" in tA) && tA.scope.kind === "company" && tA.path === "apps/site/images/hero.png", "the files API: apps/<app>/<path> of an image is a company file", tA);
const tB = parseFilesTarget("/apps/site/");
ok(!("error" in tB) && tB.scope.kind === "company" && tB.folder, "the files API: apps/<app>/ is a company folder (its binary files)", tB);
const tC = parseFilesTarget("/apps/site/preview/a.png");
ok(!("error" in tC) && tC.scope.kind === "app", "... apps/<app>/preview/ stays the app's own files", tC);
ok("error" in parseFilesTarget("/apps/site/notes.txt") && "error" in parseFilesTarget("/apps/site/staging/x"), "a text or other file under apps/<app>/ isn't a company file");
const company = new ScopedFiles({ bucket: r2 as any, db, companies: fobj.ns, companyId: "c2", tier: "free", scope: { kind: "company" } });
await company.put("apps/site/images/a.png", PNG);
ok(same(r2.objects.get("c2/files/apps/site/images/a.png")?.bytes, PNG), "a company file under apps/<app>/ (an image) is stored at <company>/files/<path>");
await throws(() => company.put("apps/site/x.zip", "x"), /apps\//, "... a zip there is refused");
await throws(() => company.put("apps/site/preview/x.png", PNG), /apps\//, "... and so is an image under apps/<app>/preview/");
const writesBefore = cap("files_write:c2");
await docFiles(env, "c2", { tier: "free" }).put("apps/site/images/b.png", PNG);
ok(cap("files_write:c2") === writesBefore && writesBefore > 0, "the documents' binary files count no daily operations (uploads have their daily bytes)", { before: writesBefore, after: cap("files_write:c2") });

// ---------- Listing, bytes, deploy ----------
console.log("listing and deploy");
{
  await docFiles(env, "c1").put("apps/site/img/hero.png", PNG, { contentType: "image/png" });
  await docFiles(env, "c1").put("apps/site/fonts/a.woff2", new Uint8Array([0x77, 0x4f, 0x46, 0x32, 1, 2, 3]), { contentType: "font/woff2" });
  await docFiles(env, "c1").put("apps/sitex/img/no.png", PNG);
  const l = await listDocFiles(r2 as any, "c1", "apps/site");
  ok(l.files.map((f) => f.path).join() === "apps/site/fonts/a.woff2,apps/site/img/hero.png", "listDocFiles: the folder's binary files only (not apps/sitex/)", l.files);
  const sizes = await folderDocFileSizes(env, "c1", "apps/site");
  ok(sizes.get("apps/site/img/hero.png") === Math.ceil(PNG.byteLength / 3) * 4, "an app folder's limits count them as a deploy does (base64)", [...sizes]);
  const sql = doSql();
  doc(sql, "old", "apps/site/img/hero.png", b64(JPG));
  ok(same(await docFileBytes(env, sql, "c1", "apps/site/img/hero.png"), PNG), "the file wins over a base64 document from before at its path");
  doc(sql, "legacy", "apps/site/img/only-doc.png", b64(JPG));
  ok(same(await docFileBytes(env, sql, "c1", "apps/site/img/only-doc.png"), JPG), "a document from before is still read");
  const bin = await folderDocFilesBase64(env, "c1", "apps/site");
  ok(bin.files.get("img/hero.png") === b64(PNG) && bin.files.has("fonts/a.woff2") && !bin.error, "a deploy's view: path in the folder -> base64", [...bin.files.keys()]);
  // A real deploy of a static site whose image is a company file
  sql.exec(CARD_TABLE_SQL);
  ensureAppTables(sql);
  doc(sql, "i", "apps/site/index.html", '<img src="/img/hero.png">');
  const apps = new CompanyApps({ sql, state: { exports: {} } as any, env: { FILES: r2, DB: db, COMPANY_DO: fobj.ns } as any, companyId: async () => "c1", isPaid: async () => true });
  const dep = await apps.deploy({ name: "site" }, "acme");
  ok(!dep.error, "deployApp with the folder's images in R2", dep);
  const files = new Map((sql.exec("SELECT path, content FROM app_file").toArray() as any[]).map((r) => [String(r.path), String(r.content)]));
  ok(files.get("img/hero.png") === b64(PNG) && files.get("img/only-doc.png") === b64(JPG) && files.has("fonts/a.woff2") && files.has("index.html"), "the version keeps them as before: the file's bytes, and a document from before", [...files.keys()]);
  const res = (await apps.serve("site", "preview", new Request("https://site--preview-x--acme.openpolsia.app/img/hero.png"))).response;
  ok(res.status === 200 && same(new Uint8Array(await res.arrayBuffer()), PNG) && res.headers.get("content-type") === "image/png", "... and serves it at the same URL as when it was a document", { status: res.status, type: res.headers.get("content-type") });
  // One too large for a version: refused by name
  await docFiles(env, "c1").put("apps/site/img/huge.png", new Uint8Array(MAX_IMAGE_BYTES + 10));
  const big = await apps.deploy({ name: "site" }, "acme");
  ok(/Too large/.test(String(big.error)) && /img\/huge\.png/.test(String(big.error)), "a file too large for an app's folder: the deploy says which", big);
  await r2.delete("c1/files/apps/site/img/huge.png");
}

// ---------- The move of the documents from before ----------
console.log("the move");
{
  const sql = doSql();
  const sizes: number[] = [];
  const d = { sql, env, companyId: "c2", onSize: (n: number) => sizes.push(n) };
  doc(sql, "a", "apps/shop/img/a.png", b64(PNG));
  doc(sql, "b", "apps/shop/img/b.jpg", b64(JPG));
  doc(sql, "txt", "apps/shop/index.html", "<h1>shop</h1>");
  doc(sql, "bad", "apps/shop/img/l&co.png", b64(PNG));
  doc(sql, "prev", "apps/shop/preview/p.png", b64(PNG));
  doc(sql, "ico", "apps/shop/favicon.ico", "<svg xmlns='http://www.w3.org/2000/svg'></svg>");
  // Two at one title: the newest becomes the file, an identical older one goes, another older one to the trash
  doc(sql, "dupOld", "brand/logo.png", b64(PNG2));
  doc(sql, "dupSame", "brand/logo.png", b64(PNG));
  doc(sql, "dupNew", "brand/logo.png", b64(PNG));
  // A file there already with other bytes: it wins, the document is an older version
  await docFiles(env, "c2").put("brand/mark.png", PNG2);
  doc(sql, "shadowed", "brand/mark.png", b64(PNG));
  const used0 = await usedBytes(db, "c2", fobj.ns);
  const first = await moveDocFilesHere(d, { max: 2 });
  ok(first.left > 0 && first.moved + first.same + first.older <= 2, "a run takes at most max documents; the rest is left", first);
  const second = await moveDocFilesHere(d, { max: 100 });
  ok(second.left === 0 && second.failed === 0, "the next run finishes", second);
  ok(titles(sql).join() === "apps/shop/favicon.ico,apps/shop/img/l&co.png,apps/shop/index.html,apps/shop/preview/p.png", "left as documents: text, a path a file can't have, an app's own files' path, an .ico that is text", titles(sql));
  ok(first.skipped === 3 && second.skipped === 3, "... counted as skipped, not left", { first: first.skipped, second: second.skipped });
  ok(same(r2.objects.get("c2/files/apps/shop/img/a.png")?.bytes, PNG) && same(r2.objects.get("c2/files/apps/shop/img/b.jpg")?.bytes, JPG) && r2.objects.get("c2/files/apps/shop/img/b.jpg")?.contentType === "image/jpeg", "the files: the documents' bytes, with their type");
  ok(same(r2.objects.get("c2/files/brand/logo.png")?.bytes, PNG) && same(r2.objects.get("c2/files/brand/mark.png")?.bytes, PNG2), "the newest copy is the file; a file there already stays");
  const trashed = sql.exec("SELECT t.name, d.id FROM trash t JOIN trash_document d ON d.trash_id = t.id ORDER BY d.id").toArray() as any[];
  ok(trashed.map((r) => r.id).join() === "dupOld,shadowed" && trashed.every((r) => /older version/.test(r.name)), "an older copy with other bytes, and a document a newer file shadows, go to the trash", trashed);
  const used1 = await usedBytes(db, "c2", fobj.ns);
  ok(used1 - used0 === PNG.byteLength * 2 + JPG.byteLength && sizes.reduce((n, x) => n + x, 0) === used1 - used0, "the files count in the company's storage (index rows) and billing (onSize)", { used0, used1, sizes });
  const again = await moveDocFilesHere(d, { max: 100 });
  ok(again.moved === 0 && again.left === 0 && again.same === 0, "run again: nothing more to do", again);

  // A failed put leaves the document
  doc(sql, "f1", "apps/shop/img/c.png", b64(PNG));
  r2.failPut = true;
  const failed = await moveDocFilesHere(d);
  r2.failPut = false;
  ok(failed.failed === 1 && failed.left === 1 && titles(sql).includes("apps/shop/img/c.png") && !r2.objects.has("c2/files/apps/shop/img/c.png"), "R2 failing: the document stays, tried again next run", failed);
  // A document changed while it was copied: it stays, and no copy is left to shadow it
  r2.duringPut = () => sql.exec("UPDATE document SET content = ? WHERE id = 'f1'", b64(PNG2));
  const changed = await docToFile(d, "f1");
  r2.duringPut = null;
  ok(changed.done === "failed" && /changed/.test((changed as any).reason) && titles(sql).includes("apps/shop/img/c.png") && !r2.objects.has("c2/files/apps/shop/img/c.png"), "changed during the copy: the document stays, the copy goes", changed);
  const retry = await docToFile(d, "f1");
  ok(retry.done === "moved" && same(r2.objects.get("c2/files/apps/shop/img/c.png")?.bytes, PNG2), "the next try moves the newer content", retry);
  // An upload writes the path while the move copies: the move never overwrites it
  doc(sql, "race", "apps/shop/img/race.png", b64(PNG));
  r2.duringPut = () => {
    r2.duringPut = null;
    r2.objects.set("c2/files/apps/shop/img/race.png", { bytes: PNG2, uploaded: new Date() });
  };
  const raced = await docToFile(d, "race");
  ok(raced.done === "failed" && /meanwhile/.test((raced as any).reason) && same(r2.objects.get("c2/files/apps/shop/img/race.png")?.bytes, PNG2) && titles(sql).includes("apps/shop/img/race.png"), "an upload during the copy: its file stays (a conditional put), the document too", raced);
  const after = await docToFile(d, "race");
  ok(after.done === "older" && same(r2.objects.get("c2/files/apps/shop/img/race.png")?.bytes, PNG2) && !titles(sql).includes("apps/shop/img/race.png"), "the next run: the uploaded file is newer, the document goes to the trash", after);
}

// ---------- The cron ----------
console.log("the cron");
{
  const sqls = new Map<string, any>();
  for (const id of ["c1", "c2", "c3"]) {
    const s = doSql();
    doc(s, "x" + id, `apps/site/${id}.png`, b64(PNG));
    sqls.set(id, s);
  }
  const called: string[] = [];
  const ns = {
    idFromName: (n: string) => n,
    get: (id: string) => ({ ...fobj.door(id), docFilesMove: async (companyId: string, o: any) => (called.push(companyId), companyId === id ? moveDocFilesHere({ sql: sqls.get(id), env, companyId }, o) : { error: "not this company" }) })
  } as any;
  const cronEnv = { DB: db, COMPANY_DO: ns };
  ok((await moveDocFilesCron(cronEnv)).length === 0 && !called.length, "before migration 0152: nothing");
  db.raw.exec(readFileSync("migrations/0152_doc_file_move.sql", "utf8"));
  ok((await moveDocFilesCron(cronEnv)).length === 0 && !called.length, "as shipped (no row '*'): off");
  db.raw.prepare("INSERT INTO doc_file_move (company_id, state, updated_at) VALUES ('c3', 'held', 'x')").run();
  db.raw.prepare("INSERT INTO doc_file_move (company_id, state, updated_at) VALUES (?, 'run', 'x')").run(DOC_FILES_SWITCH);
  const run = await moveDocFilesCron(cronEnv);
  ok(called.sort().join() === "c1,c2" && run.every((r) => r.state === "done"), "on: each company's documents move; a held company isn't called", { called, run });
  ok(titles(sqls.get("c1")).length === 0 && same(r2.objects.get("c1/files/apps/site/c1.png")?.bytes, PNG) && titles(sqls.get("c3")).length === 1, "... moved there, not in the held one");
  const rows = db.raw.prepare("SELECT company_id, state, moved FROM doc_file_move ORDER BY company_id").all() as any[];
  ok(rows.map((r) => `${r.company_id}:${r.state}:${r.moved}`).join() === "*:run:0,c1:done:1,c2:done:1,c3:held:0", "its rows say where each company is", rows);
  called.length = 0;
  ok((await moveDocFilesCron(cronEnv)).length === 0 && !called.length, "done companies aren't called again");
  db.raw.prepare("UPDATE doc_file_move SET state = 'moving' WHERE company_id = 'c2'").run();
  db.raw.prepare("UPDATE doc_file_move SET state = 'held' WHERE company_id = ?").run(DOC_FILES_SWITCH);
  ok((await moveDocFilesCron(cronEnv)).length === 0 && !called.length, "the stop (row '*' held): nothing is called");
}

// ---------- The trash ----------
console.log("the trash");
{
  const sql = doSql();
  const billed: number[] = [];
  const trash = new CompanyTrash(sql, { document: withDocFiles(DOCUMENT_TRASH(sql), sql, env, "c1", (n) => billed.push(n)) });
  await docFiles(env, "c1").put("apps/old/img/a.png", PNG);
  await docFiles(env, "c1").put("apps/old/img/b.png", JPG);
  doc(sql, "h", "apps/old/index.html", "<h1>old</h1>");
  const used0 = await usedBytes(db, "c1", fobj.ns);
  const t = await trashFolder({ sql, env, companyId: "c1" }, "apps/old", { by: "ai", name: "apps/old/" });
  ok(t && !("error" in t) && t.documents === 1 && t.files.length === 2, "a folder's documents and files go to the trash as one entry", t);
  const id = (t as any).id;
  ok(!titles(sql).length && !r2.keys("c1/files/apps/old/").length && r2.keys(`c1/trash/${id}/`).length === 2, "the files wait under the entry's own prefix");
  ok((await usedBytes(db, "c1", fobj.ns)) === used0, "still counted (and billed) while in the trash");
  // Meanwhile a new file at one of the paths: it steps aside on restore
  await docFiles(env, "c1").put("apps/old/img/a.png", PNG2);
  const back = await trash.restore(id);
  ok(!("error" in back) && titles(sql).join() === "apps/old/index.html" && same(r2.objects.get("c1/files/apps/old/img/a.png")?.bytes, PNG) && same(r2.objects.get("c1/files/apps/old/img/b.png")?.bytes, JPG), "restored: documents and files back where they were", back);
  const asideId = String((back as any).filesNote || "").match(/id: "([^"]+)"/)?.[1];
  ok(!!asideId && r2.keys(`c1/trash/${asideId}/`).length === 1 && !r2.keys(`c1/trash/${id}/`).length, "the newer file at the path is in a trash entry of its own (nothing lost)", back);
  // Purge: gone for good, uncounted
  const used1 = await usedBytes(db, "c1", fobj.ns);
  await trash.purge(asideId!);
  ok(!r2.keys(`c1/trash/${asideId}/`).length && (await usedBytes(db, "c1", fobj.ns)) === used1 - PNG2.byteLength && billed.includes(-PNG2.byteLength), "purged: the files are deleted, no longer counted, and the billing told", billed);
  // deleteDocuments with a file's path: an entry with the file only
  const del = await trashDocumentsAndFiles({ sql, env, companyId: "c1" }, { paths: ["apps/old/img/b.png"] }, "ai");
  ok(!("error" in del) && del.files?.join() === "apps/old/img/b.png" && !r2.objects.has("c1/files/apps/old/img/b.png"), "deleteDocuments takes a file's path too", del);
  const back2 = await trash.restore((del as any).trashed[0].id);
  ok(!("error" in back2) && r2.objects.has("c1/files/apps/old/img/b.png") && /1 file/.test(String((back2 as any).restored)), "... and the restore brings it back", back2);
  // An upload's entry (replace, addedFiles): its undo takes the added file away
  const e = await trashFolder({ sql, env, companyId: "c1" }, "apps/old", { by: "mcp", name: "upload", ids: [], files: ["apps/old/img/a.png"], replace: true, added: [] });
  await docFiles(env, "c1").put("apps/old/img/a.png", PNG2);
  await docFiles(env, "c1").put("apps/old/img/new.png", JPG);
  const { noteEntryFiles } = await import("../src/capabilities/files/doc-files");
  noteEntryFiles(sql, (e as any).id, { addedFiles: ["apps/old/img/a.png", "apps/old/img/new.png"] });
  const undo = await trash.restore((e as any).id);
  ok(!("error" in undo) && same(r2.objects.get("c1/files/apps/old/img/a.png")?.bytes, PNG) && !r2.objects.has("c1/files/apps/old/img/new.png"), "an upload's undo: the earlier file back, the added one aside", undo);
  // A base64 document from before that comes back from the trash: its file now
  doc(sql, "legacy", "apps/old/img/l.png", b64(PNG));
  const lt = await trashDocumentsAndFiles({ sql, env, companyId: "c1" }, { ids: ["legacy"] }, "ai");
  const lb = await trash.restore((lt as any).trashed[0].id);
  ok(!("error" in lb) && !titles(sql).includes("apps/old/img/l.png") && same(r2.objects.get("c1/files/apps/old/img/l.png")?.bytes, PNG), "a base64 document restored from the trash becomes its file", lb);
}

// ---------- deleteFile with a folder or paths: every company file ----------
// Found live 23 Dec 2026: an upload of note.md, doc.pdf, shot.png, pack.zip,
// blob.bin and big.dat (2.4 MB), then deleteFile {folder}: only note.md,
// doc.pdf and shot.png went; deleteFile {paths} on the other three said
// "No document ..." (only the documents' binary files were looked for).
console.log("deleteFile with a folder or paths");
{
  const sql = doSql();
  const trash = new CompanyTrash(sql, { document: withDocFiles(DOCUMENT_TRASH(sql), sql, env, "c1") });
  const tools = trashTools(() => trash, sql, undefined, undefined, { env, companyId: "c1" }, async () => null);
  const del = (input: { folder?: string; paths?: string[] }) => (tools.deleteDocuments as any).execute(input, {}) as Promise<any>;
  const files = new ScopedFiles({ bucket: r2 as any, db, companies: fobj.ns, companyId: "c1", tier: "paid", scope: { kind: "company" } });
  const BIG = new Uint8Array(2.4 * 1024 * 1024).map((_, i) => (i * 7) % 251);
  const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
  const BIN = new Uint8Array([0, 1, 2, 3, 254, 255]);
  const upload = async () => {
    doc(sql, "note", "tmp-upload-test/note.md", "# note");
    await docFiles(env, "c1").put("tmp-upload-test/doc.pdf", new TextEncoder().encode("%PDF-1.4 x"));
    await docFiles(env, "c1").put("tmp-upload-test/shot.png", PNG);
    await files.put("tmp-upload-test/pack.zip", ZIP);
    await files.put("tmp-upload-test/blob.bin", BIN);
    await files.put("tmp-upload-test/big.dat", BIG);
  };
  const all = ["big.dat", "blob.bin", "doc.pdf", "pack.zip", "shot.png"].map((n) => `c1/files/tmp-upload-test/${n}`);
  await upload();
  ok(r2.keys("c1/files/tmp-upload-test/").join() === all.join(), "the upload's five files are company files", r2.keys("c1/files/tmp-upload-test/"));
  const used0 = await usedBytes(db, "c1", fobj.ns);
  const out = await del({ folder: "tmp-upload-test" });
  const id = out?.trashed?.[0]?.id;
  ok(!out.error && !r2.keys("c1/files/tmp-upload-test/").length && !titles(sql).length, "a folder: the document and all five files go, the zip, .bin and the 2.4 MB file too", out);
  ok(out.files?.slice().sort().join() === "tmp-upload-test/big.dat,tmp-upload-test/blob.bin,tmp-upload-test/doc.pdf,tmp-upload-test/pack.zip,tmp-upload-test/shot.png" && out.deleted?.length === 6, "... the answer names them all", out);
  ok(out.trashed?.length === 1 && r2.keys(`c1/trash/${id}/`).length === 5, "... as one trash entry", r2.keys(`c1/trash/${id}/`));
  ok((await usedBytes(db, "c1", fobj.ns)) === used0, "... still counted while in the trash");
  const back = await trash.restore(id);
  ok(!("error" in back) && r2.keys("c1/files/tmp-upload-test/").join() === all.join() && same(r2.objects.get("c1/files/tmp-upload-test/big.dat")?.bytes, BIG) && titles(sql).join() === "tmp-upload-test/note.md", "one restoreFromTrash puts the document and all five files back", back);
  // paths: the files that aren't documents' binary files too
  const byPaths = await del({ paths: ["tmp-upload-test/pack.zip", "tmp-upload-test/blob.bin", "tmp-upload-test/big.dat"] });
  ok(!byPaths.error && byPaths.files?.length === 3 && r2.keys("c1/files/tmp-upload-test/").join() === "c1/files/tmp-upload-test/doc.pdf,c1/files/tmp-upload-test/shot.png", "paths: pack.zip, blob.bin and big.dat go to the trash (no \"No document\")", byPaths);
  const back2 = await trash.restore(byPaths.trashed[0].id);
  ok(!("error" in back2) && r2.keys("c1/files/tmp-upload-test/").length === 5, "... and come back together", back2);
  // An app's folder: its images go, its own files (env.FILES) never
  const appFiles = new ScopedFiles({ bucket: r2 as any, db, companies: fobj.ns, companyId: "c1", tier: "paid", scope: { kind: "app", app: "shop", env: "production" } });
  await appFiles.put("orders.bin", BIN);
  await docFiles(env, "c1").put("apps/shop/img/logo.png", PNG);
  const app = await del({ folder: "apps/shop" });
  ok(!app.error && app.files?.join() === "apps/shop/img/logo.png" && r2.objects.has("c1/apps/shop/production/orders.bin"), "apps/<app>/: its images go, the live app's own files stay", app);
  // A call streams at most TRASH_STEP_FILES files: `more`, and the same call again takes the next ones
  ok(TRASH_STEP_FILES === MAX_FILE_STEPS && TRASH_STEP_BYTES === MAX_FILE_STEP_BYTES, "a delete's step is a bash command's (shell/plan.ts)");
  doc(sql, "many-doc", "many/readme.md", "# many");
  for (let i = 0; i < TRASH_STEP_FILES + 2; i++) await files.put(`many/f${String(i).padStart(3, "0")}.bin`, BIN);
  const m1 = await del({ folder: "many" });
  ok(!m1.error && m1.files?.length === TRASH_STEP_FILES && m1.count === 1 && /^2 files \(1 KB\) are still there: one call moves at most 50 files and 200 MB\. The same call again puts the next ones in the trash/.test(m1.more) && r2.keys("c1/files/many/").length === 2, "a folder over the step: the document and the first 50 files, `more` says what is left", m1);
  const m2 = await del({ folder: "many" });
  ok(!m2.error && m2.files?.length === 2 && !m2.more && !r2.keys("c1/files/many/").length && m2.trashed[0].line === "Deleted folder many/", "... the same call again takes the rest, in an entry of its own", m2);
  ok(/No documents in many\//.test(String((await del({ folder: "many" })).error)), "... and then there is nothing left");
  // Bytes: a file that would pass the step's bytes waits for the next call (a larger one goes on its own)
  await files.put("huge/a.bin", BIN);
  await files.put("huge/b.bin", BIN);
  r2.listedSize.set("c1/files/huge/a.bin", 150 * 1024 * 1024);
  r2.listedSize.set("c1/files/huge/b.bin", 100 * 1024 * 1024);
  const h1 = await del({ folder: "huge" });
  ok(!h1.error && h1.files?.join() === "huge/a.bin" && /^1 file \(100 MB\) is still there/.test(h1.more), "over the step's bytes: one file now, the next with the next call", h1);
  r2.listedSize.clear();
  ok((await del({ folder: "huge" })).files?.join() === "huge/b.bin", "... which takes it");
  // paths over the step: `left` names them
  for (let i = 0; i < TRASH_STEP_FILES + 1; i++) await files.put(`p/f${String(i).padStart(3, "0")}.bin`, BIN);
  const ps = Array.from({ length: TRASH_STEP_FILES + 1 }, (_, i) => `p/f${String(i).padStart(3, "0")}.bin`);
  const p1 = await del({ paths: ps });
  ok(!p1.error && p1.files?.length === TRASH_STEP_FILES && p1.left?.join() === "p/f050.bin" && /deleteFile with this answer's left as paths puts the next ones/.test(p1.more), "paths over the step: `left` names the rest", p1);
  const p2 = await del({ paths: p1.left });
  ok(!p2.error && p2.trashed[0].line === "Deleted file p/f050.bin", "... one zip, .bin or other company file: \"Deleted file <path>\", not \"document\"", p2);
  // R2 fails at the 3rd put: what moved stays in its entry, with its count; the rest stays, said
  for (const n of ["a", "b", "c", "d", "e"]) await files.put(`part/${n}.zip`, ZIP);
  r2.failPutAt = 3;
  const part = await del({ folder: "part" });
  const partRow = sql.exec("SELECT name, data FROM trash WHERE id = ?", part.trashed?.[0]?.id).toArray()[0] as any;
  ok(!part.error && part.files?.join() === "part/a.zip,part/b.zip" && /Stopped after 2 files: The file couldn't be copied right now\. Try again\. What moved/.test(part.filesError) && /^3 files \(1 KB\) are still there\. The same call again/.test(part.more), "a failure midway: what moved and what stayed, with the entry's id", part);
  ok(JSON.parse(partRow.data).files === 2 && part.trashed[0].line === "Deleted folder part/" && r2.keys(`c1/trash/${part.trashed[0].id}/`).length === 2 && r2.keys("c1/files/part/").length === 3, "... the entry counts its 2 files", partRow);
  ok(!("error" in (await trash.restore(part.trashed[0].id))) && r2.keys("c1/files/part/").length === 5, "... and its restore puts them back");
  ok((await del({ folder: "part" })).files?.length === 5, "... a call after it takes them all");
  // An upload that lands while its file is moved: the upload stays (with its row), nothing of it in the trash
  await files.put("race/a.zip", ZIP);
  const usedR = await usedBytes(db, "c1", fobj.ns);
  r2.duringPut = () => {
    r2.duringPut = null;
    r2.objects.set("c1/files/race/a.zip", { bytes: BIN, uploaded: new Date(Date.parse("2027-01-01T00:00:00Z")) });
  };
  const race = await del({ folder: "race" });
  ok(/Nothing was deleted: race\/a\.zip changed or went meanwhile/.test(String(race.error)) && same(r2.objects.get("c1/files/race/a.zip")?.bytes, BIN) && !r2.keys("c1/trash/").some((k) => k.endsWith("/race/a.zip")), "an upload during the move stays; no copy of the old one in the trash", race);
  ok((await usedBytes(db, "c1", fobj.ns)) === usedR && !sql.exec("SELECT 1 FROM trash WHERE name = 'race/'").toArray().length, "... its row stays counted, and no empty entry is left");
  // Another delete took the file meanwhile: no second copy, no empty entry
  r2.duringPut = () => {
    r2.duringPut = null;
    r2.objects.delete("c1/files/race/a.zip");
  };
  const twice = await del({ paths: ["race/a.zip"] });
  ok(/Nothing was deleted/.test(String(twice.error)) && !r2.keys("c1/trash/").some((k) => k.endsWith("/race/a.zip")) && !sql.exec("SELECT 1 FROM trash WHERE name = 'file race/a.zip'").toArray().length, "a file another delete took meanwhile: no second copy, no empty entry", twice);
}

// ---------- A move to another company ----------
console.log("a move");
{
  await docFiles(env, "c1").put("apps/mv/img/a.png", PNG);
  await docFiles(env, "c1").put("apps/mv/img/b.png", JPG);
  let cursor: string | null = null;
  let copied = 0;
  do {
    const p = await copyDocFilesPage(env, { from: "c1", fromFolder: "apps/mv", to: "c2", folder: "apps/moved", cursor, limit: 1 });
    copied += p.copied;
    cursor = p.cursor;
  } while (cursor);
  ok(copied === 2 && same(r2.objects.get("c2/files/apps/moved/img/a.png")?.bytes, PNG) && r2.objects.has("c1/files/apps/mv/img/a.png"), "a folder's files are copied page by page to the new folder (the old company keeps its copy until its trash)");
  const again = await copyDocFilesPage(env, { from: "c1", fromFolder: "apps/mv", to: "c2", folder: "apps/moved", onlyChanged: true });
  ok(again.copied === 0, "a later pass copies only what changed", again);
  const sqlT = doSql();
  const gone = await trashFolder({ sql: sqlT, env, companyId: "c2" }, "apps/moved", { by: "move", name: "apps/moved/ (files of a move that stopped)", ids: [] });
  ok(gone && !("error" in gone) && gone.files.length === 2 && !r2.keys("c2/files/apps/moved/").length && r2.keys(`c2/trash/${(gone as any).id}/`).length === 2, "a move that stops takes them away again, into the trash (one uploaded meanwhile isn't lost)", gone);
}

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
