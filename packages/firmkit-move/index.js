// firmkit-move: moves an old Cloudflare Worker's Durable Object data and
// its own secrets to Firmkit. TEMPORARY: remove it, and its secret, after
// the switch. The steps are in README.md.
//
// - POST /__firmkit/export: one page of one Durable Object's storage (its
//   SQLite tables and its keys), or a digest of it. The worker forwards to
//   the object (idFromName or idFromString); the object reads itself in
//   firmkitObject.
// - POST /__firmkit/secrets: the worker's own secret values, each PUT
//   server to server to a one-time secret link on FIRMKIT_ORIGINS only,
//   never following a redirect; the answer says saved, missing or the
//   link's error per name, never a value.
//
// Both need the token FIRMKIT_EXPORT_TOKEN,
// "fkm1.<expiry, unix seconds>.<company id>.<the old worker's host>.<64 hex>":
// refused once expired or when it claims more than 7 days, compared in
// constant time; a wrong or missing token gets 404, as if the route weren't
// there. The company id goes along with each secret value
// (x-firmkit-company): a link of another company refuses it.
// FIRMKIT_FREEZE ("1": POST, PUT, PATCH and DELETE; "all": every request)
// answers 503 to the worker's own traffic while the last changes are copied.
// An app that writes on GET: FIRMKIT_FREEZE_PATHS, path prefixes separated
// by commas ("/api/me,/visit/"), also get 503 for every method while
// FIRMKIT_FREEZE is set; compare digests before and after to be sure.
//
// Plain JavaScript without imports: works in any worker, also older
// classes with this.state.
/** The kit's format version, sent with each answer and each secret value
 *  (x-firmkit-move-version): Firmkit refuses a major version it doesn't know */
export const FIRMKIT_MOVE_VERSION = "1.1.0";
/** Firmkit's own sites: secret values go to one-time links there, nowhere else */
export const FIRMKIT_ORIGINS = Object.freeze(["https://firmkit.cc", "https://openpolsia.com"]);
const FIRMKIT_LINK = /^(https:\/\/[a-z0-9.-]+)\/mcp\/secret\/opsl_[A-Za-z0-9_-]{43}$/;
const FIRMKIT_TOKEN = /^fkm1\.(\d{10})\.([A-Za-z0-9_-]{1,64})\.([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)\.[0-9a-f]{64}$/;
const FIRMKIT_MAX_DAYS = 7;
const FIRMKIT_ROWS = 500;

function firmkitJson(body, status) {
  return new Response(JSON.stringify(body), { status: status || 200, headers: { "content-type": "application/json", "cache-control": "no-store", "x-firmkit-move-version": FIRMKIT_MOVE_VERSION } });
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
  const got = String(request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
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

/** The worker's default export, with the kit's routes and the freeze in
 *  front of its fetch: export default withFirmkitMove(app). Its other
 *  handlers (scheduled, queue, email, ...) stay as they are. */
export function withFirmkitMove(handler) {
  const inner = typeof handler === "function" ? { fetch: handler } : handler;
  if (!inner || typeof inner.fetch !== "function") throw new TypeError("withFirmkitMove: give the worker's default export (an object with fetch) or its fetch function.");
  const out = {};
  for (const k of ["scheduled", "queue", "email", "tail", "trace", "tailStream", "test"]) if (typeof inner[k] === "function") out[k] = inner[k].bind(inner);
  out.fetch = async (request, env, ctx) => (await firmkitRoute(request, env)) || inner.fetch(request, env, ctx);
  return out;
}

/** The worker's route: the kit's two paths, and the freeze. null: not ours. */
export async function firmkitRoute(request, env) {
  const url = new URL(request.url);
  const m = /\/__firmkit\/(export|secrets)$/.exec(url.pathname);
  if (!m) {
    const freeze = env && env.FIRMKIT_FREEZE ? String(env.FIRMKIT_FREEZE) : "";
    const reads = request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS";
    if (freeze && freeze !== "0" && (freeze === "all" || !reads || firmkitFrozenPath(env, url.pathname))) {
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
  if (res.status === 404) return firmkitJson({ ok: false, error: "The object didn't answer the kit: call firmkitObject first in the fetch of its class (firmkit-move's README)." }, 502);
  return res;
}

/** A path under one of FIRMKIT_FREEZE_PATHS (prefixes separated by commas):
 *  frozen for reads too, for an app that writes on GET */
function firmkitFrozenPath(env, path) {
  const list = env && typeof env.FIRMKIT_FREEZE_PATHS === "string" ? env.FIRMKIT_FREEZE_PATHS.split(",") : [];
  return list.some((p) => { p = p.trim(); return p.startsWith("/") && path.startsWith(p); });
}

/** Secret values to one-time links on FIRMKIT_ORIGINS, one by one. */
async function firmkitSecrets(env, body) {
  const parts = firmkitTokenParts(env);
  const company = parts ? parts.company : "";
  const list = Array.isArray(body.secrets) ? body.secrets.slice(0, 50) : [];
  const results = [];
  for (const s of list) {
    const name = s && typeof s.env === "string" ? s.env : "";
    const link = s && typeof s.url === "string" ? s.url : "";
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) { results.push({ env: name.slice(0, 64), status: "error", error: "Not an env name." }); continue; }
    const lm = FIRMKIT_LINK.exec(link);
    if (!lm || FIRMKIT_ORIGINS.indexOf(lm[1]) < 0) {
      results.push({ env: name, status: "error", error: "Only Firmkit's one-time secret links (" + FIRMKIT_ORIGINS.map((o) => o + "/mcp/secret/...").join(" or ") + ") are accepted." });
      continue;
    }
    const value = env[name];
    if (typeof value !== "string" || !value) { results.push({ env: name, status: "missing" }); continue; }
    try {
      // The token's company goes along: a link of another company refuses the value
      const res = await fetch(link, { method: "PUT", headers: { "content-type": "text/plain", "x-firmkit-company": company, "x-firmkit-move-version": FIRMKIT_MOVE_VERSION }, body: value, redirect: "manual" });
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
  if (objs.some((o) => /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(o.sql))) throw new Error("this database has a virtual table (full-text search), which can't be copied yet.");
  const tables = firmkitOrder(sql, objs.filter((o) => o.type === "table")).map((o) => {
    const cols = firmkitColumns(sql, o.name);
    const st = firmkitStats(sql, o.name, cols);
    return { name: o.name, sql: o.sql, cols, rowid: !/\bWITHOUT\s+ROWID\b/i.test(String(o.sql || "")), rows: st.rows, bytes: st.bytes };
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
