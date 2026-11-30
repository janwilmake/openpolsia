// Fakes for testing worker apps in Node (scripts/app-logs-test.ts): the
// company DO's SQLite, a Worker Loader that really runs the modules it is
// given (written to a temporary folder and imported), and Durable Object
// facets with their own SQLite database each. They follow the shapes
// apps.ts uses; they are not workerd: no isolation, no CPU limits, and
// Node's Request/Response (undici) stand in for the runtime's.
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { CompanyApps, ensureAppTables } from "../src/apps";
import { CARD_TABLE_SQL } from "../src/cards";
import { SECRET_TABLE_SQL } from "../src/secrets";

/** The DO's sql.exec on Node's SQLite: rows (iterable, toArray), several
 *  statements at once without arguments, columnNames and rowsWritten. */
export function sqlShim(db: DatabaseSync) {
  return {
    exec(q: string, ...args: any[]) {
      const trimmed = q.trim();
      const many = !args.length && trimmed.replace(/;\s*$/, "").includes(";");
      if (many) {
        const before = Number((db.prepare("SELECT total_changes() AS n").get() as any).n);
        db.exec(q);
        const written = Number((db.prepare("SELECT total_changes() AS n").get() as any).n) - before;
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
      } else written = Number(st.run(...args).changes);
      const columnNames = reader ? st.columns().map((c: any) => c.name) : [];
      return Object.assign(rows, { toArray: () => rows, columnNames, rowsWritten: written, rowsRead: rows.length });
    }
  };
}

/** A Durable Object storage (facet or company DO) on its own database. */
export function fakeStorage() {
  const db = new DatabaseSync(":memory:");
  const sql = sqlShim(db) as any;
  Object.defineProperty(sql, "databaseSize", { get: () => Number((db.prepare("SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()").get() as any).n) });
  let depth = 0;
  const storage = {
    sql,
    db,
    transactionSync<T>(fn: () => T): T {
      const sp = `sp${++depth}`;
      db.exec(`SAVEPOINT ${sp}`);
      try {
        const out = fn();
        db.exec(`RELEASE ${sp}`);
        return out;
      } catch (e) {
        db.exec(`ROLLBACK TO ${sp}`);
        db.exec(`RELEASE ${sp}`);
        throw e;
      } finally {
        depth--;
      }
    },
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
  return storage;
}

const STUB = `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
`;

/** A Worker Loader that runs the code: each id's modules are written to a
 *  folder ("cloudflare:workers" points to a stub) and imported. */
export function fakeLoader() {
  const root = mkdtempSync(join(tmpdir(), "op-loader-"));
  const workers = new Map<string, any>();
  const calls: { id: string; code: any }[] = [];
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
          else if (mod.json !== undefined) writeFileSync(file + ".mjs", `export default ${JSON.stringify(mod.json)};`);
          else writeFileSync(file, `export default ${JSON.stringify(String(mod.text))};`);
        }
        const mod = await import(pathToFileURL(join(dir, code.mainModule)).href + `?v=${n}`);
        return { mod, env: code.env || {} };
      })();
      const worker = {
        ready,
        getEntrypoint() {
          return {
            async fetch(request: Request) {
              const { mod, env } = await ready;
              const d = mod.default;
              const ctx = { waitUntil() {}, passThroughOnException() {} };
              if (typeof d === "function") return new d(ctx, env).fetch(request);
              return d.fetch(request, env, ctx);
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
  return { loader, calls, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** ctx.facets: one instance per name (until abort), each with its own
 *  database that survives abort (like the real facets). */
export function fakeFacets() {
  const storages = new Map<string, ReturnType<typeof fakeStorage>>();
  const running = new Map<string, Promise<any>>();
  const aborted: string[] = [];
  const facets = {
    get(name: string, startup: () => any) {
      return {
        async fetch(request: Request) {
          let inst = running.get(name);
          if (!inst) {
            inst = (async () => {
              const opts = await startup();
              const { worker, name: cls } = opts.class;
              const { mod, env } = await worker.ready;
              let storage = storages.get(name);
              if (!storage) storages.set(name, (storage = fakeStorage()));
              const ctx = { storage, id: { toString: () => "facet:" + name }, waitUntil() {}, abort() {} };
              return new mod[cls](ctx, env);
            })();
            running.set(name, inst);
          }
          return (await inst).fetch(request);
        }
      };
    },
    abort(name: string) {
      aborted.push(name);
      running.delete(name);
    },
    delete(name: string) {
      running.delete(name);
      storages.delete(name);
    }
  };
  return { facets, storages, aborted, running };
}

/** A company with apps: its DO storage, documents, a paid plan, the fake
 *  loader and facets. */
export function fakeCompany(opts: { paid?: boolean } = {}) {
  const db = new DatabaseSync(":memory:");
  const sql = sqlShim(db);
  db.exec("CREATE TABLE document (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)");
  sql.exec(CARD_TABLE_SQL);
  sql.exec(SECRET_TABLE_SQL);
  ensureAppTables(sql);
  const { loader, calls, cleanup } = fakeLoader();
  const f = fakeFacets();
  const state = { facets: f.facets, exports: { AppGateway: () => null } } as any;
  const apps = new CompanyApps({
    sql,
    state,
    env: { LOADER: loader, BETTER_AUTH_SECRET: "test-auth-secret", DB: { prepare: () => ({ bind: () => ({ run: async () => ({}), first: async () => null }) }) } } as any,
    companyId: async () => "c1",
    isPaid: async () => opts.paid !== false
  });
  let n = 0;
  const write = (title: string, content: string) => {
    sql.exec("DELETE FROM document WHERE title = ?", title);
    sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", `d${++n}`, title, content, new Date(Date.now() + n).toISOString());
  };
  return { db, sql, apps, loader, calls, facets: f, write, cleanup };
}
