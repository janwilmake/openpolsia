// The move kit: a temporary file for an old Cloudflare Worker that moves
// here, served at MOVE_KIT_PATH on the platform host (worker.ts) with that
// host's origin in it. The founder's agent downloads it into the old
// worker's repo, wires two lines in and deploys it with wrangler; after the
// switch it removes it again. It has two routes, both behind one token:
//
// - POST /__firmkit/export: one page of one Durable Object's storage (its
//   SQLite tables and the key-value API's keys), in the format of a move
//   between companies (app-runtime.ts MOVE_OPS_JS: the pages go straight
//   into the new object's MOVE_IMPORT_OP phases), or a digest of it (what
//   importAppData's onlyChanged compares). Durable Object storage isn't
//   readable from outside Cloudflare, so the object reads itself: the
//   worker's route forwards to the object (idFromName or idFromString),
//   whose fetch calls firmkitObject first.
// - POST /__firmkit/secrets: the worker's own secret values, each PUT
//   server to server to a one-time secret link (uploadSecretLink names:
//   mcp-secret.ts), only to links on the origin baked in here; the answer
//   says saved/missing/the link's error per name, never a value.
//
// The token (FIRMKIT_EXPORT_TOKEN, a wrangler secret there and a company
// secret here) is "fkm1.<expiry, unix seconds>.<company id>.<the old
// worker's host>.<64 hex>":
// refused once expired or when it claims more than MOVE_TOKEN_MAX_DAYS;
// compared in constant time; a wrong or missing token gets 404, as if the
// route weren't there. The company id binds the secrets' handoff: the kit
// sends it with each value (MOVE_COMPANY_HEADER) and a secret link of
// another company refuses it (mcp-secret.ts), so a leaked token can't hand
// the worker's secrets to someone else's links. The host binds the export:
// importAppData sends a token only to the host it was made for (the agent
// knows the old worker's host when it makes the token), so a leaked token
// and its secret here can't be pointed at a collector. FIRMKIT_FREEZE ("1":
// writes, "all": every request) answers 503 to
// the worker's own traffic while the last changes are copied.
//
// The kit is plain JavaScript without imports (works in any worker, also
// old service workers' classes with this.state), checked by
// scripts/do-import-test.ts against the real import.

export const MOVE_KIT_PATH = "/move-kit.js";
/** The export token's format: kit version, expiry (unix seconds), the
 *  company's id, the old worker's host (lower case), 32 random bytes */
