// The company objects' file index for the tests (file-index.ts): what
// CompanyDO's door does (FileIndexObject), one Node SQLite per company, so
// a test's COMPANY_DO can hold the index without the whole CompanyDO.
//   const files = fileObjects(db)          // db: the test's D1 (file_total)
//   env.COMPANY_DO = files.ns               // or withFileIndex(theirNs, files)
//   files.rows("c1").set({...})             // a row as if stored, sum kept
//   await files.settle()                    // the totals' writes to D1 done
import { DatabaseSync } from "node:sqlite";
import { FileIndexObject, LocalFileRows, type FileIndexOp, type FileRow } from "../src/capabilities/files/file-index";
import * as cold from "../src/capabilities/files/file-index-cold";

/** The Durable Object's sql.exec on Node's SQLite. */
export function doSql() {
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
      return Object.assign(
        rows.map((r) => ({ ...r })),
        { toArray: () => rows }
      );
    }
  };
}

export type FileObject = {
  sql: ReturnType<typeof doSql>;
  /** The company it is (storage "companyId"); undefined: never was one */
  stored?: string;
  destroyed: boolean;
  door: FileIndexObject;
  /** A new object on the same storage (an eviction) */
  wake: () => void;
  calls: number;
  pending: Promise<unknown>[];
  broken: boolean;
};

/** One object per company id with the door; db: D1 (its file_total). */
export function fileObjects(db: any, opt: { totalEveryMs?: number } = {}) {
  const objects = new Map<string, FileObject>();
  const object = (name: string): FileObject => {
    let o = objects.get(name);
    if (!o) {
      const sql = doSql();
      const pending: Promise<unknown>[] = [];
      const rec: any = { sql, stored: name, destroyed: false, calls: 0, pending, broken: false };
      rec.wake = () =>
        (rec.door = new FileIndexObject({
          sql,
          db,
          storedCompanyId: async () => rec.stored,
          destroyed: async () => rec.destroyed,
          background: (p: Promise<unknown>) => void pending.push(p),
          cold: async () => cold,
          // (D1's totals at once here; the minute: its own test in files-test.ts)
          totalEveryMs: opt.totalEveryMs ?? 0
        }));
      rec.wake();
      objects.set(name, rec);
      o = rec as FileObject;
    }
    return o;
  };
  const call = async <T>(o: FileObject, fn: () => Promise<T>): Promise<T> => {
    o.calls++;
    if (o.broken) throw new Error("object unreachable");
    // (an RPC: the answer is a copy)
    return structuredClone(await fn());
  };
  /** The door's methods of one object (what a stub of CompanyDO has) */
  const door = (name: string) => {
    const o = object(name);
    return {
      fileIndex: (c: string, op: FileIndexOp) => call(o, () => o.door.fileIndex(c, structuredClone(op))),
      fileTotalSync: (c: string) => call(o, () => o.door.fileTotalSync(c)),
      fileIndexCheck: (c: string) => call(o, () => o.door.fileIndexCheck(c))
    };
  };
  const ns = { idFromName: (name: string) => ({ name, toString: () => name }), get: (id: { name: string }) => door(id.name) };
  return {
    ns: ns as any,
    objects,
    object,
    door,
    /** A company's rows as its object has them (set and drop keep its sum) */
    rows: (c: string) => new LocalFileRows(object(c).sql, c),
    /** Its rows, by key */
    list: (c: string): FileRow[] => {
      const db = object(c).sql.db;
      // (an object never asked has no tables)
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'file_object'").get()) return [];
      return db.prepare("SELECT key, size, ver, updated_at FROM file_object ORDER BY key").all().map((r: any) => ({ ...r }));
    },
    raw: (c: string) => object(c).sql.db,
    /** The background work (the totals to D1) done */
    settle: async () => {
      for (const o of objects.values()) while (o.pending.length) await o.pending.shift();
    }
  };
}
export type FileObjects = ReturnType<typeof fileObjects>;

/** A test's own COMPANY_DO with the file index's door added to each stub
 *  (the stub's own methods win, but for the door's). */
export function withFileIndex(ns: any, files: FileObjects): any {
  return {
    ...ns,
    idFromName: (name: string) => ns.idFromName(name),
    get: (id: any) => {
      const stub = ns.get(id);
      const name = typeof id?.name === "string" ? id.name : String(id);
      return new Proxy(stub, {
        get(t, k, r) {
          if (k === "fileIndex" || k === "fileTotalSync" || k === "fileIndexCheck") return (files.door(name) as any)[k];
          return Reflect.get(t, k, r);
        }
      });
    }
  };
}
