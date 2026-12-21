// The region move in workerd itself (Miniflare): a company moved from the
// default region to the EU, step after step through the admin side
// (region-move.ts) and the object's side (region-move-object.ts), with a
// real D1 (migration 0188), real SQLite-backed Durable Objects and two real
// R2 buckets; an app's object copied through the wrapper's own move ops
// (MOVE_OPS_SOURCE) page by page; an abort; delete-old.
//
// workerd has no jurisdiction(): the "EU" objects are a second namespace,
// and the stand-in company object (the test's own class, not CompanyDO: it
// needs the whole platform) says its id's jurisdiction is "eu" there. The
// clock is the test's (the wait of REGION_MOVE_WAIT_MS, a day for
// delete-old).
//
// Run: node scripts/check.mjs region-move
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { MOVE_OPS_SOURCE } from "../src/capabilities/hosting/app-runtime";

const ROOT = process.env.OP_ROOT || process.cwd();
const MIGRATION = readFileSync(join(ROOT, "migrations/0188_company_region.sql"), "utf8");

const SOURCE = `
import { DurableObject } from "cloudflare:workers";
import { REGION_MOVE_STATE, REGION_MOVE_WAIT_MS } from "./src/platform/company-region";
import { regionMoveStep, copyHostObject } from "./src/platform/region-move-object";
import { runRegionMoveStep } from "./src/platform/region-move";
import { MOVE_COUNTS_OP, MOVE_EXPORT_OP, MOVE_IMPORT_OP } from "./src/capabilities/hosting/runtime-api";

let offset = 0;
const now = () => Date.now() + offset;

/** The company object as far as the move goes: its storage and the steps
 *  (CompanyDO.regionMove without the platform) */
export class Co extends DurableObject {
  isEu() { return this.constructor.name.endsWith("Eu"); }
  host() {
    const id = { jurisdiction: this.isEu() ? "eu" : undefined, name: this.ctx.id.name };
    return {
      ctx: { id, storage: this.ctx.storage, waitUntil: (p) => this.ctx.waitUntil(p) },
      env: this.env,
      region: this.isEu() ? "eu" : null,
      apps: () => { throw new Error("no apps here"); },
      hasApps: () => false,
      hold: () => this.hold ?? null,
      setHold: async (h) => { if (h) await this.ctx.storage.put(REGION_MOVE_STATE, h); else await this.ctx.storage.delete(REGION_MOVE_STATE); this.hold = h; },
      trashed: () => false
    };
  }
  async regionMove(op, input) {
    if (this.hold === undefined) this.hold = (await this.ctx.storage.get(REGION_MOVE_STATE)) ?? null;
    if (input.companyId !== this.ctx.id.name) throw new Error("not this company's object");
    return regionMoveStep(this.host(), op, input);
  }
  async seed(n) {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE document (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, body BLOB, score REAL, at INTEGER)");
    sql.exec("CREATE INDEX document_title ON document (title)");
    sql.exec("CREATE TABLE tag (doc INTEGER NOT NULL REFERENCES document(id), name TEXT NOT NULL, PRIMARY KEY (doc, name)) WITHOUT ROWID");
    sql.exec("CREATE TABLE log (id INTEGER PRIMARY KEY, what TEXT)");
    sql.exec("CREATE TRIGGER document_log AFTER INSERT ON document BEGIN INSERT INTO log (what) VALUES ('doc ' || NEW.id); END");
    sql.exec("CREATE VIEW titles AS SELECT title FROM document");
    for (let i = 1; i <= n; i++) sql.exec("INSERT INTO document (title, body, score, at) VALUES (?, ?, ?, ?)", "doc " + i, i % 3 ? new Uint8Array([i % 256, 0, 255]) : null, i / 7, 1700000000000 + i);
    for (let i = 1; i <= 40; i++) sql.exec("INSERT INTO tag (doc, name) VALUES (?, ?)", i, "t" + (i % 5));
    sql.exec("DELETE FROM document WHERE id = ?", n);
    await this.ctx.storage.put({ companyId: this.ctx.id.name, when: new Date(1700000000000), map: new Map([["a", 1]]), bytes: new Uint8Array([1, 2, 3]), list: [1, "x", null] });
    await this.ctx.storage.setAlarm(now() + 3600_000);
    return { ok: true };
  }
  async dump() {
    const sql = this.ctx.storage.sql;
    const objects = sql.exec("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' AND name != 'region_move_object' ORDER BY type, name").toArray();
    const rows = {};
    for (const o of objects) if (o.type === "table") rows[o.name] = sql.exec('SELECT ' + (o.sql.includes("WITHOUT ROWID") ? "" : "rowid AS r_, ") + '* FROM "' + o.name + '" ORDER BY 1, 2').toArray().map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof ArrayBuffer ? [...new Uint8Array(v)] : v])));
    let seq = [];
    try { seq = sql.exec("SELECT name, seq FROM sqlite_sequence").toArray(); } catch {}
    const kv = {};
    for (const [k, v] of await this.ctx.storage.list()) kv[k] = v instanceof Date ? "date " + v.getTime() : v instanceof Map ? "map " + JSON.stringify([...v]) : ArrayBuffer.isView(v) ? "bytes " + [...v] : v;
    return { objects, rows, seq, kv, alarm: await this.ctx.storage.getAlarm() };
  }
  /** A new row after the move: the trigger and AUTOINCREMENT go on */
  async insert(title) {
    const id = this.ctx.storage.sql.exec("INSERT INTO document (title) VALUES (?) RETURNING id", title).one().id;
    return { id, log: this.ctx.storage.sql.exec("SELECT what FROM log ORDER BY id DESC LIMIT 1").one().what };
  }
  async put(k, v) { await this.ctx.storage.put(k, v); }
  /** The near-visitor bookkeeping a company with apps has (app-region.ts) */
  async seedNear() {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE app_near (app TEXT NOT NULL, env TEXT NOT NULL, n INTEGER NOT NULL, stamp TEXT NOT NULL, code TEXT, files TEXT, PRIMARY KEY (app, env))");
    sql.exec("CREATE TABLE app_region (region TEXT NOT NULL, app TEXT NOT NULL, env TEXT NOT NULL, stamp TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (region, app, env))");
    sql.exec("INSERT INTO app_near VALUES ('web', 'production', 7, 'st-7', 'code-7', 'files-7')");
    sql.exec("INSERT INTO app_region VALUES ('weur', 'web', 'production', 'st-7', 1)");
    return { ok: true };
  }
  /** A call that was inside the object when it froze, writing after its page was copied: a value of the same length */
  async poke() { this.ctx.storage.sql.exec("UPDATE document SET title = 'doc X' WHERE id = 1"); return { ok: true }; }
  async alarm() {}
}
export class CoEu extends Co {}

/** A region near visitors (AppRegion): forget fails the first time (down) */
export class R extends DurableObject {
  async forget() {
    const n = ((await this.ctx.storage.get("tries")) ?? 0) + 1;
    await this.ctx.storage.put("tries", n);
    if (n === 1) throw new Error("down");
    return { ok: true };
  }
}

function json(data, status) { return new Response(JSON.stringify(data), { status: status || 200, headers: { "content-type": "application/json" } }); }
${MOVE_OPS_SOURCE}
/** An app's object: the wrapper's move ops on its own storage */
export class D extends DurableObject {
  async op(op, body) { return (await __moveOp(this.ctx, op, new Request("https://x/", { method: "POST", body: JSON.stringify(body) }))).json(); }
  async seed(n) {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE item (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, data BLOB)");
    sql.exec("CREATE INDEX item_name ON item (name)");
    for (let i = 0; i < n; i++) sql.exec("INSERT INTO item (name, data) VALUES (?, ?)", "item " + i + " " + "x".repeat(50), new Uint8Array([i % 256]));
    await this.ctx.storage.put({ count: n, when: new Date(1700000000000) });
    return { ok: true };
  }
}
export class DEu extends D {}

const world = (env) => ({
  db: env.DB,
  object: (id, region) => { const ns = region ? env.CO_EU : env.CO; return ns.get(ns.idFromName(id)); },
  buckets: { from: env.FILES, to: env.FILES_EU },
  canBeEu: true,
  now
});

export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    const body = request.method === "POST" ? await request.json() : {};
    try {
      if (u.pathname === "/setup") {
        await env.DB.prepare('CREATE TABLE "company" (id TEXT PRIMARY KEY, slug TEXT, name TEXT)').run();
        await env.DB.batch(MIGRATION.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean).map((s) => env.DB.prepare(s)));
        await env.DB.prepare("INSERT INTO company (id, slug, name) VALUES ('c1', 'one', 'One'), ('c2', 'two', 'Two'), ('c3', 'three', 'Three'), ('c4', 'four', 'Four')").run();
        await env.CO.get(env.CO.idFromName("c4")).seed(200);
        await env.CO.get(env.CO.idFromName("c4")).seedNear();
        for (let i = 0; i < 3; i++) await env.FILES.put("c4/files/f" + i + ".txt", "file " + i + " of c4");
        for (const id of ["c1", "c2"]) {
          await env.CO.get(env.CO.idFromName(id)).seed(1200);
          for (let i = 0; i < 7; i++) await env.FILES.put(id + "/files/f" + i + ".txt", "file " + i + " of " + id + " " + "y".repeat(i * 1000), { httpMetadata: { contentType: "text/plain" }, customMetadata: { n: String(i) } });
          await env.FILES.put("mcp-staging/" + id + "/up", "staged " + id);
        }
        await env.FILES.put("c10/files/not-c1.txt", "another company whose id starts the same");
        return json({ ok: true, wait: REGION_MOVE_WAIT_MS });
      }
      if (u.pathname === "/clock") { offset += Number(body.add) || 0; return json({ now: now() }); }
      if (u.pathname.startsWith("/step/")) {
        const out = await runRegionMoveStep(world(env), u.pathname.slice(6), body);
        return json({ status: out.status, ...out.body });
      }
      if (u.pathname === "/row") return json(await env.DB.prepare("SELECT region, region_moving_at AS moving FROM company WHERE id = ?").bind(body.id).first());
      if (u.pathname === "/dump") { const ns = body.eu ? env.CO_EU : env.CO; return json(await ns.get(ns.idFromName(body.id)).dump()); }
      if (u.pathname === "/insert") return json(await env.CO_EU.get(env.CO_EU.idFromName(body.id)).insert(body.title));
      if (u.pathname === "/poke") return json(await env.CO.get(env.CO.idFromName(body.id)).poke());
      if (u.pathname === "/put-key") { await (body.eu ? env.FILES_EU : env.FILES).put(body.key, body.text); return json({ ok: true }); }
      if (u.pathname === "/put-eu") { await env.CO_EU.get(env.CO_EU.idFromName(body.id)).put("stray", 1); return json({ ok: true }); }
      if (u.pathname === "/keys") {
        const b = body.eu ? env.FILES_EU : env.FILES;
        const out = [];
        for (const o of (await b.list({ include: ["httpMetadata", "customMetadata"] })).objects) {
          const g = await b.get(o.key);
          out.push({ key: o.key, size: o.size, text: await g.text(), type: o.httpMetadata?.contentType ?? null, meta: o.customMetadata ?? {} });
        }
        return json(out);
      }
      if (u.pathname === "/object") {
        // One app object: old in D, its copy in DEu, small pages, stopped
        // after the first page and resumed from the saved cursor
        const a = env.D.get(env.D.idFromName("obj")), b = env.DEU.get(env.DEU.idFromName("obj"));
        await a.seed(300);
        const ok = async (p) => { const r = await p; if (!r || r.ok !== true) throw new Error(r?.error || "no answer"); return r; };
        const port = {
          exportPage: (cursor) => ok(a.op(MOVE_EXPORT_OP, cursor ? { cursor, maxBytes: 10000 } : {})),
          importStep: (step) => ok(b.op(MOVE_IMPORT_OP, step)),
          counts: async (side) => { const r = await ok((side === "old" ? a : b).op(MOVE_COUNTS_OP, {})); return { tables: r.tables, kv: r.kv }; }
        };
        const saves = [];
        const first = await copyHostObject(port, null, 0, (c) => saves.push(c));
        const second = await copyHostObject(port, saves[saves.length - 1], Date.now() + 60_000, (c) => saves.push(c));
        const old = await port.counts("old");
        const copy = await port.counts("new");
        return json({ first, second, saves: saves.length, old, copy });
      }
      return json({ error: "no route" }, 404);
    } catch (err) {
      return json({ error: String(err?.stack || err) }, 500);
    }
  }
};`;

