// Companies in the EU (company-region.ts, region-files.ts, company-place.ts;
// research/eu-region.md), in Node with D1 on SQLite (every migration) and
// fake namespaces and buckets:
// - the region list: one query per 30 s, one load at a time, an earlier copy
//   when D1 fails, a company's own row once; a move's region_moving_at stops
//   every call; never the default for an EU company (unreadable: an error)
// - companyDo: the EU id for an EU company, a stand-in stub that is no
//   thenable, fetch and RPC through it
// - a new company of a founder in Europe: its row says 'eu' before the
//   object's first get, which is of the EU id; elsewhere as before; the
//   region through the trash and back
// - env.FILES: each key in its company's bucket, a delete split, a deleted
//   company's folder emptied in both
// - the source: no other way to a company's object, every entry point routes
//   its files, FILES_EU nowhere else, wrangler.json binds it in the EU
//
// Run: node scripts/check.mjs company-region (also in files)
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CompanyMovingError, REGION_LIST_TTL_MS, companyDo, companyRegion, resetCompanyRegions } from "../src/platform/company-region";
import { newCompanyObject, regionForPlace } from "../src/platform/company-place";
import { companyOfR2Key, filesEverywhere, regionEnv } from "../src/platform/region-files";
import { createCompanyRecord } from "../src/platform/companies";
import { deleteFilesUnder } from "../src/capabilities/files/files";
import { hostStub } from "../src/capabilities/hosting/app-host";

const ROOT = process.env.OP_ROOT || process.cwd();

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}

// ---------- D1 on SQLite, counting the region queries ----------

function world() {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
  const seen = { list: 0, one: 0, fail: null as null | RegExp };
  const conv = (v: unknown) => (typeof v === "boolean" ? (v ? 1 : 0) : v === undefined ? null : v);
  const stmt = (q: string, args: any[] = []): any => {
    const check = () => {
      if (/region IS NOT NULL OR region_moving_at IS NOT NULL/.test(q)) seen.list++;
      if (/json_extract\(company, '\$\.region'\)/.test(q)) seen.one++;
      if (seen.fail?.test(q)) throw new Error("D1 is down");
    };
    return {
      bind: (...a: unknown[]) => stmt(q, a.map(conv)),
      first: async (col?: string) => {
        check();
        const r = (db.prepare(q).all(...args) as any[])[0];
        return r ? (col ? r[col] : { ...r }) : null;
      },
      all: async () => {
        check();
        return { results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: {} };
      },
      run: async () => {
        check();
        const r = db.prepare(q).run(...args);
        return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
      },
      _exec: () => {
        if (/^\s*(UPDATE|INSERT|DELETE)/i.test(q) && !/\bRETURNING\b/i.test(q)) {
          const r = db.prepare(q).run(...args);
          return { results: [], meta: { changes: Number(r.changes), last_row_id: 0 } };
        }
        return { results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), meta: {} };
      }
    };
  };
  const DB = {
    prepare: (q: string) => stmt(q),
    batch: async (list: any[]) => {
      db.exec("BEGIN");
      try {
        const out = list.map((s) => s._exec());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    exec: async (q: string) => db.exec(q)
  } as unknown as D1Database;
  const run = (sql: string, ...a: any[]) => void db.prepare(sql).run(...a);
  const now = new Date().toISOString();
  run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, country) VALUES ('u1', 'Ada', 'ada@example.com', 1, ?, ?, 'NL'), ('u2', 'Bo', 'bo@example.com', 1, ?, ?, 'US')`, now, now, now, now);
  const company = (id: string, region: string | null = null, moving: string | null = null) =>
    run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active, region, region_moving_at) VALUES (?, 'u1', ?, ?, 'manual', ?, 1, ?, ?)`, id, id, id, now, region, moving);
  return { db, DB, seen, run, company };
}

// ---------- Fake namespaces: each id says its jurisdiction ----------

