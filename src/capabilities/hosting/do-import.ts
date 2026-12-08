// importAppData from "durable-object": an old Cloudflare Worker's Durable
// Objects copied into the app's objects of the same binding, object by
// object, by name. The old worker runs the move kit (move-kit.ts): its
// /__firmkit/export route reads each object's storage from inside the
// object, in the format of a move between companies, and the pages go into
// the new object with the wrapper's MOVE_IMPORT_OP phases (begin empties
// it, tables, rows, kv, finish: indexes, views, triggers, sqlite_sequence
// and the counts). This file is the driver; apps.ts gives it the two ends
// (the old worker, the new object) and the limits.
//
// Per object: a digest first (the kit's, of everything; taken before the
// export, so a change during the copy shows up later), then the export
// pages, then finish (counts checked against the export's, the object's
// alarm set, its facet restarted so its constructor sees the data). With
// onlyChanged, an object whose digest equals the one of its last import is
// skipped: the final delta during the write freeze. State between calls
// (the object in progress, the digests of the last imports) is in the
// company DO's app_do_import table, per app incarnation; the tool's cursor
// is the index in the caller's list and a run id.
//
// Names: the app here reaches an object by env.NAME.idFromName(name), which
// is the name itself, or for any other text "n-" and a hash
// (app-runtime.ts __objectName, objectNameOf below). An object the old
// worker reached by id (idFromString) has no name Cloudflare tells: the kit
// reports ctx.id.name or what the founder's nameOf gives, else the object
// is imported under its 64-hex id, which is what idFromString(id) reaches
// here (the app stored those ids, so they keep working).
//
// What the old worker sends is checked before it is written: tables and
// other schema objects only CREATE statements of their own kind, never a
// name of the platform's (sqlite_, _cf_, _openpolsia_); rows only into the
// tables of that export.
import { cfJson, CF_API, ImportError, HEX32 } from "./app-import";

export const DO_IMPORT_LIMITS = {
  /** Objects named in one list (objects or ids) */
  listObjects: 200,
  /** Bytes of one export page (the kit caps at 8 MB) */
  pageBytes: 2_000_000,
  /** Bytes of one digest step */
  digestBytes: 8_000_000,
  /** An answer of the old worker */
  responseBytes: 12 * 1024 * 1024,
  /** One request to the old worker */
  fetchMs: 30_000,
  /** One importAppData call, then a cursor */
  callMs: 20_000,
  /** Object ids per page of Cloudflare's listing */
  listPage: 200
};

/** A name as the app's env.X.idFromName(name) makes it (app-runtime.ts
 *  __objectName: keep the two the same). */
export function objectNameOf(n: string): string {
  const s = String(n);
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(s)) return s;
  const h = (seed: number) => {
    let h1 = 0xdeadbeef ^ seed,
      h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 2654435761);
      h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
  };
  return "n-" + h(1) + h(2);
}

/** The old worker's base address: https, a host name (no IP, no
 *  credentials); its path kept (a worker on a route under a path). */
export function exportBaseError(raw: string): { base: string } | { error: string } {
  let u: URL;
  try {
    u = new URL(String(raw || ""));
  } catch {
    return { error: 'exportUrl is the old worker\'s address, e.g. "https://my-worker.me.workers.dev".' };
  }
  if (u.protocol !== "https:") return { error: "exportUrl must be https." };
  if (u.username || u.password) return { error: "exportUrl can't hold a user or password: the token goes in the secret." };
  const host = u.hostname.toLowerCase();
  if (!host.includes(".") || /^[\d.]+$/.test(host) || host.startsWith("[") || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) {
    return { error: "exportUrl must be the old worker's public host name (workers.dev or its own domain)." };
  }
  const path = u.pathname.replace(/\/+$/, "").replace(/\/__firmkit\/export$/, "");
  return { base: `${u.origin}${path}` };
}

/** A reference to one object of the old worker: by name or by id. */
export type ObjectRef = { name: string } | { id: string };
export const refKey = (r: ObjectRef) => ("name" in r ? `n:${r.name}` : `i:${r.id}`);