const worker = (
  await build({
    stdin: { contents: SOURCE, resolveDir: ROOT, loader: "js" },
    define: { MIGRATION: JSON.stringify(MIGRATION) },
    bundle: true,
    format: "esm",
    write: false,
    external: ["cloudflare:workers", "node:*"],
    loader: { ".md": "text", ".html": "text", ".png": "binary", ".webp": "binary", ".wasm": "binary" },
    logLevel: "error"
  })
).outputFiles[0].text;
const ns = (exportName: string) => ({ type: "durable-object", worker: "w", exportName });
const sqlite = { type: "durable-object", storage: "sqlite" };
const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "w",
        compatibilityDate: "2026-11-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "w.js", modules: { "w.js": { type: "esm", contents: worker } } },
        env: { APP_REGION: ns("R"), CO: ns("Co"), CO_EU: ns("CoEu"), D: ns("D"), DEU: ns("DEu"), DB: { type: "d1", id: "db" }, FILES: { type: "r2", name: "files" }, FILES_EU: { type: "r2", name: "files-eu" } },
        exports: { R: sqlite, Co: sqlite, CoEu: sqlite, D: sqlite, DEu: sqlite }
      }
    }
  ]
} as any);

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}
const post = async (path: string, body: unknown = {}) => (await (await mf.dispatchFetch("http://x" + path, { method: "POST", body: JSON.stringify(body) })).json()) as any;
// (small pages: the company object's copy in several)
const step = (name: string, company: string) => post("/step/" + name, { company, to: "eu", pageBytes: 20_000 });
/** A step asked again until it says done (as the script does) */
async function until(name: string, company: string, max = 20) {
  for (let i = 0; i < max; i++) {
    const r = await step(name, company);
    assert.ok(r.status === 200, `${name}: ${JSON.stringify(r)}`);
    if (r.done !== false && !r.left) return r;
  }
  throw new Error(`${name} didn't end`);
}