type Call = { ns: "default" | "eu"; name: string; method: string; args: unknown[] };
function namespace() {
  const calls: Call[] = [];
  const gets: { ns: "default" | "eu"; name: string; hint?: string }[] = [];
  const stubOf = (ns: "default" | "eu", name: string) =>
    new Proxy(
      {},
      {
        get: (_, method) =>
          typeof method !== "string" || method === "then"
            ? undefined
            : async (...args: unknown[]) => {
                calls.push({ ns, name, method, args });
                if (method === "fetch") return new Response(`${ns}:${name}:${new URL((args[0] as Request).url).pathname}`);
                if (method === "echo") return { ns, name, args };
                if (method === "boom") throw new Error("from the object");
                return null;
              }
      }
    );
  const view = (ns: "default" | "eu"): any => ({
    idFromName: (name: string) => ({ name, jurisdiction: ns === "eu" ? "eu" : undefined, toString: () => `${ns}:${name}` }),
    // (as Cloudflare's: any view of the namespace gets an EU id's object)
    get: (id: { name: string; jurisdiction?: string }, o?: { locationHint?: string }) => {
      const where = id.jurisdiction === "eu" ? "eu" : "default";
      gets.push({ ns: where, name: id.name, ...(o?.locationHint ? { hint: o.locationHint } : {}) });
      return stubOf(where, id.name);
    },
    jurisdiction: (j: string) => {
      assert.equal(j, "eu");
      return view("eu");
    }
  });
  return { ns: view("default") as DurableObjectNamespace, calls, gets };
}

/** Time moves on by itself only when a test says so */
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;
const later = (ms: number) => void (offset += ms);

// ---------- The region list ----------

await test("one list per 30 s and one load at a time, whatever the companies asked; a company's own row once", async () => {
  resetCompanyRegions();
  const w = world();
  w.company("a");
  w.company("b");
  w.company("e", "eu");
  const env = { DB: w.DB };
  const got = await Promise.all(["a", "b", "e", "a", "e"].map((id) => companyRegion(env, id)));
  assert.deepEqual(got, [null, null, "eu", null, "eu"]);
  assert.equal(w.seen.list, 1, "one list for five calls at once");
  // a and b: their rows, read once each (an EU one is on the list)
  for (let i = 0; i < 5; i++) await companyRegion(env, "a");
  assert.equal(w.seen.list, 1);
  const ones = w.seen.one;
  assert.equal(ones, 3, "a, b and e read once each (the list wasn't there yet)");
  await companyRegion(env, "b");
  assert.equal(w.seen.one, ones, "known now: no more reads");
  later(REGION_LIST_TTL_MS + 1);
  assert.equal(await companyRegion(env, "a"), null);
  assert.equal(w.seen.list, 2, "older than 30 s: read again");
  assert.equal(w.seen.one, ones);
});

await test("a move: region_moving_at stops every call, also of a company known as default; the flip sends it to the EU", async () => {
  resetCompanyRegions();
  const w = world();
  w.company("a");
  const env = { DB: w.DB };
  assert.equal(await companyRegion(env, "a"), null);
  w.run(`UPDATE "company" SET region_moving_at = ? WHERE id = 'a'`, new Date().toISOString());
  // Within 30 s the list it had still says nothing
  assert.equal(await companyRegion(env, "a"), null);
  later(REGION_LIST_TTL_MS + 1);
  await assert.rejects(companyRegion(env, "a"), (e: Error) => e instanceof CompanyMovingError && /being moved to another region right now\. Try again in a minute\./.test(e.message));
  w.run(`UPDATE "company" SET region = 'eu', region_moving_at = NULL WHERE id = 'a'`);
  later(REGION_LIST_TTL_MS + 1);
  assert.equal(await companyRegion(env, "a"), "eu");
});

