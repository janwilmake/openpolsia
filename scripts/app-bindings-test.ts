// Tests for a Cloudflare Worker repo's KV namespaces, R2 buckets and cron
// triggers, deployed as they are (app-config.ts kv, r2, crons; the wrapper's
// KV_STORE_JS, KV_CLIENT_JS and R2_JS in app-runtime.ts; wranglerCrons in
// app-crons.ts): the Workers KV API (types, metadata, expiration, list with
// prefix and cursor, bulk get, a value stored in pieces, Cloudflare's
// limits) on one Durable Object per namespace, from a stateless worker and
// from class App; the R2 Bucket API's common part on env.FILES; wrangler's
// crons as the app's crons (Cloudflare's 1 = Sunday, event.cron as written),
// and the notes for what isn't set up. The worker code really runs (Node
// imports the generated modules); the Worker Loader is a fake
// (scripts/app-fakes.ts).
// Run: npm run check:app-wrangler (scripts/check.mjs bundles this).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fakeCompany } from "./app-fakes";
import { capsD1 } from "./recipe-app";
import { appConfigOf } from "../src/capabilities/hosting/app-config";
import { wranglerCrons } from "../src/capabilities/hosting/app-crons";
import { KV_CLASS } from "../src/capabilities/hosting/app-runtime";
import * as firmkitMove from "../packages/firmkit-move/index.js";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

type Files = Record<string, string>;
/** R2's etag of a single put: the MD5 of the bytes */
const md5 = (b: Uint8Array) => createHash("md5").update(b).digest("hex");

/** env.FILES in memory, with list by prefix, delimiter and cursor */
function bucket() {
  const objects = new Map<string, { bytes: Uint8Array; contentType?: string; uploaded: Date }>();
  const meta = (key: string, o: { bytes: Uint8Array; contentType?: string; uploaded: Date }) => ({ key, size: o.bytes.byteLength, uploaded: o.uploaded, etag: md5(o.bytes), httpEtag: `"${md5(o.bytes)}"`, httpMetadata: { contentType: o.contentType } });
  return {
    objects,
    async head(key: string) {
      const o = objects.get(key);
      return o ? meta(key, o) : null;
    },
    async get(key: string, opts?: { range?: { offset?: number; length?: number } }) {
      const o = objects.get(key);
      if (!o) return null;
      const r = opts?.range;
      const bytes = r ? o.bytes.slice(r.offset || 0, r.length !== undefined ? (r.offset || 0) + r.length : undefined) : o.bytes;
      return { ...meta(key, o), body: new Response(bytes).body, ...(r ? { range: r } : {}) };
    },
    async put(key: string, value: any, opts?: { httpMetadata?: { contentType?: string } }) {
      const bytes = value instanceof Uint8Array ? value.slice() : new Uint8Array(await new Response(value).arrayBuffer());
      objects.set(key, { bytes, contentType: opts?.httpMetadata?.contentType, uploaded: new Date() });
      return meta(key, objects.get(key)!);
    },
    async list(o: { prefix?: string; limit?: number; cursor?: string; delimiter?: string } = {}) {
      const keys = [...objects.keys()].filter((k) => k.startsWith(o.prefix || "")).sort();
      const out: any[] = [];
      const folders = new Set<string>();
      for (const k of keys) {
        if (o.cursor && k <= o.cursor) continue;
        const rest = k.slice((o.prefix || "").length);
        if (o.delimiter && rest.includes(o.delimiter)) {
          folders.add((o.prefix || "") + rest.slice(0, rest.indexOf(o.delimiter) + 1));
          continue;
        }
        if (out.length >= (o.limit || 1000)) return { objects: out, truncated: true, cursor: out[out.length - 1].key, delimitedPrefixes: [...folders] };
        out.push(meta(k, objects.get(k)!));
      }
      return { objects: out, truncated: false, delimitedPrefixes: [...folders] };
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    }
  };
}

async function deployed(files: Files, name = "demo", o: { files?: boolean } = {}) {
  const c = fakeCompany();
  if (o.files) {
    c.workerEnv.DB = capsD1(c.workerEnv.DB);
    c.workerEnv.FILES = bucket();
  }
  for (const [p, content] of Object.entries(files)) c.write(`apps/${name}/${p}`, content);
  const out = (await c.apps.deploy({ name }, "acme")) as any;
  const req = async (path: string, init: RequestInit = {}) => {
    const r = await c.apps.serve(name, "preview", new Request(`https://${name}--acme.openpolsia.app${path}`, init));
    const text = await r.response.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: r.response.status, text, json, error: r.error };
  };
  return { c, out, req, cleanup: () => c.cleanup() };
}

// ---------- The config ----------

