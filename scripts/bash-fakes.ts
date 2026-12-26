// A company for the bash tool's checks (bash-test, bash-workerd-test's
// sibling): Node's SQLite for the company's object and D1, an in-memory R2,
// and the built shell (shell-worker.txt) run in this process where the
// Worker Loader would run it.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import source from "../src/capabilities/shell/shell-worker.txt";
import { TRASH_SQL } from "../src/platform/trash";
import { DOC_REV_SQL, MCP_DOC_SOURCE } from "../src/platform/doc-store";
import { CARD_TABLE_SQL } from "../src/platform/cards";
import { mcpContext, mcpRunTool, type McpCaller, type McpDeps } from "../src/mcp/mcp-tools";
import { isBase64Title } from "../src/capabilities/files/images";
import { documentBytes } from "../src/capabilities/shell/tree";
import { sqlShim } from "./app-fakes";
import { fileObjects } from "./file-index-fakes";

export const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
/** Every byte, so no text: 600 of them */
export const BIN = Uint8Array.from({ length: 600 }, (_, i) => (i * 7) % 256);
export const bytesOf = (v: string | Uint8Array) => (typeof v === "string" ? new TextEncoder().encode(v) : v);
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));

const dir = mkdtempSync(join(tmpdir(), "shell-worker-"));
writeFileSync(join(dir, "shell.mjs"), source.replace(/(import\s*\{[^}]*\}\s*from\s*)"cloudflare:workers"/, '$1"./workers.mjs"'));
writeFileSync(join(dir, "workers.mjs"), "export class WorkerEntrypoint {}");
const shell = (await import(pathToFileURL(join(dir, "shell.mjs")).href)) as { Shell: new () => { run(i: unknown, r: unknown): Promise<any> } };
rmSync(dir, { recursive: true, force: true });

class R2 {
  objects = new Map<string, { bytes: Uint8Array; type?: string; at?: Date }>();
  /** Runs before a call; throwing fails it */
  on: ((op: string, key: string) => unknown) | null = null;
  private meta = (key: string, o: { bytes: Uint8Array; type?: string; at?: Date }) => ({ key, size: o.bytes.byteLength, etag: createHash("md5").update(o.bytes).digest("hex"), uploaded: (o.at ??= new Date()), httpMetadata: { contentType: o.type } });
  async head(key: string) {
    const o = this.objects.get(key);
    return o ? this.meta(key, o) : null;
  }
  /** The most bytes one get gave */
  largest = 0;
  async get(key: string, opts?: { range?: { offset: number; length: number } }) {
    await this.on?.("get", key);
    const o = this.objects.get(key);
    if (!o) return null;
    const bytes = opts?.range ? o.bytes.subarray(opts.range.offset, opts.range.offset + opts.range.length) : o.bytes;
    this.largest = Math.max(this.largest, bytes.byteLength);
    return { ...this.meta(key, o), body: new Response(bytes as any).body! };
  }
  async createMultipartUpload(key: string, opts?: any) {
    const parts: ArrayBuffer[] = [];
    return { uploadPart: async (n: number, b: ArrayBuffer) => ((parts[n - 1] = b), { partNumber: n, etag: "p" + n }), complete: async () => this.put(key, new Uint8Array(await new Blob(parts).arrayBuffer()), opts), abort: async () => {} };
  }
  async put(key: string, value: any, opts?: { httpMetadata?: { contentType?: string }; onlyIf?: unknown }) {
    await this.on?.("put", key);
    const bytes = value instanceof Uint8Array ? value.slice() : new Uint8Array(await new Response(value).arrayBuffer());
    if (opts?.onlyIf && this.objects.has(key)) return null;
    const o = { bytes, type: opts?.httpMetadata?.contentType };
    this.objects.set(key, o);
    return this.meta(key, o);
  }
  async delete(keys: string | string[]) {
    for (const k of [keys].flat()) this.objects.delete(k);
  }
}