/** The refs of a call: names (objects) or ids, checked. */
export function objectRefs(objects: unknown, ids: unknown): ObjectRef[] | { error: string } {
  const has = (x: unknown) => Array.isArray(x) && x.length > 0;
  if (has(objects) && has(ids)) return { error: "Give objects (names) or ids, not both in one call." };
  if (!has(objects) && !has(ids)) return { error: 'Give the objects to import: objects (the names the old worker passes to idFromName, e.g. ["lobby"]) or ids (64-hex ids; list them with "list": true).' };
  const list = (has(objects) ? objects : ids) as unknown[];
  if (list.length > DO_IMPORT_LIMITS.listObjects) return { error: `At most ${DO_IMPORT_LIMITS.listObjects} objects per list: split it (each list runs to the end with its cursor).` };
  const out: ObjectRef[] = [];
  const seen = new Set<string>();
  for (const x of list) {
    if (typeof x !== "string" || !x) return { error: "Each object is a non-empty string." };
    if (has(ids) && !/^[0-9a-f]{64}$/.test(x)) return { error: `${JSON.stringify(x).slice(0, 80)} isn't a Durable Object id (64 hex characters).` };
    if (x.length > 512) return { error: "An object's name is at most 512 characters." };
    const r: ObjectRef = has(ids) ? { id: x } : { name: x };
    if (seen.has(refKey(r))) continue;
    seen.add(refKey(r));
    out.push(r);
  }
  return out;
}

// ---------- What the old worker sends, checked ----------

const RESERVED = /^(sqlite_|_cf_|_openpolsia_)/i;
const KINDS: Record<string, RegExp> = {
  table: /^\s*CREATE\s+TABLE\s/i,
  index: /^\s*CREATE\s+(UNIQUE\s+)?INDEX\s/i,
  view: /^\s*CREATE\s+(TEMP\s+|TEMPORARY\s+)?VIEW\s/i,
  trigger: /^\s*CREATE\s+(TEMP\s+|TEMPORARY\s+)?TRIGGER\s/i
};

export interface ExportSchema {
  tables: { name: string; sql: string; cols: string[]; rowid: boolean; rows: number; bytes: number }[];
  others: { type: string; name: string; sql: string }[];
  seq: { name: string; seq: number }[];
}

/** The first export page's schema, or why it can't be written. */
export function checkSchema(s: any): ExportSchema | { error: string } {
  if (!s || typeof s !== "object" || !Array.isArray(s.tables) || !Array.isArray(s.others)) return { error: "the old worker's answer has no schema (is it the move kit's?)." };
  const names = new Set<string>();
  const sqlOk = (sql: unknown, kind: string) => typeof sql === "string" && sql.length <= 100_000 && KINDS[kind]?.test(sql) && !/_openpolsia_|\b_cf_/i.test(sql);
  for (const t of s.tables) {
    if (!t || typeof t.name !== "string" || !t.name || RESERVED.test(t.name)) return { error: `a table name the platform keeps: ${JSON.stringify(t?.name).slice(0, 60)}.` };
    if (!sqlOk(t.sql, "table") || hasStatementBreak(t.sql)) return { error: `the table ${JSON.stringify(t.name).slice(0, 60)} isn't one CREATE TABLE statement.` };
    if (!Array.isArray(t.cols) || !t.cols.every((c: unknown) => typeof c === "string")) return { error: `the table ${JSON.stringify(t.name).slice(0, 60)} has no column list.` };
    names.add(t.name);
  }
  for (const o of s.others) {
    if (!o || typeof o.name !== "string" || RESERVED.test(o.name) || !KINDS[o.type] || o.type === "table") return { error: `a schema object the import can't make: ${JSON.stringify(o?.name).slice(0, 60)}.` };
    if (!sqlOk(o.sql, o.type) || (o.type !== "trigger" && hasStatementBreak(o.sql))) return { error: `the ${o.type} ${JSON.stringify(o.name).slice(0, 60)} isn't one CREATE ${o.type.toUpperCase()} statement.` };
  }
  const seq = Array.isArray(s.seq) ? s.seq.filter((x: any) => x && names.has(x.name) && Number.isFinite(Number(x.seq))).map((x: any) => ({ name: String(x.name), seq: Number(x.seq) })) : [];
  return {
    tables: s.tables.map((t: any) => ({ name: t.name, sql: t.sql, cols: t.cols, rowid: t.rowid !== false, rows: Number(t.rows) || 0, bytes: Number(t.bytes) || 0 })),
    others: s.others.map((o: any) => ({ type: o.type, name: o.name, sql: o.sql })),
    seq
  };
}

