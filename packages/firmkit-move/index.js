// firmkit-move: moves an old Cloudflare Worker's data (Durable Objects, R2
// buckets, KV namespaces) and its own secrets to Firmkit. TEMPORARY: remove it, and its secret, after
// the switch. The steps are in README.md.
//
// - POST /__firmkit/export: one page of one Durable Object's storage (its
//   SQLite tables and its keys), or a digest of it. The worker forwards to
//   the object (idFromName or idFromString); the object reads itself in
//   firmkitObject.
// - POST /__firmkit/r2 (1.2): an R2 bucket binding of the worker, by its
//   name: op "list" (a page of keys, sizes and etags, with a cursor) and op
//   "get" (one object's body, streamed, its metadata in a header). 1.4:
//   op "getMany", many objects in one streamed answer (firmkitR2Many).
// - POST /__firmkit/kv (1.2): a KV namespace binding, by its name: op
//   "list" (a page of keys with expiration and metadata) and op "get" (up
//   to 100 values, base64, a few MB an answer; the rest named to ask again).
//   Through the worker's own bindings: no API token, no API rate limit.
//   1.5: get with maxValue names larger values (big) instead of sending
//   them; op "value" streams one value, never held in memory.
// - POST /__firmkit/d1 (1.3): one page of one D1 database of the worker, read
//   through its own binding, in the same format, or a digest of it.
// - POST /__firmkit/export {"op": "ids", "names"} (1.5): the ids
//   idFromName gives these names (Cloudflare never tells an object its
//   name), so objects listed by id are imported under their names.
// - POST /__firmkit/secrets: the worker's own secret values, each PUT
//   server to server to a one-time secret link on FIRMKIT_ORIGINS only,
//   never following a redirect; the answer says saved, missing or the
//   link's error per name, never a value.
//
// - Full-text tables (1.5, export and D1): fts5 by its rows, after the
//   other tables, its shadow tables left out; Firmkit indexes them again.
// - Whole numbers of 2^53 and more (1.6, export and D1): as text,
//   {"$i": "9007199254740993"}, to a Firmkit that asks for it (exact: true).
//   To another they are refused: before 1.6 they arrived rounded.
//
// All need the token FIRMKIT_EXPORT_TOKEN,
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
// Plain JavaScript, no dependencies and no imports (one file): works in
// any worker, also older classes with this.state.
/** The kit's format version, sent with each answer and each secret value
 *  (x-firmkit-move-version): Firmkit refuses a major version it doesn't know */
export const FIRMKIT_MOVE_VERSION = "1.6.0";
/** Firmkit's own sites: secret values go to one-time links there, nowhere else */
export const FIRMKIT_ORIGINS = Object.freeze(["https://firmkit.ai", "https://firmkit.cc", "https://openpolsia.com"]);
const FIRMKIT_LINK = /^(https:\/\/[a-z0-9.-]+)\/mcp\/secret\/opsl_[A-Za-z0-9_-]{43}$/;
const FIRMKIT_TOKEN = /^fkm1\.(\d{10})\.([A-Za-z0-9_-]{1,64})\.([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)\.[0-9a-f]{64}$/;
const FIRMKIT_MAX_DAYS = 7;
/** A KV get answer's values, about (base64) */
const FIRMKIT_KV_BYTES = 8000000;
/** Names one ids request resolves */
const FIRMKIT_NAMES = 5000;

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

/** The worker's route: the kit's paths, and the freeze. null: not ours. */
export async function firmkitRoute(request, env) {
  const url = new URL(request.url);
  const m = /\/__firmkit\/(export|secrets|r2|kv|d1)$/.exec(url.pathname);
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
  if (m[1] === "r2") return firmkitR2(env, body);
  if (m[1] === "kv") return firmkitKv(env, body);
  if (m[1] === "d1") return firmkitD1(env, body);
  const ns = env[String(body.binding || "")];
  if (!ns || typeof ns.get !== "function" || typeof ns.idFromName !== "function") {
    const have = Object.keys(env).filter((k) => env[k] && typeof env[k].idFromName === "function");
    return firmkitJson({ ok: false, error: "No Durable Object binding " + JSON.stringify(String(body.binding || "")).slice(0, 80) + " in this worker. It has: " + (have.join(", ") || "none") + "." }, 400);
  }
  // Names to ids (1.5): no object is reached or made
  if (body.op === "ids") {
    const names = Array.isArray(body.names) ? body.names.filter((n) => typeof n === "string" && n).slice(0, FIRMKIT_NAMES) : [];
    try {
      return firmkitJson({ ok: true, ids: names.map((n) => [n, ns.idFromName(n).toString()]) });
    } catch (e) { return firmkitError(e); }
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
    body: JSON.stringify({ op: body.op, cursor: body.cursor || null, maxBytes: body.maxBytes, exact: body.exact === true, name: typeof body.name === "string" ? body.name : null })
  });
  const res = await ns.get(id).fetch(inner);
  if (res.status === 404) return firmkitJson({ ok: false, error: "The object didn't answer the kit: call firmkitObject first in the fetch of its class (firmkit-move's README)." }, 502);
  return res;
}