await test("never the default for an EU company: no list and none before, or its row unreadable: an error, not a guess", async () => {
  resetCompanyRegions();
  const w = world();
  w.company("e", "eu");
  w.company("d");
  const env = { DB: w.DB };
  w.seen.fail = /./;
  await assert.rejects(companyRegion(env, "e"), /company regions can't be read: D1 is down/);
  await assert.rejects(companyRegion(env, "d"), /can't be read/);
  w.seen.fail = null;
  assert.equal(await companyRegion(env, "e"), "eu");
  // An earlier list: used when D1 fails (e is on it)
  later(REGION_LIST_TTL_MS + 1);
  w.seen.fail = /region IS NOT NULL/;
  assert.equal(await companyRegion(env, "e"), "eu");
  // ... but a company it doesn't know needs its row
  w.seen.fail = /./;
  await assert.rejects(companyRegion(env, "d"), /can't be read/);
  w.seen.fail = null;
  // An unknown region: an error too
  w.run(`UPDATE "company" SET region = 'mars' WHERE id = 'e'`);
  later(REGION_LIST_TTL_MS + 1);
  await assert.rejects(companyRegion(env, "e"), /unknown region "mars"/);
});

await test("before migration 0188 (no column): every company is in the default region", async () => {
  resetCompanyRegions();
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE "company" (id TEXT PRIMARY KEY); CREATE TABLE company_trash (company_id TEXT PRIMARY KEY, company TEXT); INSERT INTO company VALUES ('a')`);
  const DB = { prepare: (q: string) => ({ bind: () => ({ first: async () => db.prepare(q).all()[0] ?? null }), all: async () => ({ results: db.prepare(q).all() }) }) } as any;
  assert.equal(await companyRegion({ DB }, "a"), null);
});

// ---------- companyDo ----------

await test("companyDo: an EU company's object by its EU id, a default one's as before; fetch and RPC through a stub that is no thenable", async () => {
  resetCompanyRegions();
  const w = world();
  w.company("e", "eu");
  w.company("d");
  const f = namespace();
  const env = { DB: w.DB, COMPANY_DO: f.ns };
  const e = companyDo(env, "e");
  assert.equal((e as any).then, undefined, "then is undefined");
  assert.equal(await e, e, "awaiting the stub gives the stub");
  assert.equal(await (await e.fetch(new Request("https://do/init", { method: "POST" }))).text(), "eu:e:/init");
  assert.deepEqual(await (e as any).echo(1, { x: 2 }), { ns: "eu", name: "e", args: [1, { x: 2 }] });
  await assert.rejects((e as any).boom(), /from the object/);
  assert.deepEqual(await (companyDo(env, "d") as any).echo("y"), { ns: "default", name: "d", args: ["y"] });
  assert.deepEqual(f.gets.map((g) => `${g.ns}:${g.name}`), ["eu:e", "default:d"], "one get per stub, each in its own region");
  // A company being moved: every method fails, nothing reaches either object
  w.run(`UPDATE "company" SET region_moving_at = 'now' WHERE id = 'd'`);
  later(REGION_LIST_TTL_MS + 1);
  const before = f.calls.length;
  await assert.rejects((companyDo(env, "d") as any).echo(), CompanyMovingError);
  await assert.rejects(companyDo(env, "d").fetch("https://do/x"), CompanyMovingError);
  assert.equal(f.calls.length, before);
});

await test("companyDo: a namespace that can't be in the EU (a test's fake, workerd on this machine) is used as it is, without D1", async () => {
  const plain = { idFromName: (n: string) => n, get: (id: string) => ({ who: id }) } as any;
  assert.deepEqual(companyDo({ DB: undefined as any, COMPANY_DO: plain }, "x"), { who: "x" });
  const workerd = { ...plain, jurisdiction: () => { throw new Error("Jurisdiction restrictions are not implemented in workerd."); } } as any;
  assert.deepEqual(companyDo({ DB: undefined as any, COMPANY_DO: workerd }, "x"), { who: "x" });
  assert.equal(regionForPlace(workerd, "weur"), null);
  // Any other error of jurisdiction() isn't taken as "can't"
  const odd = { ...plain, jurisdiction: () => { throw new Error("something else"); } } as any;
  assert.throws(() => companyDo({ DB: undefined as any, COMPANY_DO: odd }, "x"), /something else/);
});

// ---------- New companies ----------

await test("a founder in Europe: the row says 'eu' before the first get, of the EU id; a founder in the US as before, with no region", async () => {
  resetCompanyRegions();
  const w = world();
  const f = namespace();
  // The object's first get sees the row as it is then
  const rowAtGet: (string | null)[] = [];
  const get = f.ns.get.bind(f.ns);
  const eu = (f.ns as any).jurisdiction("eu");
  const euGet = eu.get.bind(eu);
  const regionNow = (name: string) => ((w.db.prepare(`SELECT region FROM "company" WHERE id = ?`).get(name) as any)?.region ?? null);
  (f.ns as any).get = (id: any, o: any) => (rowAtGet.push(regionNow(id.name)), get(id, o));
  eu.get = (id: any, o: any) => (rowAtGet.push(regionNow(id.name)), euGet(id, o));
  (f.ns as any).jurisdiction = () => eu;
  const env = { DB: w.DB, COMPANY_DO: f.ns } as any;
  const made = await createCompanyRecord(env, { id: "u1", email: "ada@example.com", name: "Ada" } as any, "describe", "A bakery in Utrecht");
  assert.equal(regionNow(made.id), "eu");
  assert.deepEqual(f.gets[0], { ns: "eu", name: made.id }, "the EU id, no hint");
  assert.equal(rowAtGet[0], "eu", "the row said it before the get");
  assert.equal(f.calls[0].ns, "eu");
  assert.equal(await companyRegion(env, made.id), "eu");
  const us = await createCompanyRecord(env, { id: "u2", email: "bo@example.com", name: "Bo" } as any, "describe", "A shop in Ohio");
  assert.equal(regionNow(us.id), null);
  assert.deepEqual(f.gets[1], { ns: "default", name: us.id });
  // Europe's other half too; the rest of the world not
  assert.equal(regionForPlace(f.ns, "eeur"), "eu");
  for (const p of ["wnam", "enam", "apac", "oc", "me", "afr", undefined] as const) assert.equal(regionForPlace(f.ns, p), null, String(p));
  assert.deepEqual((newCompanyObject({ COMPANY_DO: f.ns }, "z", "apac"), f.gets.at(-1)), { ns: "default", name: "z", hint: "apac" });
});

await test("the trash keeps the region: a deleted EU company's object is still its EU one, and a restore brings the row back with it", async () => {
  resetCompanyRegions();
  const w = world();
  w.company("e", "eu");
  const f = namespace();
  const env = { DB: w.DB, COMPANY_DO: f.ns } as any;
  const { trashCompany, restoreCompany } = await import("../src/platform/company-trash");
  const out = await trashCompany(env, { companyId: "e", userId: "u1", via: "test" });
  assert.ok(!("gone" in out));
  assert.equal(w.db.prepare(`SELECT COUNT(*) AS n FROM "company" WHERE id = 'e'`).get()!.n, 0);
  assert.equal(JSON.parse((w.db.prepare(`SELECT company FROM company_trash WHERE company_id = 'e'`).get() as any).company).region, "eu");
  resetCompanyRegions();
  assert.equal(await companyRegion(env, "e"), "eu", "in the trash: from its row there");
  assert.ok(f.calls.length > 0 && f.calls.every((c) => c.ns === "eu"), "the trash's calls went to the EU object");
  const back = await restoreCompany(env, "e", "u1", "test");
  assert.ok(!("error" in back), JSON.stringify(back));
  assert.equal((w.db.prepare(`SELECT region FROM "company" WHERE id = 'e'`).get() as any).region, "eu");
  assert.ok(f.calls.every((c) => c.ns === "eu"));
});

// ---------- Apps' objects ----------

await test("an app's object: in the EU jurisdiction of APP_HOST when its spec says so, else as before", () => {
  const calls: string[] = [];
  const view = (j: string): any => ({ idFromName: (n: string) => `${j}|${n}`, get: (id: string) => (calls.push(id), {}), jurisdiction: () => view("eu") });
  hostStub({ APP_HOST: view("default") } as any, { companyId: "c", key: "shop", env: "production", region: "eu" }, "App", "main");
  hostStub({ APP_HOST: view("default") } as any, { companyId: "c", key: "shop", env: "production" }, "App", "main");
  assert.deepEqual(calls, ["eu|c:shop:production:App:main", "default|c:shop:production:App:main"]);
});

// ---------- Files ----------

function bucket(label: string) {
  const objects = new Map<string, string>();
  const ops: string[] = [];
  const b = {
    objects,
    ops,
    head: async (k: string) => (ops.push(`head ${k}`), objects.has(k) ? { key: k } : null),
    get: async (k: string) => (ops.push(`get ${k}`), objects.has(k) ? { key: k, text: async () => objects.get(k) } : null),
    put: async (k: string, v: string) => (ops.push(`put ${k}`), objects.set(k, v), { key: k }),
    delete: async (ks: string | string[]) => void (ops.push(`delete ${[ks].flat().join(",")}`), [ks].flat().forEach((k) => objects.delete(k))),
    list: async (o: { prefix?: string } = {}) => (ops.push(`list ${o.prefix ?? ""}`), { objects: [...objects.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((key) => ({ key, uploaded: new Date(0), size: 1 })), truncated: false })
  };
  return { label, b: b as unknown as R2Bucket & typeof b };
}

await test("whose a key is: a company's folder, its staged uploads; account exports, the status probe and old staging are no company's", () => {
  assert.equal(companyOfR2Key("c-1/files/a.pdf"), "c-1");
  assert.equal(companyOfR2Key("c-1/apps/shop/production/r2/media/x"), "c-1");
  assert.equal(companyOfR2Key("c-1/"), "c-1");
  assert.equal(companyOfR2Key("mcp-staging/c-1/0b7e"), "c-1");
  assert.equal(companyOfR2Key("mcp-staging/0b7e"), null);
  assert.equal(companyOfR2Key("mcp-staging/"), null);
  assert.equal(companyOfR2Key("account-exports/ab12/x.json"), null);
  assert.equal(companyOfR2Key("status/probe"), null);
  assert.equal(companyOfR2Key(""), null);
  assert.equal(companyOfR2Key("no-slash"), null);
});

await test("env.FILES after regionEnv: each key in its company's bucket, deletes split, other keys in the default; the same env for the same env", async () => {
  resetCompanyRegions();
  const w = world();
  w.company("e", "eu");
  w.company("d");
  const def = bucket("default"), eu = bucket("eu");
  const raw = { DB: w.DB, FILES: def.b, FILES_EU: eu.b } as any;
  const env = regionEnv(raw);
  assert.equal(regionEnv(raw), env, "memoized");
  assert.equal(regionEnv(env), env, "never routed twice");
  assert.equal(regionEnv({ DB: w.DB, FILES: def.b }).FILES, def.b, "without FILES_EU: as it is");
  await env.FILES.put("e/files/a.txt", "A");
  await env.FILES.put("d/files/b.txt", "B");
  await env.FILES.put("mcp-staging/e/u1", "S");
  await env.FILES.put("account-exports/h/x.json", "X");
  assert.deepEqual([...eu.b.objects.keys()].sort(), ["e/files/a.txt", "mcp-staging/e/u1"]);
  assert.deepEqual([...def.b.objects.keys()].sort(), ["account-exports/h/x.json", "d/files/b.txt"]);
  assert.equal(await (await env.FILES.get("e/files/a.txt"))!.text(), "A");
  assert.ok(await env.FILES.head("d/files/b.txt"));
  assert.deepEqual((await env.FILES.list({ prefix: "e/files/" })).objects.map((o) => o.key), ["e/files/a.txt"]);
  await env.FILES.delete(["e/files/a.txt", "d/files/b.txt"]);
  assert.equal(eu.b.objects.has("e/files/a.txt"), false);
  assert.equal(def.b.objects.has("d/files/b.txt"), false);
  assert.ok(eu.b.ops.includes("delete e/files/a.txt") && def.b.ops.includes("delete d/files/b.txt"), "one delete per bucket");
  // A company being moved: its files wait too
  w.run(`UPDATE "company" SET region_moving_at = 'now' WHERE id = 'd'`);
  later(REGION_LIST_TTL_MS + 1);
  await assert.rejects(env.FILES.put("d/files/c.txt", "C"), CompanyMovingError);
  assert.deepEqual(filesEverywhere(env.FILES), [def.b, eu.b]);
  assert.deepEqual(filesEverywhere(def.b), [def.b]);
});

await test("a deleted EU company's folder (its row gone) is emptied in both buckets", async () => {
  resetCompanyRegions();
  const w = world();
  const def = bucket("default"), eu = bucket("eu");
  const env = regionEnv({ DB: w.DB, FILES: def.b, FILES_EU: eu.b } as any);
  eu.b.objects.set("gone/files/a.txt", "A");
  eu.b.objects.set("gone/apps/x/production/b", "B");
  def.b.objects.set("gone/files/old.txt", "O");
  def.b.objects.set("other/files/keep.txt", "K");
  const out = await deleteFilesUnder(env, "gone/");
  assert.deepEqual(out, { deleted: 3, done: true });
  assert.equal(eu.b.objects.size, 0);
  assert.deepEqual([...def.b.objects.keys()], ["other/files/keep.txt"]);
});

// ---------- The source ----------

const walk = (dir: string): string[] =>
  readdirSync(join(ROOT, dir)).flatMap((f) => {
    const p = join(dir, f);
    return statSync(join(ROOT, p)).isDirectory() ? walk(p) : /\.ts$/.test(f) ? [p] : [];
  });
const SRC = walk("src").filter((f) => !f.includes("/runtimes/") && !f.includes("/vendor/"));
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");

await test("no other way to a company's object: COMPANY_DO's get, idFromName and the like only in company-region.ts (and the first get in company-place.ts)", () => {
  const bad: string[] = [];
  for (const f of SRC) {
    if (f === "src/platform/company-region.ts") continue;
    if (f === "src/platform/company-place.ts") {
      assert.equal(read(f).match(/COMPANY_DO\.get\(/g)?.length, 3, "company-place.ts: only newCompanyObject's first get");
      continue;
    }
    read(f)
      .split("\n")
      .forEach((l, i) => {
        const code = l.replace(/\/\/.*$/, "");
        const direct = /COMPANY_DO\??\.(get|idFromName|idFromString|getByName|newUniqueId|jurisdiction)\b/.test(code);
        const taken = /\{[^}]*\bCOMPANY_DO\b[^}:]*\}\s*=/.test(code) || /=\s*[\w.?]*\.COMPANY_DO\s*;/.test(code);
        if (direct || taken) bad.push(`${f}:${i + 1}: ${l.trim().slice(0, 140)}`);
      });
  }
  assert.deepEqual(bad, [], "use companyDo(env, companyId) (company-region.ts)");
});

await test("apps' objects and runners in their company's region: APP_HOST, APP_CRON and APP_IMPORT only through inRegion", () => {
  const bad: string[] = [];
  for (const f of SRC)
    read(f)
      .split("\n")
      .forEach((l, i) => {
        if (/\b(APP_HOST|APP_CRON|APP_IMPORT)!?\??\.(get|idFromName|idFromString|getByName|newUniqueId)\b/.test(l.replace(/\/\/.*$/, ""))) bad.push(`${f}:${i + 1}: ${l.trim().slice(0, 140)}`);
      });
  assert.deepEqual(bad, []);
  assert.match(read("src/capabilities/hosting/app-host.ts"), /const ns = inRegion\(env\.APP_HOST, spec\.region\);/);
});

await test("every entry point routes env.FILES (regionEnv), and FILES_EU is read nowhere else", () => {
  const bad: string[] = [];
  for (const f of SRC) {
    const s = read(f);
    // (our classes: on Env; an app template's class in a string isn't one)
    for (const m of s.matchAll(/^export class (\w+) extends (DurableObject<Env>|WorkerEntrypoint<Env\b)[^{]*\{/gm)) {
      const start = m.index! + m[0].length;
      const end = s.indexOf("\n}\n", start);
      const at = s.indexOf("\n  constructor(", start);
      const ctor = at >= 0 && at < end ? s.slice(at, at + 250) : "";
      if (!/regionEnv\(/.test(ctor)) bad.push(`${f}: ${m[1]} (a constructor with regionEnv(env) before or in super)`);
    }
    if (/FILES_EU/.test(s) && !["src/platform/region-files.ts", "src/platform/types.ts"].includes(f)) bad.push(`${f}: FILES_EU (only region-files.ts reads it)`);
  }
  const entry = read("src/entry.ts");
  assert.match(entry, /async fetch\(request: Request, env: Env, ctx: ExecutionContext\): Promise<Response> \{[\s\S]{0,300}env = regionEnv\(env\);/);
  assert.match(entry, /worker\.scheduled\(controller, regionEnv\(env\), ctx\)/);
  assert.match(entry, /worker\.email\(message, regionEnv\(env\), ctx\)/);
  assert.deepEqual(bad, []);
});

await test("wrangler.json binds FILES_EU in the EU jurisdiction, in the top level (dev) and in production", () => {
  const c = JSON.parse(read("wrangler.json"));
  const eu = (list: any[]) => list.find((b) => b.binding === "FILES_EU");
  assert.deepEqual(eu(c.r2_buckets), { binding: "FILES_EU", bucket_name: "openpolsia-files-eu-dev", jurisdiction: "eu" });
  assert.deepEqual(eu(c.env.prod.r2_buckets), { binding: "FILES_EU", bucket_name: "openpolsia-files-eu", jurisdiction: "eu" });
});

Date.now = realNow;
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