/** A ";" outside quotes (a second statement), trailing ones aside. */
function hasStatementBreak(sql: string): boolean {
  let q: string | null = null;
  const s = sql.replace(/;\s*$/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) q = null;
    } else if (c === "'" || c === '"' || c === "`") q = c;
    else if (c === "[") q = "]";
    else if (c === "-" && s[i + 1] === "-") {
      const nl = s.indexOf("\n", i);
      if (nl < 0) break;
      i = nl;
    } else if (c === ";") return true;
  }
  return false;
}

/** A page of rows: only into the export's own tables, with their columns. */
function checkRows(rows: unknown, tables: Map<string, string[]>): { table: string; cols: string[]; rowid: boolean; rows: unknown[][] }[] | { error: string } {
  if (rows === undefined || rows === null) return [];
  if (!Array.isArray(rows)) return { error: "rows isn't a list." };
  for (const p of rows as any[]) {
    const cols = p && tables.get(p.table);
    if (!cols) return { error: `rows for a table that isn't in the export: ${JSON.stringify(p?.table).slice(0, 60)}.` };
    if (!Array.isArray(p.cols) || p.cols.length !== cols.length || p.cols.some((c: unknown, i: number) => c !== cols[i])) return { error: `rows of ${JSON.stringify(p.table).slice(0, 60)} with other columns than its schema.` };
    if (!Array.isArray(p.rows)) return { error: "a page's rows aren't a list." };
  }
  return rows as any;
}

// ---------- The driver ----------

/** One object's state between calls (app_do_import.state). */
export interface ObjectState {
  run: string;
  phase: "digest" | "export" | "done" | "failed";
  /** The name here (known after the first answer) */
  target?: string;
  dc?: unknown;
  digest?: string;
  ec?: unknown;
  others?: ExportSchema["others"];
  seq?: ExportSchema["seq"];
  tables?: [string, string[]][];
  expected?: Record<string, number>;
  alarm?: number | null;
  rows?: number;
  keys?: number;
  error?: string;
}

export interface DoImportPort {
  /** One request to the old worker's route (its JSON); throws ImportError */
  remote(body: Record<string, unknown>): Promise<any>;
  /** One MOVE_IMPORT_OP phase on the object named `target` here: its JSON,
   *  with the database's size after it */
  local(target: string, body: Record<string, unknown>): Promise<{ answer: any; bytes: number | null } | { error: string }>;
  /** The object is in: its alarm set, its facet restarted */
  done(target: string, alarm: number | null): Promise<string | null>;
  /** Why an object of this many bytes can't come in (limits), or null */
  room(target: string, bytes: number): string | null;
  /** The most bytes one object may hold here */
  objectMax: number;
  state(ref: ObjectRef): { state: ObjectState | null; lastDigest: string | null; lastTarget: string | null };
  save(ref: ObjectRef, s: ObjectState): void;
  /** Rows and keys written (the app's usage) */
  wrote(n: number): void;
  now?: () => number;
}

export interface DoImportResult {
  imported: { object: string; as: string; rows: number; keys: number; note?: string }[];
  unchanged: string[];
  failed: { object: string; error: string }[];
  /** The object in progress when the call's time ran out */
  inProgress?: { object: string; rows: number; keys: number };
  cursor: string | null;
}

const label = (r: ObjectRef) => ("name" in r ? r.name : r.id);

/** One call: from the cursor's object on, until the list ends or the call's
 *  time is up. Errors of the old worker as a whole (unreachable, the token)
 *  stop the call (ImportError); an object's own error fails that object. */