function d1() {
  const raw = new DatabaseSync(":memory:");
  for (const f of ["0013_daily_caps", "0022_files", "0120_file_total"]) raw.exec(readFileSync(`migrations/${f}.sql`, "utf8"));
  raw.exec("CREATE TABLE company_usage (company_id TEXT, month TEXT, app TEXT, metric TEXT, amount REAL)");
  const stmt = (q: string, args: any[] = []) => ({
    bind: (...a: any[]) => stmt(q, a),
    first: async () => (raw.prepare(q).get(...args) as any) ?? null,
    run: async () => ({ success: true, meta: { changes: Number(raw.prepare(q).run(...args).changes) } }),
    all: async () => ({ results: raw.prepare(q).all(...args) })
  });
  return { raw, prepare: (q: string) => stmt(q), batch: async (s: any[]) => Promise.all(s.map((x) => x.all())) } as any;
}

const CHAT_MESSAGE = "CREATE TABLE chat_message (id TEXT PRIMARY KEY, role TEXT NOT NULL, content TEXT NOT NULL, source TEXT, created_at TEXT NOT NULL)";
/** The Worker Loader, for the shell alone */
export const shellLoader = (on: { before?: (name: string) => unknown; after?: () => unknown; timeMs?: () => number | null } = {}) => ({
  get: (name: string, code: () => any) => ({
    getEntrypoint: () => ({
      run: async (input: unknown, reader: unknown) => {
        const k = code();
        if (k.globalOutbound !== null || Object.keys(k.env).length) throw new Error("the shell has a network or bindings");
        on.before?.(name);
        const out = await new shell.Shell().run({ ...structuredClone(input as object), ...(on.timeMs?.() ? { timeMs: on.timeMs() } : {}) }, async (refs: number[]) => structuredClone(await (reader as any)(refs)));
        await on.after?.();
        return structuredClone(out);
      }
    })
  })
});
let companies = 0;
export function company(o: { apps?: string[]; paid?: boolean } = {}) {
  const id = "c" + ++companies;
  const apps = o.apps ?? ["shop"];
  const raw = new DatabaseSync(":memory:");
  const sql = sqlShim(raw) as any;
  sql.exec("CREATE TABLE document (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)");
  for (const s of [DOC_REV_SQL, TRASH_SQL, CARD_TABLE_SQL, "CREATE TABLE app (name TEXT PRIMARY KEY)", CHAT_MESSAGE]) sql.exec(s);
  for (const a of apps) sql.exec("INSERT INTO app (name) VALUES (?)", a);
  const db = d1();
  // The company's file index: in its object (file-index.ts)
  const files = fileObjects(db);
  const r2 = new R2();
  const changed: string[] = [];
  const c = {
    id,
    sql,
    db,
    files,
    r2,
    changed,
    apps,
    /** Runs when a command is done, before anything is saved */
    after: null as null | (() => unknown),
    /** A command's time, when not its 20 seconds */
    timeMs: null as null | number,
    runs: 0,
    loads: [] as string[]
  };
  const loader = shellLoader({
    before: (name) => (c.loads.push(name), c.runs++),
    after: () => c.after?.(),
    timeMs: () => c.timeMs
  });
  const env = { DB: db, FILES: r2, LOADER: loader, COMPANY_DO: files.ns } as any;
  const deps: McpDeps = {
    sql,
    db,
    env,
    apps: { hasApp: (n: string) => apps.includes(n), noteFilesDelta() {}, shownOn: function () { return this; }, trashHandler: () => ({ restore: () => ({ error: "no" }), purge() {} }), knownOwnDomains: () => ({}), sitesDomain: () => undefined } as any,
    companyId: id,
    companySlug: "acme",
    companyName: "Acme",
    paid: o.paid ?? true,
    onDataChange: (t) => changed.push(t),
    transact: (fn) => {
      raw.exec("SAVEPOINT s");
      try {
        const v = fn();
        raw.exec("RELEASE s");
        return v;
      } catch (e) {
        raw.exec("ROLLBACK TO s; RELEASE s");
        throw e;
      }
    }
  };
  const caller: McpCaller = { userId: "u1", grantId: "g-" + id, client: "Claude", origin: "https://firmkit.test" };
  const call = async (name: string, args: Record<string, unknown>, by: Partial<McpCaller> = {}): Promise<any> => {
    const a = await mcpRunTool(mcpContext(deps, { ...caller, ...by }), name, args);
    if ("unknownTool" in a) return a;
    return JSON.parse((a.content[0] as { text: string }).text);
  };
  let made = Date.now() - 1e6;
  const key = (path: string) => {
    const m = /^apps\/([^/]+)\/(preview|production)\/(.+)$/.exec(path);
    return m ? `${id}/apps/${m[1]}/${m[2]}/${m[3]}` : `${id}/files/${path}`;
  };
  return Object.assign(c, {
    deps,
    call,
    key,
    /** Only looks */
    bash: (command: string, by?: Partial<McpCaller>) => call("bash", { command }, by),
    bashWrite: (command: string, by?: Partial<McpCaller>) => call("bashWrite", { command }, by),
    undo: (trashId: string) => call("restoreFromTrash", { id: trashId }),
    doc(title: string, content: string | Uint8Array = `text of ${title}\n`, o: { id?: string; source?: string } = {}) {
      const docId = o.id || crypto.randomUUID();
      sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", docId, title, typeof content === "string" ? content : b64(content), new Date((made += 1000)).toISOString());
      if (o.source) sql.exec("INSERT OR REPLACE INTO document_source (id, host, saved_at) VALUES (?, ?, ?)", docId, o.source, new Date().toISOString());
      return docId;
    },
    async file(path: string, content: string | Uint8Array) {
      const b = bytesOf(content);
      await r2.put(key(path), b, { httpMetadata: { contentType: "application/octet-stream" } });
      files.rows(id).set({ key: key(path), size: b.byteLength, ver: crypto.randomUUID(), updated_at: new Date().toISOString() });
    },
    /** Its row says another size than what is stored: an old one is wrong
     *  (until the reconcile), a new one an upload's that isn't stored yet */
    miscount(path: string, size: number, minutes = 11) {
      const row = files.rows(id).get(key(path))!;
      files.rows(id).set({ ...row, size, ver: "v" + size, updated_at: new Date(Date.now() - minutes * 60_000).toISOString() });
    },
    idOf: (title: string) => (sql.exec("SELECT id FROM document WHERE title = ? ORDER BY created_at DESC, rowid DESC", title)[0] as any)?.id as string | undefined,
    sourceOf: (docId: string) => (sql.exec("SELECT host FROM document_source WHERE id = ?", docId)[0] as any)?.host ?? null,
    /** Every document and stored file: path to content (a text as text) */
    all(): Record<string, string> {
      const out: Record<string, string> = {};
      const text = (b: Uint8Array) => {
        try {
          return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
        } catch {
          return "base64:" + b64(b);
        }
      };
      for (const d of sql.exec("SELECT title, content FROM document ORDER BY created_at, rowid") as any[]) {
        const t = String(d.title) in out ? `${d.title} (again)` : String(d.title);
        out[t] = text(isBase64Title(d.title) ? documentBytes(d.title, d.content) : bytesOf(d.content));
      }
      for (const [k, o] of r2.objects) {
        const m = k.slice(id.length + 1).match(/^(?:files\/(.+)|apps\/([^/]+)\/([^/]+)\/(.+))$/);
        if (m) out[m[1] ?? `apps/${m[2]}/${m[3]}/${m[4]}`] = text(o.bytes);
      }
      return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
    },
    /** What the trash keeps in storage, and that the index counts exactly the stored files */
    trashKeys: () => [...r2.objects.keys()].filter((k) => k.startsWith(`${id}/trash/`)),
    trashRows: () => [...sql.exec("SELECT id, kind, name FROM trash")] as any[],
    counted: () => files.list(id).map((r) => `${r.key} ${r.size}`),
    stored: () => [...r2.objects].map(([k, v]) => `${k} ${v.bytes.byteLength}`).sort()
  });
}
export type Company = ReturnType<typeof company>;
export { MCP_DOC_SOURCE };