try {
  const setup = await post("/setup");
  assert.equal(setup.ok, true, JSON.stringify(setup));
  const WAIT = setup.wait as number;
  const before = await post("/dump", { id: "c1" });
  const oldKeys = (await post("/keys")).filter((k: any) => k.key.startsWith("c1/") || k.key.startsWith("mcp-staging/c1/"));

  await test("preflight: the EU object says eu from inside, the probe key goes through the EU bucket and is gone, the sizes; nothing changes", async () => {
    const r = await step("preflight", "one");
    assert.equal(r.ok, true, JSON.stringify(r.blockers));
    assert.equal(r.jurisdiction, "eu");
    assert.equal(r.sizes.object.tables.document.rows, 1199);
    assert.equal(r.sizes.object.tables.tag.rows, 40);
    assert.equal(r.sizes.object.kv, 5);
    assert.equal(r.sizes.files.keys, 8);
    assert.deepEqual(Object.keys(r.sizes.files.byPrefix), ["c1/", "mcp-staging/c1/"]);
    assert.deepEqual(await post("/keys", { eu: true }), []);
    assert.deepEqual(await post("/row", { id: "c1" }), { region: null, moving: null });
    assert.equal((await step("status", "one")).next, "preflight");
  });

  await test("preflight refuses an EU object that holds data already", async () => {
    await post("/put-eu", { id: "c3" });
    const r = await step("preflight", "three");
    assert.equal(r.ok, false);
    assert.match(r.blockers.join(" "), /The EU object holds data already/);
  });

  await test("drain, then freeze: region_moving_at set, the old object's alarm kept and taken off; copying waits REGION_MOVE_WAIT_MS", async () => {
    const d = await step("drain", "one");
    assert.equal(d.ready, true, JSON.stringify(d));
    assert.equal((await step("status", "one")).next, "freeze");
    const f = await step("freeze", "one");
    assert.equal(f.status, 200, JSON.stringify(f));
    const row = await post("/row", { id: "c1" });
    assert.equal(row.region, null);
    assert.ok(row.moving);
    assert.equal((await post("/dump", { id: "c1" })).alarm, null);
    const s = await step("status", "one");
    assert.equal(s.next, "wait");
    assert.ok(s.waitMs > 0 && s.waitMs <= WAIT);
    const early = await step("copy-company", "one");
    assert.equal(early.status, 409);
    assert.match(early.error, /Waiting \d+ s more/);
    // Again: no harm
    assert.equal((await step("freeze", "one")).status, 200);
    assert.equal((await step("drain", "one")).status, 409);
  });

  await test("copy and verify: every table, row (rowid kept), index, trigger, view, sqlite_sequence and key in the EU object; the R2 keys with their metadata", async () => {
    await post("/clock", { add: WAIT + 1000 });
    assert.equal((await step("status", "one")).next, "copy-company");
    const c = await until("copy-company", "one");
    assert.equal(c.done, true);
    assert.ok(c.pages >= 3, `pages ${c.pages}`);
    // (no app objects here: status goes on to the files; the step is harmless)
    assert.equal((await step("status", "one")).next, "copy-files");
    await until("copy-objects", "one");
    assert.equal((await step("status", "one")).next, "copy-files");
    const files = await until("copy-files", "one");
    assert.equal(files.keys, 8);
    assert.equal((await step("status", "one")).next, "verify");
    const v = await until("verify", "one");
    assert.equal(v.files.keys, 8);
    assert.equal((await step("status", "one")).next, "switch");
    const eu = await post("/dump", { id: "c1", eu: true });
    assert.deepEqual(eu.objects, before.objects);
    assert.deepEqual(eu.rows, before.rows);
    assert.deepEqual(eu.seq, before.seq);
    const { "regionMove:in": mark, ...kv } = eu.kv;
    assert.ok(mark);
    assert.deepEqual(kv, before.kv);
    const euKeys = await post("/keys", { eu: true });
    assert.deepEqual(euKeys, oldKeys);
  });

  await test("switch: region 'eu' and moving cleared; rearm sets the new object's alarm; the old one keeps its hold (moved) and refuses a second move", async () => {
    const s = await step("switch", "one");
    assert.equal(s.ok, true, JSON.stringify(s));
    assert.deepEqual(await post("/row", { id: "c1" }), { region: "eu", moving: null });
    assert.equal((await step("status", "one")).next, "rearm");
    await until("rearm", "one");
    const st = await step("status", "one");
    assert.equal(st.done, true);
    assert.equal(st.hold.state, "moved");
    const eu = await post("/dump", { id: "c1", eu: true });
    assert.ok(eu.alarm > Date.now());
    assert.equal(eu.kv["regionMove:in"], undefined);
    // The copy works on: a new row gets the next id, the trigger logs it
    const ins = await post("/insert", { id: "c1", title: "after" });
    assert.equal(ins.id, before.seq.find((x: any) => x.name === "document").seq + 1);
    assert.equal(ins.log, "doc " + ins.id);
    assert.equal((await step("preflight", "one")).ok, false);
    assert.equal((await step("abort", "one")).status, 409);
  });

  await test("delete-old: refused for a day after the switch; then the old keys go (not another company's) and the old object keeps only its hold", async () => {
    const early = await step("delete-old", "one");
    assert.equal(early.status, 409);
    assert.match(early.error, /stay until/);
    await post("/clock", { add: 25 * 3600_000 });
    await until("delete-old", "one");
    const left = (await post("/keys")).map((k: any) => k.key);
    assert.ok(!left.some((k: string) => k.startsWith("c1/") || k.startsWith("mcp-staging/c1/")), left.join(" "));
    assert.ok(left.includes("c10/files/not-c1.txt"));
    assert.ok(left.includes("c2/files/f0.txt"));
    const old = await post("/dump", { id: "c1" });
    assert.deepEqual(old.objects, []);
    assert.deepEqual(Object.keys(old.kv).sort(), ["regionMove:record", "regionMove:state"]);
    assert.equal(old.kv["regionMove:state"].state, "moved");
    assert.equal((await post("/keys", { eu: true })).length, 8);
  });

  await test("abort before the switch: the EU copies (object and keys) deleted, the old object as it was (its alarm back), moving cleared", async () => {
    const before2 = await post("/dump", { id: "c2" });
    assert.equal((await step("preflight", "two")).ok, true);
    assert.equal((await step("drain", "two")).ready, true);
    assert.equal((await step("freeze", "two")).status, 200);
    await post("/clock", { add: WAIT + 1000 });
    await until("copy-company", "two");
    await until("copy-objects", "two");
    await until("copy-files", "two");
    assert.ok((await post("/keys", { eu: true })).some((k: any) => k.key.startsWith("c2/")));
    const a = await until("abort", "two");
    assert.equal(a.done, true);
    assert.deepEqual(await post("/row", { id: "c2" }), { region: null, moving: null });
    assert.ok(!(await post("/keys", { eu: true })).some((k: any) => k.key.startsWith("c2/") || k.key.startsWith("mcp-staging/c2/")));
    const eu = await post("/dump", { id: "c2", eu: true });
    assert.deepEqual(eu.objects, []);
    assert.deepEqual(eu.kv, {});
    const old = await post("/dump", { id: "c2" });
    assert.deepEqual(old.rows, before2.rows);
    assert.deepEqual(old.kv, before2.kv);
    assert.ok(old.alarm !== null);
    assert.equal((await step("status", "two")).next, "preflight");
    // And it can be moved after all
    assert.equal((await step("preflight", "two")).ok, true);
  });

  await test("review fixes in workerd: a same-length write after the copy fails verify (checksum) and is copied again; an EU key that differs is copied again (copy-files runs again); the near numbers go on; a key written after the freeze stops delete-old until the EU copy has it", async () => {
    assert.equal((await step("preflight", "four")).ok, true);
    assert.equal((await step("drain", "four")).ready, true);
    const fz = await step("freeze", "four");
    assert.equal(fz.status, 200, JSON.stringify(fz));
    // must-fix 2: a region that didn't confirm the forget: freeze again (status says so) before anything else
    assert.match(fz.near.errors.join(" "), /weur: down/);
    assert.equal((await step("status", "four")).next, "freeze");
    const fz2 = await step("freeze", "four");
    assert.deepEqual(fz2.near, { regions: 1, errors: [] });
    await post("/clock", { add: WAIT + 1000 });
    await until("copy-company", "four");
    await until("copy-objects", "four");
    await until("copy-files", "four");
    // must-fix (review 6): the old object written after its page was copied
    await post("/poke", { id: "c4" });
    const v1 = await step("verify", "four");
    assert.equal(v1.status, 409, JSON.stringify(v1));
    assert.match(v1.error, /copied again next time\): checksums of document/);
    assert.equal((await step("status", "four")).next, "copy-company");
    await until("copy-company", "four");
    // An EU key with other bytes of the same length
    await post("/put-key", { eu: true, key: "c4/files/f1.txt", text: "FILE 1 OF C4" });
    const v2 = await step("verify", "four");
    assert.equal(v2.status, 409, JSON.stringify(v2));
    assert.match(v2.error, /R2 keys differ/);
    assert.equal((await step("status", "four")).next, "copy-files");
    const again = await until("copy-files", "four");
    assert.equal(again.skipped, 2, JSON.stringify(again));
    assert.equal((await until("verify", "four")).done, true);
    // A key written after verify, before the switch: not in the EU copy
    await post("/put-key", { key: "c4/files/late.txt", text: "late" });
    const sw = await step("switch", "four");
    assert.equal(sw.ok, true, JSON.stringify(sw));
    await until("rearm", "four");
    assert.equal((await step("status", "four")).done, true);
    // must-fix 2: the record numbers go on past the old copy's (7): a region still holding 7 takes the new one
    const eu = await post("/dump", { id: "c4", eu: true });
    assert.deepEqual(eu.rows.app_near.map((r: any) => [r.n, r.stamp, r.code, r.files]), [[8, "", null, null]]);
    assert.deepEqual(eu.rows.app_region, []);
    assert.equal(eu.rows.document.find((r: any) => r.id === 1).title, "doc X");
    // must-fix 3
    await post("/clock", { add: 25 * 3600_000 });
    const d = await step("delete-old", "four");
    assert.equal(d.status, 409, JSON.stringify(d));
    assert.match(d.error, /written after the freeze.*c4\/files\/late\.txt/);
    assert.ok((await post("/keys")).some((k: any) => k.key === "c4/files/f0.txt"), "nothing deleted");
    await post("/put-key", { eu: true, key: "c4/files/late.txt", text: "late" });
    await until("delete-old", "four");
    assert.ok(!(await post("/keys")).some((k: any) => k.key.startsWith("c4/")));
  });

  await test("an app's object: the wrapper's export into its copy, page by page, stopped and resumed from the saved cursor; the counts the same", async () => {
    const r = await post("/object");
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.first.done, false);
    assert.equal(r.second.done, true);
    assert.ok(r.saves >= 3, `saves ${r.saves}`);
    assert.deepEqual(r.copy, r.old);
    assert.equal(r.old.tables.item.rows, 300);
    assert.equal(r.old.kv, 2);
  });
} finally {
  await mf.dispose();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