export async function importObjects(o: { refs: ObjectRef[]; cursor?: string; onlyChanged: boolean; port: DoImportPort; newRun: () => string }): Promise<DoImportResult> {
  const now = o.port.now || Date.now;
  const started = now();
  let start = 0;
  let run: string;
  if (o.cursor) {
    const m = /^(\d+)\.([A-Za-z0-9]{6,32})$/.exec(o.cursor);
    if (!m || Number(m[1]) > o.refs.length) throw new ImportError("cursor isn't one this tool gave (pass the same list again with it).");
    start = Number(m[1]);
    run = m[2];
  } else run = o.newRun();
  const out: DoImportResult = { imported: [], unchanged: [], failed: [], cursor: null };
  // Each call gets at least one request to the old worker done (progress)
  let steps = 0;
  const port: DoImportPort = { ...o.port, remote: (b) => (steps++, o.port.remote(b)) };
  const late = () => steps > 0 && now() - started >= DO_IMPORT_LIMITS.callMs;
  for (let i = start; i < o.refs.length; i++) {
    const ref = o.refs[i];
    const r = await importOne(ref, run, o.onlyChanged, port, late);
    if (r.kind === "imported") out.imported.push({ object: label(ref), as: r.target, rows: r.rows, keys: r.keys, ...(r.note ? { note: r.note } : {}) });
    else if (r.kind === "unchanged") out.unchanged.push(label(ref));
    else if (r.kind === "failed") out.failed.push({ object: label(ref), error: r.error });
    else {
      out.inProgress = { object: label(ref), rows: r.rows, keys: r.keys };
      out.cursor = `${i}.${run}`;
      return out;
    }
    if (i + 1 < o.refs.length && late()) {
      out.cursor = `${i + 1}.${run}`;
      return out;
    }
  }
  return out;
}

type OneResult =
  | { kind: "imported"; target: string; rows: number; keys: number; note?: string }
  | { kind: "unchanged" }
  | { kind: "failed"; error: string }
  | { kind: "paused"; rows: number; keys: number };

