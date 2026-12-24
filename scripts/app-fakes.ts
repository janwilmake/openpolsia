// Fakes for testing worker apps in Node (scripts/app-logs-test.ts): the
// company DO's SQLite, a Worker Loader that really runs the modules it is
// given (written to a temporary folder and imported), and Durable Object
// facets with their own SQLite database each. They follow the shapes
// apps.ts uses; they are not workerd: no isolation, no CPU limits, and
// Node's Request/Response (undici) stand in for the runtime's.
import { MAIL_RECORD_SQL } from "../src/capabilities/email/mail-record";
import { DatabaseSync } from "node:sqlite";
import { serialize } from "node:v8";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { registerHooks } from "node:module";

// A text or JSON module of a fake sandbox (index.html, data.json) is
// written as `export default ...` under its own name; Node loads every
// such file of a sandbox folder as a module, as workerd does by its type.
registerHooks({
  load(url, context, next) {
    if (/\/op-loader-[^/]+\/w\d+\//.test(url) && !/\.m?js(\?|$)/.test(url) && url.startsWith("file:")) {
      return { format: "module", source: readFileSync(fileURLToPath(url.split("?")[0])), shortCircuit: true };
    }
    return next(url, context);
  }
});
import { CompanyApps, ensureAppTables, type AppsHostOptions } from "../src/capabilities/hosting/apps";
import { FileIndexObject } from "../src/capabilities/files/file-index";
import * as fileIndexCold from "../src/capabilities/files/file-index-cold";
import type { EdgeControl } from "../src/capabilities/hosting/app-edge";
import { AppHost, AppObjects } from "../src/capabilities/hosting/app-host";
import { AppCronRunner } from "../src/capabilities/hosting/app-cron-runner";
import { AppImportRunner } from "../src/capabilities/hosting/app-import-runner";
import { AppFiles } from "../src/capabilities/hosting/app-files";
import { AppAssets } from "../src/capabilities/hosting/app-assets";
import { CARD_TABLE_SQL } from "../src/platform/cards";
import { SECRET_TABLE_SQL } from "../src/platform/secrets";
import { MAIL_QUOTA_TABLE_SQL } from "../src/capabilities/email/mail";
import { CompanyTrash, TRASH_SQL } from "../src/platform/trash";
import type { RuntimeRegistry } from "../src/capabilities/hosting/runtimes/index";

/** RPC in workerd can't pass a Request that has an AbortSignal
 *  ("DataCloneError: AbortSignal serialization is not enabled"): one made
 *  with a signal, or from a Request that had one. Node can't tell (every
 *  Request has a signal there), so Request remembers it, and the fake
 *  AppHosts' RPC methods refuse such a request as workerd does. */
const GIVEN_SIGNAL = Symbol("signal given");
if (!(globalThis.Request as any).__signalTracked) {
  const Base = globalThis.Request;
  class TrackedRequest extends Base {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(input, init);
      const given = init && init.signal !== undefined ? !!init.signal : !!(input as any)?.[GIVEN_SIGNAL];
      if (given) (this as any)[GIVEN_SIGNAL] = true;
    }
    static __signalTracked = true;
  }
  globalThis.Request = TrackedRequest as typeof Request;
}
/** What RPC does with an argument that is a Request (see above). */
export function rpcArgument<T>(value: T): T {
  if (value instanceof Request && (value as any)[GIVEN_SIGNAL]) throw new DOMException("AbortSignal serialization is not enabled.", "DataCloneError");
  return value;
}

/** What workerd counts in rowsWritten for schema changes (measured with
 *  wrangler dev): CREATE TABLE 3 (and 1 for sqlite_sequence with
 *  AUTOINCREMENT), VIEW 2, TRIGGER 1, INDEX 1 and one per row of its table,
 *  a DROP 1 per object; total_changes() moves for none of them. */
function schemaRows(db: DatabaseSync, run: () => void): number {
  const list = () => db.prepare("SELECT type, name, tbl_name FROM sqlite_master").all() as { type: string; name: string; tbl_name: string }[];
  const before = list();
  const had = new Set(before.map((o) => `${o.type}:${o.name}`));
  run();
  const after = list();
  const now = new Set(after.map((o) => `${o.type}:${o.name}`));
  let n = 0;
  for (const o of after) {
    if (had.has(`${o.type}:${o.name}`)) continue;
    if (o.name === "sqlite_sequence") n += 1;
    else if (o.name.startsWith("sqlite_autoindex_")) continue;
    else if (o.type === "table") n += 3;
    else if (o.type === "view") n += 2;
    else if (o.type === "trigger") n += 1;
    else if (o.type === "index") n += 1 + Number((db.prepare(`SELECT COUNT(*) AS n FROM "${o.tbl_name.replace(/"/g, '""')}"`).get() as any).n);
  }
  for (const o of before) if (!now.has(`${o.type}:${o.name}`) && !o.name.startsWith("sqlite_")) n += 1;
  return n;
}

/** The DO's sql.exec on Node's SQLite: rows (iterable, toArray), several
 *  statements at once without arguments, columnNames and rowsWritten (also
 *  for schema changes, as workerd counts them: schemaRows). */