await test("the wrangler config: kv_namespaces, r2_buckets, d1_databases, queues and [triggers] crons are set up; services are named as not set up", () => {
  const have = new Map(
    Object.entries({
      "wrangler.toml": `main = "index.js"
[[kv_namespaces]]
binding = "CACHE"
id = "0f2ac74b498b48028cb68387c421e279"
[[kv_namespaces]]
binding = "SESSIONS"
[[r2_buckets]]
binding = "MEDIA"
bucket_name = "media-prod"
[[d1_databases]]
binding = "DB"
database_name = "x"
database_id = "y"
[[queues.producers]]
binding = "JOBS"
queue = "jobs"
[[services]]
binding = "AUTH"
service = "auth"
[triggers]
crons = ["0 9 * * 2-6", "*/30 * * * *", "* * * * *", "0 0 L * *"]
`,
      "index.js": "export default { fetch() {}, scheduled() {} }"
    })
  );
  const c = appConfigOf(have, { kv: ["EXTRA"] }, { worker: true }) as any;
  assert.deepEqual(c.config.kv, ["CACHE", "SESSIONS", "EXTRA"]);
  assert.deepEqual(c.config.r2, { MEDIA: "media-prod" });
  assert.deepEqual(c.config.crons, [
    { name: "cron-1", schedule: "0 9 * * 1-5", cron: "0 9 * * 2-6" },
    { name: "cron-2", schedule: "*/30 * * * *", cron: "*/30 * * * *" },
    { name: "cron-3", schedule: "* * * * *", cron: "* * * * *" }
  ]);
  const notes = c.notes.join(" ");
  assert.deepEqual(c.config.d1, ["DB"]);
  assert.match(notes, /service AUTH/);
  assert.doesNotMatch(notes, /D1 database/);
  assert.deepEqual(c.config.queues, { producers: { JOBS: { queue: "jobs" } } });
  assert.match(notes, /no consumer here for queue jobs/);
  assert.doesNotMatch(notes, /KV namespace|R2 bucket/);
  assert.match(notes, /L, W, #/);
  // openpolsia.json's own crons replace the wrangler config's
  assert.equal((appConfigOf(have, { crons: [{ name: "a", schedule: "0 1 * * *" }] }, { worker: true }) as any).config.crons, undefined);
  const err = (toml: string) => (appConfigOf(new Map([["wrangler.toml", toml]]), null, { worker: true }) as any).error;
  assert.match(err('[[kv_namespaces]]\nid = "x"'), /needs a binding name/);
  assert.match(err('[[kv_namespaces]]\nbinding = "A$B"'), /needs a binding name/);
  assert.match(err('[[r2_buckets]]\nbinding = "B"\nbucket_name = "Bad_Name"'), /isn't a bucket name/);
});

await test("wranglerCrons: Cloudflare's day of week (1 = Sunday) in classic cron; names, * and steps of * stay; every minute; at most 1,000", () => {
  const s = (x: string) => wranglerCrons([x], "wrangler.toml").crons[0]?.schedule;
  assert.equal(s("0 17 * * 1"), "0 17 * * 0", "Sunday");
  assert.equal(s("0 17 * * 7"), "0 17 * * 6", "Saturday");
  assert.equal(s("0 17 * * 2,4"), "0 17 * * 1,3");
  assert.equal(s("0 17 * * SUN"), "0 17 * * SUN");
  assert.equal(s("0 17 * * */2"), "0 17 * * */2");
  assert.equal(s("0 17 * * 2-6/2"), "0 17 * * 1-5/2");
  assert.equal(s("* * * * *"), "* * * * *", "every minute, as on Cloudflare");
  const many = wranglerCrons(Array.from({ length: 1001 }, (_, i) => `${i % 60} ${Math.floor(i / 60) % 24} * * *`), "wrangler.toml");
  assert.equal(many.crons.length, 1000);
  assert.match(many.notes[0], /at most 1000 crons per company/);
});

// ---------- KV ----------

const KV_WORKER = `export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const q = Object.fromEntries(url.searchParams);
    const json = (x) => Response.json(x === undefined ? null : x);
    try {
      switch (url.pathname) {
        case "/put": await env.CACHE.put(q.key, q.value, { ...(q.ttl ? { expirationTtl: Number(q.ttl) } : {}), ...(q.exp ? { expiration: Number(q.exp) } : {}), ...(q.meta ? { metadata: JSON.parse(q.meta) } : {}) }); return json("ok");
        case "/get": return json(await env.CACHE.get(q.key, q.type ? { type: q.type } : undefined));
        case "/getjson": return json(await env.CACHE.get(q.key, "json"));
        case "/meta": return json(await env.CACHE.getWithMetadata(q.key));
        case "/bytes": { const b = await env.CACHE.get(q.key, "arrayBuffer"); return json(b === null ? null : [b.constructor.name, b.byteLength, [...new Uint8Array(b).slice(0, 4)]]); }
        case "/stream": { const s = await env.CACHE.get(q.key, { type: "stream" }); return new Response(s); }
        case "/putbytes": { await env.CACHE.put(q.key, new Uint8Array([1, 2, 3, 255])); return json("ok"); }
        case "/putempty": { await env.CACHE.put(q.key, q.bytes ? new Uint8Array(0) : ""); return json("ok"); }
        case "/putstream": { await env.CACHE.put(q.key, new Response("streamed " + q.value).body); return json("ok"); }
        case "/big": { const n = Number(q.n); const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = i % 251; await env.CACHE.put(q.key, b); const back = new Uint8Array(await env.CACHE.get(q.key, "arrayBuffer")); let same = back.byteLength === n; for (let i = 0; same && i < n; i += 997) same = back[i] === i % 251; return json({ n: back.byteLength, same }); }
        case "/bulk": { const m = await env.CACHE.get(q.keys.split(","), q.type || "text"); return json([...m.entries()]); }
        case "/bulkmeta": { const m = await env.CACHE.getWithMetadata(q.keys.split(",")); return json([...m.entries()]); }
        case "/del": await env.CACHE.delete(q.key); return json("ok");
        case "/list": return json(await env.CACHE.list({ ...(q.prefix ? { prefix: q.prefix } : {}), ...(q.limit ? { limit: Number(q.limit) } : {}), ...(q.cursor ? { cursor: q.cursor } : {}) }));
        case "/other": return json(await env.SESSIONS.get(q.key));
        case "/other-put": await env.SESSIONS.put(q.key, q.value); return json("ok");
      }
    } catch (e) {
      return Response.json({ error: String(e && e.message || e) }, { status: 500 });
    }
    return new Response("not found", { status: 404 });
  }
};`;
const KV_TOML = `name = "kv-demo"
main = "src/index.js"

[[kv_namespaces]]
binding = "CACHE"
id = "0f2ac74b498b48028cb68387c421e279"

[[kv_namespaces]]
binding = "SESSIONS"
id = "1f2ac74b498b48028cb68387c421e279"
`;

await test("KV: get as text, json, arrayBuffer and stream; getWithMetadata; put of text, bytes and a stream; delete; two namespaces apart; kept across requests", async () => {
  const t = await deployed({ "wrangler.toml": KV_TOML, "src/index.js": KV_WORKER });
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    assert.match(t.out.config.env.join(" "), /CACHE: KV namespace/);
    assert.equal((await t.req("/get?key=nope")).json, null);
    assert.equal((await t.req("/put?key=a&value=hello")).json, "ok");
    assert.equal((await t.req("/get?key=a")).json, "hello");
    await t.req("/put?key=j&value=" + encodeURIComponent('{"n":1}'));
    assert.deepEqual((await t.req("/getjson?key=j")).json, { n: 1 });
    assert.deepEqual((await t.req("/get?key=j&type=json")).json, { n: 1 });
    assert.deepEqual((await t.req("/bytes?key=a")).json, ["ArrayBuffer", 5, [104, 101, 108, 108]]);
    assert.equal((await t.req("/stream?key=a")).text, "hello");
    await t.req("/putbytes?key=b");
    assert.deepEqual((await t.req("/bytes?key=b")).json, ["ArrayBuffer", 4, [1, 2, 3, 255]]);
    await t.req("/putstream?key=s&value=x");
    assert.equal((await t.req("/get?key=s")).json, "streamed x");
    await t.req("/put?key=m&value=v&meta=" + encodeURIComponent('{"owner":"x","n":2}'));
    assert.deepEqual((await t.req("/meta?key=m")).json, { value: "v", metadata: { owner: "x", n: 2 }, cacheStatus: null });
    assert.deepEqual((await t.req("/meta?key=a")).json, { value: "hello", metadata: null, cacheStatus: null });
    assert.deepEqual((await t.req("/meta?key=nope")).json, { value: null, metadata: null, cacheStatus: null });
    await t.req("/put?key=a&value=again");
    assert.equal((await t.req("/get?key=a")).json, "again", "replaced");
    assert.equal((await t.req("/other?key=a")).json, null, "another namespace is its own");
    await t.req("/other-put?key=a&value=sess");
    assert.equal((await t.req("/other?key=a")).json, "sess");
    assert.equal((await t.req("/get?key=a")).json, "again");
    await t.req("/del?key=a");
    assert.equal((await t.req("/get?key=a")).json, null);
    assert.equal((await t.req("/del?key=never")).json, "ok", "deleting a missing key is fine");
    // One object per namespace, registered as the app's objects
    const objs = [...t.c.sql.exec("SELECT cls, name FROM app_object WHERE app = 'demo' ORDER BY name")] as any[];
    assert.deepEqual(objs.map((o) => `${o.cls}/${o.name}`), [`${KV_CLASS}/CACHE`, `${KV_CLASS}/SESSIONS`]);
  } finally {
    t.cleanup();
  }
});

await test("KV: expiration and expirationTtl (at least 60 s, as on Cloudflare); an expired key is gone from get and list", async () => {
  const t = await deployed({ "wrangler.toml": KV_TOML, "src/index.js": KV_WORKER });
  try {
    assert.match((await t.req("/put?key=e&value=v&ttl=30")).json.error, /Expiration TTL must be at least 60/);
    assert.match((await t.req(`/put?key=e&value=v&exp=${Math.floor(Date.now() / 1000) + 10}`)).json.error, /at least 60 seconds/);
    assert.match((await t.req(`/put?key=e&value=v&exp=5`)).json.error, /Invalid expiration/);
    await t.req("/put?key=e&value=v&ttl=120");
    assert.equal((await t.req("/get?key=e")).json, "v");
    const listed = (await t.req("/list")).json.keys.find((k: any) => k.name === "e");
    assert.ok(Math.abs(listed.expiration - (Math.floor(Date.now() / 1000) + 120)) <= 2);
    // Time passes: past its expiration
    const real = Date.now;
    Date.now = () => real() + 121_000;
    try {
      assert.equal((await t.req("/get?key=e")).json, null);
      assert.equal((await t.req("/list")).json.keys.length, 0);
    } finally {
      Date.now = real;
    }
  } finally {
    t.cleanup();
  }
});

await test("KV: list in key order with prefix, limit and cursor (list_complete), metadata and expiration in the keys; bulk get of up to 100", async () => {
  const t = await deployed({ "wrangler.toml": KV_TOML, "src/index.js": KV_WORKER });
  try {
    for (const k of ["e\u{1F600}1", "e\u{1F600}2", "e\u{1F601}"]) await t.req(`/put?key=${encodeURIComponent(k)}&value=v`);
    assert.deepEqual((await t.req("/list?prefix=" + encodeURIComponent("e\u{1F600}"))).json.keys.map((k: any) => k.name), ["e\u{1F600}1", "e\u{1F600}2"], "a prefix outside the BMP");
    for (const k of ["e\u{1F600}1", "e\u{1F600}2", "e\u{1F601}"]) await t.req(`/del?key=${encodeURIComponent(k)}`);
    for (const k of ["user:2", "user:1", "user:10", "post:1", "usex", "user;"]) await t.req(`/put?key=${encodeURIComponent(k)}&value=${encodeURIComponent("v-" + k)}`);
    await t.req("/put?key=user%3A3&value=x&meta=" + encodeURIComponent('{"a":1}'));
    const all = (await t.req("/list")).json;
    assert.deepEqual(all.keys.map((k: any) => k.name), ["post:1", "user:1", "user:10", "user:2", "user:3", "user;", "usex"]);
    assert.equal(all.list_complete, true);
    assert.equal(all.cursor, undefined);
    assert.deepEqual(all.keys.find((k: any) => k.name === "user:3").metadata, { a: 1 });
    const p1 = (await t.req("/list?prefix=user:&limit=2")).json;
    assert.deepEqual(p1.keys.map((k: any) => k.name), ["user:1", "user:10"]);
    assert.equal(p1.list_complete, false);
    assert.ok(p1.cursor);
    const p2 = (await t.req(`/list?prefix=user:&limit=2&cursor=${p1.cursor}`)).json;
    assert.deepEqual(p2.keys.map((k: any) => k.name), ["user:2", "user:3"]);
    assert.equal(p2.list_complete, true, "user; and usex aren't under user:");
    const p3 = (await t.req(`/list?limit=6`)).json;
    const p4 = (await t.req(`/list?limit=6&cursor=${p3.cursor}`)).json;
    assert.deepEqual(p4.keys.map((k: any) => k.name), ["usex"]);
    assert.equal(p4.list_complete, true);
    assert.match((await t.req("/list?limit=1001")).json.error, /key_count_limit/);
    assert.deepEqual((await t.req("/bulk?keys=user:1,nope,post:1")).json, [["user:1", "v-user:1"], ["nope", null], ["post:1", "v-post:1"]]);
    assert.deepEqual((await t.req("/bulkmeta?keys=user:3")).json, [["user:3", { value: "x", metadata: { a: 1 } }]]);
    assert.match((await t.req("/bulk?keys=a&type=arrayBuffer")).json.error, /bulk get/);
    assert.match((await t.req("/bulk?keys=" + Array.from({ length: 101 }, (_, i) => "k" + i).join(","))).json.error, /maximum of 100 keys/);
  } finally {
    t.cleanup();
  }
});

await test("KV: an empty value reads back empty (text and bytes); a namespace never written reads as empty", async () => {
  const t = await deployed({ "wrangler.toml": KV_TOML, "src/index.js": KV_WORKER });
  try {
    assert.equal((await t.req("/other?key=x")).json, null);
    assert.deepEqual((await t.req("/list")).json.keys, []);
    await t.req("/putempty?key=t");
    await t.req("/putempty?key=b&bytes=1");
    assert.equal((await t.req("/get?key=t")).json, "");
    assert.equal((await t.req("/get?key=b")).json, "");
    assert.deepEqual((await t.req("/bytes?key=b")).json, ["ArrayBuffer", 0, []]);
  } finally {
    t.cleanup();
  }
});

await test("KV: Cloudflare's limits (key 512 bytes, metadata 1,024 bytes, value 25 MiB); a value over 1 MB is stored in pieces and read back whole", async () => {
  const t = await deployed({ "wrangler.toml": KV_TOML, "src/index.js": KV_WORKER });
  try {
    assert.match((await t.req(`/put?key=${"k".repeat(513)}&value=v`)).json.error, /414 .*512/);
    assert.match((await t.req(`/get?key=`)).json.error, /must not be empty/);
    assert.match((await t.req(`/put?key=m&value=v&meta=${encodeURIComponent(JSON.stringify({ x: "y".repeat(1100) }))}`)).json.error, /413 Metadata length/);
    assert.equal((await t.req(`/put?key=${"k".repeat(512)}&value=v`)).json, "ok");
    assert.deepEqual((await t.req("/big?key=big&n=2500000")).json, { n: 2500000, same: true });
    // Replaced by a small value: the pieces go
    await t.req("/put?key=big&value=small");
    assert.equal((await t.req("/get?key=big")).json, "small");
  } finally {
    t.cleanup();
  }
});

await test("KV from class App (a Durable Object's env) and openpolsia.json \"kv\"; deploy refuses a KV name OpenPolsia uses or that clashes", async () => {
  const app = `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/put") { await this.env.STORE.put("k", "from App"); return new Response("ok"); }
    return new Response(String(await this.env.STORE.get("k")));
  }
}`;
  const t = await deployed({ "index.js": app, "openpolsia.json": JSON.stringify({ kv: ["STORE"] }) });
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    assert.equal((await t.req("/")).text, "null");
    assert.equal((await t.req("/put")).text, "ok");
    assert.equal((await t.req("/")).text, "from App");
  } finally {
    t.cleanup();
  }
  const bad = async (files: Files) => (await deployed(files)).out.error as string;
  assert.match(await bad({ "index.js": "export default { fetch() {} }", "openpolsia.json": JSON.stringify({ kv: ["FILES"] }) }), /env\.FILES .*rename/);
  assert.match(await bad({ "index.js": "export default { fetch() {} }", "openpolsia.json": JSON.stringify({ kv: ["X"], vars: { X: "1" } }) }), /env\.X is both/);
});

// ---------- R2 ----------