export const MOVE_TOKEN = /^fkm1\.(\d{10})\.([A-Za-z0-9_-]{1,64})\.([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)\.[0-9a-f]{64}$/;
/** The header with which the kit says whose token sent a secret value */
export const MOVE_COMPANY_HEADER = "x-firmkit-company";
export const MOVE_TOKEN_MAX_DAYS = 7;
/** The secret the kit reads there and importAppData reads here */
export const MOVE_TOKEN_SECRET = "FIRMKIT_EXPORT_TOKEN";

/** The token's own check (here: before it is sent anywhere): `host`, the
 *  host it is about to be sent to, must be the one it was made for. */
export function moveTokenError(token: string, companyId: string, host?: string, now = Date.now()): string | null {
  const m = MOVE_TOKEN.exec(token);
  if (!m) return `isn't a move kit token ("fkm1.<expiry>.<company id>.<the old worker's host>.<64 hex>", made with the command importAppData's steps give): only such a token is sent to an old worker`;
  if (m[2] !== companyId) return "is a move token of another company: make one for this company (importAppData's steps)";
  if (host !== undefined && m[3] !== host.toLowerCase().replace(/\.$/, "")) return `is made for ${m[3]}, and goes there only: exportUrl is that host, or make a token for ${host.slice(0, 100)} (importAppData's steps) and set it there and here`;
  const exp = Number(m[1]) * 1000;
  if (exp <= now) return "expired: make a new one (the kit's notes) and set it on both sides";
  if (exp > now + MOVE_TOKEN_MAX_DAYS * 86400_000) return `claims more than ${MOVE_TOKEN_MAX_DAYS} days: the kit refuses it`;
  return null;
}

/** The shell command that makes a token for a company and an old
 *  worker's host (into a 0600 file); without a host, OLD_HOST is a
 *  placeholder the agent fills in. */
export function moveTokenCommand(companyId: string, host?: string): string {
  const h = host && /^[a-z0-9.-]{1,253}$/.test(host) ? host : "OLD_HOST";
  return `umask 077; printf 'fkm1.%s.${companyId}.%s.%s' "$(( $(date +%s) + 172800 ))" '${h}' "$(openssl rand -hex 32)" > ~/.firmkit-move-token`;
}

/** The kit's text for one platform origin (secret links go only there). */
export function moveKitSource(origin: string): string {
  const o = new URL(origin).origin;
  return KIT.replace("__FIRMKIT_ORIGIN__", JSON.stringify(o)).replace("__ORIGIN_TEXT__", o);
}

export function moveKitResponse(origin: string): Response {
  return new Response(moveKitSource(origin), {
    headers: {
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "Content-Disposition": 'inline; filename="firmkit-move.js"',
      "X-Content-Type-Options": "nosniff"
    }
  });
}

// No template literals or "${" inside: it is one.
const KIT = `// firmkit-move.js: a TEMPORARY file for moving this Cloudflare Worker to
// Firmkit (__ORIGIN_TEXT__). Remove it, and the secret, after the switch.
//
// 1. The token, made and set without showing it (a 0600 file outside the repo):
//      umask 077; printf 'fkm1.%s.<company id>.%s.%s' "$(( $(date +%s) + 172800 ))" '<this worker's host>' "$(openssl rand -hex 32)" > ~/.firmkit-move-token
//    (importAppData's steps give it with the company's id filled in; the
//    host is the one importAppData's exportUrl will name, in lower case:
//    the token is sent there only)
//      npx wrangler secret put FIRMKIT_EXPORT_TOKEN < ~/.firmkit-move-token
//    and the same value into Firmkit: uploadSecretLink {"name": "FIRMKIT_EXPORT_TOKEN"}, then
//      curl -sS -X PUT --data-binary @"$HOME/.firmkit-move-token" '<the link>'
//    It works 2 days (at most 7). Delete the file when the move is done.
// 2. The worker's fetch, first:
//      import { firmkitRoute, firmkitObject } from "./firmkit-move.js";
//      export default { async fetch(request, env, ctx) {
//        const moved = await firmkitRoute(request, env); if (moved) return moved;
//        ... (as before, e.g. return app.fetch(request, env, ctx)) } };
// 3. Each Durable Object class whose data moves, first in its fetch (add a
//    fetch when the class has none; this.state and env for older classes):
//      async fetch(request) {
//        const moved = await firmkitObject(this.ctx, this.env, request); if (moved) return moved;
//        ... }
//    An object reached by id (idFromString, newUniqueId) is imported under
//    its id unless the runtime knows its name (ctx.id.name) or you pass how
//    to find it: firmkitObject(this.ctx, this.env, request, async () => await this.ctx.storage.get("slug")).
// 4. npx wrangler deploy. Then importAppData {"from": "durable-object", ...}.
//    Don't open or test the new app on Firmkit before its first import:
//    what its constructor stores then makes the import need "replace": true.
// 5. The last changes: deploy with --var FIRMKIT_FREEZE:1 (POST, PUT, PATCH
//    and DELETE get 503; "all": every request), skip crons while it is set
//    (if (env.FIRMKIT_FREEZE) return;), importAppData again with
//    "onlyChanged": true, then point the domain at Firmkit.
//
// Secrets: POST /__firmkit/secrets {"secrets": [{"env": "NAME", "url": "<a link
// from uploadSecretLink names>"}]} with Authorization: Bearer <token>: each
// value is sent from here straight to its link; the answer never has one.
const FIRMKIT_ORIGIN = __FIRMKIT_ORIGIN__;
const FIRMKIT_TOKEN = /^fkm1\\.(\\d{10})\\.([A-Za-z0-9_-]{1,64})\\.([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)\\.[0-9a-f]{64}$/;
const FIRMKIT_MAX_DAYS = 7;
const FIRMKIT_ROWS = 500;

function firmkitJson(body, status) {
  return new Response(JSON.stringify(body), { status: status || 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
function firmkitNotFound() {
  return new Response("Not found", { status: 404 });
}
/** The token as set there, if it is a kit token and still valid */
function firmkitToken(env) {
  const t = firmkitTokenParts(env);
  return t ? t.token : null;
}
function firmkitTokenParts(env) {
  const t = env && typeof env.FIRMKIT_EXPORT_TOKEN === "string" ? env.FIRMKIT_EXPORT_TOKEN.trim() : "";
  const m = FIRMKIT_TOKEN.exec(t);
  if (!m) return null;
  const exp = Number(m[1]) * 1000;
  const now = Date.now();
  if (!(exp > now) || exp > now + FIRMKIT_MAX_DAYS * 86400000) return null;
  return { token: t, company: m[2] };
}
function firmkitAuthorized(env, request) {
  const want = firmkitToken(env);
  if (!want) return false;
  const got = String(request.headers.get("authorization") || "").replace(/^Bearer\\s+/i, "");
  let diff = got.length ^ want.length;
  for (let i = 0; i < want.length; i++) diff |= (got.charCodeAt(i) || 0) ^ want.charCodeAt(i);
  return diff === 0;
}
async function firmkitBody(request) {
  try {
    const b = await request.json();
    return b && typeof b === "object" ? b : {};
  } catch (e) {
    return {};
  }
}

/** The worker's route: the kit's two paths, and the freeze. null: not ours. */
export async function firmkitRoute(request, env) {
  const url = new URL(request.url);
  const m = /\\/__firmkit\\/(export|secrets)$/.exec(url.pathname);
  if (!m) {
    const freeze = env && env.FIRMKIT_FREEZE ? String(env.FIRMKIT_FREEZE) : "";
    const reads = request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS";
    if (freeze && freeze !== "0" && (freeze === "all" || !reads)) {
      return new Response("This site is moving. Please try again in a few minutes.", { status: 503, headers: { "retry-after": "120", "cache-control": "no-store" } });
    }
    return null;
  }
  if (request.method !== "POST" || !firmkitAuthorized(env, request)) return firmkitNotFound();
  const body = await firmkitBody(request);
  if (m[1] === "secrets") return firmkitSecrets(env, body);
  const ns = env[String(body.binding || "")];
  if (!ns || typeof ns.get !== "function" || typeof ns.idFromName !== "function") {
    const have = Object.keys(env).filter((k) => env[k] && typeof env[k].idFromName === "function");
    return firmkitJson({ ok: false, error: "No Durable Object binding " + JSON.stringify(String(body.binding || "")).slice(0, 80) + " in this worker. It has: " + (have.join(", ") || "none") + "." }, 400);
  }
  let id;
  if (typeof body.id === "string") {
    if (!/^[0-9a-f]{64}$/.test(body.id)) return firmkitJson({ ok: false, error: "id is a Durable Object id (64 hex characters)." }, 400);
    try { id = ns.idFromString(body.id); } catch (e) { return firmkitJson({ ok: false, error: "That id isn't one of this binding's objects." }, 422); }
  } else if (typeof body.name === "string" && body.name) {
    id = ns.idFromName(body.name);
  } else return firmkitJson({ ok: false, error: "Give name or id." }, 400);
  const inner = new Request("https://firmkit.internal/__firmkit/object", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: String(request.headers.get("authorization") || "") },
    body: JSON.stringify({ op: body.op, cursor: body.cursor || null, maxBytes: body.maxBytes, name: typeof body.name === "string" ? body.name : null })
  });
  const res = await ns.get(id).fetch(inner);
  if (res.status === 404) return firmkitJson({ ok: false, error: "The object didn't answer the kit: call firmkitObject first in the fetch of its class (step 3 of firmkit-move.js)." }, 502);
  return res;
}

/** Secret values to one-time links on FIRMKIT_ORIGIN, one by one. */
async function firmkitSecrets(env, body) {
  const parts = firmkitTokenParts(env);
  const company = parts ? parts.company : "";
  const list = Array.isArray(body.secrets) ? body.secrets.slice(0, 50) : [];
  const results = [];
  for (const s of list) {
    const name = s && typeof s.env === "string" ? s.env : "";
    const link = s && typeof s.url === "string" ? s.url : "";
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) { results.push({ env: name.slice(0, 64), status: "error", error: "Not an env name." }); continue; }
    if (link.indexOf(FIRMKIT_ORIGIN + "/mcp/secret/") !== 0 || !/\\/mcp\\/secret\\/opsl_[A-Za-z0-9_-]{43}$/.test(link)) {
      results.push({ env: name, status: "error", error: "Only Firmkit's one-time secret links (" + FIRMKIT_ORIGIN + "/mcp/secret/...) are accepted." });
      continue;
    }
    const value = env[name];
    if (typeof value !== "string" || !value) { results.push({ env: name, status: "missing" }); continue; }
    try {
      // The token's company goes along: a link of another company refuses the value
      const res = await fetch(link, { method: "PUT", headers: { "content-type": "text/plain", "x-firmkit-company": company }, body: value, redirect: "manual" });
      let out = null;
      try { out = await res.json(); } catch (e) {}
      if (res.ok && out && out.ok) results.push({ env: name, status: "saved", name: String(out.name || "") });
      else results.push({ env: name, status: "error", error: String((out && out.error) || "HTTP " + res.status).slice(0, 300) });
    } catch (e) {
      results.push({ env: name, status: "error", error: "The link couldn't be reached." });
    }
  }
  return firmkitJson({ ok: true, results });
}

function firmkitQ(name) { return '"' + String(name).replace(/"/g, '""') + '"'; }
function firmkitB64(buf) { const u = new Uint8Array(buf); let s = ""; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); return btoa(s); }
function firmkitCell(v) { return v instanceof ArrayBuffer ? { $b: firmkitB64(v) } : ArrayBuffer.isView(v) ? { $b: firmkitB64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) } : v; }
function firmkitEnc(v, key, seen) {
  if (v === null || typeof v === "boolean" || typeof v === "string") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : { $n: String(v) };
  if (v === undefined) return { $u: 1 };
  if (typeof v === "bigint") return { $i: v.toString() };
  if (typeof v !== "object") throw new Error("the key " + JSON.stringify(key).slice(0, 80) + " holds a " + typeof v + ", which can't be copied.");
  if (seen.has(v)) throw new Error("the key " + JSON.stringify(key).slice(0, 80) + " holds a value that refers to itself, which can't be copied.");
  seen.add(v);
  try {
    if (v instanceof Date) return { $d: v.getTime() };
    if (v instanceof ArrayBuffer) return { $b: firmkitB64(v) };
    if (ArrayBuffer.isView(v)) return { $t: v.constructor.name, $b: firmkitB64(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)) };
    if (v instanceof RegExp) return { $r: [v.source, v.flags] };
    if (Array.isArray(v)) return v.map((x) => firmkitEnc(x, key, seen));
    if (v instanceof Map) return { $m: [...v].map(([k, x]) => [firmkitEnc(k, key, seen), firmkitEnc(x, key, seen)]) };
    if (v instanceof Set) return { $s: [...v].map((x) => firmkitEnc(x, key, seen)) };
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) throw new Error("the key " + JSON.stringify(key).slice(0, 80) + " holds a " + ((v.constructor && v.constructor.name) || "class instance") + ", which can't be copied.");
    const o = {};
    for (const k of Object.keys(v)) o[k] = firmkitEnc(v[k], key, seen);
    return { $o: o };
  } finally { seen.delete(v); }
}
/** The object's SQL, or null (a key-value-only object) */
function firmkitSql(ctx) {
  try {
    const sql = ctx.storage.sql;
    if (!sql || typeof sql.exec !== "function") return null;
    sql.exec("SELECT 1").toArray();
    return sql;
  } catch (e) { return null; }
}
function firmkitObjects(sql) {
  if (!sql) return [];
  return sql.exec("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND substr(name, 1, 7) != 'sqlite_' AND substr(name, 1, 4) != '_cf_' AND substr(tbl_name, 1, 4) != '_cf_' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, rowid").toArray();
}
function firmkitColumns(sql, table) {
  try {
    return sql.exec("PRAGMA table_xinfo(" + firmkitQ(table) + ")").toArray().filter((c) => !(Number(c.hidden) >= 2)).map((c) => String(c.name));
  } catch (e) {
    return sql.exec("SELECT * FROM " + firmkitQ(table) + " LIMIT 0").columnNames || [];
  }
}
function firmkitStats(sql, table, cols) {
  const sum = cols.length ? cols.map((c) => "COALESCE(length(CAST(" + firmkitQ(c) + " AS BLOB)), 0)").join(" + ") : "0";
  const r = sql.exec("SELECT COALESCE(SUM(" + sum + "), 0) AS b, COUNT(*) AS n FROM " + firmkitQ(table)).toArray()[0];
  return { rows: Number(r.n), bytes: Number(r.b) + Number(r.n) * 16 };
}
/** Tables with the ones they refer to (foreign keys) first */
function firmkitOrder(sql, tables) {
  const names = new Set(tables.map((t) => t.name));
  const deps = new Map();
  for (const t of tables) {
    let fk = [];
    try { fk = sql.exec("PRAGMA foreign_key_list(" + firmkitQ(t.name) + ")").toArray(); } catch (e) {}
    deps.set(t.name, fk.map((f) => String(f.table)).filter((n) => n !== t.name && names.has(n)));
  }
  const out = [], done = new Set(), busy = new Set();
  const visit = (t) => {
    if (done.has(t.name) || busy.has(t.name)) return;
    busy.add(t.name);
    for (const d of deps.get(t.name) || []) { const x = tables.find((y) => y.name === d); if (x) visit(x); }
    busy.delete(t.name);
    done.add(t.name);
    out.push(t);
  };
  tables.forEach(visit);
  return out;
}
function firmkitSchema(sql) {
  const objs = firmkitObjects(sql);
  if (objs.some((o) => /^\\s*CREATE\\s+VIRTUAL\\s+TABLE/i.test(o.sql))) throw new Error("this database has a virtual table (full-text search), which can't be copied yet.");
  const tables = firmkitOrder(sql, objs.filter((o) => o.type === "table")).map((o) => {
    const cols = firmkitColumns(sql, o.name);
    const st = firmkitStats(sql, o.name, cols);
    return { name: o.name, sql: o.sql, cols, rowid: !/\\bWITHOUT\\s+ROWID\\b/i.test(String(o.sql || "")), rows: st.rows, bytes: st.bytes };
  });
  let seq = [];
  try { if (sql && sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").toArray().length) seq = sql.exec("SELECT name, seq FROM sqlite_sequence").toArray(); } catch (e) {}
  return { tables, others: objs.filter((o) => o.type !== "table").map((o) => ({ type: o.type, name: o.name, sql: o.sql })), seq };
}
/** One step of the walk over the data (rows by table, then keys), up to maxBytes; each item to visit */
async function firmkitWalk(ctx, sql, cur, maxBytes, visit) {
  let bytes = 0;
  while (cur.phase !== "done" && bytes < maxBytes) {
    if (cur.phase === "rows") {
      const t = cur.tables[cur.t];
      if (!t) { cur.phase = "kv"; continue; }
      const cols = t.cols.map(firmkitQ).join(", ");
      let list;
      if (t.rowid) list = sql.exec("SELECT rowid AS _firmkit_rid" + (cols ? ", " + cols : "") + " FROM " + firmkitQ(t.name) + (cur.after === null ? "" : " WHERE rowid > ?") + " ORDER BY rowid LIMIT " + FIRMKIT_ROWS, ...(cur.after === null ? [] : [cur.after])).toArray();
      else list = sql.exec("SELECT " + (cols || "*") + " FROM " + firmkitQ(t.name) + " LIMIT " + FIRMKIT_ROWS + " OFFSET " + Number(cur.after || 0)).toArray();
      let n = 0;
      for (const r of list) {
        const row = t.rowid ? [r._firmkit_rid] : [];
        for (const c of t.cols) row.push(firmkitCell(r[c]));
        bytes += visit("row", t, row);
        n++;
        cur.after = t.rowid ? r._firmkit_rid : Number(cur.after || 0) + 1;
        if (bytes >= maxBytes) break;
      }
      if (list.length < FIRMKIT_ROWS && n === list.length) { cur.t++; cur.after = null; }
      continue;
    }
    if (cur.phase === "kv") {
      const page = await ctx.storage.list(cur.kv === null ? { limit: 128 } : { startAfter: cur.kv, limit: 128 });
      // Within a page too: stop once maxBytes is reached (the cursor is the last key sent)
      let n = 0;
      for (const [k, v] of page) {
        bytes += visit("kv", null, [k, firmkitEnc(v, k, new Set())]);
        cur.kv = k;
        n++;
        if (bytes >= maxBytes) break;
      }
      if (n === page.size && page.size < 128) cur.phase = "done";
      continue;
    }
    cur.phase = "done";
  }
}
function firmkitStart(schema) {
  return { t: 0, after: null, kv: null, phase: schema.tables.length ? "rows" : "kv", tables: schema.tables.map((t) => ({ name: t.name, cols: t.cols, rowid: t.rowid })) };
}
function firmkitMix(h, s) {
  let a = h[0], b = h[1];
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
  a = Math.imul(a ^ 10, 2654435761); b = Math.imul(b ^ 10, 1597334677);
  return [a, b];
}
function firmkitDigest(h) {
  let a = h[0], b = h[1];
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (b >>> 0).toString(16).padStart(8, "0") + (a >>> 0).toString(16).padStart(8, "0");
}

/** A Durable Object's side: its storage, read by itself. null: not ours. */
export async function firmkitObject(ctx, env, request, nameOf) {
  if (new URL(request.url).pathname !== "/__firmkit/object") return null;
  if (request.method !== "POST" || !firmkitAuthorized(env, request)) return firmkitNotFound();
  const body = await firmkitBody(request);
  const maxBytes = Math.min(Math.max(Number(body.maxBytes) || 2000000, 10000), 8000000);
  try {
    let name = typeof body.name === "string" && body.name ? body.name : null;
    if (!name && ctx.id && typeof ctx.id.name === "string" && ctx.id.name) name = ctx.id.name;
    if (!name && typeof nameOf === "function") { const n = await nameOf(); if (n !== undefined && n !== null && n !== "") name = String(n); }
    const who = { name, id: ctx.id ? String(ctx.id) : null };
    const sql = firmkitSql(ctx);
    if (body.op === "digest") {
      // A digest of everything (schema, rows, keys), in steps of maxBytes
      let cur = body.cursor;
      let h;
      if (!cur) {
        const schema = firmkitSchema(sql);
        h = firmkitMix([0xdeadbeef, 0x41c6ce57], JSON.stringify([schema.tables.map((t) => [t.name, t.sql]), schema.others, schema.seq]));
        cur = Object.assign(firmkitStart(schema), { h });
      }
      h = cur.h;
      await firmkitWalk(ctx, sql, cur, maxBytes, (kind, t, item) => {
        const s = JSON.stringify(kind === "row" ? [t.name, item] : item);
        h = firmkitMix(h, s);
        return s.length;
      });
      cur.h = h;
      if (cur.phase === "done") return firmkitJson(Object.assign({ ok: true, digest: firmkitDigest(h) }, who));
      return firmkitJson(Object.assign({ ok: true, cursor: cur }, who));
    }
    if (body.op !== "export") return firmkitJson({ ok: false, error: "op is export or digest." }, 400);
    if (!body.cursor) {
      const schema = firmkitSchema(sql);
      let alarm = null;
      try { alarm = await ctx.storage.getAlarm(); } catch (e) {}
      // Whether it has any key at all (an empty object: a name it never had?)
      const hasKeys = (await ctx.storage.list({ limit: 1 })).size > 0;
      return firmkitJson(Object.assign({ ok: true, schema, hasKeys, cursor: firmkitStart(schema), alarm: typeof alarm === "number" ? alarm : null }, who));
    }
    const cur = body.cursor;
    const pages = new Map();
    const kv = [];
    await firmkitWalk(ctx, sql, cur, maxBytes, (kind, t, item) => {
      if (kind === "kv") kv.push(item);
      else {
        let p = pages.get(t.name);
        if (!p) { p = { table: t.name, cols: t.cols, rowid: t.rowid, rows: [] }; pages.set(t.name, p); }
        p.rows.push(item);
      }
      return JSON.stringify(item).length;
    });
    return firmkitJson(Object.assign({ ok: true, rows: [...pages.values()], kv, cursor: cur.phase === "done" ? null : cur }, who));
  } catch (e) {
    let text = "Error";
    try { text = String((e && e.message) || e); } catch (x) {}
    return firmkitJson({ ok: false, error: text.slice(0, 1000) }, 500);
  }
}
`;