function firmkitIsR2(b) { return !!b && typeof b.list === "function" && typeof b.head === "function" && typeof b.createMultipartUpload === "function"; }
function firmkitIsKv(b) { return !!b && typeof b.list === "function" && typeof b.getWithMetadata === "function" && typeof b.createMultipartUpload !== "function"; }
/** The worker's binding of that name and kind, or the error answer */
function firmkitBinding(env, name, kind) {
  const is = kind === "r2" ? firmkitIsR2 : firmkitIsKv;
  const b = env[String(name || "")];
  if (is(b)) return b;
  const have = Object.keys(env).filter((k) => is(env[k]));
  return firmkitJson({ ok: false, error: "No " + (kind === "r2" ? "R2 bucket" : "KV namespace") + " binding " + JSON.stringify(String(name || "")).slice(0, 80) + " in this worker. It has: " + (have.join(", ") || "none") + "." }, 400);
}
function firmkitError(e) {
  let text = "Error";
  try { text = String((e && e.message) || e); } catch (x) {}
  return firmkitJson({ ok: false, error: text.slice(0, 1000) }, 500);
}

/** An R2 bucket of the worker: a page of its keys, or one object's body */
async function firmkitR2(env, body) {
  const b = firmkitBinding(env, body.binding, "r2");
  if (b instanceof Response) return b;
  try {
    if (body.op === "list") {
      const limit = Math.min(Math.max(Math.floor(Number(body.limit)) || 500, 1), 1000);
      const r = await b.list({ limit, cursor: typeof body.cursor === "string" && body.cursor ? body.cursor : undefined });
      return firmkitJson({
        ok: true,
        objects: r.objects.map((o) => ({ key: o.key, size: o.size, etag: o.etag, uploaded: o.uploaded instanceof Date ? o.uploaded.getTime() : null })),
        cursor: r.truncated && r.cursor ? r.cursor : null
      });
    }
    if (body.op === "getMany") return firmkitR2Many(b, body);
    if (body.op !== "get") return firmkitJson({ ok: false, error: "op is list, get or getMany." }, 400);
    if (typeof body.key !== "string" || !body.key) return firmkitJson({ ok: false, error: "Give key." }, 400);
    const o = await b.get(body.key);
    // Deleted since the listing: 410 (404 is the kit's own: no route, wrong token)
    if (!o) return firmkitJson({ ok: false, gone: true, error: "No such object (deleted since the listing?)." }, 410);
    const meta = { key: o.key, size: o.size, etag: o.etag, uploaded: o.uploaded instanceof Date ? o.uploaded.getTime() : null, httpMetadata: o.httpMetadata || {}, customMetadata: o.customMetadata || {} };
    return new Response(o.body, {
      headers: { "content-type": "application/octet-stream", "content-length": String(o.size), "cache-control": "no-store", "x-firmkit-move-version": FIRMKIT_MOVE_VERSION, "x-firmkit-r2-object": encodeURIComponent(JSON.stringify(meta)) }
    });
  } catch (e) { return firmkitError(e); }
}

// ---------- R2 getMany (1.4): many objects in one answer ----------
//
// POST /__firmkit/r2 {"binding", "op": "getMany", "keys": [...], "maxBytes"}:
// up to FIRMKIT_MANY_KEYS objects, in the order asked, as one stream of
// frames. A frame is one line of JSON and, when it has a size, exactly
// that many bytes of the object's body right after the line:
//   {"key", "size", "etag", "contentType"?, "customMetadata"?}\n<size bytes>
//   {"key", "gone": true}\n          deleted since the listing
//   {"key", "big": true, "size"}\n   larger than maxObject: ask "get"
//   {"key", "error": "..."}\n        this one failed now
// and last {"end": true, "rest": [...]}\n: the keys not sent because the
// answer reached maxBytes (ask again). No end line: the answer was cut.
// Many small objects cost one request instead of one each.

/** Keys in one getMany; its bodies' bytes (about); one body's most */
const FIRMKIT_MANY_KEYS = 500;
const FIRMKIT_MANY_BYTES = 8000000;
const FIRMKIT_MANY_OBJECT = 4000000;