export function sqlShim(db: DatabaseSync) {
  return {
    exec(q: string, ...given: any[]) {
      // A BLOB as workerd takes it (an ArrayBuffer), as Node's SQLite takes it
      const args = given.map((a) => (a instanceof ArrayBuffer ? new Uint8Array(a) : a));
      const trimmed = q.trim();
      const many = !args.length && trimmed.replace(/;\s*$/, "").includes(";");
      if (many) {
        const before = Number((db.prepare("SELECT total_changes() AS n").get() as any).n);
        const schema = schemaRows(db, () => db.exec(q));
        const written = Number((db.prepare("SELECT total_changes() AS n").get() as any).n) - before + schema;
        return Object.assign([], { toArray: () => [], columnNames: [], rowsWritten: written, rowsRead: 0 });
      }
      const st = db.prepare(q);
      const reader = /^\s*(SELECT|WITH|PRAGMA|VALUES)/i.test(q) || /\bRETURNING\b/i.test(q);
      let rows: any[] = [];
      let written = 0;
      if (reader) {
        const before = Number((db.prepare("SELECT total_changes() AS n").get() as any).n);
        rows = (st.all(...args) as any[]).map((r) => ({ ...r }));
        written = Number((db.prepare("SELECT total_changes() AS n").get() as any).n) - before;
      } else {
        // total_changes, not changes: SQLite's changes() keeps the last
        // INSERT's count through a later CREATE ... IF NOT EXISTS
        const before = Number((db.prepare("SELECT total_changes() AS n").get() as any).n);
        const ddl = /^\s*(CREATE|DROP|ALTER)\b/i.test(q);
        const schema = ddl ? schemaRows(db, () => st.run(...args)) : (st.run(...args), 0);
        written = Number((db.prepare("SELECT total_changes() AS n").get() as any).n) - before + schema;
      }
      const columnNames = reader ? st.columns().map((c: any) => c.name) : [];
      return Object.assign(rows, { toArray: () => rows, columnNames, rowsWritten: written, rowsRead: rows.length });
    }
  };
}

// Workers have it; Node only in node:timers/promises
(globalThis as any).scheduler ??= { wait: (ms: number) => new Promise<void>((r) => (ms > 0 ? setTimeout(r, ms) : setImmediate(r))) };

/** transactionSync as workerd has it: all or nothing. */
function savepoint<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("SAVEPOINT sync");
  try {
    const out = fn();
    db.exec("RELEASE sync");
    return out;
  } catch (e) {
    db.exec("ROLLBACK TO sync; RELEASE sync");
    throw e;
  }
}

/** A Durable Object storage (facet or company DO) on its own database. */
export function fakeStorage() {
  const db = new DatabaseSync(":memory:");
  const kv = new Map<string, unknown>();
  // Durable Objects' SQLite enforces foreign keys
  db.exec("PRAGMA foreign_keys = ON");
  const sql = sqlShim(db) as any;
  // Its keys count too: in workerd they are in the same database (_cf_KV)
  const kvBytes = () => {
    let n = 0;
    for (const [k, v] of kv) n += k.length + serialize(v).length;
    return n;
  };
  Object.defineProperty(sql, "databaseSize", { get: () => Number((db.prepare("SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()").get() as any).n) + kvBytes() });
  let depth = 0;
  const storage = {
    sql,
    db,
    transactionSync: <T>(fn: () => T): T => savepoint(db, fn),
    async transaction<T>(fn: () => Promise<T>): Promise<T> {
      const sp = `sp${++depth}`;
      db.exec(`SAVEPOINT ${sp}`);
      try {
        const out = await fn();
        db.exec(`RELEASE ${sp}`);
        return out;
      } catch (e) {
        db.exec(`ROLLBACK TO ${sp}`);
        db.exec(`RELEASE ${sp}`);
        throw e;
      } finally {
        depth--;
      }
    }
  };
  // The key-value API (values copied as the runtime does) and the alarm
  let alarm: number | null = null;
  const sorted = () => [...kv.keys()].sort();
  Object.assign(storage, {
    kv,
    async get(key: string | string[]) {
      if (Array.isArray(key)) return new Map(key.filter((k) => kv.has(k)).map((k) => [k, structuredClone(kv.get(k))]));
      return kv.has(key) ? structuredClone(kv.get(key)) : undefined;
    },
    async put(key: string | Record<string, unknown>, value?: unknown) {
      if (typeof key === "string") kv.set(key, structuredClone(value));
      else for (const [k, v] of Object.entries(key)) kv.set(k, structuredClone(v));
    },
    // One key (true when it was there) or many (how many were there), as the runtime does
    async delete(key: string | string[]) {
      if (Array.isArray(key)) return key.filter((k) => kv.delete(k)).length;
      return kv.delete(key);
    },
    async list(o: { start?: string; startAfter?: string; limit?: number; prefix?: string } = {}) {
      const out = new Map<string, unknown>();
      for (const k of sorted()) {
        if (o.prefix && !k.startsWith(o.prefix)) continue;
        if (o.start !== undefined && k < o.start) continue;
        if (o.startAfter !== undefined && k <= o.startAfter) continue;
        if (o.limit !== undefined && out.size >= o.limit) break;
        out.set(k, structuredClone(kv.get(k)));
      }
      return out;
    },
    async deleteAll() {
      kv.clear();
      alarm = null;
      // The whole storage at once (as the runtime does), foreign keys or not
      db.exec("PRAGMA foreign_keys = OFF");
      for (const r of db.prepare("SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'").all() as any[]) {
        db.exec(`DROP ${r.type === "view" ? "VIEW" : "TABLE"} IF EXISTS "${String(r.name).replace(/"/g, '""')}"`);
      }
      db.exec("PRAGMA foreign_keys = ON");
    },
    async setAlarm(t: number) {
      alarm = Number(t);
    },
    async getAlarm() {
      return alarm;
    },
    async deleteAlarm() {
      alarm = null;
    }
  });
  return storage as typeof storage & Record<string, any>;
}

/** A fake storage's whole state (tables, indexes, triggers, views and their
 *  rows; the key-value data; the alarm): what a point-in-time bookmark
 *  stands for here (fakePitr). */