await test("R2: put (text, bytes, a stream; content type), get (body, text, json, arrayBuffer, a range), head, list with prefix and delimiter, delete one or many; under r2/<bucket>/ of the app's files", async () => {
  const worker = `export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const q = Object.fromEntries(url.searchParams);
    try {
      switch (url.pathname) {
        case "/put": { const o = await env.MEDIA.put(q.key, q.value, { httpMetadata: { contentType: q.type || "text/plain" }, customMetadata: { a: "1" } }); return Response.json({ key: o.key, size: o.size }); }
        case "/putbytes": { const o = await env.MEDIA.put(q.key, new Uint8Array([1, 2, 3])); return Response.json({ size: o.size }); }
        case "/putstream": { const o = await env.MEDIA.put(q.key, request.body); return Response.json({ size: o.size }); }
        case "/get": { const o = await env.MEDIA.get(q.key); if (!o) return new Response("none", { status: 404 }); const h = new Headers(); o.writeHttpMetadata(h); h.set("etag", o.httpEtag); return new Response(o.body, { headers: h }); }
        case "/json": { const o = await env.MEDIA.get(q.key); return Response.json(await o.json()); }
        case "/range": { const o = await env.MEDIA.get(q.key, { range: { offset: 1, length: 2 } }); return new Response(await o.text()); }
        case "/head": { const o = await env.MEDIA.head(q.key); return Response.json(o && { key: o.key, size: o.size, type: o.httpMetadata.contentType, uploaded: o.uploaded instanceof Date }); }
        case "/list": { const r = await env.MEDIA.list({ ...(q.prefix ? { prefix: q.prefix } : {}), ...(q.delimiter ? { delimiter: q.delimiter } : {}) }); return Response.json({ keys: r.objects.map((o) => o.key), truncated: r.truncated, prefixes: r.delimitedPrefixes }); }
        case "/del": await env.MEDIA.delete(q.keys.includes(",") ? q.keys.split(",") : q.keys); return new Response("ok");
        case "/putif": { await env.MEDIA.put(q.key, "x", { onlyIf: { etagDoesNotMatch: "*" } }); return new Response("ok"); }
      }
    } catch (e) { return Response.json({ error: String(e && e.message || e) }, { status: 500 }); }
    return new Response("?", { status: 404 });
  }
};`;
  const t = await deployed({ "wrangler.toml": 'main = "index.js"\n[[r2_buckets]]\nbinding = "MEDIA"\nbucket_name = "media"', "index.js": worker }, "demo", { files: true });
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    assert.match(t.out.config.env.join(" "), /MEDIA: R2 bucket media on env\.FILES/);
    assert.deepEqual((await t.req("/put?key=docs/a.json&value=" + encodeURIComponent('{"x":1}') + "&type=application/json")).json, { key: "docs/a.json", size: 7 });
    await t.req("/put?key=docs/b.txt&value=hello");
    await t.req("/put?key=img/c.txt&value=c");
    await t.req("/put?key=top.txt&value=t");
    assert.deepEqual((await t.req("/putbytes?key=bin/x")).json, { size: 3 });
    assert.deepEqual((await t.req("/putstream?key=bin/s", { method: "POST", body: "streamed" })).json, { size: 8 });
    const keys = [...(t.c.workerEnv.FILES as any).objects.keys()];
    assert.ok(keys.includes("c1/apps/demo/preview/r2/media/docs/a.json"), keys.join(" "));
    const got = await t.c.apps.serve("demo", "preview", new Request("https://demo--acme.openpolsia.app/get?key=docs/a.json"));
    assert.equal(got.response.headers.get("content-type"), "application/json");
    assert.equal(await got.response.text(), '{"x":1}');
    assert.deepEqual((await t.req("/json?key=docs/a.json")).json, { x: 1 });
    assert.equal((await t.req("/range?key=docs/b.txt")).text, "el");
    assert.deepEqual((await t.req("/head?key=docs/b.txt")).json, { key: "docs/b.txt", size: 5, type: "text/plain", uploaded: true });
    assert.equal((await t.req("/head?key=nope")).json, null);
    assert.equal((await t.req("/get?key=nope")).status, 404);
    assert.deepEqual((await t.req("/list?prefix=docs/")).json, { keys: ["docs/a.json", "docs/b.txt"], truncated: false, prefixes: [] });
    assert.deepEqual((await t.req("/list?prefix=docs/a")).json.keys, ["docs/a.json"], "a prefix that isn't a folder");
    assert.match((await t.req("/putif?key=lock")).json.error, /onlyIf/);
    assert.deepEqual((await t.req("/list?delimiter=/")).json, { keys: ["top.txt"], truncated: false, prefixes: ["bin/", "docs/", "img/"] });
    await t.req("/del?keys=docs/a.json,docs/b.txt");
    await t.req("/del?keys=top.txt");
    assert.deepEqual((await t.req("/list")).json.keys, ["bin/s", "bin/x", "img/c.txt"]);
  } finally {
    t.cleanup();
  }
});

await test("R2: a bucket bound as FILES (common in wrangler configs) deploys and is the R2 API on the app's files", async () => {
  const worker = `export default { async fetch(r, env) { await env.FILES.put("a.txt", "hi"); const o = await env.FILES.get("a.txt"); return new Response(await o.text()); } };`;
  const t = await deployed({ "wrangler.toml": 'main = "index.js"\n[[r2_buckets]]\nbinding = "FILES"\nbucket_name = "uploads"', "index.js": worker }, "demo", { files: true });
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    assert.equal((await t.req("/")).text, "hi");
    assert.ok([...(t.c.workerEnv.FILES as any).objects.keys()].includes("c1/apps/demo/preview/r2/uploads/a.txt"));
  } finally {
    t.cleanup();
  }
});

await test("env.FILES.get reads as R2's object: text(), json(), arrayBuffer(), blob() and bodyUsed beside body; a body is read once; a missing file is null", async () => {
  const worker = `export default { async fetch(r, env) {
  await env.FILES.put("a.json", '{"x":1}', { contentType: "application/json" });
  const t = await env.FILES.get("a.json"), j = await env.FILES.get("a.json"), b = await env.FILES.get("a.json"), l = await env.FILES.get("a.json");
  const before = t.bodyUsed, text = await t.text(), after = t.bodyUsed;
  let again = null;
  try { await t.text(); } catch (e) { again = e.constructor.name + ": " + e.message; }
  const blob = await l.blob();
  return Response.json({ before, after, text, again, json: await j.json(), bytes: (await b.arrayBuffer()).byteLength, blob: [blob.size, await blob.text()], type: t.contentType, missing: await env.FILES.get("nope") });
} };`;
  const t = await deployed({ "index.js": worker }, "demo", { files: true });
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    assert.deepEqual((await t.req("/")).json, { before: false, after: true, text: '{"x":1}', again: "TypeError: Body has already been used.", json: { x: 1 }, bytes: 7, blob: [7, '{"x":1}'], type: "application/json", missing: null });
  } finally {
    t.cleanup();
  }
});

// ---------- Crons ----------

await test("wrangler crons: scheduled on promote as the app's crons (Cloudflare's 1 = Sunday), the handler gets event.cron as written; openpolsia.json's crons replace them; no handler is refused", async () => {
  const worker = `export default {
  async fetch(request, env) { return new Response(String(await env.CACHE.get("last"))); },
  async scheduled(event, env, ctx) { ctx.waitUntil(env.CACHE.put("last", event.cron + "|" + event.name)); }
};`;
  const toml = `main = "index.js"
[[kv_namespaces]]
binding = "CACHE"
[triggers]
crons = ["0 9 * * 2", "* * * * *", "0 9 * * 1 *"]
`;
  const t = await deployed({ "wrangler.toml": toml, "index.js": worker });
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    assert.deepEqual(t.out.crons, [{ name: "cron-1", schedule: "0 9 * * 2" }, { name: "cron-2", schedule: "* * * * *" }], "every minute, as on Cloudflare");
    assert.match(t.out.config.notes.join(" "), /"0 9 \* \* 1 \*" has 6 fields.*this cron doesn't run here/);
    const p = t.c.apps.promote("demo", "acme") as any;
    assert.equal(p.crons[0].name, "cron-1");
    const every = [...t.c.sql.exec("SELECT next_at FROM app_cron WHERE app = 'demo' AND name = 'cron-2'")][0] as any;
    assert.ok(every.next_at - Date.now() <= 60_000 && every.next_at % 60_000 === 0, "the next whole minute");
    const row = [...t.c.sql.exec("SELECT schedule, next_at FROM app_cron WHERE app = 'demo' AND name = 'cron-1'")][0] as any;
    assert.equal(row.schedule, "0 9 * * 1");
    assert.equal(new Date(row.next_at).getUTCDay(), 1, "Monday: Cloudflare's 2");
    const run = (await t.c.apps.runCronNow({ app: "demo", name: "cron-1", env: "preview" })) as any;
    assert.equal(run.ok, true, JSON.stringify(run));
    assert.equal((await t.req("/")).text, "0 9 * * 2|cron-1");
  } finally {
    t.cleanup();
  }
  const own = await deployed({ "wrangler.toml": toml, "index.js": worker, "openpolsia.json": JSON.stringify({ crons: [{ name: "daily", schedule: "0 3 * * *" }] }) });
  try {
    assert.deepEqual(own.out.crons, [{ name: "daily", schedule: "0 3 * * *" }]);
  } finally {
    own.cleanup();
  }
  const none = await deployed({ "wrangler.toml": toml, "index.js": "export default { fetch() { return new Response('x'); } };" });
  try {
    // A handler the static check can't see (a framework's) mustn't block a
    // repo that deploys on Cloudflare: the crons stay, with a note
    assert.equal(none.out.error, undefined);
    assert.ok(none.out.config.notes.some((n: string) => /wrangler\.toml has cron triggers, but no scheduled handler was found/.test(n)), JSON.stringify(none.out.config));
  } finally {
    none.cleanup();
  }
});

// ---------- importAppData ----------

const ACCOUNT = "a".repeat(32);
const NAMESPACE = "b".repeat(32);
const TOKEN = "cf-read-only-token-1234567890";

/** Cloudflare's API as the import reads it: KV keys (pages of `per`), bulk
 *  get, R2 objects and their bytes. Every call is recorded. */