function firmkitR2Many(b, body) {
  const keys = Array.isArray(body.keys) ? body.keys.filter((k) => typeof k === "string" && k).slice(0, FIRMKIT_MANY_KEYS) : [];
  if (!keys.length) return firmkitJson({ ok: false, error: "Give keys (at most " + FIRMKIT_MANY_KEYS + ")." }, 400);
  const maxBytes = Math.min(Math.max(Math.floor(Number(body.maxBytes)) || FIRMKIT_MANY_BYTES, 1), 4 * FIRMKIT_MANY_BYTES);
  const maxObject = Math.min(Math.max(Math.floor(Number(body.maxObject)) || FIRMKIT_MANY_OBJECT, 1), FIRMKIT_MANY_BYTES);
  const enc = new TextEncoder();
  const { readable, writable } = new TransformStream();
  const w = writable.getWriter();
  // Written in parts of about 256 KB (not a write per frame)
  let held = [];
  let heldBytes = 0;
  const flush = async () => {
    if (!heldBytes) return;
    const part = new Uint8Array(heldBytes);
    let at = 0;
    for (const c of held) { part.set(c, at); at += c.byteLength; }
    held = [];
    heldBytes = 0;
    await w.write(part);
  };
  const out = async (c) => {
    held.push(c);
    heldBytes += c.byteLength;
    if (heldBytes >= 262144) await flush();
  };
  const line = (o) => out(enc.encode(JSON.stringify(o) + "\n"));
  const drop = (o) => { if (o && o.body) o.body.cancel().catch(() => {}); };
  (async () => {
    let bytes = 0;
    let i = 0;
    let full = false;
    try {
      // Six at a time (the worker's open connections), written in order
      while (i < keys.length && !full) {
        const part = keys.slice(i, i + 6);
        const got = await Promise.all(part.map((k) => b.get(k).then((o) => ({ o }), (e) => ({ e }))));
        let j = 0;
        for (; j < part.length; j++) {
          const g = got[j];
          if (g.e) { await line({ key: part[j], error: String((g.e && g.e.message) || g.e).slice(0, 300) }); continue; }
          const o = g.o;
          if (!o) { await line({ key: part[j], gone: true }); continue; }
          if (o.size > maxObject) { drop(o); await line({ key: part[j], big: true, size: o.size }); continue; }
          // Full: this one and the rest of the window go to rest
          if (bytes > 0 && bytes + o.size > maxBytes) {
            for (let x = j; x < part.length; x++) drop(got[x].o);
            full = true;
            break;
          }
          const h = o.httpMetadata || {};
          const custom = o.customMetadata && Object.keys(o.customMetadata).length ? o.customMetadata : undefined;
          await line({ key: part[j], size: o.size, etag: o.etag, contentType: h.contentType || undefined, customMetadata: custom });
          let sent = 0;
          const r = o.body.getReader();
          for (;;) {
            const c = await r.read();
            if (c.done) break;
            sent += c.value.byteLength;
            await out(c.value);
          }
          // A body that isn't its size: the answer is cut (asked again)
          if (sent !== o.size) throw new Error("the body of " + JSON.stringify(part[j]).slice(0, 80) + " wasn't its size");
          bytes += o.size;
        }
        i += j;
      }
      await line({ end: true, rest: keys.slice(i) });
      await flush();
      await w.close();
    } catch (e) {
      w.abort(e).catch(() => {});
    }
  })();
  return new Response(readable, { headers: { "content-type": "application/x-firmkit-r2-many", "cache-control": "no-store", "x-firmkit-move-version": FIRMKIT_MOVE_VERSION } });
}

/** A KV namespace of the worker: a page of its keys, or values */
async function firmkitKv(env, body) {
  const b = firmkitBinding(env, body.binding, "kv");
  if (b instanceof Response) return b;
  try {
    if (body.op === "list") {
      const r = await b.list({ limit: Math.min(Math.max(Math.floor(Number(body.limit)) || 1000, 1), 1000), cursor: typeof body.cursor === "string" && body.cursor ? body.cursor : undefined });
      return firmkitJson({
        ok: true,
        keys: r.keys.map((k) => ({ name: k.name, expiration: typeof k.expiration === "number" ? k.expiration : null, metadata: k.metadata === undefined ? null : k.metadata })),
        cursor: r.list_complete ? null : r.cursor || null
      });
    }
    if (body.op === "value") return firmkitKvValue(b, body);
    if (body.op !== "get") return firmkitJson({ ok: false, error: "op is list, get or value." }, 400);
    const keys = Array.isArray(body.keys) ? body.keys.filter((k) => typeof k === "string").slice(0, 100) : [];
    // 1.5: a value over maxValue isn't sent (big: ask "value"), and the
    // answer stays near maxBytes; each value read as a stream, so one
    // large value is never held whole
    const maxValue = Number(body.maxValue) > 0 ? Math.floor(Number(body.maxValue)) : 0;
    const maxBytes = maxValue ? Math.min(Math.max(Math.floor(Number(body.maxBytes)) || FIRMKIT_KV_BYTES, 1), FIRMKIT_KV_BYTES) : FIRMKIT_KV_BYTES;
    const values = [];
    let bytes = 0;
    let i = 0;
    // Six at a time (the worker's open connections); a few MB an answer
    while (i < keys.length && bytes < maxBytes) {
      const part = keys.slice(i, maxValue ? i + Math.max(1, Math.min(6, Math.floor((maxBytes - bytes) / maxValue))) : i + 6);
      const got = await Promise.all(part.map((k) => (maxValue ? firmkitKvUpTo(b, k, maxValue) : b.getWithMetadata(k, { type: "arrayBuffer" }))));
      for (let j = 0; j < part.length; j++) {
        const g = got[j];
        if (g.big) { values.push({ key: part[j], big: true }); continue; }
        values.push({ key: part[j], value: g.value === null ? null : firmkitB64(g.value), metadata: g.metadata === undefined ? null : g.metadata });
        bytes += g.value ? Math.ceil(g.value.byteLength / 3) * 4 : 0;
      }
      i += part.length;
    }
    return firmkitJson({ ok: true, values, rest: keys.slice(i) });
  } catch (e) { return firmkitError(e); }
}
/** One value as bytes if it is at most max bytes, else {big: true} (read
 *  as a stream, cut at max) */