async function importOne(ref: ObjectRef, run: string, onlyChanged: boolean, port: DoImportPort, late: () => boolean): Promise<OneResult> {
  const have = port.state(ref);
  let s: ObjectState = have.state && have.state.run === run && (have.state.phase === "digest" || have.state.phase === "export") ? have.state : { run, phase: "digest" };
  const fail = (error: string): OneResult => {
    port.save(ref, { run, phase: "failed", target: s.target, error: error.slice(0, 500) });
    return { kind: "failed", error };
  };
  const ask = async (body: Record<string, unknown>) => {
    const a = await port.remote({ ...("name" in ref ? { name: ref.name } : { id: ref.id }), ...body });
    if (!a || typeof a !== "object") throw new ImportError("The old worker's answer isn't the move kit's (JSON with ok).");
    return a;
  };
  try {
    // The digest, before anything is read for the copy
    while (s.phase === "digest") {
      if (late()) {
        port.save(ref, s);
        return { kind: "paused", rows: 0, keys: 0 };
      }
      const a = await ask({ op: "digest", cursor: s.dc ?? null, maxBytes: DO_IMPORT_LIMITS.digestBytes });
      if (a.ok !== true) return fail(String(a.error || "the old object refused the digest").slice(0, 400));
      if (!s.target) {
        const reported = typeof a.name === "string" && a.name ? a.name : null;
        s.target = "name" in ref ? objectNameOf(ref.name) : reported ? objectNameOf(reported) : ref.id;
      }
      if (typeof a.digest === "string") {
        s.digest = a.digest;
        s.dc = undefined;
        if (onlyChanged && have.lastDigest === a.digest && have.lastTarget === s.target) {
          port.save(ref, { run, phase: "done", target: s.target, digest: a.digest });
          return { kind: "unchanged" };
        }
        s.phase = "export";
        s.ec = undefined;
      } else if (a.cursor) s.dc = a.cursor;
      else return fail("the old object's digest answer has no digest and no cursor.");
    }
    const target = s.target!;
    // The first page: the schema; the new object emptied and its tables made
    if (s.ec === undefined) {
      const a = await ask({ op: "export", cursor: null, maxBytes: DO_IMPORT_LIMITS.pageBytes });
      if (a.ok !== true) return fail(String(a.error || "the old object refused the export").slice(0, 400));
      const schema = checkSchema(a.schema);
      if ("error" in schema) return fail(schema.error);
      const bytes = schema.tables.reduce((n, t) => n + t.bytes, 0);
      if (bytes > port.objectMax) return fail(`it holds ${mb(bytes)} of table data, more than an object may hold here (${mb(port.objectMax)}).`);
      const room = port.room(target, bytes);
      if (room) return fail(room);
      for (const step of [{ phase: "begin" }, { phase: "tables", tables: schema.tables.map((t) => ({ name: t.name, sql: t.sql })) }]) {
        const r = await port.local(target, step);
        if ("error" in r) return fail(r.error);
      }
      s.others = schema.others;
      s.seq = schema.seq;
      s.tables = schema.tables.map((t) => [t.name, t.cols]);
      s.expected = Object.fromEntries(schema.tables.map((t) => [t.name, t.rows]));
      s.alarm = typeof a.alarm === "number" && Number.isFinite(a.alarm) ? a.alarm : null;
      s.ec = a.cursor ?? null;
      s.rows = 0;
      s.keys = 0;
      port.save(ref, s);
    }
    const tables = new Map(s.tables || []);
    // The pages
    while (s.ec) {
      if (late()) {
        port.save(ref, s);
        return { kind: "paused", rows: s.rows || 0, keys: s.keys || 0 };
      }
      const a = await ask({ op: "export", cursor: s.ec, maxBytes: DO_IMPORT_LIMITS.pageBytes });
      if (a.ok !== true) return fail(String(a.error || "the old object refused the export").slice(0, 400));
      const rows = checkRows(a.rows, tables);
      if ("error" in rows) return fail(rows.error);
      const kv = Array.isArray(a.kv) ? a.kv.filter((e: unknown) => Array.isArray(e) && typeof e[0] === "string") : [];
      if (rows.length) {
        const r = await port.local(target, { phase: "rows", rows });
        if ("error" in r) return fail(r.error);
        const n = Number(r.answer?.rows) || 0;
        s.rows = (s.rows || 0) + n;
        port.wrote(n);
        if (r.bytes !== null && r.bytes > port.objectMax) return fail(`it grew past ${mb(port.objectMax)} here, the most an object may hold: what came in so far stays; delete data there or leave this object out.`);
      }
      if (kv.length) {
        const r = await port.local(target, { phase: "kv", kv });
        if ("error" in r) return fail(r.error);
        s.keys = (s.keys || 0) + kv.length;
        port.wrote(kv.length);
      }
      s.ec = a.cursor ?? null;
      port.save(ref, s);
    }
    // Indexes, views, triggers, sqlite_sequence; the counts
    const f = await port.local(target, { phase: "finish", others: s.others || [], seq: s.seq || [] });
    if ("error" in f) return fail(f.error);
    const counts: Record<string, { rows: number }> = f.answer?.tables || {};
    const differ = Object.entries(s.expected || {})
      .filter(([t, n]) => (counts[t]?.rows ?? -1) !== n)
      .map(([t, n]) => `${t}: ${counts[t]?.rows ?? 0} here, ${n} there at the start`);
    const why = await port.done(target, s.alarm ?? null);
    if (why) return fail(why);
    port.save(ref, { run, phase: "done", target, digest: s.digest, rows: s.rows, keys: s.keys });
    return {
      kind: "imported",
      target,
      rows: s.rows || 0,
      keys: s.keys || 0,
      ...(differ.length ? { note: `Rows changed while it was copied (${differ.slice(0, 3).join("; ")}): import again with onlyChanged during the write freeze.` } : {})
    };
  } catch (e) {
    if (e instanceof ImportError) {
      port.save(ref, s);
      throw e;
    }
    return fail(String((e as Error)?.message || e).slice(0, 400));
  }
}

const mb = (n: number) => `${Math.round((n / 1048576) * 10) / 10} MB`;

// ---------- The old worker's route ----------

/** One request to the kit's export route, its JSON (the old object's
 *  error stays in it as ok: false); the worker's own failures throw. */