function fakeCloudflare(kv: Record<string, { value: string; metadata?: unknown; expiration?: number }>, r2: Record<string, string>, per = 1000) {
  const calls: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (u.hostname !== "api.cloudflare.com") return real(input, init);
    calls.push(`${req.method} ${u.pathname}${u.search}`);
    if (req.headers.get("authorization") !== `Bearer ${TOKEN}`) return Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 403 });
    const kvBase = `/client/v4/accounts/${ACCOUNT}/storage/kv/namespaces/${NAMESPACE}`;
    const r2Base = `/client/v4/accounts/${ACCOUNT}/r2/buckets/media/objects`;
    if (u.pathname === `${kvBase}/keys`) {
      const names = Object.keys(kv).sort();
      const start = Number(u.searchParams.get("cursor") || 0);
      const page = names.slice(start, start + per);
      return Response.json({ success: true, result: page.map((name) => ({ name, ...(kv[name].expiration ? { expiration: kv[name].expiration } : {}), ...(kv[name].metadata ? { metadata: kv[name].metadata } : {}) })), result_info: { count: page.length, cursor: start + per < names.length ? String(start + per) : "" } });
    }
    if (u.pathname === `${kvBase}/bulk/get`) {
      const body = await req.json();
      assert.ok(body.keys.length <= 100);
      return Response.json({ success: true, result: { values: Object.fromEntries(body.keys.map((k: string) => [k, kv[k]?.value ?? null])) } });
    }
    if (u.pathname === r2Base) {
      // Pages of per_page (default 20) with a cursor, as Cloudflare's listing
      const keys = Object.keys(r2).sort();
      const start = Number(u.searchParams.get("cursor") || 0);
      const n = Number(u.searchParams.get("per_page") || 20);
      const page = keys.slice(start, start + n);
      const more = start + n < keys.length;
      return Response.json({ success: true, result: page.map((key) => ({ key, size: r2[key].length })), result_info: { is_truncated: more, cursor: more ? String(start + n) : "" } });
    }
    if (u.pathname === `/client/v4/accounts/${ACCOUNT}/r2/buckets/media/usage`) {
      return Response.json({ success: true, result: { objectCount: String(Object.keys(r2).length), payloadSize: String(Object.values(r2).reduce((n, v) => n + v.length, 0)) } });
    }
    if (u.pathname.startsWith(r2Base + "/")) {
      const key = decodeURIComponent(u.pathname.slice(r2Base.length + 1));
      if (key.startsWith("broken")) return new Response("oops", { status: 500 });
      return r2[key] === undefined ? new Response("no", { status: 404 }) : new Response(r2[key], { headers: { "content-type": "text/plain", "content-length": String(r2[key].length) } });
    }
    return Response.json({ success: false, errors: [{ code: 7003, message: "no route" }] }, { status: 404 });
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = real) };
}

await test("importAppData from Cloudflare: KV keys page by page (cursor), values by bulk get, metadata and expiration kept, expired ones left out; the token only from a secret", async () => {
  const { saveSecret } = await import("../src/platform/secrets");
  const now = Math.floor(Date.now() / 1000);
  const kv: Record<string, { value: string; metadata?: unknown; expiration?: number }> = {};
  for (let i = 0; i < 150; i++) kv[`k${String(i).padStart(3, "0")}`] = { value: `v${i}` };
  kv["meta"] = { value: '{"a":1}', metadata: { owner: "x" }, expiration: now + 3600 };
  kv["gone"] = { value: "old", expiration: now + 10 };
  const cf = fakeCloudflare(kv, {}, 120);
  const t = await deployed({ "wrangler.toml": KV_TOML, "src/index.js": KV_WORKER });
  try {
    const args = { app: "demo", env: "preview", binding: "CACHE", from: "cloudflare", accountId: ACCOUNT, namespaceId: NAMESPACE };
    assert.match((await t.c.apps.importAppData(args)).error as string, /No secret CLOUDFLARE_IMPORT_TOKEN.*uploadSecretLink/);
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "CLOUDFLARE_IMPORT_TOKEN", value: TOKEN });
    assert.match((await t.c.apps.importAppData({ ...args, binding: "NOPE" })).error as string, /has no KV namespace or R2 bucket "NOPE".*CACHE \(KV\)/);
    assert.match((await t.c.apps.importAppData({ ...args, namespaceId: "x" })).error as string, /namespaceId/);
    const p1 = (await t.c.apps.importAppData(args)) as any;
    assert.equal(p1.imported, 119);
    assert.equal(p1.skipped, 1, '"gone" expires within a minute');
    assert.equal(p1.cursor, "120");
    assert.equal(cf.calls.filter((c) => c.includes("bulk/get")).length, 2, "100 keys per bulk get");
    const p2 = (await t.c.apps.importAppData({ ...args, cursor: p1.cursor })) as any;
    assert.equal(p2.imported, 32);
    assert.equal(p2.done, true);
    assert.equal((await t.req("/get?key=k149")).json, "v149");
    assert.deepEqual((await t.req("/meta?key=meta")).json, { value: '{"a":1}', metadata: { owner: "x" }, cacheStatus: null });
    assert.equal((await t.req("/list?prefix=meta")).json.keys[0].expiration, now + 3600);
    assert.equal((await t.req("/get?key=gone")).json, null);
    assert.ok(!JSON.stringify([p1, p2]).includes(TOKEN), "the token never comes back");
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "CLOUDFLARE_IMPORT_TOKEN", value: "wrong-token-1234567890" });
    assert.match((await t.c.apps.importAppData(args)).error as string, /Cloudflare refused the token.*Workers KV Storage Read/);
  } finally {
    cf.restore();
    t.cleanup();
  }
});

await test("importAppData from a file in wrangler's kv bulk put format (a document): text, base64, metadata, expiration_ttl; bad entries named", async () => {
  const t = await deployed({ "wrangler.toml": KV_TOML, "src/index.js": KV_WORKER });
  try {
    t.c.write(
      "imports/cache.json",
      JSON.stringify([
        { key: "a", value: "1" },
        { key: "b", value: btoa("\u0001\u0002ÿ"), base64: true },
        { key: "c", value: "3", metadata: { m: true }, expiration_ttl: 3600 },
        { key: "d", value: "4", expiration_ttl: 5 }
      ])
    );
    const out = (await t.c.apps.importAppData({ app: "demo", env: "preview", binding: "SESSIONS", from: "file", file: "imports/cache.json" })) as any;
    assert.deepEqual([out.imported, out.skipped, out.done, out.total], [3, 1, true, 4]);
    assert.equal((await t.req("/other?key=a")).json, "1");
    t.c.write("imports/bad.json", JSON.stringify([{ key: "a", value: 1 }]));
    assert.match((await t.c.apps.importAppData({ app: "demo", env: "preview", binding: "CACHE", from: "file", file: "imports/bad.json" })).error as string, /Entry 0 needs "key" and "value"/);
    assert.match((await t.c.apps.importAppData({ app: "demo", env: "preview", binding: "CACHE", from: "file", file: "nope.json" })).error as string, /No document or file/);
    assert.match((await t.c.apps.importAppData({ app: "demo", env: "production", binding: "CACHE", from: "file", file: "imports/cache.json" })).error as string, /no live version/);
  } finally {
    t.cleanup();
  }
});

await test("importAppData from Cloudflare R2: objects streamed into the app's files under r2/<bucket>/, then env.MEDIA reads them", async () => {
  const { saveSecret } = await import("../src/platform/secrets");
  const cf = fakeCloudflare({}, { "docs/a.txt": "alpha", "b.txt": "beta" });
  const t = await deployed({ "wrangler.toml": 'main = "index.js"\n[[r2_buckets]]\nbinding = "MEDIA"\nbucket_name = "media"', "index.js": "export default { async fetch(r, env) { const o = await env.MEDIA.get(new URL(r.url).pathname.slice(1)); return new Response(o ? o.body : 'none'); } };" }, "demo", { files: true });
  try {
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "CF_TOKEN", value: TOKEN });
    const out = (await t.c.apps.importAppData({ app: "demo", env: "preview", binding: "MEDIA", from: "cloudflare", accountId: ACCOUNT, tokenSecret: "CF_TOKEN" })) as any;
    assert.deepEqual([out.imported, out.bytes, out.done], [2, 9, true], JSON.stringify(out));
    assert.equal((await t.req("/docs/a.txt")).text, "alpha");
    assert.equal((await t.req("/b.txt")).text, "beta");
  } finally {
    cf.restore();
    t.cleanup();
  }
});

const R2_APP = { "wrangler.toml": 'main = "index.js"\n[[r2_buckets]]\nbinding = "MEDIA"\nbucket_name = "media"', "index.js": "export default { async fetch(r, env) { const o = await env.MEDIA.get(new URL(r.url).pathname.slice(1)); return new Response(o ? o.body : 'none', { headers: { 'x-type': o?.httpMetadata?.contentType || '' } }); } };" };
/** The alarm's steps until no job runs (each step due at once) */
const runJobs = async (apps: any, most = 200) => {
  let steps = 0;
  while (apps.importJobNextAt() !== null && steps < most) {
    await apps.importJobTick(Number.MAX_SAFE_INTEGER);
    // The runners of an R2 job copy its pages (app-import-runner.ts)
    await apps.o.env.APP_IMPORT?.settle?.();
    steps++;
  }
  return steps;
};
const jobs = async (t: any, app = "demo") => ((await t.c.apps.importAppData({ app, status: true })) as any).jobs;

// ---------- The old worker with the move kit (packages/firmkit-move, run as it is) ----------

const OLD = "https://old.example.workers.dev";
const KIT_TOKEN = `fkm1.${Math.floor(Date.now() / 1000) + 172800}.c1.old.example.workers.dev.${"ab".repeat(32)}`;

/** The old worker's own R2 bucket and KV namespace bindings, as the kit
 *  sees them; `hook` may answer a kit request first (failures) */
function oldKitWorker(o: { r2?: Record<string, { body: Uint8Array | string; type?: string }>; kv?: Record<string, { value: Uint8Array | string; metadata?: unknown; expiration?: number }>; version?: string; failGet?: (key: string) => Error | null } = {}) {
  const r2 = new Map(Object.entries(o.r2 || {}).map(([k, v]) => [k, { body: typeof v.body === "string" ? new TextEncoder().encode(v.body) : v.body, type: v.type }]));
  const kv = new Map(Object.entries(o.kv || {}).map(([k, v]) => [k, { ...v, value: typeof v.value === "string" ? new TextEncoder().encode(v.value) : v.value }]));
  const MEDIA = {
    head: async () => null,
    createMultipartUpload: async () => null,
    list: async (opt: { limit?: number; cursor?: string }) => {
      const keys = [...r2.keys()].sort();
      const start = Number(opt.cursor || 0);
      const n = opt.limit || 1000;
      const page = keys.slice(start, start + n);
      const truncated = start + n < keys.length;
      return { objects: page.map((key) => ({ key, size: r2.get(key)!.body.byteLength, etag: md5(r2.get(key)!.body), uploaded: new Date(0) })), truncated, cursor: truncated ? String(start + n) : undefined };
    },
    get: async (key: string) => {
      const bad = failGet?.(key);
      if (bad) throw bad;
      const x = r2.get(key);
      if (!x) return null;
      return { key, size: x.body.byteLength, etag: "e", uploaded: new Date(0), httpMetadata: x.type ? { contentType: x.type } : {}, customMetadata: {}, body: new Response(x.body).body };
    }
  };
  const CACHE = {
    list: async (opt: { limit?: number; cursor?: string }) => {
      const keys = [...kv.keys()].sort();
      const start = Number(opt.cursor || 0);
      const n = opt.limit || 1000;
      const page = keys.slice(start, start + n);
      const done = start + n >= keys.length;
      return { keys: page.map((name) => ({ name, ...(kv.get(name)!.expiration ? { expiration: kv.get(name)!.expiration } : {}), ...(kv.get(name)!.metadata !== undefined ? { metadata: kv.get(name)!.metadata } : {}) })), list_complete: done, ...(done ? {} : { cursor: String(start + n) }) };
    },
    getWithMetadata: async (key: string, opt?: { type?: string }) => {
      const x = kv.get(key);
      const buf = x ? x.value.buffer.slice(x.value.byteOffset, x.value.byteOffset + x.value.byteLength) : null;
      // As a stream in parts of 64 KB, as KV sends one
      if (opt?.type === "stream" && buf) {
        const u = new Uint8Array(buf);
        let at = 0;
        return { value: new ReadableStream({ pull(c) { if (at >= u.length) return c.close(); c.enqueue(u.slice(at, at + 65536)); at += 65536; } }), metadata: x?.metadata ?? null };
      }
      return { value: buf, metadata: x?.metadata ?? null };
    }
  };
  const env: any = { FIRMKIT_EXPORT_TOKEN: KIT_TOKEN, MEDIA, CACHE };
  let failGet = o.failGet || null;
  const calls: { route: string; op: string; key?: string; keys?: string[] }[] = [];
  let hook: ((route: string, body: any) => Response | Promise<Response | null> | null) | null = null;
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (u.origin !== OLD) return real(input, init);
    const body = await req.clone().json().catch(() => ({}));
    calls.push({ route: u.pathname, op: body.op, key: body.key, keys: body.keys });
    const early = hook?.(u.pathname, body);
    if (early) return early;
    const res = (await firmkitMove.firmkitRoute(req, env)) || new Response("old app", { status: 404 });
    if (o.version) {
      const h = new Headers(res.headers);
      h.set("x-firmkit-move-version", o.version);
      return new Response(res.body, { status: res.status, headers: h });
    }
    return res;
  }) as typeof fetch;
  return { r2, kv, calls, media: MEDIA, setHook: (h: typeof hook) => (hook = h), setFailGet: (f: typeof failGet) => (failGet = f), restore: () => (globalThis.fetch = real) };
}