function snapshotStorage(st: ReturnType<typeof fakeStorage>) {
  const db = st.db;
  const objects = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, rowid").all() as any[];
  const q = (n: string) => '"' + n.replace(/"/g, '""') + '"';
  const rows = new Map<string, any[]>();
  for (const o of objects) if (o.type === "table") rows.set(o.name, db.prepare(`SELECT rowid AS __rowid, * FROM ${q(o.name)}`).all() as any[]);
  let seq: any[] = [];
  try {
    seq = db.prepare("SELECT name, seq FROM sqlite_sequence").all() as any[];
  } catch {}
  return { objects, rows, seq, kv: new Map([...(st as any).kv].map(([k, v]) => [k, structuredClone(v)])), alarm: null as number | null };
}
function restoreStorage(st: ReturnType<typeof fakeStorage>, snap: ReturnType<typeof snapshotStorage>) {
  const db = st.db;
  const q = (n: string) => '"' + n.replace(/"/g, '""') + '"';
  db.exec("PRAGMA foreign_keys = OFF");
  for (const r of db.prepare("SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'").all() as any[]) db.exec(`DROP ${r.type === "view" ? "VIEW" : "TABLE"} IF EXISTS ${q(r.name)}`);
  for (const o of snap.objects) if (o.type === "table") db.exec(o.sql);
  for (const [t, list] of snap.rows) {
    for (const r of list) {
      const { __rowid, ...cols } = r;
      const names = Object.keys(cols);
      db.prepare(`INSERT INTO ${q(t)} (rowid${names.map((n) => ", " + q(n)).join("")}) VALUES (?${names.map(() => ", ?").join("")})`).run(__rowid, ...names.map((n) => cols[n]));
    }
  }
  for (const o of snap.objects) if (o.type !== "table") db.exec(o.sql);
  try {
    db.exec("DELETE FROM sqlite_sequence");
    for (const r of snap.seq) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(r.name, r.seq);
  } catch {}
  db.exec("PRAGMA foreign_keys = ON");
  const kv = (st as any).kv as Map<string, unknown>;
  kv.clear();
  for (const [k, v] of snap.kv) kv.set(k, structuredClone(v));
}

/** Durable Object point-in-time recovery for the fake AppHosts (local
 *  workerd has none: it answers zeros): getCurrentBookmark snapshots the
 *  AppHost's storage and its facet's, onNextSessionRestoreBookmark marks one
 *  for the next start, ctx.abort ends the instance; the next get() of the
 *  object puts both storages back and makes a new AppHost. Every call is
 *  recorded (calls). `broken`: the next start comes without the restore. */
export function fakePitr() {
  let n = 0;
  const marks = new Map<string, { host: ReturnType<typeof snapshotStorage>; facet: ReturnType<typeof snapshotStorage> | null }>();
  const calls: { op: "bookmark" | "restore" | "abort"; id: string; bookmark?: string; at: number }[] = [];
  const next = new Map<string, string>();
  const pitr = {
    calls,
    marks,
    broken: false,
    /** Scheduling a restore takes this long (Cloudflare may be slow) */
    restoreDelayMs: 0,
    /** The storage methods of one object (`id`): its own and its facet's storage */
    methods(id: string, host: ReturnType<typeof fakeStorage>, facet: () => ReturnType<typeof fakeStorage> | undefined) {
      const take = async () => {
        const bookmark = `bm-${++n}`;
        const h = snapshotStorage(host);
        h.alarm = await host.getAlarm();
        const f = facet();
        marks.set(bookmark, { host: h, facet: f ? snapshotStorage(f) : null });
        return bookmark;
      };
      return {
        getCurrentBookmark: async () => {
          const b = await take();
          calls.push({ op: "bookmark", id, bookmark: b, at: Date.now() });
          return b;
        },
        onNextSessionRestoreBookmark: async (bookmark: string) => {
          if (pitr.restoreDelayMs) await new Promise((r) => setTimeout(r, pitr.restoreDelayMs));
          if (!marks.has(bookmark)) throw new Error("Unknown bookmark.");
          calls.push({ op: "restore", id, bookmark, at: Date.now() });
          next.set(id, bookmark);
          return take();
        }
      };
    },
    /** At the object's next start: the restore it waits for, applied */
    apply(id: string, host: ReturnType<typeof fakeStorage>, facet: ReturnType<typeof fakeStorage> | undefined) {
      const b = next.get(id);
      next.delete(id);
      if (!b || pitr.broken) return;
      const m = marks.get(b)!;
      restoreStorage(host, m.host);
      void (m.host.alarm === null ? host.deleteAlarm() : host.setAlarm(m.host.alarm));
      if (facet && m.facet) restoreStorage(facet, m.facet);
    }
  };
  return pitr;
}

const STUB = `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
`;

/** A fetch through a binding, as workerd does it: with redirect "follow"
 *  (a Request's default) a 3xx is followed, and the next request goes to
 *  the same worker, whatever host the Location names. */
async function bindingFetch(request: Request, send: (r: Request) => Promise<Response>): Promise<Response> {
  let req = request;
  for (let hops = 0; ; hops++) {
    const follow = req.redirect === "follow";
    const res = await send(req);
    const location = res.headers.get("location");
    if (!follow || ![301, 302, 303, 307, 308].includes(res.status) || !location || hops >= 20) return res;
    const toGet = res.status === 303 || ((res.status === 301 || res.status === 302) && req.method === "POST");
    req = new Request(new URL(location, req.url), { method: toGet ? "GET" : req.method, headers: req.headers, redirect: "follow" });
  }
}

/** A Worker Loader that runs the code: each id's modules are written to a
 *  folder ("cloudflare:workers" points to a stub) and imported. A fetch
 *  given a signal rejects when it aborts, as workerd cancels the call
 *  (`aborted` lists them; Node can't stop the code itself). */
export function fakeLoader() {
  const root = mkdtempSync(join(tmpdir(), "op-loader-"));
  const workers = new Map<string, any>();
  const calls: { id: string; code: any }[] = [];
  const aborted: string[] = [];
  const consoles: Record<string, any> = ((globalThis as any).__fakeConsoles ??= {});
  let n = 0;
  const loader = {
    get(id: string, getCode: () => any) {
      const hit = workers.get(id);
      if (hit) return hit;
      const ready = (async () => {
        const code = await getCode();
        calls.push({ id, code });
        const dir = join(root, `w${++n}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "package.json"), '{"type":"module"}');
        writeFileSync(join(dir, "__cf_stub.js"), STUB);
        // Each sandbox has its own console (workerd: one per isolate), quiet
        const key = `w${n}`;
        consoles[key] = { debug() {}, log() {}, info() {}, warn() {}, error() {} };
        for (const [path, mod] of Object.entries<any>(code.modules)) {
          const file = join(dir, path);
          mkdirSync(dirname(file), { recursive: true });
          const rel = "./" + "../".repeat(path.split("/").length - 1) + "__cf_stub.js";
          if (mod.js !== undefined) {
            const src = String(mod.js).replace(/(["'])cloudflare:workers\1/g, JSON.stringify(rel.replace("./../", "../")));
            writeFileSync(file, `const console = globalThis.__fakeConsoles[${JSON.stringify(key)}];\n` + src);
          }
          // (package.json under another name: Node reads the folder's own)
          else if (mod.json !== undefined) writeFileSync(/(^|\/)package\.json$/.test(path) ? file + ".mjs" : file, `export default ${JSON.stringify(mod.json)};`);
          else writeFileSync(file, `export default ${JSON.stringify(String(mod.text))};`);
        }
        const mod = await import(pathToFileURL(join(dir, code.mainModule)).href + `?v=${n}`);
        return { mod, env: code.env || {} };
      })();
      const worker = {
        ready,
        getEntrypoint() {
          return {
            async fetch(request: Request, init?: { signal?: AbortSignal }) {
              const { mod, env } = await ready;
              const d = mod.default;
              // waitUntil work ends before the answer reaches the test (a test reads its effects next)
              const later: Promise<unknown>[] = [];
              const ctx = { waitUntil: (p: Promise<unknown>) => void later.push(Promise.resolve(p).catch(() => {})), passThroughOnException() {} };
              const res = bindingFetch(request, async (r) => {
                const out = await (typeof d === "function" ? new d(ctx, env).fetch(r) : d.fetch(r, env, ctx));
                while (later.length) await Promise.all(later.splice(0));
                return out;
              });
              const signal = init?.signal;
              if (!signal) return res;
              return new Promise<Response>((resolve, reject) => {
                const onAbort = () => (aborted.push(id), reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError")));
                if (signal.aborted) return onAbort();
                signal.addEventListener("abort", onAbort, { once: true });
                res.then(
                  (r) => (signal.removeEventListener("abort", onAbort), resolve(r)),
                  (e) => (signal.removeEventListener("abort", onAbort), reject(e))
                );
              });
            }
          };
        },
        getDurableObjectClass(name: string) {
          return { worker, name };
        }
      };
      workers.set(id, worker);
      return worker;
    }
  };
  return { loader, calls, aborted, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** ctx.facets: one instance per name (until abort), each with its own
 *  database that survives abort (like the real facets). */
export function fakeFacets() {
  const storages = new Map<string, ReturnType<typeof fakeStorage>>();
  const running = new Map<string, { inst: Promise<any>; life: { alive: boolean; kill: (e: Error) => void; killed: Promise<never> } }>();
  const aborted: string[] = [];
  /** abort() like the runtime's, as far as Node allows: requests in flight
   *  reject, and the old instance's storage calls throw, and a transaction
   *  it still has open rolls back instead of committing. (Its code keeps
   *  running in Node; wait for it before using the database again.) */
  const lifetime = () => {
    let kill!: (e: Error) => void;
    const killed = new Promise<never>((_, reject) => (kill = reject));
    killed.catch(() => {});
    const life = { alive: true, kill: (e: Error) => ((life.alive = false), kill(e)), killed };
    return life;
  };
  const guarded = (base: ReturnType<typeof fakeStorage>, life: { alive: boolean }) => {
    const check = () => {
      if (!life.alive) throw new Error("This Durable Object was aborted.");
    };
    const sql = {
      exec: (q: string, ...b: any[]) => (check(), base.sql.exec(q, ...b)),
      get databaseSize() {
        return base.sql.databaseSize;
      }
    };
    // Facets have the key-value API but no alarms of their own (verified on
    // Cloudflare: "Facets currently cannot set alarms")
    const b = base as any;
    return {
      sql,
      get: (...a: any[]) => (check(), b.get(...a)),
      put: (...a: any[]) => (check(), b.put(...a)),
      delete: (...a: any[]) => (check(), b.delete(...a)),
      list: (...a: any[]) => (check(), b.list(...a)),
      deleteAll: () => (check(), b.deleteAll()),
      // Waits until the writes so far are durable (counted, for tests)
      sync: async () => {
        check();
        b.syncs = (b.syncs || 0) + 1;
      },
      setAlarm: async () => {
        throw new Error("Facets currently cannot set alarms.");
      },
      transactionSync: <T>(fn: () => T) => (check(), base.transactionSync(() => {
        const out = fn();
        check();
        return out;
      })),
      transaction: <T>(fn: () => Promise<T>) => (check(), base.transaction(async () => {
        const out = await fn();
        check();
        return out;
      }))
    };
  };
  // The facets' waitUntil work (any instance): ended before an answer reaches the test
  const later: Promise<unknown>[] = [];
  const facets = {
    get(name: string, startup: () => any) {
      const entryOf = () => {
        let entry = running.get(name);
        if (!entry) {
          const life = lifetime();
          const inst = (async () => {
            const opts = await startup();
            const { worker, name: cls } = opts.class;
            const { mod, env } = await worker.ready;
            let storage = storages.get(name);
            if (!storage) storages.set(name, (storage = fakeStorage()));
            // blockConcurrencyWhile as workerd's: the callback starts at once;
            // started by the constructor, no event comes in before it ends
            const blocks: Promise<unknown>[] = [];
            const ctx = {
              storage: guarded(storage, life),
              id: { toString: () => "facet:" + name },
              waitUntil: (p: Promise<unknown>) => void later.push(Promise.resolve(p).catch(() => {})),
              abort() {},
              blockConcurrencyWhile: (fn: () => any) => {
                const p = (async () => fn())();
                blocks.push(p.catch(() => {}));
                return p;
              }
            };
            const obj = new mod[cls](ctx, env);
            await Promise.all(blocks);
            return obj;
          })();
          entry = { inst, life };
          running.set(name, entry);
        }
        return entry;
      };
      const target = {
        async fetch(request: Request) {
          const { inst, life } = entryOf();
          // waitUntil work ends before the answer reaches the test
          return Promise.race([bindingFetch(request, async (r) => { const out = await (await inst).fetch(r); while (later.length) await Promise.all(later.splice(0)); return out; }), life.killed]);
        }
      };
      // RPC: any other method of the instance
      return new Proxy(target, {
        get(t: any, p) {
          if (p in t) return t[p];
          if (typeof p !== "string" || p === "then") return undefined;
          return async (...args: any[]) => {
            const { inst, life } = entryOf();
            return Promise.race([(async () => structuredClone(await (await inst)[p](...structuredClone(args))))(), life.killed]);
          };
        }
      });
    },
    abort(name: string) {
      aborted.push(name);
      running.get(name)?.life.kill(new Error("This Durable Object was aborted."));
      running.delete(name);
    },
    delete(name: string) {
      running.get(name)?.life.kill(new Error("This Durable Object was deleted."));
      running.delete(name);
      storages.delete(name);
    }
  };
  return { facets, storages, aborted, running };
}

/** The company DO's RPC door for the edge (CompanyDO.appEdge*), straight
 *  to CompanyApps. Arguments and results are copied, as RPC does. */
export function edgeControlOf(apps: CompanyApps): EdgeControl {
  const copy = <T>(x: T): T => (x === undefined || x === null ? x : JSON.parse(JSON.stringify(x)));
  return {
    appEdgeRecord: async (app, env, known) => copy(await apps.edgeRecord(app, env, known)),
    appEdgeCode: async (app, env, versionId) => copy(await apps.edgeCode(app, env, versionId)),
    appEdgeFile: async (filesId, path) => apps.edgeFile(filesId, path),
    appEdgeReport: async (report) => copy(await apps.edgeReport(copy(report))),
    appStaticSignup: async (app, env, signup, visitor) => copy(await apps.staticSignup(app, env, copy(signup), visitor))
  };
}

/** The company DO's RPC door for AppHosts (CompanyDO.appHost*,
 *  appObject*, appEdgeReport), straight to CompanyApps, copied as RPC does. */
/** The company DO's file index (file-index.ts) in the fake company's own
 *  SQLite, as CompanyDO keeps it; D1 (its file_total) read when used */
const fileDoors = new WeakMap<CompanyApps, FileIndexObject>();
function fileDoorOf(apps: CompanyApps): FileIndexObject {
  let door = fileDoors.get(apps);
  if (!door) {
    const o = (apps as any).o;
    door = new FileIndexObject({
      sql: o.sql,
      db: { prepare: (q: string) => o.env.DB.prepare(q), batch: (s: any[]) => o.env.DB.batch(s) } as any,
      storedCompanyId: () => o.companyId(),
      destroyed: async () => false,
      background: () => {},
      totalEveryMs: 0,
      cold: async () => fileIndexCold
    });
    fileDoors.set(apps, door);
  }
  return door;
}

export function hostControlOf(apps: CompanyApps) {
  const copy = <T>(x: T): T => (x === undefined || x === null ? x : JSON.parse(JSON.stringify(x)));
  return {
    fileIndex: async (companyId: string, op: any) => copy(await fileDoorOf(apps).fileIndex(companyId, copy(op))),
    fileTotalSync: async (companyId: string) => copy(await fileDoorOf(apps).fileTotalSync(companyId)),
    fileIndexCheck: async (companyId: string) => copy(await fileDoorOf(apps).fileIndexCheck(companyId)),
    appHostCode: async (app: string, env: any, versionId: string) => copy(await apps.edgeCode(app, env, versionId)),
    appNearCode: async (app: string, env: any, versionId: string) => copy(await apps.nearCode(app, env, versionId)),
    appHostSpec: async (app: string, env: any, cls: string, name: string, incarnation: string) => copy(await apps.hostSpec(app, env, cls, name, incarnation)),
    appObjectRegister: async (app: string, env: any, cls: string, name: string, incarnation: string, internal?: boolean) => copy(await apps.registerObject(app, env, cls, name, incarnation, internal)),
    appObjectSize: async (app: string, env: any, cls: string, name: string, bytes: number) => apps.noteObjectSize(app, env, cls, name, bytes),
    appObjectLease: async (app: string, env: any, cls: string, name: string, alarm?: boolean) => copy(apps.objectLease(app, env, cls, name, Date.now(), alarm)),
    appEdgeReport: async (r: any) => copy(await apps.edgeReport(copy(r))),
    appEdgeFile: async (filesId: string, path: string) => apps.edgeFile(filesId, path),
    appCronDone: async (r: any) => apps.cronDone(copy(r)),
    appImportClaim: async (job: string, slot: number) => copy(await apps.importClaim(job, slot)),
    appImportReport: async (r: any) => copy(await apps.importReport(copy(r)))
  };
}

/**
 * APP_IMPORT in Node: the runners of bulk R2 imports (app-import-runner.ts),
 * one per name, each with its own storage and an alarm that fires on a
 * timer (waits cut to maxWaitMs, so a test doesn't sleep out the backoffs).
 * settle() waits until no runner has an alarm or runs one. Calls back to
 * the company DO go to `apps` (hostControlOf); FILES and DB are the
 * company's (workerEnv), read when used.
 */
export function fakeImportRunners(o: { apps: (companyId: string) => CompanyApps; workerEnv: any; maxWaitMs?: number }) {
  const runners = new Map<string, any>();
  const alarms = new Map<string, number>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const pending: Promise<unknown>[] = [];
  const started: string[] = [];
  let running = 0;
  const fire = (name: string) => {
    timers.delete(name);
    alarms.delete(name);
    const r = runners.get(name);
    if (!r) return;
    running++;
    pending.push(r.alarm().catch((e: unknown) => console.error("fake import runner: alarm failed", e)).finally(() => running--));
  };
  const make = (name: string) => {
    const storage = fakeStorage();
    Object.assign(storage, {
      setAlarm: async (t: number) => {
        alarms.set(name, Number(t));
        clearTimeout(timers.get(name));
        timers.set(name, setTimeout(() => fire(name), Math.min(o.maxWaitMs ?? 30, Math.max(0, Number(t) - Date.now()))));
      },
      getAlarm: async () => alarms.get(name) ?? null,
      deleteAlarm: async () => {
        clearTimeout(timers.get(name));
        timers.delete(name);
        alarms.delete(name);
      }
    });
    const companyId = name.split(":")[0];
    const env = {
      get FILES() {
        return o.workerEnv.FILES;
      },
      get DB() {
        return o.workerEnv.DB;
      },
      COMPANY_DO: { idFromName: (n: string) => n, get: (cid: string) => hostControlOf(o.apps(cid || companyId)) }
    };
    const r = new AppImportRunner({ storage } as any, env as any);
    const start = r.start.bind(r);
    (r as any).start = async (x: any) => (started.push(name), start(structuredClone(x)));
    runners.set(name, r);
    return r;
  };
  const ns: any = { idFromName: (n: string) => n, get: (name: string) => runners.get(name) || make(name) };
  const settle = async (maxMs = 120_000) => {
    const end = Date.now() + maxMs;
    while (Date.now() < end) {
      if (pending.length) {
        await Promise.all(pending.splice(0));
        continue;
      }
      if (!timers.size && !running) return;
      await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error("fake import runners: not settled");
  };
  ns.settle = settle;
  return { ns, runners, started, settle };
}

/**
 * APP_CRON in Node: the runners of cron runs (app-cron-runner.ts), one per
 * name, each with its own storage whose alarm really fires (a timer, as
 * the platform's alarm; one alarm at a time per runner is the runner's own
 * doing). restart(name) is a runner restarting midway (an update, a
 * crash): a new instance on the same storage, whose alarm fires again (as
 * Cloudflare retries an alarm that was cut off). Calls back to the
 * company DO go to `apps` (hostControlOf).
 */
export function fakeCronRunners(o: { loader: any; hostsNs: any; exports: any; apps: (companyId: string) => CompanyApps; workerEnv: any }) {
  const runners = new Map<string, any>();
  const storages = new Map<string, any>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const pending: Promise<unknown>[] = [];
  const starts: { name: string; job: any }[] = [];
  const fire = (name: string) => {
    timers.delete(name);
    const r = runners.get(name);
    if (r) pending.push(r.alarm().catch((e: unknown) => console.error("fake cron runner: alarm failed", e)));
  };
  const make = (name: string) => {
    let storage = storages.get(name);
    if (!storage) {
      storage = fakeStorage();
      const set = storage.setAlarm.bind(storage);
      const del = storage.deleteAlarm.bind(storage);
      storage.setAlarm = async (t: number) => {
        await set(t);
        clearTimeout(timers.get(name));
        const wait = Math.max(0, Number(t) - Date.now());
        const timer = setTimeout(() => fire(name), wait);
        // A far watchdog doesn't keep a test's process alive
        if (wait > 5_000) timer.unref?.();
        timers.set(name, timer);
      };
      storage.deleteAlarm = async () => {
        clearTimeout(timers.get(name));
        timers.delete(name);
        await del();
      };
      storages.set(name, storage);
    }
    const companyId = name.split(":")[0];
    const ctx = { storage, exports: o.exports, waitUntil: (p: Promise<unknown>) => void pending.push(p), id: { toString: () => name } };
    const env = {
      LOADER: o.loader,
      get FILES() {
        return o.workerEnv.FILES;
      },
      get APP_CPU_RATE() {
        return o.workerEnv.APP_CPU_RATE;
      },
      APP_HOST: o.hostsNs,
      COMPANY_DO: { idFromName: (n: string) => n, get: (cid: string) => hostControlOf(o.apps(cid || companyId)) }
    };
    const r = new AppCronRunner(ctx as any, env as any);
    // start is RPC: its job is copied
    const start = r.start.bind(r);
    (r as any).start = async (job: any) => (starts.push({ name, job: structuredClone(job) }), start(structuredClone(job)));
    runners.set(name, r);
    return r;
  };
  const ns = {
    idFromName: (n: string) => n,
    get: (name: string) => runners.get(name) || make(name)
  };
  const restart = (name: string) => {
    make(name);
    fire(name);
  };
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
  };
  return { ns, runners, storages, starts, restart, settle };
}

/**
 * APP_HOST in Node: AppHost objects (app-host.ts) in this process, one per
 * name, each with its own storage (and alarm), sharing `facets` under the
 * names the company DO's facets had ("<app>:<env>" for App "main", else
 * "<app>:<env>:<Class>:<name>"), so tests see one list of facets. ctx.exports
 * has AppObjects (env.OBJECTS) and AppFiles (env.FILES, when workerEnv has
 * FILES) made with their props; `apps` finds a
 * company's CompanyApps for the AppHosts' calls back.
 */
export function fakeAppHosts(o: { loader: any; facets: { get: any; abort: any; delete: any }; facetStorages?: Map<string, ReturnType<typeof fakeStorage>>; apps: (companyId: string) => CompanyApps; workerEnv: any }) {
  const hosts = new Map<string, any>();
  const storages = new Map<string, any>();
  const pitr = fakePitr();
  const pending: Promise<unknown>[] = [];
  /** The AppHosts' calls back to the company DO, by method, while `on` */
  const calls = { on: true, list: [] as string[] };
  const tracked = <T extends object>(door: T): T =>
    new Proxy(door, {
      get: (t, k, r) => {
        const f = Reflect.get(t, k, r);
        return typeof f === "function"
          ? (...a: unknown[]) => {
              if (calls.on) calls.list.push(String(k));
              return f(...a);
            }
          : f;
      }
    });
  const exports = {
    AppGateway: () => null,
    AppObjects: (opts: { props: any }) => {
      const e = new (AppObjects as any)();
      e.ctx = { props: opts.props };
      e.env = o.workerEnv;
      return e;
    },
    // env.FILES (only when the worker env has a FILES bucket)
    AppFiles: (opts: { props: any }) => {
      const e = new (AppFiles as any)();
      e.ctx = { props: opts.props, waitUntil: (p: Promise<unknown>) => void pending.push(p) };
      e.env = o.workerEnv;
      return e;
    },
    // env.ASSETS (app-assets.ts): files through the company DO (COMPANY_DO)
    AppAssets: (opts: { props: any }) => {
      const e = new (AppAssets as any)();
      e.ctx = { props: opts.props };
      e.env = o.workerEnv;
      return e;
    }
  };
  const ns = {
    idFromName: (n: string) => n,
    get(id: string) {
      let h = hosts.get(id);
      if (!h) {
        const [companyId, key, env, cls, name] = id.split(":");
        const facetName = cls === "App" && name === "main" ? `${key}:${env}` : `${key}:${env}:${cls}:${name}`;
        const view = {
          get: (_n: string, startup: any) => o.facets.get(facetName, startup),
          abort: (_n: string, reason: unknown) => o.facets.abort(facetName, reason),
          delete: (_n: string) => o.facets.delete(facetName)
        };
        // The same storage after an abort (a new instance of the same object)
        let storage = storages.get(id);
        if (!storage) {
          storage = fakeStorage();
          storages.set(id, storage);
          Object.assign(storage, pitr.methods(id, storage, () => o.facetStorages?.get(facetName)));
        } else pitr.apply(id, storage, o.facetStorages?.get(facetName));
        const ctx = {
          storage,
          facets: view,
          exports,
          waitUntil: (p: Promise<unknown>) => void pending.push(p),
          id: { toString: () => id },
          // The whole object ends: its facet too; the next get() starts a new one
          abort: () => {
            pitr.calls.push({ op: "abort", id, at: Date.now() });
            o.facets.abort(facetName, new Error("aborted"));
            if (hosts.get(id) === h) hosts.delete(id);
          }
        };
        const hostEnv = {
          LOADER: o.loader,
          FILES: o.workerEnv.FILES,
          // D1 as the worker has it (a test may swap it in)
          get DB() {
            return o.workerEnv.DB;
          },
          // Copies of code (app-copies.ts), when a test has them
          get APP_NEAR() {
            return o.workerEnv.APP_NEAR;
          },
          get APP_COPIES() {
            return o.workerEnv.APP_COPIES;
          },
          BETTER_AUTH_SECRET: o.workerEnv.BETTER_AUTH_SECRET,
          APP_HOST: ns,
          COMPANY_DO: { idFromName: (n: string) => n, get: (cid: string) => tracked(hostControlOf(o.apps(cid || companyId))) }
        };
        h = new AppHost(ctx as any, hostEnv as any);
        // op is RPC: its request is copied as workerd copies it (a signal refused)
        const op = h.op.bind(h);
        h.op = async (spec: any, request: Request, opts?: any) => op(spec, rpcArgument(request), opts);
        hosts.set(id, h);
      }
      return h;
    }
  };
  /** Everything the AppHosts started in the background, done (log lines sent). */
  const settle = async () => {
    for (const h of hosts.values()) h.flushLines();
    while (pending.length) await Promise.all(pending.splice(0));
  };
  return { ns, hosts, storages, exports, settle, calls, pitr };
}

/** Delete an app (deleteApp: into the trash) and purge it from the trash
 *  at once: what happens to it after 7 days (trash.ts). */
export async function deleteForGood(c: { sql: any; apps: CompanyApps }, name: string): Promise<void> {
  const out = await c.apps.deleteApp(name, "s");
  if (out.error) throw new Error(String(out.error));
  const purged = await new CompanyTrash(c.sql, { app: c.apps.trashHandler(() => "s") }).purge(String(out.trashId));
  if ("error" in purged) throw new Error(purged.error);
}

/** A company with apps: its DO storage, documents, a paid plan, the fake
 *  loader and facets. `onHits`: what the edge reports for analytics. */
export function fakeCompany(
  opts: {
    paid?: boolean;
    onHits?: (hits: unknown[]) => void;
    companyId?: string;
    onAppError?: (app: string, env: string) => void;
    brand?: string | null;
    /** A subscriber's company the plan doesn't cover (plan.ts; app-seo.ts reads it) */
    inactive?: boolean;
    /** What promote sends to IndexNow (app-seo.ts); without it nothing is sent */
    indexNow?: (s: { origin: string; key: string; urls: string[] }) => Promise<unknown>;
    /** An unclaimed agent trial (apps.ts liveLocked) */
    agentTrial?: () => Promise<boolean>;
    /** The app runtimes (runtimes/index.ts); default the platform's */
    runtimes?: RuntimeRegistry;
    /** Its company is in the trash (company-trash.ts) */
    inTrash?: () => boolean;
    /** The company's repos ("source": "public": app-provenance.ts) */
    repoCtx?: AppsHostOptions["repoCtx"];
    /** A publishSource run ended (the public index of App Provenance follows) */
    onSourceChanged?: () => void;
    /** The company's region (its object's own id's: company-region.ts) */
    region?: "eu";
  } = {}
) {
  const db = new DatabaseSync(":memory:");
  const sql = sqlShim(db);
  // The company DO's own database size (metered as the company's storage)
  Object.defineProperty(sql, "databaseSize", { get: () => Number((db.prepare("SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()").get() as any).n) });
  db.exec("CREATE TABLE document (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)");
  sql.exec(CARD_TABLE_SQL);
  sql.exec(SECRET_TABLE_SQL);
  sql.exec(MAIL_QUOTA_TABLE_SQL);
  sql.exec(MAIL_RECORD_SQL);
  sql.exec(TRASH_SQL);
  ensureAppTables(sql);
  const { loader, calls, aborted: loaderAborted, cleanup } = fakeLoader();
  const f = fakeFacets();
  // D1: nothing stored, except the company's own domains (custom_domain
  // rows a test puts in ownDomainRows: app-address.ts reads them) and its
  // brand (opts.brand: company.brand, brand.ts)
  const ownDomainRows: any[] = [];
  const workerEnv = {
    LOADER: loader,
    BETTER_AUTH_SECRET: "test-auth-secret",
    DB: {
      prepare: (q: string) => ({
        bind: () => ({
          run: async () => ({}),
          first: async () =>
            /SELECT brand FROM "company"/.test(q) && opts.brand ? { brand: opts.brand } : /AS inactive FROM "company"/.test(q) ? { brand: opts.brand ?? null, inactive: opts.inactive ? 1 : 0 } : null,
          all: async () => ({ results: /custom_domain/.test(q) ? ownDomainRows.slice() : [] })
        })
      })
    }
  } as any;
  // The apps' Durable Objects (AppHosts) on the facets above; the company
  // DO's own facets (the old database copies until the sweep) apart
  const hosts = fakeAppHosts({ loader, facets: f.facets, facetStorages: f.storages, apps: () => apps, workerEnv });
  workerEnv.APP_HOST = hosts.ns;
  // The runners of cron runs (app-cron-runner.ts)
  const crons = fakeCronRunners({ loader, hostsNs: hosts.ns, exports: hosts.exports, apps: () => apps, workerEnv });
  workerEnv.APP_CRON = crons.ns;
  // The runners of bulk R2 imports (app-import-runner.ts)
  const imports = fakeImportRunners({ apps: () => apps, workerEnv });
  workerEnv.APP_IMPORT = imports.ns;
  // The company DO as env.OBJECTS (AppObjects) reaches it: usage reports
  workerEnv.COMPANY_DO = { idFromName: (n: string) => n, get: () => hostControlOf(apps) };
  const legacy = fakeFacets();
  const state = { facets: legacy.facets, exports: hosts.exports, waitUntil: () => {}, storage: { transactionSync: <T>(fn: () => T) => savepoint(db, fn) } } as any;
  const apps: CompanyApps = new CompanyApps({
    sql,
    state,
    env: workerEnv,
    companyId: async () => opts.companyId || "c1",
    ...(opts.region ? { region: opts.region } : {}),
    isPaid: async () => opts.paid !== false,
    onHits: opts.onHits,
    onAppError: opts.onAppError,
    indexNow: opts.indexNow,
    agentTrial: opts.agentTrial,
    runtimes: opts.runtimes,
    inTrash: opts.inTrash,
    repoCtx: opts.repoCtx,
    onSourceChanged: opts.onSourceChanged
  });
  let n = 0;
  const write = (title: string, content: string) => {
    sql.exec("DELETE FROM document WHERE title = ?", title);
    sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", `d${++n}`, title, content, new Date(Date.now() + n).toISOString());
  };
  apps.importQuietMs = 0;
  return { db, sql, apps, loader, calls, loaderAborted, facets: f, legacyFacets: legacy, write, cleanup, state, workerEnv, hosts, crons, imports, ownDomainRows };
}