export async function exportRequest(base: string, token: string, body: Record<string, unknown>): Promise<any> {
  const url = `${base}/__firmkit/export`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(DO_IMPORT_LIMITS.fetchMs)
    });
  } catch (e) {
    throw new ImportError(`The old worker didn't answer at ${url} (${String((e as Error)?.message || e).slice(0, 120)}).`);
  }
  if (res.status === 404) {
    res.body?.cancel().catch(() => {});
    throw new ImportError(
      `${url} answered 404: the move kit isn't deployed there, or its FIRMKIT_EXPORT_TOKEN isn't the one here (or it expired). Deploy the kit (importAppData {"from": "durable-object"} without exportUrl shows how), set the same token on both sides, and call again.`
    );
  }
  if (res.status >= 300 && res.status < 400) throw new ImportError(`${url} redirects (${res.status}): give exportUrl the worker's own address.`);
  const text = await cappedText(res, DO_IMPORT_LIMITS.responseBytes);
  if (text === null) throw new ImportError(`The old worker's answer is larger than ${mb(DO_IMPORT_LIMITS.responseBytes)}.`);
  let j: any = null;
  try {
    j = JSON.parse(text);
  } catch {}
  if (!j || typeof j !== "object") throw new ImportError(`${url} answered ${res.status} without the kit's JSON${res.status >= 500 ? " (the worker failed: wrangler tail shows why)" : ""}.`);
  // 500 and 422: one object's own error (that object fails, the run goes on)
  if (res.status >= 400 && res.status !== 500 && res.status !== 422 && j.ok !== true) throw new ImportError(`The old worker: ${String(j.error || `HTTP ${res.status}`).slice(0, 300)}`);
  return j;
}

async function cappedText(res: Response, max: number): Promise<string | null> {
  const len = res.headers.get("content-length");
  if (len !== null && Number(len) > max) {
    res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    n += step.value.byteLength;
    if (n > max) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(step.value);
  }
  const all = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

// ---------- Cloudflare's listing of a namespace's objects ----------

/** One page of the ids of a Durable Object namespace's objects with stored
 *  data (Cloudflare's API: "Workers Scripts Read"), found by the old
 *  worker's script name and the class. */
export async function listCloudflareObjects(o: { token: string; accountId: string; script: string; cls: string; cursor?: string }): Promise<{ ids: string[]; empty: number; namespace: string; cursor: string | null }> {
  if (!HEX32.test(o.accountId)) throw new ImportError("accountId is the Cloudflare account's id (32 hex characters, in the dashboard's URL or wrangler whoami).");
  const need = "Workers Scripts Read";
  let ns: { id: string } | undefined;
  for (let page = 1; page <= 10 && !ns; page++) {
    const j = await cfJson(`${CF_API}/accounts/${o.accountId}/workers/durable_objects/namespaces?per_page=1000&page=${page}`, o.token, {}, need);
    const list: any[] = Array.isArray(j.result) ? j.result : [];
    ns = list.find((n) => n && n.script === o.script && n.class === o.cls);
    if (list.length < 1000) break;
  }
  if (!ns) throw new ImportError(`Cloudflare has no Durable Object namespace of class ${o.cls} in the worker ${JSON.stringify(o.script).slice(0, 80)} (script is the old worker's name, as in its wrangler config).`);
  const j = await cfJson(
    `${CF_API}/accounts/${o.accountId}/workers/durable_objects/namespaces/${encodeURIComponent(ns.id)}/objects?limit=${DO_IMPORT_LIMITS.listPage}${o.cursor ? `&cursor=${encodeURIComponent(o.cursor)}` : ""}`,
    o.token,
    {},
    need
  );
  const objs: any[] = Array.isArray(j.result) ? j.result : [];
  const ids = objs.filter((x) => x && typeof x.id === "string" && /^[0-9a-f]{64}$/.test(x.id) && x.hasStoredData !== false).map((x) => x.id as string);
  const next = j.result_info?.cursor;
  return { ids, empty: objs.length - ids.length, namespace: ns.id, cursor: typeof next === "string" && next && objs.length ? next : null };
}