await test("importAppData move-kit R2: a job through the old worker's own binding (no API token); objects that fail now are retried, never skipped; one that keeps failing is kept as failed; done-with-failures says so; retryFailed copies it again", async () => {
  const { saveSecret } = await import("../src/platform/secrets");
  const r2: Record<string, { body: string; type?: string }> = {};
  for (let i = 0; i < 450; i++) r2[`o/${String(i).padStart(3, "0")}.txt`] = { body: `object ${i}` };
  r2["img.png"] = { body: "png!", type: "image/png" };
  r2["flaky.txt"] = { body: "flaky" };
  r2["bad.txt"] = { body: "bad" };
  const w = oldKitWorker({ r2 });
  const t = await deployed(R2_APP, "demo", { files: true });
  // The alarm's own steps (retries, and where no runners run): runners off
  t.c.workerEnv.APP_IMPORT = undefined;
  try {
    const args = { app: "demo", env: "preview", binding: "MEDIA", from: "move-kit", exportUrl: OLD };
    assert.match((await t.c.apps.importAppData(args)).error as string, /No secret FIRMKIT_EXPORT_TOKEN/);
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: KIT_TOKEN });
    assert.match((await t.c.apps.importAppData({ ...args, exportUrl: "https://other.example.workers.dev" })).error as string, /made for old\.example\.workers\.dev/);
    // The old worker fails some gets now: 503 twice for flaky, always for bad, a 429 once
    const seen: Record<string, number> = {};
    let busy = 1;
    w.setHook((route, body) => {
      if (route !== "/__firmkit/r2" || body.op !== "get") return null;
      seen[body.key] = (seen[body.key] || 0) + 1;
      if (body.key === "o/100.txt" && busy-- > 0) return new Response("slow down", { status: 429, headers: { "retry-after": "1" } });
      if ((body.key === "flaky.txt" && seen[body.key] <= 2) || body.key === "bad.txt") return new Response("down", { status: 503 });
      return null;
    });
    const start = (await t.c.apps.importAppData(args)) as any;
    assert.deepEqual([start.started, start.source], [true, "move kit"], JSON.stringify(start));
    assert.match((await t.c.apps.importAppData({ ...args, from: "cloudflare", accountId: ACCOUNT })).error as string, /A bulk import into demo \(preview, MEDIA\) is running/);
    const steps = await runJobs(t.c.apps);
    assert.ok(steps >= 6, `steps sized by the subrequests (${steps})`);
    const job = (await jobs(t))[0];
    assert.deepEqual([job.status, job.done, job.failed, job.listed], ["done-with-failures", 452, 1, 453], JSON.stringify(job));
    assert.deepEqual(job.failures, [{ item: "bad.txt", error: "The old worker answered 503. (3 times)" }]);
    assert.match(job.next, /1 object failed.*"retryFailed": true/);
    assert.equal(seen["flaky.txt"], 3, "flaky: twice not now, then copied");
    assert.equal(seen["o/100.txt"], 2, "the 429 doesn't count against the object");
    assert.equal((await t.req("/o/449.txt")).text, "object 449");
    assert.equal((await t.req("/flaky.txt")).text, "flaky");
    assert.equal((await t.req("/img.png")).text, "png!");
    assert.ok(w.calls.every((c) => c.route === "/__firmkit/r2"), "only the kit's route");
    // retryFailed: only the failed one again
    w.setHook(null);
    w.calls.length = 0;
    const again = (await t.c.apps.importAppData({ app: "demo", env: "preview", binding: "MEDIA", retryFailed: true })) as any;
    assert.deepEqual([again.started, again.retrying], [true, 1], JSON.stringify(again));
    await runJobs(t.c.apps);
    const retried = (await jobs(t))[0];
    assert.deepEqual([retried.status, retried.done, retried.failed], ["done", 1, 0], JSON.stringify(retried));
    assert.deepEqual(w.calls.filter((c) => c.op === "get").map((c) => c.key), ["bad.txt"]);
    assert.equal((await t.req("/bad.txt")).text, "bad");
    assert.match((await t.c.apps.importAppData({ app: "demo", env: "preview", binding: "MEDIA", retryFailed: true })).error as string, /no failed objects/);
    const stored = JSON.stringify([...t.c.sql.exec("SELECT * FROM app_import_job")]);
    assert.ok(!stored.includes(KIT_TOKEN) && !JSON.stringify([start, job]).includes(KIT_TOKEN), "the token is read at each step, never kept or answered");
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("importAppData move-kit R2: an older kit (1.1) is named before the job starts; the kit gone pauses the job, the same call resumes it where it was; a step the platform stopped counts, and pauses the job after 8; cancel keeps what was copied", async () => {
  const { saveSecret } = await import("../src/platform/secrets");
  const r2: Record<string, { body: string }> = {};
  for (let i = 0; i < 300; i++) r2[`k${String(i).padStart(3, "0")}`] = { body: `v${i}` };
  const old = oldKitWorker({ r2, version: "1.1.0" });
  const t = await deployed(R2_APP, "demo", { files: true });
  // The alarm's own steps (retries, and where no runners run): runners off
  t.c.workerEnv.APP_IMPORT = undefined;
  try {
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: KIT_TOKEN });
    const args = { app: "demo", env: "preview", binding: "MEDIA", from: "move-kit", exportUrl: OLD };
    assert.match((await t.c.apps.importAppData(args)).error as string, /runs firmkit-move "1\.1\.0": R2 buckets and KV namespaces need 1\.2 or later.*raw\.githubusercontent\.com/);
    old.restore();
    const w = oldKitWorker({ r2 });
    try {
      await t.c.apps.importAppData(args);
      await t.c.apps.importJobTick(Number.MAX_SAFE_INTEGER);
      const first = (await jobs(t))[0];
      assert.ok(first.done > 0 && first.done < 300, JSON.stringify(first));
      // The kit removed (404): paused, nothing skipped
      w.setHook(() => new Response("Not found", { status: 404 }));
      await t.c.apps.importJobTick(Number.MAX_SAFE_INTEGER);
      const paused = (await jobs(t))[0];
      assert.equal(paused.status, "paused");
      assert.match(paused.lastError, /answered 404: the move kit \(1\.2 or later, for R2 and KV\) isn't deployed there/);
      assert.equal(paused.done, first.done);
      assert.equal(t.c.apps.importJobNextAt(), null, "a paused job has no steps");
      w.setHook(null);
      assert.equal(((await t.c.apps.importAppData(args)) as any).resumed, true);
      w.calls.length = 0;
      await runJobs(t.c.apps);
      assert.ok(!w.calls.some((c) => c.key === "k000"), "the first objects aren't copied again");
      assert.deepEqual([(await jobs(t))[0].status, (await jobs(t))[0].done], ["done", 300]);
      // A step the platform stops never ends: counted before each step
      const again = (await t.c.apps.importAppData(args)) as any;
      assert.equal(again.started, true);
      t.c.sql.exec("UPDATE app_import_job SET attempts = 7 WHERE id = ?", again.job);
      await t.c.apps.importJobTick(Number.MAX_SAFE_INTEGER);
      assert.equal(Number(([...t.c.sql.exec("SELECT attempts FROM app_import_job WHERE id = ?", again.job)][0] as any).attempts), 0, "a step that ends resets it");
      t.c.sql.exec("UPDATE app_import_job SET attempts = 8 WHERE id = ?", again.job);
      await t.c.apps.importJobTick(Number.MAX_SAFE_INTEGER);
      const stuck = (await jobs(t))[0];
      assert.equal(stuck.status, "paused");
      assert.match(stuck.lastError, /A step didn't finish 8 times in a row/);
      const c = (await t.c.apps.importAppData({ app: "demo", env: "preview", binding: "MEDIA", cancel: true })) as any;
      assert.equal(c.cancelled, 1);
      assert.equal((await jobs(t))[0].status, "cancelled");
      assert.equal((await t.req("/k299")).text, "v299");
    } finally {
      w.restore();
    }
  } finally {
    old.restore();
    t.cleanup();
  }
});

await test("importAppData move-kit KV: pages of keys with values (bytes kept), metadata and expiration, expiring ones left out; a file can't be a job", async () => {
  const { saveSecret } = await import("../src/platform/secrets");
  const now = Math.floor(Date.now() / 1000);
  const kv: Record<string, { value: Uint8Array | string; metadata?: unknown; expiration?: number }> = {};
  for (let i = 0; i < 2300; i++) kv[`k${String(i).padStart(4, "0")}`] = { value: `v${i}` };
  kv["bin"] = { value: new Uint8Array([1, 2, 3, 255]), metadata: { m: 1 }, expiration: now + 3600 };
  kv["gone"] = { value: "old", expiration: now + 10 };
  const w = oldKitWorker({ kv });
  const t = await deployed({ "wrangler.toml": KV_TOML, "src/index.js": KV_WORKER });
  try {
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: KIT_TOKEN });
    const start = (await t.c.apps.importAppData({ app: "demo", env: "preview", binding: "CACHE", from: "move-kit", exportUrl: OLD })) as any;
    assert.equal(start.started, true, JSON.stringify(start));
    await runJobs(t.c.apps);
    const job = (await jobs(t))[0];
    assert.deepEqual([job.status, job.done, job.skipped, job.kind, job.source], ["done", 2301, 1, "KV namespace", "move kit"], JSON.stringify(job));
    assert.equal((await t.req("/get?key=k2299")).json, "v2299");
    assert.deepEqual((await t.req("/bytes?key=bin")).json, ["ArrayBuffer", 4, [1, 2, 3, 255]]);
    assert.deepEqual((await t.req("/meta?key=bin")).json.metadata, { m: 1 });
    assert.equal((await t.req("/get?key=gone")).json, null);
    assert.match((await t.c.apps.importAppData({ app: "demo", env: "preview", binding: "SESSIONS", from: "file", file: "x.json", bulk: true })).error as string, /a file is imported by pages/);
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("importAppData move-kit KV with large values (kit 1.5): each large one streamed by itself into the namespace in parts (never in a page's answer, never whole); one over 25 MiB failed with why, the rest done; a page stopped after a key goes on after it", async () => {
  const { saveSecret } = await import("../src/platform/secrets");
  const { importKvFromKit } = await import("../src/capabilities/hosting/app-import");
  const fill = (n: number, seed: number) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i + seed) % 251; return b; };
  const kv: Record<string, { value: Uint8Array | string; metadata?: unknown; expiration?: number }> = {
    a: { value: "small a" },
    big1: { value: fill(3 * 1024 * 1024 + 5, 1), metadata: { kind: "big" } },
    big2: { value: fill(2_500_000, 2) },
    huge: { value: fill(25 * 1024 * 1024 + 1, 3) },
    z: { value: "small z" }
  };
  const w = oldKitWorker({ kv });
  const t = await deployed({ "wrangler.toml": KV_TOML, "src/index.js": KV_WORKER });
  try {
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: KIT_TOKEN });
    const start = (await t.c.apps.importAppData({ app: "demo", env: "preview", binding: "CACHE", from: "move-kit", exportUrl: OLD })) as any;
    assert.equal(start.started, true, JSON.stringify(start));
    await runJobs(t.c.apps);
    const job = (await jobs(t))[0];
    assert.deepEqual([job.status, job.done, job.failed], ["done-with-failures", 4, 1], JSON.stringify(job));
    assert.equal(job.failures[0].item, "huge");
    assert.match(job.failures[0].error, /more than 25 MiB, more than a KV value may hold/);
    for (const [key, seed, n] of [["big1", 1, 3 * 1024 * 1024 + 5], ["big2", 2, 2_500_000]] as const) {
      const b = (await t.req(`/bytes?key=${key}`)).json;
      assert.deepEqual([b[1], b[2]], [n, [...fill(4, seed)]], key);
    }
    assert.deepEqual((await t.req("/meta?key=big1")).json.metadata, { kind: "big" });
    assert.equal((await t.req("/get?key=z")).json, "small z");
    assert.equal((await t.req("/get?key=huge")).json, null);
    // No staged parts left behind (huge's were dropped when it failed)
    const partRows = [...t.c.facets.storages.values()].map((s: any) => {
      try {
        return Number(s.sql.exec("SELECT COUNT(*) AS n FROM kv_part").toArray()[0].n);
      } catch {
        return -1;
      }
    });
    assert.ok(partRows.some((n) => n === 0) && partRows.every((n) => n <= 0), `kv_part rows: ${JSON.stringify(partRows)}`);
    // Large values only by op value; each get asked with maxValue (none in an answer)
    assert.deepEqual(w.calls.filter((c) => c.op === "value").map((c) => c.key).sort(), ["big1", "big2", "huge"]);
    // A page stopped after big1 goes on after it
    const wrote: string[] = [];
    const large: string[] = [];
    const r = await importKvFromKit({
      base: OLD,
      token: KIT_TOKEN,
      binding: "CACHE",
      after: "big1",
      write: async (e) => void wrote.push(...e.map((x) => x[0])),
      writeLarge: async (key, body) => {
        large.push(key);
        await body.cancel();
        return 1;
      }
    });
    assert.deepEqual([wrote, large, r.cursor, r.after], [["z"], ["big2", "huge"], null, undefined]);
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("importAppData bulk R2 from Cloudflare's API (no kit): paced under its rate limit, a 500 object retried then kept as failed, the total from the bucket's usage; the token never stored", async () => {
  const { saveSecret } = await import("../src/platform/secrets");
  const r2: Record<string, string> = {};
  for (let i = 0; i < 12; i++) r2[`o/${i}.txt`] = `object ${i}`;
  r2["broken.txt"] = "x";
  const cf = fakeCloudflare({}, r2);
  const t = await deployed(R2_APP, "demo", { files: true });
  try {
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "CLOUDFLARE_IMPORT_TOKEN", value: TOKEN });
    const args = { app: "demo", env: "preview", binding: "MEDIA", from: "cloudflare", accountId: ACCOUNT, bulk: true };
    const start = (await t.c.apps.importAppData(args)) as any;
    assert.deepEqual([start.started, start.total, start.source], [true, 13, "Cloudflare's API"], JSON.stringify(start));
    assert.equal(((await t.c.apps.importAppData(args)) as any).already, true, "the same call twice: one job");
    const began = Date.now();
    await runJobs(t.c.apps);
    assert.ok(Date.now() - began >= 11 * 290, "about 3 requests a second (12 objects in one step)");
    const job = (await jobs(t))[0];
    assert.deepEqual([job.status, job.done, job.failed, job.total], ["done-with-failures", 12, 1, 13], JSON.stringify(job));
    assert.equal(job.failures[0].item, "broken.txt");
    assert.equal((await t.req("/o/11.txt")).text, "object 11");
    assert.ok(!JSON.stringify([...t.c.sql.exec("SELECT * FROM app_import_job")]).includes(TOKEN));
  } finally {
    cf.restore();
    t.cleanup();
  }
});
await test("importAppData move-kit R2 and #377's storage: the copied bytes are billed at once (the guard sees them); storage full or the budget stopped pauses the job before it copies, nothing failed; lifted, resumed to the end", async () => {
  const { saveSecret } = await import("../src/platform/secrets");
  const { COMPANY_STORAGE_APP } = await import("../src/platform/usage");
  const r2: Record<string, { body: string }> = {};
  for (let i = 0; i < 120; i++) r2[`k${String(i).padStart(3, "0")}`] = { body: "x".repeat(1000) };
  const w = oldKitWorker({ r2 });
  const t = await deployed(R2_APP, "demo", { files: true });
  // The alarm's own steps (retries, and where no runners run): runners off
  t.c.workerEnv.APP_IMPORT = undefined;
  const month = new Date().toISOString().slice(0, 7);
  try {
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: KIT_TOKEN });
    const args = { app: "demo", env: "preview", binding: "MEDIA", from: "move-kit", exportUrl: OLD };
    const before = t.c.apps.usage.storageBytes("r2", COMPANY_STORAGE_APP);
    await t.c.apps.importAppData(args);
    await t.c.apps.importJobTick(Number.MAX_SAFE_INTEGER);
    const first = (await jobs(t))[0];
    assert.ok(first.done > 0 && first.done < 120, JSON.stringify(first));
    assert.equal(t.c.apps.usage.storageBytes("r2", COMPANY_STORAGE_APP) - before, first.done * 1000, "billed from the new size at once");
    // Full: the next step pauses before copying anything
    t.c.apps.usage.setStorageValue("storage_full", month);
    w.calls.length = 0;
    await t.c.apps.importJobTick(Number.MAX_SAFE_INTEGER);
    const paused = (await jobs(t))[0];
    assert.deepEqual([paused.status, paused.done, paused.failed], ["paused", first.done, 0], JSON.stringify(paused));
    assert.match(paused.lastError, /storage can't grow this month.*Then resume/);
    assert.equal(w.calls.filter((c) => c.op === "get").length, 0, "nothing read from the old worker");
    t.c.apps.usage.setStorageValue("storage_full", "");
    // The budget stopped: the same
    const real = t.c.apps.usageStatus.bind(t.c.apps);
    t.c.apps.usageStatus = async (...a: any[]) => ({ ...(await real(...a)), stop: "empty" });
    assert.equal(((await t.c.apps.importAppData(args)) as any).resumed, true);
    await t.c.apps.importJobTick(Number.MAX_SAFE_INTEGER);
    const stopped = (await jobs(t))[0];
    assert.deepEqual([stopped.status, stopped.done, stopped.failed], ["paused", first.done, 0], JSON.stringify(stopped));
    assert.match(stopped.lastError, /monthly budget has stopped its apps \(the included amount is used and the founder.s wallet is empty\)/);
    t.c.apps.usageStatus = real;
    assert.equal(((await t.c.apps.importAppData(args)) as any).resumed, true);
    await runJobs(t.c.apps);
    const done = (await jobs(t))[0];
    assert.deepEqual([done.status, done.done, done.failed], ["done", 120, 0], JSON.stringify(done));
    assert.equal(t.c.apps.usage.storageBytes("r2", COMPANY_STORAGE_APP) - before, 120 * 1000);
  } finally {
    w.restore();
    t.cleanup();
  }
});

