// Companies in the EU (company-region.ts, region-files.ts, company-place.ts;
// research/eu-region.md), in Node with D1 on SQLite (every migration) and
// fake namespaces and buckets:
// - the region list: one load at a time; older than 30 s used while a new
//   one is read in the background, older than 60 s waited for; 3 s a query,
//   5 s before the next after a failure (the list's; a row's after a
//   timeout or two failures in a row); the
//   colo's copy (Cache API) for a new isolate with D1 down, at most 30 s
//   old, never "no row" (a company made after would be split); a company's
//   own row once, no row for 5 s; a
//   move's region_moving_at stops every call; never the default for an EU
//   company (unreadable: an error); the object's own check (regionMismatch,
//   ObjectRegionCheck: not known is never done, a stray never ran /init
//   refuses; every way into CompanyDO through regionGate); one move wait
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
import {
  CompanyMovingError,
  ObjectRegionCheck,
  REGION_COPY_MAX_AGE_MS,
  REGION_LIST_MAX_AGE_MS,
  REGION_LIST_TTL_MS,
  REGION_MOVE_WAIT_MS,
  REGION_NO_ROW_MS,
  REGION_QUERY_TIMEOUT_MS,
  REGION_RETRY_MS,
  companyDo,
  companyHasRow,
  companyRegion,
  regionMismatch,
  resetCompanyRegions
} from "../src/platform/company-region";
import { euChoiceOpen, newCompanyObject, regionForPlace } from "../src/platform/company-place";
import { companyOfR2Key, exportsBucket, filesEverywhere, regionEnv } from "../src/platform/region-files";
import { createCompanyRecord } from "../src/platform/companies";
import { deleteFilesUnder } from "../src/capabilities/files/files";
import { hostStub } from "../src/capabilities/hosting/app-host";
import { CompanyDO } from "../src/platform/company-do";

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
  // hold: the query reads now and answers once gate is opened
  const seen = { list: 0, one: 0, fail: null as null | RegExp, hang: null as null | RegExp, hold: null as null | { re: RegExp; gate: Promise<void> } };
  const conv = (v: unknown) => (typeof v === "boolean" ? (v ? 1 : 0) : v === undefined ? null : v);
  const stmt = (q: string, args: any[] = []): any => {
    const check = () => {
      if (/region IS NOT NULL OR region_moving_at IS NOT NULL/.test(q)) seen.list++;
      if (/json_extract\(company, '\$\.region'\)/.test(q)) seen.one++;
      if (seen.fail?.test(q)) throw new Error("D1 is down");
    };
    const hang = () => (seen.hang?.test(q) ? new Promise<never>(() => {}) : null);
    const held = () => (seen.hold?.re.test(q) ? seen.hold.gate : null);
    return {
      bind: (...a: unknown[]) => stmt(q, a.map(conv)),
      first: async (col?: string) => {
        check();
        await hang();
        const r = (db.prepare(q).all(...args) as any[])[0];
        await held();
        return r ? (col ? r[col] : { ...r }) : null;
      },
      all: async () => {
        check();
        await hang();
        const results = (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r }));
        await held();
        return { results, success: true, meta: {} };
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

const tick = () => new Promise((r) => setTimeout(r, 0));
/** A Cache API of this colo, shared by its isolates */
function colo() {
  const kept = new Map<string, string>();
  (globalThis as any).caches = {
    default: {
      put: async (url: string, r: Response) => void kept.set(url, await r.text()),
      match: async (url: string) => (kept.has(url) ? new Response(kept.get(url)) : undefined)
    }
  };
  return kept;
}
const noColo = () => void delete (globalThis as any).caches;

await test("one list at a time, whatever the companies asked; a company's own row once; no D1 for a company known here", async () => {
  resetCompanyRegions();
  const w = world();
  w.company("a");
  w.company("b");
  w.company("e", "eu");
  const env = { DB: w.DB };
  const got = await Promise.all(["a", "b", "e", "a", "e"].map((id) => companyRegion(env, id)));
  assert.deepEqual(got, [null, null, "eu", null, "eu"]);
  assert.equal(w.seen.list, 1, "one list for five calls at once");
  assert.equal(w.seen.one, 3, "a, b and e read once each (the list wasn't there yet)");
  for (let i = 0; i < 5; i++) await companyRegion(env, "a");
  await companyRegion(env, "b");
  await companyRegion(env, "e");
  assert.deepEqual([w.seen.list, w.seen.one], [1, 3], "known now: no D1");
});

await test("older than 30 s: the call goes on with it while a new one is read in the background; even when D1 hangs", async () => {
  resetCompanyRegions();
  const w = world();
  w.company("a");
  const env = { DB: w.DB };
  await companyRegion(env, "a");
  w.run(`UPDATE "company" SET region_moving_at = 'now' WHERE id = 'a'`);
  later(REGION_LIST_TTL_MS + 1);
  w.seen.hang = /region IS NOT NULL/;
  const t = realNow();
  assert.equal(await companyRegion(env, "a"), null, "the list it had, at once");
  assert.ok(realNow() - t < 500, "didn't wait for D1");
  assert.equal(w.seen.list, 2, "a new one asked");
  w.seen.hang = null;
  // The next try, once the hung one gave up: in the background again
  await new Promise((r) => setTimeout(r, REGION_QUERY_TIMEOUT_MS + 100));
  later(REGION_RETRY_MS + 1);
  assert.equal(await companyRegion(env, "a"), null);
  await tick();
  await assert.rejects(companyRegion(env, "a"), CompanyMovingError, "the new list, read in the background");
});

await test("a move: region_moving_at stops every call, also of a company known as default, within 60 s (the call waits for a list that old); the flip sends it to the EU", async () => {
  resetCompanyRegions();
  const w = world();
  w.company("a");
  const env = { DB: w.DB };
  assert.equal(await companyRegion(env, "a"), null);
  w.run(`UPDATE "company" SET region_moving_at = ? WHERE id = 'a'`, new Date().toISOString());
  assert.equal(await companyRegion(env, "a"), null, "within 30 s the list it had still says nothing");
  later(REGION_LIST_MAX_AGE_MS + 1);
  await assert.rejects(companyRegion(env, "a"), (e: Error) => e instanceof CompanyMovingError && /being moved to another region right now\. Try again in a minute\./.test(e.message));
  w.run(`UPDATE "company" SET region = 'eu', region_moving_at = NULL WHERE id = 'a'`);
  later(REGION_LIST_MAX_AGE_MS + 1);
  assert.equal(await companyRegion(env, "a"), "eu");
});

await test("a query that hangs: 3 s, then the row alone; after a failed list, 5 s before the next try", async () => {
  resetCompanyRegions();
  const w = world();
  w.company("e", "eu");
  w.company("d");
  const env = { DB: w.DB };
  w.seen.hang = /region IS NOT NULL/;
  const t = realNow();
  assert.equal(await companyRegion(env, "e"), "eu", "its row says it");
  const took = realNow() - t;
  assert.ok(took >= REGION_QUERY_TIMEOUT_MS - 50 && took < REGION_QUERY_TIMEOUT_MS + 1000, `waited ${took} ms`);
  assert.equal(w.seen.list, 1);
  // Within 5 s: no list query, rows only, no waiting
  const t2 = realNow();
  assert.equal(await companyRegion(env, "d"), null);
  assert.equal(await companyRegion(env, "e"), "eu", "its row again (only default ones are kept)");
  assert.ok(realNow() - t2 < 500);
  assert.equal(w.seen.list, 1, "backing off");
  w.seen.hang = null;
  later(REGION_RETRY_MS + 1);
  assert.equal(await companyRegion(env, "e"), "eu");
  assert.equal(w.seen.list, 2, "tried again after 5 s");
});

await test("never the default for an EU company: D1 down in a new isolate with no copy, or its row unreadable: an error, not a guess", async () => {
  resetCompanyRegions();
  noColo();
  const w = world();
  w.company("e", "eu");
  w.company("d");
  const env = { DB: w.DB };
  w.seen.fail = /./;
  await assert.rejects(companyRegion(env, "e"), /company regions can't be read: D1 is down/);
  await assert.rejects(companyRegion(env, "d"), /can't be read/);
  w.seen.fail = null;
  later(REGION_RETRY_MS + 1);
  assert.equal(await companyRegion(env, "e"), "eu");
  // An earlier list: used when D1 fails (e is on it)
  later(REGION_LIST_MAX_AGE_MS + 1);
  w.seen.fail = /region IS NOT NULL/;
  assert.equal(await companyRegion(env, "e"), "eu");
  // ... but a company it doesn't know needs its row
  w.seen.fail = /./;
  await assert.rejects(companyRegion(env, "d"), /can't be read/);
  w.seen.fail = null;
  // An unknown region: an error too
  w.run(`UPDATE "company" SET region = 'mars' WHERE id = 'e'`);
  later(REGION_LIST_MAX_AGE_MS + REGION_RETRY_MS + 1);
  await assert.rejects(companyRegion(env, "e"), /unknown region "mars"/);
});

await test("D1 down in a new isolate: the copy this colo's other isolates read (the list; a default row); no row and a company not in it: an error", async () => {
  resetCompanyRegions();
  const kept = colo();
  const w = world();
  w.company("e", "eu");
  w.company("d");
  const env = { DB: w.DB };
  // Another isolate read them
  assert.deepEqual([await companyRegion(env, "e"), await companyRegion(env, "d"), await companyRegion(env, "uploads")], ["eu", null, null]);
  await tick();
  assert.deepEqual([...kept.keys()].map((k) => new URL(k).pathname).sort(), ["/c/d", "/list"], "the list and d's default; no row isn't copied");
  w.company("n");
  // This one is new, and D1 is down
  resetCompanyRegions();
  w.seen.fail = /./;
  assert.equal(await companyRegion(env, "e"), "eu", "the list's copy");
  assert.equal(await companyRegion(env, "d"), null, "known default in this colo");
  await assert.rejects(companyHasRow(env, "uploads"), /can't be read/, "no row isn't copied: no guess");
  await assert.rejects(companyRegion(env, "n"), /can't be read/, "never read here: no guess");
  w.seen.fail = null;
  noColo();
});

await test("no row, then the company is made in the EU: never the default from the colo's copy (it has none), and in this isolate only for 5 s", async () => {
  resetCompanyRegions();
  const kept = colo();
  const w = world();
  const env = { DB: w.DB };
  assert.equal(await companyHasRow(env, "x"), false);
  await tick();
  assert.ok(![...kept.keys()].some((k) => k.endsWith("/c/x")), "no copy of no row");
  w.company("x", "eu");
  // In this isolate: "no row" counts 5 s at most, then its row is read again
  later(REGION_NO_ROW_MS + 1);
  assert.equal(await companyRegion(env, "x"), "eu", "read again after 5 s");
  // A new isolate in this colo with D1 down: an error, never the default
  resetCompanyRegions();
  assert.equal(await companyHasRow(env, "y"), false, "another isolate: no row yet");
  await tick();
  w.company("y", "eu");
  resetCompanyRegions();
  w.seen.fail = /./;
  await assert.rejects(companyRegion(env, "y"), /can't be read/, "the list's copy is from before y; no 'no row' copy to give");
  w.seen.fail = null;
  noColo();
});

await test("a move and its flip, D1 down in a new isolate: a copy from before the move is not used once the move goes on; one read after says moving, then eu", async () => {
  assert.ok(REGION_COPY_MAX_AGE_MS + REGION_QUERY_TIMEOUT_MS < REGION_MOVE_WAIT_MS, "a copy (and the query it came from) well within a move's wait");
  assert.ok(REGION_LIST_MAX_AGE_MS + REGION_QUERY_TIMEOUT_MS < REGION_MOVE_WAIT_MS, "a list (and its query) within a move's wait");
  assert.match(readFileSync(join(ROOT, "research/eu-region.md"), "utf8"), /Set `region_moving_at`; wait `REGION_MOVE_WAIT_MS`/, "the move's plan waits the one constant");
  resetCompanyRegions();
  colo();
  const w = world();
  w.company("d");
  const env = { DB: w.DB };
  assert.equal(await companyRegion(env, "d"), null, "read before the move: copied as default, and a list without it");
  await tick();
  // The move starts and waits (60 s + 3 s); a new isolate with D1 down then
  w.run(`UPDATE "company" SET region_moving_at = 'now' WHERE id = 'd'`);
  later(REGION_MOVE_WAIT_MS);
  resetCompanyRegions();
  w.seen.fail = /./;
  await assert.rejects(companyRegion(env, "d"), (e: Error) => !(e instanceof CompanyMovingError) && /can't be read/.test(e.message), "the copies from before the move: too old");
  // Another isolate of the colo reads D1 during the move: its copy says moving
  w.seen.fail = null;
  resetCompanyRegions();
  await assert.rejects(companyRegion(env, "d"), CompanyMovingError);
  await tick();
  resetCompanyRegions();
  w.seen.fail = /./;
  await assert.rejects(companyRegion(env, "d"), CompanyMovingError, "the copy says moving");
  // The flip, after a wait of the same length
  w.seen.fail = null;
  w.run(`UPDATE "company" SET region = 'eu', region_moving_at = NULL WHERE id = 'd'`);
  later(REGION_MOVE_WAIT_MS);
  resetCompanyRegions();
  w.seen.fail = /./;
  await assert.rejects(companyRegion(env, "d"), (e: Error) => !(e instanceof CompanyMovingError) && /can't be read/.test(e.message), "the copy from the move: too old");
  w.seen.fail = null;
  resetCompanyRegions();
  assert.equal(await companyRegion(env, "d"), "eu");
  await tick();
  resetCompanyRegions();
  w.seen.fail = /./;
  assert.equal(await companyRegion(env, "d"), "eu", "the copy after the flip");
  // Just within the copy's life, still used; just over, not
  later(REGION_COPY_MAX_AGE_MS - 1000);
  resetCompanyRegions();
  assert.equal(await companyRegion(env, "d"), "eu");
  later(1001);
  resetCompanyRegions();
  await assert.rejects(companyRegion(env, "d"), /can't be read/);
  w.seen.fail = null;
  noColo();
});

await test("a row read that timed out: 5 s before the next row read (any company), the colo's copy or an error meanwhile; then D1 again", async () => {
  resetCompanyRegions();
  noColo();
  const w = world();
  w.company("a");
  w.company("b");
  const env = { DB: w.DB };
  await companyRegion(env, "a"); // the list is there
  w.seen.hang = /json_extract/;
  const t = realNow();
  await assert.rejects(companyRegion(env, "b"), /can't be read: company region: no answer in 3 s/);
  assert.ok(realNow() - t >= REGION_QUERY_TIMEOUT_MS - 50);
  const reads = w.seen.one;
  const t2 = realNow();
  await assert.rejects(companyRegion(env, "b"), /can't be read/);
  await assert.rejects(companyHasRow(env, "c"), /can't be read/);
  assert.ok(realNow() - t2 < 500, "no waiting while backing off");
  assert.equal(w.seen.one, reads, "no row read within 5 s");
  w.seen.hang = null;
  later(REGION_RETRY_MS + 1);
  assert.equal(await companyRegion(env, "b"), null, "read again after 5 s");
  assert.equal(w.seen.one, reads + 1);
});

await test("one passing row error doesn't back off (the next read goes to D1); two in a row do", async () => {
  resetCompanyRegions();
  noColo();
  const w = world();
  w.company("a");
  w.company("b");
  w.company("c");
  const env = { DB: w.DB };
  await companyRegion(env, "a"); // the list is there
  w.seen.fail = /json_extract/;
  await assert.rejects(companyRegion(env, "b"), /can't be read: D1 is down/);
  w.seen.fail = null;
  const reads = w.seen.one;
  assert.equal(await companyRegion(env, "b"), null, "read at once");
  assert.equal(w.seen.one, reads + 1);
  w.seen.fail = /json_extract/;
  await assert.rejects(companyRegion(env, "c"), /can't be read/);
  await assert.rejects(companyRegion(env, "c"), /can't be read/);
  w.seen.fail = null;
  const now = w.seen.one;
  await assert.rejects(companyRegion(env, "c"), /can't be read/, "backing off after two");
  assert.equal(w.seen.one, now);
  later(REGION_RETRY_MS + 1);
  assert.equal(await companyRegion(env, "c"), null);
});

await test("a copy is stamped with when its query began: a row moved while the read was under way is not given out as default past the copy's age from then", async () => {
  resetCompanyRegions();
  colo();
  const w = world();
  w.company("d");
  const env = { DB: w.DB };
  let open!: () => void;
  w.seen.hold = { re: /region/, gate: new Promise<void>((r) => (open = r)) };
  const asked = companyRegion(env, "d"); // the list and d's row: read, not answered
  await tick();
  w.run(`UPDATE "company" SET region_moving_at = 'now' WHERE id = 'd'`);
  later(20_000);
  open();
  assert.equal(await asked, null, "the answer read before the move");
  w.seen.hold = null;
  await tick();
  // A new isolate with D1 down: the copies count from the query's start
  later(REGION_COPY_MAX_AGE_MS - 20_000 - 1000);
  resetCompanyRegions();
  w.seen.fail = /./;
  assert.equal(await companyRegion(env, "d"), null, "still within the copy's age from the start");
  later(1001);
  resetCompanyRegions();
  await assert.rejects(companyRegion(env, "d"), (e: Error) => !(e instanceof CompanyMovingError) && /can't be read/.test(e.message), "past it: not used (stamped at the answer it would be for 20 s more)");
  w.seen.fail = null;
  noColo();
});

await test("an id without a row (uploads/..., a deleted company): no row for 5 s, then read again; the default for companyDo", async () => {
  resetCompanyRegions();
  const w = world();
  const env = { DB: w.DB };
  assert.equal(await companyHasRow(env, "uploads"), false);
  assert.equal(await companyRegion(env, "uploads"), null);
  const reads = w.seen.one;
  for (let i = 0; i < 3; i++) await companyRegion(env, "uploads");
  assert.equal(w.seen.one, reads, "remembered");
  w.company("uploads");
  later(REGION_NO_ROW_MS + 1);
  assert.equal(await companyHasRow(env, "uploads"), true, "read again after 5 s");
});

await test("the company's object checks itself: its id's region against its row; a mismatch refuses, can't read: no answer, moving: the move's error", async () => {
  resetCompanyRegions();
  const w = world();
  w.company("e", "eu");
  w.company("d");
  const env = { DB: w.DB };
  assert.equal(await regionMismatch(env, "e", "eu"), null);
  assert.equal(await regionMismatch(env, "d", null), null);
  assert.match((await regionMismatch(env, "e", null))!, /object \(e\) is in the default region, but the company is in the eu one: refused/);
  assert.match((await regionMismatch(env, "d", "eu"))!, /is in the eu region, but the company is in the default one/);
  assert.equal(await regionMismatch(env, "gone", "eu"), undefined, "no row: nothing to compare");
  resetCompanyRegions();
  w.seen.fail = /./;
  assert.equal(await regionMismatch(env, "e", null), undefined, "D1 down: asked again at the next start");
  w.seen.fail = null;
  w.run(`UPDATE "company" SET region_moving_at = 'now' WHERE id = 'd'`);
  resetCompanyRegions();
  await assert.rejects(regionMismatch(env, "d", null), CompanyMovingError);
  // CompanyDO asks it in ensureInit until it is done, of its stored id or its id's name
  const src = readFileSync(join(ROOT, "src/platform/company-do.ts"), "utf8");
  assert.match(src, /private async ensureInit\(alsoTrashed = false\) \{\n.*\n    await this\.regionGate\(\);/);
  assert.match(src, /const stored = \(await this\.ctx\.storage\.get\("companyId"\)\) as string \| undefined;/);
  assert.match(src, /await this\.regionCheck\.check\(this\.env, stored, this\.ctx\.id\.name, hasTables\);/);
  assert.match(src, /new ObjectRegionCheck\(this\.region\(\) \?\? null\)/);
  assert.match(src, /this\.regionChecked = this\.regionCheck\.done;/);
});

await test("the object's check while row reads back off (an object that ran /init): not known, so not done; 5 s later it checks again and a default object of an EU company refuses", async () => {
  resetCompanyRegions();
  noColo();
  const w = world();
  w.company("e");
  w.company("a");
  const env = { DB: w.DB };
  await companyRegion(env, "a"); // a list without e
  // e's row says eu now (the list doesn't yet), and row reads back off (a timeout)
  w.run(`UPDATE "company" SET region = 'eu' WHERE id = 'e'`);
  w.seen.hang = /json_extract/;
  await assert.rejects(companyRegion(env, "x"), /no answer in 3 s/);
  w.seen.hang = null;
  const stray = new ObjectRegionCheck(null);
  await stray.check(env, "e");
  assert.equal(stray.done, false, "backing off: not known, never done");
  await stray.check(env, "e");
  assert.equal(stray.done, false, "and not asked again within 5 s");
  later(REGION_RETRY_MS + 1);
  await assert.rejects(stray.check(env, "e"), /object \(e\) is in the default region, but the company is in the eu one: refused/);
  await assert.rejects(stray.check(env, "e"), /refused/, "every call");
  // Its own region: done, and not asked again
  const own = new ObjectRegionCheck("eu");
  await own.check(env, "e");
  assert.equal(own.done, true);
});

await test("a stray (never ran /init): refused while its region can't be known, also without a name; one in the right region is checked by its id's name and goes on", async () => {
  resetCompanyRegions();
  noColo();
  const w = world();
  w.company("e", "eu");
  w.company("d");
  const env = { DB: w.DB };
  await companyRegion(env, "d"); // a list (with e on it)
  const stray = new ObjectRegionCheck(null);
  await assert.rejects(stray.check(env, undefined, "gone"), /object \(gone\) never ran \/init and its region can't be checked now: refused/, "no row");
  await assert.rejects(stray.check(env, undefined, undefined), /\(no name\) never ran \/init/, "no name (a runtime without ctx.id.name)");
  await assert.rejects(stray.check(env, undefined, "e"), /is in the default region, but the company is in the eu one/);
  // D1 down, a company not known here: refused at once and on every call (no 5 s pass)
  resetCompanyRegions();
  w.seen.fail = /./;
  for (let i = 0; i < 2; i++) await assert.rejects(stray.check(env, undefined, "d"), /never ran \/init/);
  w.seen.fail = null;
  later(REGION_RETRY_MS + 1);
  const right = new ObjectRegionCheck(null);
  await right.check(env, undefined, "d");
  assert.equal(right.done, true, "the row agrees: a new company's object before /init");
});

await test("every way into CompanyDO checks its region first: a stray default object of an EU company refuses fileIndex (no table made), and the D1-down stray too", async () => {
  resetCompanyRegions();
  noColo();
  const w = world();
  w.company("e", "eu");
  const touched: string[] = [];
  // Its SQLite: which tables it holds (sqlite_master); anything else is a touch
  const sqlOf = (tables: string[]) => ({
    exec: (q: string) => {
      if (/FROM sqlite_master/.test(q)) return { toArray: () => tables.filter((t) => !t.startsWith("_cf_")).map(() => ({ 1: 1 })) };
      touched.push(q);
      throw new Error("sql touched");
    }
  });
  const stray = (name: string, tables: string[] = ["_cf_KV"]) =>
    Object.assign(Object.create(CompanyDO.prototype), {
      ctx: { id: { name, toString: () => "default:" + name }, storage: { sql: sqlOf(tables), get: async () => undefined }, waitUntil: () => {} },
      env: { DB: w.DB, COMPANY_DO: namespace().ns }
    }) as CompanyDO;
  const op = { op: "list", prefix: "e/" } as any;
  await assert.rejects(stray("e").fileIndex("e", op), /is in the default region, but the company is in the eu one: refused/);
  await assert.rejects(stray("e").companyMailEvent({ resendId: "r", what: "delivered", at: 1 }), /refused/);
  w.seen.fail = /./;
  resetCompanyRegions();
  await assert.rejects(stray("e").fileIndex("e", op), /never ran \/init/);
  assert.deepEqual(touched, [], "its storage untouched");
  // With tables of its own (data, no stored companyId): not a stray, goes on while D1 is down
  const holding = stray("d", ["_cf_KV", "document"]);
  await (holding as any).regionGate();
  assert.equal((holding as any).regionChecked, false, "not known: checked again later");
  await assert.rejects((stray("d") as any).regionGate(), /never ran \/init/, "Cloudflare's own _cf_ tables are no data");
  w.seen.fail = null;
});

await test("a destroyed object's alarm finishes its wipe without the region check (no row left, no companyId)", async () => {
  resetCompanyRegions();
  noColo();
  const w = world();
  w.seen.fail = /./;
  let wiped = 0;
  const o = Object.assign(Object.create(CompanyDO.prototype), {
    ctx: { id: { name: "gone", toString: () => "default:gone" }, storage: { get: async (k: string) => (k === "destroyed" ? true : undefined), sql: { exec: () => ({ toArray: () => [] }) } }, waitUntil: () => {} },
    env: { DB: w.DB, COMPANY_DO: namespace().ns },
    deleteEverything: async () => void wiped++
  }) as CompanyDO;
  Object.defineProperty(o, "apps", { value: { sweepObjects: async () => {}, sweepPending: () => false } });
  await o.alarm();
  assert.equal(wiped, 1, "wiped, not refused");
  await assert.rejects((o as any).regionGate(), /never ran \/init/, "every other way in is still refused");
  w.seen.fail = null;
});

await test("a stray with tables (data, no companyId) goes on while its region is unknown and checks again 5 s later; without tables it is refused", async () => {
  resetCompanyRegions();
  noColo();
  const w = world();
  w.company("e", "eu");
  const env = { DB: w.DB };
  w.seen.fail = /./;
  const holding = new ObjectRegionCheck(null);
  await holding.check(env, undefined, "e", true);
  assert.equal(holding.done, false);
  await holding.check(env, undefined, "e", true);
  w.seen.fail = null;
  later(REGION_RETRY_MS + 1);
  await assert.rejects(holding.check(env, undefined, "e", true), /is in the default region, but the company is in the eu one/, "checked again: the mismatch refuses");
  resetCompanyRegions(); // a new isolate, D1 down
  w.seen.fail = /./;
  await assert.rejects(new ObjectRegionCheck(null).check(env, undefined, "e", false), /never ran \/init/);
  w.seen.fail = null;
});

await test("a new company's object (never ran /init) reads its row from D1 itself, past the row back-off from another read's timeout; an object that ran /init still backs off", async () => {
  resetCompanyRegions();
  noColo();
  const w = world();
  w.company("a");
  const env = { DB: w.DB };
  await companyRegion(env, "a"); // a list
  w.seen.hang = /json_extract/;
  await assert.rejects(companyRegion(env, "x"), /no answer in 3 s/); // row reads back off now
  w.seen.hang = null;
  w.company("n", "eu"); // made just now: not on this isolate's list
  const reads = w.seen.one;
  const old = new ObjectRegionCheck("eu");
  await old.check(env, "n");
  assert.equal(old.done, false, "ran /init: backing off, not known yet");
  assert.equal(w.seen.one, reads, "no row read while backing off");
  const fresh = new ObjectRegionCheck("eu");
  await fresh.check(env, undefined, "n");
  assert.equal(fresh.done, true, "its /init isn't refused");
  assert.equal(w.seen.one, reads + 1, "read from D1 itself");
  // Still within the query's time
  w.seen.hang = /json_extract/;
  const t = realNow();
  await assert.rejects(new ObjectRegionCheck("eu").check(env, undefined, "m"), /never ran \/init/);
  assert.ok(realNow() - t < REGION_QUERY_TIMEOUT_MS + 1000);
  w.seen.hang = null;
});

await test("the source: regionGate is the first statement of each public method of CompanyDO (fetch and alarm too)", () => {
  const src = readFileSync(join(ROOT, "src/platform/company-do.ts"), "utf8");
  const cls = src.slice(src.indexOf("export class CompanyDO"));
  const heads = [...cls.matchAll(/\n  (?!private |protected |static |get |set )(async )?([A-Za-z_]\w*)\s*(<[^>]*>)?\(/g)].filter((m) => m[2] !== "constructor");
  assert.ok(heads.length > 80, `${heads.length} methods found`);
  const bad: string[] = [];
  for (const m of heads) {
    // The body: after the parameters (balanced parentheses) and the return type, the first "{" that ends a line
    let i = m.index! + m[0].length;
    for (let depth = 1; depth; i++) depth += cls[i] === "(" ? 1 : cls[i] === ")" ? -1 : 0;
    for (let d = 0; !(cls[i] === "{" && cls[i + 1] === "\n" && d === 0); i++) d += cls[i] === "{" ? 1 : cls[i] === "}" ? -1 : 0;
    // alarm: a deleted company's wipe may come first (no region needed to delete)
    const gateAt = m[2] === "alarm" ? cls.indexOf("    await this.regionGate();\n", i) : i + 2;
    const before = cls.slice(i + 2, gateAt);
    const ok = m[2] === "alarm" ? /^(?:\s*\/\/.*\n)*    if \(await this\.wipeDestroyed\(\)\) return;\n$/.test(before) : cls.startsWith("{\n    await this.regionGate();\n", i);
    if (!ok) bad.push(m[2]);
  }
  assert.deepEqual(bad, [], "public methods whose first statement isn't the region check");
  for (const h of ["fetch", "alarm", "fileIndex", "companyMailEvent", "trashOff"]) assert.ok(heads.some((m) => m[2] === h), h);
  assert.match(cls, /async trashOff\(slug: string\): Promise<void> \{\n    await this\.regionGate\(\);\n(?:(?!storage\.put\("companySlug").*\n)*?    if \(!this\.inTrash\(\)\) return void \(await this\.ctx\.storage\.put\("companySlug", slug\)\);\n(?:.*\n)*?    await this\.ensureInit\(true\);\n    await this\.ctx\.storage\.put\("companySlug", slug\);/, "trashOff writes the slug after the gate and ensureInit");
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
  later(REGION_LIST_MAX_AGE_MS + 1);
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
  assert.equal(regionForPlace({ COMPANY_DO: workerd, EU_REGION_FROM: "2026-01-01T00:00:00Z" }, "weur"), null);
  // Any other error of jurisdiction() isn't taken as "can't"
  const odd = { ...plain, jurisdiction: () => { throw new Error("something else"); } } as any;
  assert.throws(() => companyDo({ DB: undefined as any, COMPANY_DO: odd }, "x"), /something else/);
});

// ---------- New companies ----------

await test("a founder in Europe, once EU_REGION_FROM has come: the row says 'eu' before the first get, of the EU id; before, and a founder in the US: as before, with no region", async () => {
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
  const env = { DB: w.DB, COMPANY_DO: f.ns, EU_REGION_FROM: "" } as any;
  // Off (empty, not a time, or later): in the default, as before
  for (const v of ["", "soon", new Date(Date.now() + 3600_000).toISOString()]) {
    env.EU_REGION_FROM = v;
    const off = await createCompanyRecord(env, { id: "u1", email: "ada@example.com", name: "Ada" } as any, "describe", "A bakery in Utrecht");
    assert.equal(regionNow(off.id), null, v);
    assert.deepEqual(f.gets.at(-1), { ns: "default", name: off.id, hint: "weur" }, v);
  }
  f.gets.length = 0;
  f.calls.length = 0;
  rowAtGet.length = 0;
  env.EU_REGION_FROM = new Date(Date.now() - 1000).toISOString();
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
  assert.equal(regionForPlace(env, "eeur"), "eu");
  for (const p of ["wnam", "enam", "apac", "oc", "me", "afr", undefined] as const) assert.equal(regionForPlace(env, p), null, String(p));
  assert.equal(regionForPlace({ COMPANY_DO: f.ns }, "weur"), null, "unset: off");
  // A test founder: in the EU before EU_REGION_FROM, from any place; others not
  const test = { COMPANY_DO: f.ns, EU_REGION_FROM: "", EU_REGION_USERS: " u9 , u8" };
  assert.equal(regionForPlace(test, undefined, Date.now(), "u9"), "eu");
  assert.equal(regionForPlace(test, "wnam", Date.now(), "u8"), "eu");
  assert.equal(regionForPlace(test, "weur", Date.now(), "u1"), null);
  assert.equal(regionForPlace(test, "weur"), null, "no user: not a test founder");
  assert.equal(regionForPlace({ ...test, EU_REGION_USERS: "" }, "weur", Date.now(), ""), null);
  assert.deepEqual((newCompanyObject({ COMPANY_DO: f.ns }, "z", "apac"), f.gets.at(-1)), { ns: "default", name: "z", hint: "apac" });
});

await test("the owner's choice (createCompany region \"eu\", /mcp/latest): in the EU from any place once EU companies are on, a test founder before; refused where they can't be, and nothing made", async () => {
  resetCompanyRegions();
  const w = world();
  const f = namespace();
  const regionNow = (name: string) => ((w.db.prepare(`SELECT region FROM "company" WHERE id = ?`).get(name) as any)?.region ?? null);
  const count = () => Number((w.db.prepare(`SELECT COUNT(*) AS n FROM "company"`).get() as any).n);
  const on = new Date(Date.now() - 1000).toISOString();
  const env = { DB: w.DB, COMPANY_DO: f.ns, EU_REGION_FROM: on } as any;
  // A founder in the US (u2): the EU all the same; without the choice, as before
  const us = await createCompanyRecord(env, { id: "u2", email: "bo@example.com", name: "Bo" } as any, "describe", "A shop in Ohio", undefined, { region: "eu" });
  assert.equal(regionNow(us.id), "eu");
  assert.deepEqual(f.gets.at(-1), { ns: "eu", name: us.id }, "the EU id, no hint");
  assert.equal(await companyRegion(env, us.id), "eu");
  const plain = await createCompanyRecord(env, { id: "u2", email: "bo@example.com", name: "Bo" } as any, "describe", "A shop in Ohio");
  assert.equal(regionNow(plain.id), null);
  // Before EU_REGION_FROM: only a test founder
  for (const v of ["", "soon", new Date(Date.now() + 3600_000).toISOString()]) {
    const off = { ...env, EU_REGION_FROM: v };
    assert.equal(euChoiceOpen(off, "u2"), false, v);
    const n = count();
    await assert.rejects(createCompanyRecord(off, { id: "u2", email: null, name: null } as any, "describe", "x", undefined, { region: "eu" }), /EU companies can't be made here yet/);
    assert.equal(count(), n, "no row");
    assert.equal(euChoiceOpen({ ...off, EU_REGION_USERS: "u2" }, "u2"), true);
  }
  // A namespace that can't hold EU objects (workerd on this machine): never
  const workerd = { idFromName: (n: string) => n, get: () => ({}), jurisdiction: () => { throw new Error("Jurisdiction restrictions are not implemented in workerd."); } } as any;
  assert.equal(euChoiceOpen({ COMPANY_DO: workerd, EU_REGION_FROM: on, EU_REGION_USERS: "u2" }, "u2"), false);
  assert.equal(euChoiceOpen({ COMPANY_DO: { idFromName: () => "x" } as any, EU_REGION_FROM: on }, "u2"), false, "a fake without jurisdiction()");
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
  const back = await restoreCompany(env, "e", "u1", { via: "test", signedIn: "system" });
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
  assert.equal(companyOfR2Key("mcp-large/c-1/ab12/0b7e"), "c-1", "a large upload's staging: its company's region");
  assert.equal(companyOfR2Key("mcp-large/"), null);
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
  later(REGION_LIST_MAX_AGE_MS + 1);
  await assert.rejects(env.FILES.put("d/files/c.txt", "C"), CompanyMovingError);
  assert.deepEqual(filesEverywhere(env.FILES), [def.b, eu.b]);
  assert.deepEqual(filesEverywhere(def.b), [def.b]);
});

await test("account exports: the EU bucket for every account (exportsBucket); env.FILES routes them to the default, where those from before are; filesEverywhere sees both", async () => {
  resetCompanyRegions();
  const w = world();
  const def = bucket("default"), eu = bucket("eu");
  const env = regionEnv({ DB: w.DB, FILES: def.b, FILES_EU: eu.b } as any);
  assert.equal(exportsBucket(env.FILES), eu.b);
  assert.equal(exportsBucket(def.b), def.b, "not routed (tests, a Worker without FILES_EU): as it is");
  await exportsBucket(env.FILES).put("account-exports/h/new.json", "N");
  def.b.objects.set("account-exports/h/old.json", "O");
  assert.deepEqual([[...eu.b.objects.keys()], [...def.b.objects.keys()]], [["account-exports/h/new.json"], ["account-exports/h/old.json"]]);
  assert.equal(await (await env.FILES.get("account-exports/h/old.json"))!.text(), "O");
  assert.deepEqual(filesEverywhere(env.FILES), [def.b, eu.b]);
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

await test("an app folder's cleanup of a company with no row left doesn't ask its object (that would make an empty one)", async () => {
  resetCompanyRegions();
  const w = world();
  const f = namespace();
  const def = bucket("default"), eu = bucket("eu");
  const env = regionEnv({ DB: w.DB, FILES: def.b, FILES_EU: eu.b, COMPANY_DO: f.ns } as any);
  eu.b.objects.set("gone/apps/shop/production/a", "A");
  assert.deepEqual(await deleteFilesUnder(env, "gone/apps/shop/"), { deleted: 1, done: true });
  assert.deepEqual([f.gets, f.calls], [[], []]);
  // A company that is there: its object keeps the index
  w.company("here", "eu");
  eu.b.objects.set("here/apps/shop/production/a", "A");
  await deleteFilesUnder(env, "here/apps/shop/");
  assert.deepEqual(f.gets.map((g) => `${g.ns}:${g.name}`), ["eu:here"]);
});

// ---------- The source ----------

const walk = (dir: string): string[] =>
  readdirSync(join(ROOT, dir)).flatMap((f) => {
    const p = join(dir, f);
    return statSync(join(ROOT, p)).isDirectory() ? walk(p) : /\.ts$/.test(f) ? [p] : [];
  });
const SRC = walk("src").filter((f) => !f.includes("/runtimes/") && !f.includes("/vendor/"));
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");

/** A line that reaches a namespace without the region: its get, idFromName
 *  and the like (also with ! or ?), or the namespace taken into a variable */
const directOf = (names: string) => (code: string) =>
  new RegExp(`\\b(${names})[!?]*\\.(get|idFromName|idFromString|getByName|newUniqueId|jurisdiction)\\b`).test(code) ||
  new RegExp(`=\\s*[\\w.?!]*\\b(${names})[!?]*\\s*(;|$|\\|\\||\\?\\?)`).test(code) ||
  new RegExp(`\\{[^}]*\\b(${names})\\b[^}:]*\\}\\s*=`).test(code);
const directCompanyDo = directOf("COMPANY_DO");
const directAppNs = directOf("APP_HOST|APP_CRON|APP_IMPORT|VIDEO_PRESS|COMPUTERS");

await test("the source checks below catch every way in: plain, with ! or ?, taken into a variable or destructured; not companyDo's env", () => {
  for (const l of [
    "env.COMPANY_DO.get(env.COMPANY_DO.idFromName(id))",
    "(env.COMPANY_DO!.get(env.COMPANY_DO!.idFromName(c.id)) as unknown as X)",
    "env.COMPANY_DO?.idFromName(id)",
    "const ns = env.COMPANY_DO!;",
    "const ns = this.env.COMPANY_DO;",
    "const { COMPANY_DO } = env;",
    "const ns = env.COMPANY_DO ?? other;"
  ])
    assert.ok(directCompanyDo(l), l);
  for (const l of ["env.APP_HOST!.get(id)", "const ns = env.APP_CRON!;", "this.env.APP_IMPORT?.idFromName(x)"]) assert.ok(directAppNs(l), l);
  for (const l of ["companyDo({ DB: env.DB, COMPANY_DO: env.COMPANY_DO! }, id)", "companyDo(env, id)", "if (!env.COMPANY_DO) return;", "inRegion(env.APP_HOST, spec.region)"]) assert.ok(!directCompanyDo(l) && !directAppNs(l), l);
});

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
        if (directCompanyDo(code)) bad.push(`${f}:${i + 1}: ${l.trim().slice(0, 140)}`);
      });
  }
  assert.deepEqual(bad, [], "use companyDo(env, companyId) (company-region.ts)");
});

await test("apps' objects and runners in their company's region: APP_HOST, APP_CRON, APP_IMPORT, VIDEO_PRESS and COMPUTERS only through inRegion", () => {
  const bad: string[] = [];
  for (const f of SRC)
    read(f)
      .split("\n")
      .forEach((l, i) => {
        if (directAppNs(l.replace(/\/\/.*$/, ""))) bad.push(`${f}:${i + 1}: ${l.trim().slice(0, 140)}`);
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

await test("the platform's D1 in the EU (research/eu-region.md step 3): both DB bindings on openpolsia-db-eu, and every text says the accounts database is in the EU, none still Western Europe", () => {
  const w = JSON.parse(read("wrangler.json"));
  const EU_DB = { binding: "DB", database_name: "openpolsia-db-eu", database_id: "cbdbb5df-dd06-45c4-bbe7-1fea9a537252" };
  for (const [where, list] of [["top level", w.d1_databases], ["env.prod", w.env.prod.d1_databases]] as const) assert.deepEqual(list.find((d: any) => d.binding === "DB"), EU_DB, where);
  const security = read("public/security.html");
  const dpa = read("public/dpa.html");
  const cloudflare = read("src/platform/subprocessor-list.ts").match(/id: "cloudflare"[^\n]*region: "([^"]*)"/)![1];
  const skill = read("skills/compliance-pack/SKILL.md");
  // In the EU, not "only in the EU": the old database is a backup in Western Europe until 24 January 2027
  const BACKUP = /a backup copy of the old database (in Western Europe is deleted by|stays in Western Europe until|in Western Europe until) 24 January 2027/;
  assert.match(security, /<td>Accounts, companies, billing<\/td><td>Cloudflare D1, in the EU \(Cloudflare's EU jurisdiction\), no read copies elsewhere; a backup copy of the old database in Western Europe is deleted by 24 January 2027</, "/security's accounts row");
  assert.match(security, /Not EU-only: the backup copy of the old accounts database \(above, until 24 January 2027\)/, "/security's EU companies row");
  assert.doesNotMatch(security, /not yet EU-only|Not EU-only: the accounts database|D1, stored only in the EU/, "/security");
  assert.match(dpa, /The platform database is stored in the EU \(Cloudflare's EU jurisdiction\); a backup copy of the old database in Western Europe is deleted by 24 January 2027\./, "the DPA §9");
  assert.match(dpa, /Not EU-only: that backup copy,/, "the DPA §9's not EU-only");
  assert.match(dpa, /payment descriptions\): Cloudflare D1, in Cloudflare's EU jurisdiction, no read copies; a backup copy of the old database in Western Europe until 24 January 2027/, "the DPA's Annex 2 (Where)");
  assert.doesNotMatch(dpa, /D1: a location, not an EU-only guarantee|Not EU-only: the\s+platform database|Cloudflare D1, Western Europe|database is stored only in the EU/, "the DPA");
  assert.match(cloudflare, /D1 in the EU/, "the sub-processor list");
  assert.match(skill, /accounts \([^)]*\) are in Cloudflare's EU jurisdiction/i, "the compliance-pack skill");
  for (const [name, text] of [["/security", security], ["the DPA", dpa], ["the compliance-pack skill", skill]] as const) assert.match(text, BACKUP, `${name}: the backup copy and its date`);
  // Commands that name the database: the EU one
  for (const f of ["README.md", "package.json", "scripts/team-block-backfill.sql", "research/claude-auto-connect.md"]) assert.doesNotMatch(read(f), /d1 execute openpolsia-db /, f);
});

await test("EU_REGION_FROM in prod's vars, and the public texts say what it says: /security, the DPA, the sub-processor list; once on, each text names its date", () => {
  const prod = JSON.parse(read("wrangler.json")).env.prod.vars;
  assert.ok("EU_REGION_FROM" in prod, "set in prod's vars (empty: off)");
  const on = Number.isFinite(Date.parse(String(prod.EU_REGION_FROM || "")));
  const security = read("public/security.html");
  const dpa = read("public/dpa.html");
  const cloudflare = read("src/platform/subprocessor-list.ts").match(/id: "cloudflare"[^\n]*region: "([^"]*)"/)![1];
  // Turned on: in the same PR as the texts of research/eu-region.md
  assert.equal(/<td>EU companies<\/td>/.test(security), on, "/security's EU companies row");
  assert.equal(/<td>EU-only storage<\/td><td>Not yet/.test(security), !on, "/security's \"Not yet\"");
  assert.equal(/We don't offer EU-only storage yet/.test(dpa), !on, "the DPA §9");
  assert.equal(/EU companies/.test(cloudflare), on, "Cloudflare's region in the sub-processor list");
  if (!on) return;
  // The day it is on from, as the texts say it ("22 December 2026"), in every copy
  const from = new Date(Date.parse(prod.EU_REGION_FROM));
  const day = `${from.getUTCDate()} ${from.toLocaleString("en-GB", { month: "long", timeZone: "UTC" })} ${from.getUTCFullYear()}`;
  for (const f of ["public/security.html", "public/dpa.html", "skills/compliance-pack/SKILL.md", "src/capabilities/hosting/app-config.ts", "src/capabilities/hosting/apps.ts"]) {
    assert.ok(read(f).includes(`from ${day}`), `${f} says "from ${day}"`);
  }
});

await test("Git repos: ARTIFACTS and ARTIFACTS_EU only through repo-store.ts, both bound in dev and production; a deploy only once the EU namespace says eu", async () => {
  const bad = SRC.filter((f) => !["src/capabilities/git/repo-store.ts", "src/platform/types.ts"].includes(f)).flatMap((f) =>
    read(f)
      .split("\n")
      .filter((l) => /\.ARTIFACTS(_EU)?\b|\{[^}]*\bARTIFACTS(_EU)?\b[^}]*\}\s*=/.test(l.replace(/\/\/.*$/, "")))
      .map((l) => `${f}: ${l.trim().slice(0, 140)}`)
  );
  assert.deepEqual(bad, [], "use repoStore(env, region)");
  const c = JSON.parse(read("wrangler.json"));
  for (const list of [c.artifacts, c.env.prod.artifacts])
    assert.deepEqual(list.map((a: any) => [a.binding, a.namespace]), [["ARTIFACTS", "openpolsia-companies"], ["ARTIFACTS_EU", "openpolsia-companies-eu"]]);
  // The check before every deploy
  const { euNamespaces, notEu, stops, PROVEN } = await import(join(ROOT, "scripts/artifacts-eu.mjs"));
  assert.deepEqual(euNamespaces(c), ["openpolsia-companies-eu"]);
  const said = (stdout: string) => notEu("n", { status: 0, stdout, stderr: "" });
  assert.equal(said('{"name":"n","jurisdiction":"eu"}'), null);
  assert.equal(stops("n", null), false);
  // Another region or not there: always. No answer: unless it was proven before
  const wrong = [said('{"name":"n","jurisdiction":"unrestricted"}'), said('{"name":"n"}'), said("null"), ...["Namespace not found", "NAMESPACE_NOT_FOUND"].map((stderr) => notEu("n", { status: 1, stdout: "", stderr }))];
  const silent = [said(""), said("not json"), ...["Authentication error", "getaddrinfo ENOTFOUND api.cloudflare.com"].map((stderr) => notEu("n", { status: 1, stdout: "", stderr })), notEu("n", { status: null, stdout: "", stderr: "" })];
  for (const no of [...wrong, ...silent]) assert.ok(stops("n", no, {}), JSON.stringify(no));
  for (const no of wrong) assert.ok(stops("n", no, { n: "2026-12-30" }), JSON.stringify(no));
  for (const no of silent) assert.ok(!stops("n", no, { n: "2026-12-30" }), JSON.stringify(no));
  assert.deepEqual(PROVEN, {}, "the namespace isn't made yet: only its day of proof goes in here");
  const scripts = JSON.parse(read("package.json")).scripts;
  for (const [name, s] of Object.entries(scripts) as [string, string][]) if (/wrangler deploy/.test(s)) assert.match(s, /^node scripts\/artifacts-eu\.mjs && /, name);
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