async function firmkitKvUpTo(b, key, max) {
  const g = await b.getWithMetadata(key, { type: "stream" });
  if (g.value === null) return { value: null, metadata: g.metadata };
  const r = g.value.getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const c = await r.read();
    if (c.done) break;
    n += c.value.byteLength;
    if (n > max) { r.cancel().catch(() => {}); return { big: true }; }
    parts.push(c.value);
  }
  const all = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.byteLength; }
  return { value: all.buffer, metadata: g.metadata };
}
/** One value streamed as it is (1.5), its metadata in a header; 410:
 *  deleted since the listing */
async function firmkitKvValue(b, body) {
  if (typeof body.key !== "string") return firmkitJson({ ok: false, error: "Give key." }, 400);
  const g = await b.getWithMetadata(body.key, { type: "stream" });
  if (g.value === null) return firmkitJson({ ok: false, gone: true, error: "No such key (deleted since the listing?)." }, 410);
  return new Response(g.value, {
    headers: { "content-type": "application/octet-stream", "cache-control": "no-store", "x-firmkit-move-version": FIRMKIT_MOVE_VERSION, "x-firmkit-kv-value": encodeURIComponent(JSON.stringify({ metadata: g.metadata === undefined ? null : g.metadata })) }
  });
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
/** The largest whole number JavaScript has exactly is 2^53 - 1: SQLite's
 *  larger ones come out rounded. Those are read once more as text. */
const FIRMKIT_LARGE = " NOT BETWEEN -9007199254740991 AND 9007199254740991";
function firmkitLarge(v) { return typeof v === "number" && (v >= 9007199254740992 || v <= -9007199254740992); }
/** A column's large whole numbers as text; null: any other value */
function firmkitText(c) { return "CASE WHEN typeof(" + firmkitQ(c) + ") = 'integer' AND " + firmkitQ(c) + FIRMKIT_LARGE + " THEN CAST(" + firmkitQ(c) + " AS TEXT) END"; }
function firmkitRid(rid) { return "CASE WHEN " + rid + FIRMKIT_LARGE + " THEN CAST(" + rid + " AS TEXT) ELSE " + rid + " END"; }
/** The rowid's name: the first of the three that isn't a column of the
 *  table's own; null: none left, and it is read in its own order */
function firmkitRidName(cols) {
  const own = new Set(cols.map((c) => String(c).toLowerCase()));
  return ["rowid", "_rowid_", "oid"].find((n) => !own.has(n)) || null;
}
function firmkitHasRid(sql, cols) { return !/\bWITHOUT\s+ROWID\b/i.test(String(sql || "")) && firmkitRidName(cols) !== null; }
/** A row as it goes: [rowid,] values. text: its large whole numbers as text */
function firmkitRow(t, rid, vals, text, cell) {
  const row = t.rowid ? [typeof rid === "string" ? { $i: rid } : rid] : [];
  for (let i = 0; i < vals.length; i++) {
    const x = text && firmkitLarge(vals[i]) ? text[i] : null;
    if (typeof x === "string" && Number(x) !== vals[i]) throw new Error(FIRMKIT_CHANGED);
    row.push(typeof x === "string" ? { $i: x } : cell(vals[i]));
  }
  return row;
}
const FIRMKIT_CHANGED = "the same rows, read twice, differ: the data changed meanwhile. Import it again.";
/** What a Firmkit that doesn't ask for them (exact), or an app's older
 *  runtime there, would get wrong without an error is refused: large whole
 *  numbers, and a column called rowid beside SQLite's own */
function firmkitRefused(name, large) {
  return new Error("the table " + JSON.stringify(name).slice(0, 80) + " has " + (large ? "whole numbers of 2^53 (9007199254740992) or more, which would be rounded there" : "a column called rowid that isn't its key, and the two would be mixed up there") + ". Deploy the app on Firmkit again (for production put it live too): it then runs a runtime that keeps them. Then import again.");
}
/** With the schema, before anything there is emptied for the import. (A
 *  sqlite_sequence rounded down would give an id a second time.) */
async function firmkitRefuse(raw, schema) {
  for (const x of schema.seq) if (typeof x.seq === "string") throw firmkitRefused(x.name, true);
  for (const t of schema.tables) {
    const rid = t.rowid ? firmkitRidName(t.cols) : null;
    const has = async (terms) => (await raw("SELECT 1 AS x FROM " + firmkitQ(t.name) + " WHERE " + firmkitSum(terms) + " > 0 LIMIT 1")).length > 0;
    if (await has((rid ? [rid] : []).concat(t.cols.map(firmkitQ)).map((x) => "(typeof(" + x + ") = 'integer' AND " + x + FIRMKIT_LARGE + ")"))) throw firmkitRefused(t.name, true);
    const own = t.cols.find((c) => String(c).toLowerCase() === "rowid");
    if (rid && own !== undefined && (await has(["(" + rid + " IS NOT " + firmkitQ(own) + ")"]))) throw firmkitRefused(t.name, false);
  }
}
/** And with each row: written there since */
function firmkitExact(body, t, row) {
  if (body.exact === true) return;
  if (row.some((v) => v && typeof v === "object" && typeof v.$i === "string")) throw firmkitRefused(t.name, true);
  const own = t.rowid ? t.cols.findIndex((c) => String(c).toLowerCase() === "rowid") : -1;
  if (own >= 0 && row[0] !== row[own + 1]) throw firmkitRefused(t.name, false);
}
/** A sum, in parts: SQLite refuses an expression nested over 100 deep */
function firmkitSum(terms) {
  const parts = [];
  for (let i = 0; i < terms.length; i += 20) parts.push("(" + terms.slice(i, i + 20).join(" + ") + ")");
  return parts.join(" + ") || "0";
}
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
/** A full-text table's shadow tables (fts5 makes these; PRAGMA table_list
 *  names them "shadow" too) */
const FIRMKIT_FTS5_SHADOW = ["_data", "_idx", "_content", "_docsize", "_config"];
const FIRMKIT_VT = /^\s*CREATE\s+VIRTUAL\s+TABLE\s/i;
/** The virtual tables (1.5: full-text tables, fts5 with their text stored:
 *  copied by their rows, indexed again on Firmkit) and the names of the
 *  shadow tables that stay behind. list: PRAGMA table_list's rows or null. */
function firmkitVirtuals(objs, list) {
  const vts = objs.filter((o) => o.type === "table" && FIRMKIT_VT.test(String(o.sql || "")));
  const shadows = new Set();
  for (const v of vts) {
    const m = /\bUSING\s+([A-Za-z0-9_]+)/i.exec(v.sql);
    const mod = m ? m[1].toLowerCase() : "?";
    if (mod !== "fts5") throw new Error("the virtual table " + JSON.stringify(v.name).slice(0, 80) + " (" + mod + ") can't be copied: only full-text tables (fts5) can.");
    if (/\bcontent\s*=\s*(''|"")/i.test(v.sql)) throw new Error("the full-text table " + JSON.stringify(v.name).slice(0, 80) + " is contentless (content = ''): its text isn't stored, so it can't be copied. Fill it again after the move from where its text comes from.");
    for (const x of FIRMKIT_FTS5_SHADOW) shadows.add(v.name + x);
  }
  for (const r of list || []) if (r && r.type === "shadow") shadows.add(String(r.name));
  return { names: new Set(vts.map((v) => v.name)), shadows };
}
/** Tables first by foreign keys, full-text tables last (an external
 *  content table exists before its index) */
function firmkitVirtualLast(tables, vt) {
  return tables.filter((t) => !vt.names.has(t.name)).concat(tables.filter((t) => vt.names.has(t.name)));
}
/** {cols, types} from PRAGMA table_xinfo's rows. Stored columns: not
 *  generated (2, 3), not a virtual table's hidden ones (1) */
function firmkitStored(list) {
  const own = list.filter((c) => !(Number(c.hidden) >= 1));
  return { cols: own.map((c) => String(c.name)), types: own.map((c) => String(c.type || "")) };
}
function firmkitColumns(sql, table) {
  try {
    return firmkitStored(sql.exec("PRAGMA table_xinfo(" + firmkitQ(table) + ")").toArray());
  } catch (e) {
    return { cols: sql.exec("SELECT * FROM " + firmkitQ(table) + " LIMIT 0").columnNames || [] };
  }
}
function firmkitStats(sql, table, cols) {
  const sum = firmkitSum(cols.map((c) => "COALESCE(length(CAST(" + firmkitQ(c) + " AS BLOB)), 0)"));
  const r = sql.exec("SELECT COALESCE(SUM(" + sum + "), 0) AS b, COUNT(*) AS n, COALESCE(MAX(" + firmkitWeight(cols) + "), 0) AS most FROM " + firmkitQ(table)).toArray()[0];
  return { rows: Number(r.n), bytes: Number(r.b) + Number(r.n) * 16, most: Number(r.most) };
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
  let objs = firmkitObjects(sql);
  let list = null;
  if (sql && objs.some((o) => FIRMKIT_VT.test(String(o.sql || "")))) { try { list = sql.exec("PRAGMA table_list").toArray(); } catch (e) {} }
  const vt = firmkitVirtuals(objs, list);
  objs = objs.filter((o) => !vt.shadows.has(o.name) && !vt.shadows.has(o.tbl_name));
  const tables = firmkitVirtualLast(firmkitOrder(sql, objs.filter((o) => o.type === "table")), vt).map((o) => {
    const { cols, types } = firmkitColumns(sql, o.name);
    const st = firmkitStats(sql, o.name, cols);
    return { name: o.name, sql: o.sql, cols, types, rowid: firmkitHasRid(o.sql, cols), rows: st.rows, bytes: st.bytes, most: st.most };
  });
  let seq = [];
  try { if (sql && sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").toArray().length) seq = sql.exec("SELECT name, " + firmkitRid("seq") + " AS seq FROM sqlite_sequence").toArray(); } catch (e) {}
  return { tables, others: objs.filter((o) => o.type !== "table").map((o) => ({ type: o.type, name: o.name, sql: o.sql })), seq };
}
const FIRMKIT_ROWS = 500;
/** What one read of rows may weigh, about: it is whole in memory (the old
 *  worker or object has 128 MB), a BLOB of D1 as a list of numbers */
const FIRMKIT_WEIGHT = 32000000;
/** A row's weight: a BLOB 8 a byte, the rest 2 (a BLOB's length is read
 *  without the BLOB) */
function firmkitWeight(cols) { return firmkitSum(cols.map((c) => "CASE typeof(" + firmkitQ(c) + ") WHEN 'blob' THEN length(" + firmkitQ(c) + ") * 8 ELSE COALESCE(length(CAST(" + firmkitQ(c) + " AS BLOB)), 0) * 2 END")); }
/** The next rows of a table: {rows, end}, as they go. 500 at once where the
 *  table's largest row (most, as it was at the start) allows; else what the
 *  next rows weigh first, then only what fits, at least one. raw: a query's
 *  rows as lists. (Every query is read to its end: one left open keeps the
 *  table locked for the old app.) */
async function firmkitRead(raw, t, after, maxBytes, cell) {
  const rid = t.rowid ? firmkitRidName(t.cols) || "rowid" : null;
  // (An answer has at most 100 columns: with 100 of its own, the rowids apart)
  const apart = !!rid && t.cols.length >= 100;
  const part = (what, limit, withRid) => raw("SELECT " + (withRid ? firmkitRid(rid) + " AS _firmkit_rid" + (what.length ? ", " : "") : "") + what.map((x, i) => x + " AS c" + i).join(", ") + " FROM " + firmkitQ(t.name) + (rid ? (after === null ? "" : " WHERE " + rid + " > CAST(? AS INTEGER)") + " ORDER BY " + rid + " LIMIT " + limit : " LIMIT " + limit + " OFFSET " + Number(after || 0)), ...(rid && after !== null ? [after] : []));
  const read = async (what, limit) => {
    if (!apart) return part(what, limit, !!rid);
    const [ids, rows] = [await part([], limit, true), await part(what, limit, false)];
    if (ids.length !== rows.length) throw new Error(FIRMKIT_CHANGED);
    return rows.map((r, i) => [ids[i][0], ...r]);
  };
  const room = Math.min(FIRMKIT_WEIGHT, maxBytes * 4);
  let limit = FIRMKIT_ROWS;
  let end = null;
  if (!(t.most * limit <= room)) {
    // How many to look at: twice what fitted last, or more when all did
    const look = Math.min(limit, Math.max(2, Math.floor(Number(t.look)) || 8));
    const list = await part([firmkitWeight(t.cols)], look, !!rid);
    let sum = 0;
    let fits = 0;
    for (const r of list) { sum += Number(r[r.length - 1]); if (fits && sum > room) break; fits++; }
    if (!fits) return { rows: [], end: true };
    t.look = fits < list.length ? fits * 2 : look * 4;
    end = fits === list.length && list.length < look;
    limit = fits;
  }
  const list = await read(t.cols.map(firmkitQ), limit);
  const vals = list.map((r) => (rid ? r.slice(1) : r));
  // The columns with large whole numbers once more, as text
  const cols = t.cols.map((c, i) => i).filter((i) => vals.some((v) => firmkitLarge(v[i])));
  let texts = null;
  if (cols.length) {
    const again = await read(cols.map((i) => firmkitText(t.cols[i])), limit);
    if (again.length !== list.length || (rid && again.some((r, i) => r[0] !== list[i][0]))) throw new Error(FIRMKIT_CHANGED);
    texts = again.map((r) => { const x = []; cols.forEach((i, n) => { x[i] = r[n + (rid ? 1 : 0)]; }); return x; });
  }
  return { rows: list.map((r, i) => ({ at: rid ? r[0] : null, row: firmkitRow(t, r[0], vals[i], texts && texts[i], cell) })), end: end === null ? list.length < limit : end };
}
/** An object's queries as firmkitRead asks them */
function firmkitRaw(sql) { return (q, ...a) => sql.exec(q, ...a).toArray().map((r) => Object.values(r)); }
/** The walk's next rows of the table it is at, up to left bytes of the
 *  page's maxBytes; how much they were */
async function firmkitWalkRows(raw, cur, maxBytes, left, cell, visit) {
  const t = cur.tables[cur.t];
  const { rows, end } = await firmkitRead(raw, t, cur.after, maxBytes, cell);
  let bytes = 0;
  let n = 0;
  for (const r of rows) {
    bytes += visit(t, r.row);
    n++;
    cur.after = t.rowid ? r.at : Number(cur.after || 0) + 1;
    if (bytes >= left) break;
  }
  if (end && n === rows.length) { cur.t++; cur.after = null; }
  return bytes;
}
/** One step of the walk over the data (rows by table, then keys), up to maxBytes; each item to visit */
async function firmkitWalk(ctx, sql, cur, maxBytes, visit) {
  let bytes = 0;
  // Keys: 128 at once, or in a database over 16 MB (a value can be 2 MB, the
  // object has 128 MB) one, then as many as fit by the average so far, at most 8
  const big = !!sql && !(sql.databaseSize <= 16777216);
  let keys = 0, keyBytes = 0;
  while (cur.phase !== "done" && bytes < maxBytes) {
    if (cur.phase === "rows") {
      const t = cur.tables[cur.t];
      if (!t) { cur.phase = "kv"; continue; }
      bytes += await firmkitWalkRows(firmkitRaw(sql), cur, maxBytes, maxBytes - bytes, firmkitCell, (table, row) => visit("row", table, row));
      continue;
    }
    if (cur.phase === "kv") {
      const limit = !big ? 128 : keys ? Math.max(1, Math.min(8, Math.floor((maxBytes * keys) / keyBytes) || 1)) : 1;
      const page = await ctx.storage.list(cur.kv === null ? { limit } : { startAfter: cur.kv, limit });
      // Within a page too: stop once maxBytes is reached (the cursor is the last key sent)
      let n = 0;
      for (const [k, v] of page) {
        const b = visit("kv", null, [k, firmkitEnc(v, k, new Set())]);
        bytes += b;
        keyBytes += b;
        keys++;
        cur.kv = k;
        n++;
        if (bytes >= maxBytes) break;
      }
      if (n === page.size && page.size < limit) cur.phase = "done";
      continue;
    }
    cur.phase = "done";
  }
}
function firmkitStart(schema) {
  return { t: 0, after: null, kv: null, phase: schema.tables.length ? "rows" : "kv", tables: schema.tables.map((t) => ({ name: t.name, cols: t.cols, rowid: t.rowid, most: t.most })) };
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
      if (body.exact !== true) await firmkitRefuse(firmkitRaw(sql), schema);
      let alarm = null;
      try { alarm = await ctx.storage.getAlarm(); } catch (e) {}
      // Whether it has any key at all (an empty object: a name it never had?)
      const hasKeys = (await ctx.storage.list({ limit: 1 })).size > 0;
      return firmkitJson(Object.assign({ ok: true, exact: true, schema, hasKeys, cursor: firmkitStart(schema), alarm: typeof alarm === "number" ? alarm : null }, who));
    }
    const cur = body.cursor;
    const pages = new Map();
    const kv = [];
    await firmkitWalk(ctx, sql, cur, maxBytes, (kind, t, item) => {
      if (kind === "kv") kv.push(item);
      else {
        let p = pages.get(t.name);
        if (!p) { p = { table: t.name, cols: t.cols, rowid: t.rowid, rows: [] }; pages.set(t.name, p); }
        firmkitExact(body, t, item);
        p.rows.push(item);
      }
      return JSON.stringify(item).length;
    });
    return firmkitJson(Object.assign({ ok: true, exact: true, rows: [...pages.values()], kv, cursor: cur.phase === "done" ? null : cur }, who));
  } catch (e) {
    let text = "Error";
    try { text = String((e && e.message) || e); } catch (x) {}
    return firmkitJson({ ok: false, error: text.slice(0, 1000) }, 500);
  }
}

// ---------- D1 (1.3): POST /__firmkit/d1 ----------
// One D1 database of the old worker, read through its own binding (env.DB):
// its schema, then its rows page by page, or a digest of all of it. Same
// format as a Durable Object's export (firmkitObject), so Firmkit writes the
// pages into the D1 database there as it does an object's. Nothing is
// written; reads go to the primary (withSession "first-primary"), so a page
// is never behind. Body: {binding, op: "export" | "digest", cursor, maxBytes}.

function firmkitD1B64(u) { let s = ""; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); return btoa(s); }
/** A value as the export carries it: D1 gives a BLOB as an array of bytes */
function firmkitD1Cell(v) {
  if (Array.isArray(v)) return { $b: firmkitD1B64(Uint8Array.from(v)) };
  if (v instanceof ArrayBuffer) return { $b: firmkitD1B64(new Uint8Array(v)) };
  if (ArrayBuffer.isView(v)) return { $b: firmkitD1B64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
  return v;
}
async function firmkitD1All(db, sql, ...params) {
  const r = await db.prepare(sql).bind(...params).all();
  return (r && r.results) || [];
}
async function firmkitD1Raw(db, sql, ...params) {
  return (await db.prepare(sql).bind(...params).raw()) || [];
}
async function firmkitD1Schema(db) {
  let objs = await firmkitD1All(db, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND substr(name, 1, 7) != 'sqlite_' AND substr(name, 1, 4) != '_cf_' AND substr(tbl_name, 1, 4) != '_cf_' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, rowid");
  let list = null;
  if (objs.some((o) => FIRMKIT_VT.test(String(o.sql || "")))) { try { list = await firmkitD1All(db, "PRAGMA table_list"); } catch (e) {} }
  const vt = firmkitVirtuals(objs, list);
  objs = objs.filter((o) => !vt.shadows.has(o.name) && !vt.shadows.has(o.tbl_name));
  const raw = objs.filter((o) => o.type === "table");
  const tables = [];
  for (const o of raw) {
    let list;
    try {
      list = await firmkitD1All(db, "PRAGMA table_xinfo(" + firmkitQ(o.name) + ")");
    } catch (e) {
      list = await firmkitD1All(db, "PRAGMA table_info(" + firmkitQ(o.name) + ")");
    }
    const { cols, types } = firmkitStored(list);
    const sum = firmkitSum(cols.map((c) => "COALESCE(length(CAST(" + firmkitQ(c) + " AS BLOB)), 0)"));
    const st = (await firmkitD1All(db, "SELECT COALESCE(SUM(" + sum + "), 0) AS b, COUNT(*) AS n, COALESCE(MAX(" + firmkitWeight(cols) + "), 0) AS most FROM " + firmkitQ(o.name)))[0] || { b: 0, n: 0, most: 0 };
    let fk = [];
    try { fk = await firmkitD1All(db, "PRAGMA foreign_key_list(" + firmkitQ(o.name) + ")"); } catch (e) {}
    tables.push({ name: o.name, sql: o.sql, cols, types, rowid: firmkitHasRid(o.sql, cols), rows: Number(st.n), bytes: Number(st.b) + Number(st.n) * 16, most: Number(st.most), deps: fk.map((f) => String(f.table)) });
  }
  // The tables they refer to (foreign keys) first
  const out = [], done = new Set(), busy = new Set();
  const visit = (t) => {
    if (done.has(t.name) || busy.has(t.name)) return;
    busy.add(t.name);
    for (const d of t.deps) { const x = tables.find((y) => y.name === d && y.name !== t.name); if (x) visit(x); }
    busy.delete(t.name);
    done.add(t.name);
    out.push(t);
  };
  firmkitVirtualLast(tables, vt).forEach(visit);
  let seq = [];
  if ((await firmkitD1All(db, "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'")).length) {
    try { seq = (await firmkitD1All(db, "SELECT name, " + firmkitRid("seq") + " AS seq FROM sqlite_sequence")).map((r) => ({ name: r.name, seq: r.seq })); } catch (e) {}
  }
  return {
    tables: out.map((t) => ({ name: t.name, sql: t.sql, cols: t.cols, types: t.types, rowid: t.rowid, rows: t.rows, bytes: t.bytes, most: t.most })),
    others: objs.filter((o) => o.type !== "table").map((o) => ({ type: o.type, name: o.name, sql: o.sql })),
    seq
  };
}
function firmkitD1Start(schema) {
  return { t: 0, after: null, kv: null, phase: schema.tables.length ? "rows" : "done", tables: schema.tables.map((t) => ({ name: t.name, cols: t.cols, rowid: t.rowid, most: t.most })) };
}
/** One step of the walk over the rows, table by table, up to maxBytes */
async function firmkitD1Walk(db, cur, maxBytes, visit) {
  let bytes = 0;
  while (cur.phase === "rows" && bytes < maxBytes) {
    const t = cur.tables[cur.t];
    if (!t) { cur.phase = "done"; break; }
    bytes += await firmkitWalkRows((q, ...a) => firmkitD1Raw(db, q, ...a), cur, maxBytes, maxBytes - bytes, firmkitD1Cell, visit);
  }
}
function firmkitIsD1(v) {
  return !!v && typeof v.prepare === "function" && typeof v.batch === "function" && typeof v.exec === "function";
}

/** The D1 route (the token already checked by firmkitRoute) */
async function firmkitD1(env, body) {
  const json = firmkitJson;
  const name = String(body.binding || "");
  const bound = env[name];
  if (!firmkitIsD1(bound)) {
    const have = Object.keys(env).filter((k) => firmkitIsD1(env[k]));
    return json({ ok: false, error: "No D1 binding " + JSON.stringify(name).slice(0, 80) + " in this worker. It has: " + (have.join(", ") || "none") + "." }, 400);
  }
  // The primary, so no page is behind (read replication)
  const db = typeof bound.withSession === "function" ? bound.withSession("first-primary") : bound;
  const maxBytes = Math.min(Math.max(Number(body.maxBytes) || 2000000, 10000), 8000000);
  const who = { name, id: null };
  try {
    if (body.op === "digest") {
      let cur = body.cursor;
      let h;
      if (!cur) {
        const schema = await firmkitD1Schema(db);
        h = firmkitMix([0xdeadbeef, 0x41c6ce57], JSON.stringify([schema.tables.map((t) => [t.name, t.sql]), schema.others, schema.seq]));
        cur = Object.assign(firmkitD1Start(schema), { h });
      }
      h = cur.h;
      await firmkitD1Walk(db, cur, maxBytes, (t, row) => {
        const s = JSON.stringify([t.name, row]);
        h = firmkitMix(h, s);
        return s.length;
      });
      cur.h = h;
      if (cur.phase === "done") return json(Object.assign({ ok: true, digest: firmkitDigest(h) }, who));
      return json(Object.assign({ ok: true, cursor: cur }, who));
    }
    if (body.op !== "export") return json({ ok: false, error: "op is export or digest." }, 400);
    if (!body.cursor) {
      const schema = await firmkitD1Schema(db);
      if (body.exact !== true) await firmkitRefuse((q) => firmkitD1Raw(db, q), schema);
      return json(Object.assign({ ok: true, exact: true, schema, hasKeys: false, cursor: firmkitD1Start(schema), alarm: null }, who));
    }
    const cur = body.cursor;
    const pages = new Map();
    await firmkitD1Walk(db, cur, maxBytes, (t, row) => {
      let p = pages.get(t.name);
      if (!p) { p = { table: t.name, cols: t.cols, rowid: t.rowid, rows: [] }; pages.set(t.name, p); }
      firmkitExact(body, t, row);
      p.rows.push(row);
      return JSON.stringify(row).length;
    });
    return json(Object.assign({ ok: true, exact: true, rows: [...pages.values()], kv: [], cursor: cur.phase === "done" ? null : cur }, who));
  } catch (e) {
    let text = "Error";
    try { text = String((e && e.message) || e); } catch (x) {}
    return json({ ok: false, error: text.slice(0, 1000) }, 500);
  }
}