// ---------- R2 jobs copied by runners (app-import-runner.ts) ----------

/** The kit's requests by op */
const ops = (w: { calls: { op: string }[] }, op: string) => w.calls.filter((c) => c.op === op);

await test("move-kit R2 by runners: pages copied by several runners at once, many objects per kit answer (getMany); one failing now is retried (a 429 for the whole answer doesn't count), one that keeps failing is kept as failed; billed at once; the token never kept; a second job finds everything here (the same etag) and copies nothing", async () => {
  const { saveSecret } = await import("../src/platform/secrets");
  const { COMPANY_STORAGE_APP } = await import("../src/platform/usage");
  const r2: Record<string, { body: string; type?: string }> = {};
  for (let i = 0; i < 950; i++) r2[`o/${String(i).padStart(3, "0")}.txt`] = { body: `object ${i}` };
  r2["img.png"] = { body: "png!", type: "image/png" };
  r2["flaky.txt"] = { body: "flaky" };
  r2["bad.txt"] = { body: "bad" };
  const seen: Record<string, number> = {};
  const w = oldKitWorker({
    r2,
    failGet: (key) => {
      seen[key] = (seen[key] || 0) + 1;
      if (key === "bad.txt" || (key === "flaky.txt" && seen[key] <= 2)) return new Error("boom");
      return null;
    }
  });
  const t = await deployed(R2_APP, "demo", { files: true });
  try {
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: KIT_TOKEN });
    const args = { app: "demo", env: "preview", binding: "MEDIA", from: "move-kit", exportUrl: OLD };
    let busy = 1;
    w.setHook((route, body) => (body.op === "getMany" && busy-- > 0 ? new Response("slow down", { status: 429, headers: { "retry-after": "1" } }) : null));
    const before = t.c.apps.usage.storageBytes("r2", COMPANY_STORAGE_APP);
    const start = (await t.c.apps.importAppData(args)) as any;
    assert.equal(start.started, true, JSON.stringify(start));
    w.calls.length = 0;
    await runJobs(t.c.apps);
    const job = (await jobs(t))[0];
    assert.deepEqual([job.status, job.done, job.failed, job.listed], ["done-with-failures", 952, 1, 953], JSON.stringify(job));
    assert.equal(job.failures[0].item, "bad.txt");
    assert.match(job.failures[0].error, /The old worker: boom \(3 times\)/);
    assert.equal(seen["flaky.txt"], 3, "flaky: twice not now, then copied");
    assert.ok(new Set(t.c.imports.started).size >= 2, `several runners (${new Set(t.c.imports.started).size})`);
    assert.equal(ops(w, "get").length, 0, "no object by itself");
    assert.ok(ops(w, "getMany").length <= 15, `a kit answer per page, not per object (${ops(w, "getMany").length})`);
    assert.ok(ops(w, "list").length <= 2, "the company DO lists 1,000 keys at a time");
    assert.equal((await t.req("/o/949.txt")).text, "object 949");
    assert.equal((await t.req("/flaky.txt")).text, "flaky");
    const img = await t.c.apps.serve("demo", "preview", new Request("https://demo--acme.openpolsia.app/img.png"));
    assert.equal(img.response.headers.get("x-type"), "image/png");
    // Billed from the new sizes at once; one row per file
    const bytes = Object.entries(r2).filter(([k]) => k !== "bad.txt").reduce((n, [, v]) => n + v.body.length, 0);
    assert.equal(t.c.apps.usage.storageBytes("r2", COMPANY_STORAGE_APP) - before, bytes);
    assert.equal(job.bytes, bytes);
    // (the file index: in the company's object, file-index.ts)
    assert.equal(Number(([...t.c.sql.exec("SELECT COUNT(*) AS n FROM file_object")][0] as any).n), 952);
    assert.equal(Number(([...t.c.sql.exec("SELECT COUNT(*) AS n FROM app_import_page")][0] as any).n), 0, "no pages left");
    const kept = JSON.stringify([...t.c.sql.exec("SELECT * FROM app_import_job")]) + JSON.stringify([...t.c.sql.exec("SELECT * FROM app_import_failed")]);
    assert.ok(!kept.includes(KIT_TOKEN) && !JSON.stringify(job).includes(KIT_TOKEN), "the token is read at each claim, never kept or answered");
    // Again: everything here already (the same etag) is unchanged, only bad.txt comes
    w.setFailGet(null);
    w.calls.length = 0;
    const second = (await t.c.apps.importAppData(args)) as any;
    assert.equal(second.started, true);
    await runJobs(t.c.apps);
    const again = (await jobs(t))[0];
    assert.deepEqual([again.status, again.done, again.unchanged, again.failed], ["done", 1, 952, 0], JSON.stringify(again));
    assert.deepEqual(ops(w, "getMany").flatMap((c) => c.keys), ["bad.txt"]);
    assert.equal((await t.req("/bad.txt")).text, "bad");
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("move-kit R2 by runners: a job of many pages runs r2Runners runners at once (status names them), never more", async () => {
  const { saveSecret } = await import("../src/platform/secrets");
  const { IMPORT_JOB_LIMITS } = await import("../src/capabilities/hosting/import-jobs");
  const r2: Record<string, { body: string }> = {};
  const pages = IMPORT_JOB_LIMITS.r2Runners + 4;
  for (let i = 0; i < pages * IMPORT_JOB_LIMITS.r2Page; i++) r2[`o/${String(i).padStart(5, "0")}.txt`] = { body: `object ${i}` };
  const w = oldKitWorker({ r2 });
  const t = await deployed(R2_APP, "demo", { files: true });
  try {
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: KIT_TOKEN });
    const start = (await t.c.apps.importAppData({ app: "demo", env: "preview", binding: "MEDIA", from: "move-kit", exportUrl: OLD })) as any;
    assert.equal(start.started, true, JSON.stringify(start));
    await t.c.apps.importJobTick(Number.MAX_SAFE_INTEGER);
    const running = (await jobs(t))[0];
    assert.equal(running.runners, IMPORT_JOB_LIMITS.r2Runners, JSON.stringify(running));
    await runJobs(t.c.apps);
    assert.equal(new Set(t.c.imports.started).size, IMPORT_JOB_LIMITS.r2Runners, "one runner per slot");
    const job = (await jobs(t))[0];
    assert.deepEqual([job.status, job.done, job.failed], ["done", pages * IMPORT_JOB_LIMITS.r2Page, 0], JSON.stringify(job));
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("move-kit R2 by runners from a kit before 1.4 (no getMany): each object by itself, still several at once", async () => {
  const { saveSecret } = await import("../src/platform/secrets");
  const r2: Record<string, { body: string }> = {};
  for (let i = 0; i < 300; i++) r2[`k${String(i).padStart(3, "0")}`] = { body: `v${i}` };
  const w = oldKitWorker({ r2, version: "1.2.0" });
  const t = await deployed(R2_APP, "demo", { files: true });
  try {
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: KIT_TOKEN });
    await t.c.apps.importAppData({ app: "demo", env: "preview", binding: "MEDIA", from: "move-kit", exportUrl: OLD });
    await runJobs(t.c.apps);
    const job = (await jobs(t))[0];
    assert.deepEqual([job.status, job.done], ["done", 300], JSON.stringify(job));
    assert.equal(ops(w, "getMany").length, 0);
    assert.equal(ops(w, "get").length, 300);
    assert.equal((await t.req("/k299")).text, "v299");
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("move-kit R2 by runners while the old worker's kit 1.4 rolls out: the listing comes from 1.4, a getMany reaches 1.2 (400 'op is list or get.'): those objects one by one, the job never pauses", async () => {
  const { saveSecret } = await import("../src/platform/secrets");
  const r2: Record<string, { body: string }> = {};
  for (let i = 0; i < 300; i++) r2[`k${String(i).padStart(3, "0")}`] = { body: `v${i}` };
  const w = oldKitWorker({ r2 });
  // Kit 1.2's own answer to an op it doesn't know
  w.setHook((route, body) =>
    route === "/__firmkit/r2" && body.op === "getMany"
      ? new Response(JSON.stringify({ ok: false, error: "op is list or get." }), { status: 400, headers: { "content-type": "application/json", "x-firmkit-move-version": "1.2.0" } })
      : null
  );
  const t = await deployed(R2_APP, "demo", { files: true });
  try {
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: KIT_TOKEN });
    await t.c.apps.importAppData({ app: "demo", env: "preview", binding: "MEDIA", from: "move-kit", exportUrl: OLD });
    await runJobs(t.c.apps);
    const job = (await jobs(t))[0];
    assert.deepEqual([job.status, job.done, job.failed], ["done", 300, 0], JSON.stringify(job));
    assert.ok(ops(w, "getMany").length <= 2, `one refused getMany per page at most (${ops(w, "getMany").length})`);
    assert.equal(ops(w, "get").length, 300);
    assert.equal((await t.req("/k299")).text, "v299");
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("move-kit R2 by runners: a kit answer that leaves a key out, or sends a body larger than any it may send: that object fails after its strikes (never left out, never asked for forever, never held whole); each answer asked for at most manyBytes", async () => {
  const { saveSecret } = await import("../src/platform/secrets");
  const { IMPORT_JOB_LIMITS } = await import("../src/capabilities/hosting/import-jobs");
  const r2: Record<string, { body: string }> = {};
  for (let i = 0; i < 30; i++) r2[`k${String(i).padStart(2, "0")}`] = { body: `v${i}` };
  r2["dropped.txt"] = { body: "dropped" };
  r2["huge.txt"] = { body: "huge" };
  const w = oldKitWorker({ r2 });
  const t = await deployed(R2_APP, "demo", { files: true });
  const asked: number[] = [];
  const enc = new TextEncoder();
  // getMany answered by hand: dropped.txt in no frame and not in rest (the
  // answer whole); huge.txt a frame of 9 MB (the kit sends at most 8 MB in
  // one) and its bytes, the rest after it
  const line = (o: unknown) => enc.encode(JSON.stringify(o) + "\n");
  w.setHook((route, body) => {
    if (body.op !== "getMany") return null;
    asked.push(body.maxBytes);
    const parts: Uint8Array[] = [];
    let rest: string[] = [];
    for (let i = 0; i < body.keys.length; i++) {
      const k = body.keys[i];
      if (k === "dropped.txt") continue;
      if (k === "huge.txt") {
        parts.push(line({ key: k, size: 9_000_000, etag: "x" }), new Uint8Array(9_000_000));
        rest = body.keys.slice(i + 1);
        break;
      }
      const b = enc.encode(r2[k].body);
      parts.push(line({ key: k, size: b.byteLength, etag: "e" }), b);
    }
    parts.push(line({ end: true, rest }));
    return new Response(new Blob(parts).stream(), { headers: { "x-firmkit-move-version": "1.4.0" } });
  });
  try {
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: KIT_TOKEN });
    await t.c.apps.importAppData({ app: "demo", env: "preview", binding: "MEDIA", from: "move-kit", exportUrl: OLD });
    await runJobs(t.c.apps);
    const job = (await jobs(t))[0];
    assert.deepEqual([job.status, job.done, job.failed], ["done-with-failures", 30, 2], JSON.stringify(job));
    assert.deepEqual(job.failures.map((f: any) => f.item).sort(), ["dropped.txt", "huge.txt"]);
    assert.match(job.failures.find((f: any) => f.item === "dropped.txt").error, /not in the old worker's answer \(3 times\)/);
    assert.match(job.failures.find((f: any) => f.item === "huge.txt").error, /answer was cut\. \(3 times\)/);
    assert.equal([...t.c.sql.exec("SELECT key FROM file_object WHERE key LIKE '%huge.txt'")].length, 0, "never stored");
    assert.equal((await t.req("/k29")).text, "v29");
    assert.ok(asked.length && asked.every((n) => n === IMPORT_JOB_LIMITS.manyBytes), JSON.stringify(asked));
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("move-kit R2 by runners: storage full found by the files mid-page pauses the job (nothing failed, no strike); a page ends after pageBytes so the billing and the guard see each runner's bytes soon; resumed, everything comes", async () => {
  const { saveSecret } = await import("../src/platform/secrets");
  const { IMPORT_JOB_LIMITS } = await import("../src/capabilities/hosting/import-jobs");
  const { COMPANY_STORAGE_APP } = await import("../src/platform/usage");
  const r2: Record<string, { body: string }> = {};
  for (let i = 0; i < 120; i++) r2[`k${String(i).padStart(3, "0")}`] = { body: "x".repeat(100) };
  const w = oldKitWorker({ r2 });
  const t = await deployed(R2_APP, "demo", { files: true });
  const pageBytes = IMPORT_JOB_LIMITS.pageBytes;
  const reports: { done: number; sizeDelta: number }[] = [];
  const realReport = t.c.apps.importReport.bind(t.c.apps);
  t.c.apps.importReport = async (rep: any) => (reports.push({ done: rep.done.length, sizeDelta: rep.sizeDelta }), realReport(rep));
  try {
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: KIT_TOKEN });
    const args = { app: "demo", env: "preview", binding: "MEDIA", from: "move-kit", exportUrl: OLD };
    // The guard's flag in D1 as the company DO writes it (files.ts
    // storageBlocked reads it), set with the second answer
    let full = false;
    const realDb = t.c.workerEnv.DB;
    t.c.workerEnv.DB = {
      ...realDb,
      prepare: (q: string) => (/FROM company_usage/.test(q) ? { bind: () => ({ all: async () => ({ results: full ? [{ metric: "storage_full", amount: 1 }] : [] }) }) } : realDb.prepare(q))
    };
    let n = 0;
    w.setHook((route, body) => {
      if (body.op === "getMany" && n++ === 1) full = true;
      return null;
    });
    IMPORT_JOB_LIMITS.pageBytes = 1000;
    await t.c.apps.importAppData(args);
    await runJobs(t.c.apps);
    const paused = (await jobs(t))[0];
    assert.equal(paused.status, "paused", JSON.stringify(paused));
    assert.match(paused.lastError, /storage can't grow this month/);
    assert.equal(paused.failed, 0);
    assert.ok(paused.done > 0 && paused.done < 120, JSON.stringify(paused));
    const stops = [...t.c.sql.exec("SELECT stops FROM app_import_page")].map((p: any) => p.stops).filter(Boolean);
    assert.deepEqual(stops, [], "no strike for storage full");
    // A page reported after pageBytes (each answer asked for what the page has left)
    assert.ok(reports.length > 1 && reports.every((r) => r.done * 100 <= 1000), JSON.stringify(reports));
    // Lifted and resumed: all of it, billed once each
    full = false;
    w.setHook(null);
    const before = t.c.apps.usage.storageBytes("r2", COMPANY_STORAGE_APP);
    const copied = paused.done;
    assert.equal(((await t.c.apps.importAppData(args)) as any).resumed, true);
    await runJobs(t.c.apps);
    const done = (await jobs(t))[0];
    assert.deepEqual([done.status, done.done, done.failed], ["done", 120, 0], JSON.stringify(done));
    assert.equal(t.c.apps.usage.storageBytes("r2", COMPANY_STORAGE_APP) - before, (120 - copied) * 100);
    assert.equal(reports.reduce((s, r) => s + r.sizeDelta, 0), 120 * 100, "the reports' size changes: each object once");
  } finally {
    IMPORT_JOB_LIMITS.pageBytes = pageBytes;
    w.restore();
    t.cleanup();
  }
});

await test("a move-kit R2 job begun before the runners goes on in place:the same job, from its cursor; its page's objects left come first, the ones already here (the same size) unchanged; nothing before is read again", async () => {
  const { saveSecret } = await import("../src/platform/secrets");
  const r2: Record<string, { body: string }> = {};
  for (let i = 0; i < 1200; i++) r2[`k${String(i).padStart(4, "0")}`] = { body: `v${i}` };
  const w = oldKitWorker({ r2 });
  const t = await deployed(R2_APP, "demo", { files: true });
  const ns = t.c.workerEnv.APP_IMPORT;
  try {
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: KIT_TOKEN });
    const args = { app: "demo", env: "preview", binding: "MEDIA", from: "move-kit", exportUrl: OLD };
    // The step of before (one step: about 75 objects of the first page of 200)
    t.c.workerEnv.APP_IMPORT = undefined;
    const start = (await t.c.apps.importAppData(args)) as any;
    await t.c.apps.importJobTick(Number.MAX_SAFE_INTEGER);
    const old = (await jobs(t))[0];
    assert.ok(old.done > 0 && old.done < 200, JSON.stringify(old));
    // Copied but not saved yet when it stopped: back in its page
    const row = [...t.c.sql.exec("SELECT state FROM app_import_job WHERE id = ?", start.job)][0] as any;
    const state = JSON.parse(row.state);
    const back = ["k0000", "k0001", "k0002"].map((key) => ({ key, size: r2[key].body.length }));
    state.r2 = [...back, ...state.r2];
    t.c.sql.exec("UPDATE app_import_job SET state = ? WHERE id = ?", JSON.stringify(state), start.job);
    const cursorBefore = state.cursor;
    // Deployed with the runners: the same job goes on
    t.c.workerEnv.APP_IMPORT = ns;
    w.calls.length = 0;
    await runJobs(t.c.apps);
    const job = (await jobs(t))[0];
    assert.equal(job.job, start.job, "the same job");
    assert.deepEqual([job.status, job.done, job.unchanged, job.listed, job.failed], ["done", 1200, 3, 1200, 0], JSON.stringify(job));
    const asked = ops(w, "getMany").flatMap((c) => c.keys);
    assert.ok(!asked.includes("k0000") && !asked.includes("k0010"), "copied before: not read again");
    assert.ok(asked.includes("k0199") && asked.includes("k1199"), JSON.stringify([old.done, asked.length, asked.slice(0, 3), asked.slice(-3), ops(w, "list").length]));
    assert.ok(cursorBefore && ops(w, "list").length === 2, "the kit's version, then the listing goes on from its cursor: 1,000 keys left in one list");
    assert.equal((await t.req("/k1199")).text, "v1199");
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("move-kit R2 by runners: a runner that dies with a page gives it back after its lease (8 times in a row pauses the job, resumed it goes on); storage full pauses at the next claim, nothing read; cancel stops the runners and drops the pages", async () => {
  const { saveSecret } = await import("../src/platform/secrets");
  const r2: Record<string, { body: string }> = {};
  for (let i = 0; i < 500; i++) r2[`k${String(i).padStart(3, "0")}`] = { body: `v${i}` };
  const w = oldKitWorker({ r2 });
  const t = await deployed(R2_APP, "demo", { files: true });
  const month = new Date().toISOString().slice(0, 7);
  try {
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: KIT_TOKEN });
    const args = { app: "demo", env: "preview", binding: "MEDIA", from: "move-kit", exportUrl: OLD };
    const start = (await t.c.apps.importAppData(args)) as any;
    // The first step converts it; a claim by hand takes a page and never reports
    const realGet = t.c.workerEnv.APP_IMPORT.get;
    t.c.workerEnv.APP_IMPORT.get = () => ({ start: async () => ({ ok: true }) });
    await t.c.apps.importJobTick(Number.MAX_SAFE_INTEGER);
    const c = (await t.c.apps.importClaim(start.job, 0)) as any;
    assert.ok(c.work && c.work.keys.length === 200 && c.work.kit.many === true, JSON.stringify(c).slice(0, 200));
    assert.equal(JSON.stringify([...t.c.sql.exec("SELECT * FROM app_import_page")]).includes(KIT_TOKEN), false);
    t.c.sql.exec("UPDATE app_import_page SET lease_until = 1 WHERE id = ?", c.work.page);
    await t.c.apps.importJobTick(Number.MAX_SAFE_INTEGER);
    assert.deepEqual({ ...([...t.c.sql.exec("SELECT lease, deaths FROM app_import_page WHERE id = ?", c.work.page)][0] as any) }, { lease: null, deaths: 1 });
    t.c.sql.exec("UPDATE app_import_page SET lease = 'x', slot = 3, lease_until = 1, deaths = 7 WHERE id = ?", c.work.page);
    await t.c.apps.importJobTick(Number.MAX_SAFE_INTEGER);
    const stuck = (await jobs(t))[0];
    assert.equal(stuck.status, "paused");
    assert.match(stuck.lastError, /A page of this job wasn't copied 8 times in a row/);
    // Resumed with the runners
    t.c.workerEnv.APP_IMPORT.get = realGet;
    assert.equal(((await t.c.apps.importAppData(args)) as any).resumed, true);
    await runJobs(t.c.apps);
    const done = (await jobs(t))[0];
    assert.deepEqual([done.status, done.done, done.failed], ["done", 500, 0], JSON.stringify(done));
  } finally {
    w.restore();
    t.cleanup();
  }
  // A fresh company: storage full, then cancel
  const w2 = oldKitWorker({ r2 });
  const t2 = await deployed(R2_APP, "demo", { files: true });
  try {
    await saveSecret(t2.c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: KIT_TOKEN });
    const args = { app: "demo", env: "preview", binding: "MEDIA", from: "move-kit", exportUrl: OLD };
    await t2.c.apps.importAppData(args);
    await t2.c.apps.usageStatus();
    t2.c.apps.usage.setStorageValue("storage_full", month);
    await t2.c.apps.importJobTick(Number.MAX_SAFE_INTEGER);
    await t2.c.imports.settle();
    const full = (await jobs(t2))[0];
    assert.deepEqual([full.status, full.done, full.failed], ["paused", 0, 0], JSON.stringify(full));
    assert.match(full.lastError, /storage can't grow this month/);
    assert.equal(ops(w2, "getMany").length, 0, "nothing read from the old worker");
    t2.c.apps.usage.setStorageValue("storage_full", "");
    assert.equal(((await t2.c.apps.importAppData(args)) as any).resumed, true);
    await t2.c.apps.importJobTick(Number.MAX_SAFE_INTEGER);
    const c = (await t2.c.apps.importAppData({ app: "demo", env: "preview", binding: "MEDIA", cancel: true })) as any;
    assert.equal(c.cancelled, 1);
    await t2.c.imports.settle();
    const gone = (await jobs(t2))[0];
    assert.equal(gone.status, "cancelled");
    assert.ok(gone.done < 500, "stopped before the end");
    assert.equal(Number(([...t2.c.sql.exec("SELECT COUNT(*) AS n FROM app_import_page")][0] as any).n), 0);
    assert.equal(t2.c.apps.importJobNextAt(), null);
  } finally {
    w2.restore();
    t2.cleanup();
  }
});

await test("import jobs: an R2 body that stalls or trickles past its time is cut (a stalled old worker never holds the alarm and the crons); a whole one passes", async () => {
  const { guardedBody } = await import("../src/capabilities/hosting/import-jobs");
  // The guard itself: nothing for idleMs cuts the body
  const stall = new ReadableStream({ pull: () => new Promise(() => {}) });
  const began = Date.now();
  await assert.rejects(new Response(guardedBody(stall, 50, 10_000)).arrayBuffer(), /sent nothing for/);
  assert.ok(Date.now() - began < 2000);
  // ... and a body that trickles past totalMs
  let n = 0;
  const trickle = new ReadableStream({ pull: async (c) => (await new Promise((r) => setTimeout(r, 20)), c.enqueue(new Uint8Array([n++]))) });
  await assert.rejects(new Response(guardedBody(trickle, 30_000, 150)).arrayBuffer(), /wasn't through in/);
  const ok = new Uint8Array(await new Response(guardedBody(new Response("whole").body!, 1000, 1000)).arrayBuffer());
  assert.equal(new TextDecoder().decode(ok), "whole");
})

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
