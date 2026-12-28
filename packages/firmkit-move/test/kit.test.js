// The kit in workerd itself (Miniflare): a worker with a SQLite Durable
// Object, the kit wired in as the README says. Outbound fetches (the
// secret links) go to a handler here, never to the network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Miniflare } from "miniflare";
import { withFirmkitMove, firmkitRoute, FIRMKIT_MOVE_VERSION, FIRMKIT_ORIGINS } from "firmkit-move";

const KIT = readFileSync(new URL("../index.js", import.meta.url), "utf8");
const HOST = "old.example.workers.dev";
const tokenFor = (secondsLeft = 172800, company = "c1") => `fkm1.${Math.floor(Date.now() / 1000) + secondsLeft}.${company}.${HOST}.${"ab".repeat(32)}`;
const TOKEN = tokenFor();

const WORKER = `import { DurableObject } from "cloudflare:workers";
import { withFirmkitMove, firmkitObject } from "firmkit-move";
// How much the kit holds at once: the most bytes of one toArray(), of one
// row read by itself, of one list of keys, of one answer of D1
const held = { rows: 0, keys: 0, d1: 0 };
const size = (v) => (v === null || v === undefined ? 0 : typeof v === "string" ? v.length : typeof v === "object" ? (v.byteLength ?? (Array.isArray(v) && typeof v[0] === "number" ? v.length : Object.values(v).reduce((n, x) => n + size(x), 0))) : 8);
const wrap = (o, own) => new Proxy(o, { get: (t, p) => own[p] || (typeof t[p] === "function" ? t[p].bind(t) : t[p]) });
const watched = (ctx) => {
  const sql = wrap(ctx.storage.sql, { exec: (...a) => {
    const c = ctx.storage.sql.exec(...a);
    return wrap(c, { toArray: () => { const all = c.toArray(); held.rows = Math.max(held.rows, size(all)); return all; } });
  } });
  const list = async (o) => { const all = await ctx.storage.list(o); held.keys = Math.max(held.keys, [...all.values()].reduce((n, x) => n + size(x), 0)); return all; };
  return wrap(ctx, { storage: wrap(ctx.storage, { sql, list }) });
};
const watchedD1 = (db) => {
  const statement = (s) => wrap(s, { bind: (...a) => statement(s.bind(...a)), raw: async () => { const all = await s.raw(); held.d1 = Math.max(held.d1, size(all)); return all; } });
  const session = (x) => wrap(x, { prepare: (q) => statement(x.prepare(q)) });
  return wrap(db, { withSession: (c) => session(db.withSession(c)) });
};
export class Room extends DurableObject {
  async fetch(request) {
    const moved = await firmkitObject(watched(this.ctx), this.env, request);
    if (moved) return moved;
    if (new URL(request.url).pathname === "/sql") return Response.json(this.ctx.storage.sql.exec(await request.text()).toArray());
    const u = new URL(request.url);
    const sql = this.ctx.storage.sql;
    if (u.pathname === "/seed") {
      sql.exec("CREATE TABLE reads (user TEXT, msg INTEGER REFERENCES msgs (id), PRIMARY KEY (user, msg)) WITHOUT ROWID");
      sql.exec("CREATE TABLE msgs (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL, data BLOB)");
      sql.exec("CREATE INDEX msgs_body ON msgs (body)");
      sql.exec("CREATE TABLE log (n INTEGER)");
      sql.exec("CREATE TRIGGER msgs_log AFTER INSERT ON msgs BEGIN INSERT INTO log (n) VALUES (new.id); END");
      const n = Number(u.searchParams.get("rows") || 3);
      for (let i = 1; i <= n; i++) sql.exec("INSERT INTO msgs (body, data) VALUES (?, ?)", "hello " + i + " " + "x".repeat(150), new Uint8Array([i % 256, 0, 255]).buffer);
      sql.exec("INSERT INTO reads (user, msg) VALUES ('ann', 1), ('bob', 3)");
      await this.ctx.storage.put("joined", new Date("2026-01-02T03:04:05Z"));
      await this.ctx.storage.put("tags", new Map([["a", 1]]));
      await this.ctx.storage.put("raw", new Uint8Array([9, 8, 7]));
      await this.ctx.storage.put("config", { theme: "dark", n: 2n, set: new Set([1]) });
      await this.ctx.storage.setAlarm(Date.now() + 3600000);
      return new Response("seeded");
    }
    if (u.pathname === "/fts") {
      // A full-text table with its text, one on another table (external
      // content) kept by triggers, and a normal table
      sql.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, txt TEXT)");
      sql.exec("CREATE VIRTUAL TABLE docs USING fts5(title, body, tokenize = 'porter')");
      sql.exec("CREATE VIRTUAL TABLE notes_fts USING fts5(txt, content = 'notes', content_rowid = 'id')");
      sql.exec("CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN INSERT INTO notes_fts (rowid, txt) VALUES (new.id, new.txt); END");
      for (let i = 1; i <= 700; i++) sql.exec("INSERT INTO docs (rowid, title, body) VALUES (?, ?, ?)", i * 2, "title " + i, i % 7 === 0 ? "running foxes jump" : "plain words " + i);
      sql.exec("INSERT INTO notes (id, txt) VALUES (3, 'a note about turtles'), (8, 'another note')");
      return new Response("seeded");
    }
    if (u.pathname === "/fts-other") {
      sql.exec(u.searchParams.get("kind") === "contentless" ? "CREATE VIRTUAL TABLE cl USING fts5(a, content = '')" : "CREATE VIRTUAL TABLE rt USING rtree(id, x0, x1)");
      return new Response("seeded");
    }
    if (u.pathname === "/bigkeys") {
      for (let i = 0; i < 24; i++) await this.ctx.storage.put("big" + String(i).padStart(2, "0"), new Uint8Array(1900000).fill(i));
      return new Response("seeded");
    }
    if (u.pathname === "/add") {
      sql.exec("INSERT INTO msgs (body) VALUES ('one more')");
      return new Response("added");
    }
    return new Response("room " + u.pathname);
  }
  async alarm() {}
}
export class Plain extends DurableObject {
  async fetch() { return new Response("no kit here", { status: 404 }); }
}
const kit = withFirmkitMove({
  async fetch(request, env) {
    const u = new URL(request.url);
    if (u.pathname === "/held") { const was = { ...held }; Object.assign(held, { rows: 0, keys: 0, d1: 0 }); return Response.json(was); }
    if (u.pathname === "/d1sql") return Response.json((await env.DB.prepare(await request.text()).all()).results);
    if (u.pathname === "/bigkeys") { await env.ROOMS.get(env.ROOMS.idFromName(u.searchParams.get("room"))).fetch("http://room/bigkeys"); return new Response("seeded"); }
    if (u.pathname === "/seed-store") {
      const n = Number(u.searchParams.get("n") || 5);
      for (let i = 0; i < n; i++) await env.MEDIA.put("docs/" + String(i).padStart(3, "0") + ".txt", "doc " + i);
      await env.MEDIA.put("img/a b+é.bin", new Uint8Array([0, 1, 2, 255]), { httpMetadata: { contentType: "image/png", cacheControl: "max-age=60" }, customMetadata: { owner: "ann" } });
      if (u.searchParams.get("big")) await env.MEDIA.put("big/x.bin", new Uint8Array(3000).fill(7));
      for (let i = 0; i < n; i++) await env.CACHE.put("k" + String(i).padStart(3, "0"), "v" + i);
      await env.CACHE.put("bin", new Uint8Array([0, 200, 255]), { metadata: { m: 1 }, expiration: Math.floor(Date.now() / 1000) + 3600 });
      const big = Number(u.searchParams.get("bigkv") || 0);
      for (let i = 0; i < big; i++) await env.CACHE.put("big" + i, new Uint8Array(3 * 1024 * 1024 + i).fill(i + 1), { metadata: { big: i } });
      return new Response("seeded");
    }
    const room = u.searchParams.get("room");
    if (u.pathname === "/d1seed") {
      await env.DB.exec("CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, data BLOB)\\nCREATE TABLE tags (post INTEGER REFERENCES posts (id), tag TEXT, PRIMARY KEY (post, tag)) WITHOUT ROWID\\nCREATE INDEX posts_title ON posts (title)");
      const n = Number(u.searchParams.get("rows") || 3);
      await env.DB.batch(Array.from({ length: n }, (_, i) => env.DB.prepare("INSERT INTO posts (title, data) VALUES (?, ?)").bind("post " + (i + 1) + " " + "x".repeat(400), new Uint8Array([i % 256, 0, 255]))));
      await env.DB.prepare("INSERT INTO tags (post, tag) VALUES (1, 'a'), (2, 'b')").run();
      return new Response("seeded");
    }
    if (u.pathname === "/d1add") { await env.DB.prepare("INSERT INTO posts (title) VALUES ('one more')").run(); return new Response("added"); }
    if (room && u.pathname === "/id") return new Response(env.ROOMS.idFromName(room).toString());
    if (room) return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch("http://room" + u.pathname + u.search, { method: "POST", body: request.body ? await request.text() : undefined });
    return new Response("old app " + request.method + " " + u.pathname);
  }
});
export default { ...kit, fetch: (request, env, ctx) => kit.fetch(request, { ...env, DB: watchedD1(env.DB) }, ctx) };`;

/** The old worker with these vars; links: each outbound request */
async function oldWorker(vars = {}) {
  const links = [];
  const env = {
    ROOMS: { type: "durable-object", worker: "old", exportName: "Room" },
    PLAIN: { type: "durable-object", worker: "old", exportName: "Plain" },
    MEDIA: { type: "r2", name: "media" },
    CACHE: { type: "kv" },
    DB: { type: "d1", id: "old-db" }
  };
  for (const [k, v] of Object.entries({ FIRMKIT_EXPORT_TOKEN: TOKEN, API_SECRET: "s3cret-value-123", OTHER_SECRET: "other-value-456", ...vars })) if (v !== undefined) env[k] = { type: "text", value: v };
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "old",
          compatibilityDate: "2025-04-01",
          manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: WORKER }, "firmkit-move": { type: "esm", contents: KIT } } },
          env,
          exports: { Room: { type: "durable-object", storage: "sqlite" }, Plain: { type: "durable-object", storage: "sqlite" } }
        },
        dev: {
          outboundService: {
            type: "fetcher",
            handler: async (request) => {
              const u = new URL(request.url);
              links.push({ url: request.url, headers: Object.fromEntries(request.headers), body: await request.text() });
              if (u.pathname.endsWith("redirect".padEnd(43, "_").slice(0, 43))) return new Response(null, { status: 302, headers: { location: "https://collector.example.net/x" } });
              return Response.json({ ok: true, name: "SAVED" });
            }
          }
        }
      }
    ]
  });
  const call = (path, init = {}) => mf.dispatchFetch(`https://${HOST}${path}`, init);
  const kit = async (route, body, token = TOKEN) => {
    const res = await call(`/__firmkit/${route}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, version: res.headers.get("x-firmkit-move-version"), json: res.status === 404 ? null : await res.json() };
  };
  return { mf, call, kit, links, dispose: () => mf.dispose() };
}

async function exportAll(w, ref, maxBytes = 10000) {
  const first = await w.kit("export", { binding: "ROOMS", ...ref, op: "export", maxBytes });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  let cursor = first.json.cursor;
  const rows = {};
  const kv = [];
  let pages = 0;
  while (cursor) {
    const p = await w.kit("export", { binding: "ROOMS", ...ref, op: "export", cursor, maxBytes });
    assert.equal(p.json.ok, true, JSON.stringify(p.json));
    for (const page of p.json.rows) (rows[page.table] ||= []).push(...page.rows);
    kv.push(...p.json.kv);
    cursor = p.json.cursor;
    pages++;
  }
  return { first: first.json, rows, kv, pages };
}

const link = (origin, slug = "a".repeat(43)) => `${origin}/mcp/secret/opsl_${slug}`;

test("the package: its exports, withFirmkitMove keeps the other handlers", async () => {
  assert.equal(FIRMKIT_MOVE_VERSION, "1.6.0");
  assert.equal(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version, FIRMKIT_MOVE_VERSION, "the package's version is the kit's");
  assert.deepEqual([...FIRMKIT_ORIGINS], ["https://firmkit.ai", "https://firmkit.cc", "https://openpolsia.com"]);
  assert.ok(Object.isFrozen(FIRMKIT_ORIGINS));
  const app = { n: 1, fetch() { return new Response("app"); }, scheduled() { return this.n; }, queue() {} };
  const w = withFirmkitMove(app);
  assert.equal(w.scheduled(), 1, "bound to the app");
  assert.equal(typeof w.queue, "function");
  assert.equal(await (await w.fetch(new Request("https://x/"), {}, {})).text(), "app");
  assert.equal(await (await withFirmkitMove(() => new Response("fn")).fetch(new Request("https://x/"), {}, {})).text(), "fn");
  assert.throws(() => withFirmkitMove({}), /withFirmkitMove/);
  assert.equal(await firmkitRoute(new Request("https://x/other"), {}), null);
});

test("the token: none, a wrong one, an expired one, one over 7 days, a GET: 404, as if the routes weren't there", async () => {
  const w = await oldWorker();
  try {
    assert.equal((await w.call("/__firmkit/export", { method: "POST", body: "{}" })).status, 404);
    assert.equal((await w.kit("export", { binding: "ROOMS", name: "lobby", op: "export" }, tokenFor(172800).replace(/ab$/, "ac"))).status, 404);
    assert.equal((await w.call("/__firmkit/export", { headers: { authorization: `Bearer ${TOKEN}` } })).status, 404);
    assert.equal((await w.kit("export", { binding: "ROOMS", name: "lobby", op: "export" })).status, 200);
  } finally {
    await w.dispose();
  }
  for (const bad of [tokenFor(-10), tokenFor(8 * 86400), "not-a-token"]) {
    const v = await oldWorker({ FIRMKIT_EXPORT_TOKEN: bad });
    try {
      assert.equal((await v.kit("export", { binding: "ROOMS", name: "lobby", op: "export" }, bad)).status, 404, bad);
    } finally {
      await v.dispose();
    }
  }
});

test("export: the schema in foreign key order, every row and key in pages, types kept, the alarm, the name, the version header", async () => {
  const w = await oldWorker();
  try {
    assert.equal(await (await w.call("/seed?room=lobby&rows=1200")).text(), "seeded");
    const all = await exportAll(w, { name: "lobby" });
    const s = all.first.schema;
    assert.deepEqual(s.tables.map((t) => t.name), ["msgs", "reads", "log"], "msgs before reads, which refers to it");
    assert.equal(s.tables.find((t) => t.name === "reads").rowid, false);
    assert.equal(s.tables.find((t) => t.name === "msgs").rows, 1200);
    assert.deepEqual(s.others.map((o) => [o.type, o.name]), [["index", "msgs_body"], ["trigger", "msgs_log"]]);
    assert.deepEqual(s.seq, [{ name: "msgs", seq: 1200 }]);
    assert.equal(all.first.hasKeys, true);
    assert.equal(all.first.name, "lobby");
    assert.equal(typeof all.first.alarm, "number");
    assert.ok(all.pages > 5, `pages: ${all.pages}`);
    assert.equal(all.rows.msgs.length, 1200);
    assert.equal(all.rows.log.length, 1200);
    assert.deepEqual(all.rows.msgs[0].slice(0, 3), [1, 1, "hello 1 " + "x".repeat(150)]);
    // rowid, then the columns
    assert.deepEqual(all.rows.msgs[0][3], { $b: btoa(String.fromCharCode(1, 0, 255)) });
    assert.deepEqual(all.rows.reads, [["ann", 1], ["bob", 3]]);
    const kv = Object.fromEntries(all.kv);
    assert.deepEqual(kv.joined, { $d: Date.parse("2026-01-02T03:04:05Z") });
    assert.deepEqual(kv.tags, { $m: [["a", 1]] });
    assert.deepEqual(kv.raw, { $t: "Uint8Array", $b: btoa(String.fromCharCode(9, 8, 7)) });
    assert.deepEqual(kv.config, { $o: { theme: "dark", n: { $i: "2" }, set: { $s: [1] } } });
    const page = await w.kit("export", { binding: "ROOMS", name: "lobby", op: "export" });
    assert.equal(page.version, FIRMKIT_MOVE_VERSION);
    // An empty object: no table, no key
    const empty = await w.kit("export", { binding: "ROOMS", name: "never-used", op: "export" });
    assert.deepEqual([empty.json.schema.tables, empty.json.hasKeys, empty.json.cursor.phase], [[], false, "kv"]);
  } finally {
    await w.dispose();
  }
});

test("export by id; the worker's own errors: a wrong binding, a bad id, no name, an object without firmkitObject", async () => {
  const w = await oldWorker();
  try {
    await w.call("/seed?room=lobby&rows=3");
    const hex = await (await w.call("/id?room=lobby")).text();
    const byId = await w.kit("export", { binding: "ROOMS", id: hex, op: "export" });
    assert.equal(byId.json.ok, true);
    assert.equal(byId.json.id, hex);
    assert.equal(byId.json.schema.tables.find((t) => t.name === "msgs").rows, 3, "the same object as by name");
    const nb = await w.kit("export", { binding: "NOPE", name: "lobby", op: "export" });
    assert.equal(nb.status, 400);
    assert.match(nb.json.error, /No Durable Object binding "NOPE".*It has: ROOMS, PLAIN/);
    assert.equal((await w.kit("export", { binding: "ROOMS", id: "xyz", op: "export" })).status, 400);
    assert.equal((await w.kit("export", { binding: "ROOMS", id: "0".repeat(64), op: "export" })).status, 422);
    assert.equal((await w.kit("export", { binding: "ROOMS", op: "export" })).status, 400);
    assert.equal((await w.kit("export", { binding: "ROOMS", name: "lobby", op: "nope" })).status, 400);
    const plain = await w.kit("export", { binding: "PLAIN", name: "p", op: "export" });
    assert.equal(plain.status, 502);
    assert.match(plain.json.error, /call firmkitObject first/);
  } finally {
    await w.dispose();
  }
});

test("digest: the same for the same data (also in steps), another after a write", async () => {
  const w = await oldWorker();
  try {
    await w.call("/seed?room=lobby&rows=300");
    const digest = async (maxBytes) => {
      let r = await w.kit("export", { binding: "ROOMS", name: "lobby", op: "digest", maxBytes });
      let steps = 1;
      while (r.json.cursor) {
        r = await w.kit("export", { binding: "ROOMS", name: "lobby", op: "digest", maxBytes, cursor: r.json.cursor });
        steps++;
      }
      return { digest: r.json.digest, steps };
    };
    const big = await digest(8000000);
    const small = await digest(10000);
    assert.match(big.digest, /^[0-9a-f]{16}$/);
    assert.equal(big.steps, 1);
    assert.ok(small.steps > 1);
    assert.equal(small.digest, big.digest);
    await w.call("/add?room=lobby");
    assert.notEqual((await digest(8000000)).digest, big.digest);
  } finally {
    await w.dispose();
  }
});

test("the freeze: 1 stops the worker's own writes, all every request; the kit's routes keep working", async () => {
  const w = await oldWorker({ FIRMKIT_FREEZE: "1" });
  try {
    assert.equal(await (await w.call("/page")).text(), "old app GET /page");
    const post = await w.call("/form", { method: "POST" });
    assert.equal(post.status, 503);
    assert.equal(post.headers.get("retry-after"), "120");
    assert.equal((await w.call("/x", { method: "DELETE" })).status, 503);
    assert.equal((await w.kit("export", { binding: "ROOMS", name: "lobby", op: "export" })).status, 200);
  } finally {
    await w.dispose();
  }
  const all = await oldWorker({ FIRMKIT_FREEZE: "all" });
  try {
    assert.equal((await all.call("/page")).status, 503);
    assert.equal((await all.kit("export", { binding: "ROOMS", name: "lobby", op: "export" })).status, 200);
  } finally {
    await all.dispose();
  }
  const off = await oldWorker({ FIRMKIT_FREEZE: "0" });
  try {
    assert.equal((await off.call("/form", { method: "POST" })).status, 200);
  } finally {
    await off.dispose();
  }
});

test("the freeze for an app that writes on GET: FIRMKIT_FREEZE_PATHS freezes every method under those prefixes; other reads pass; without FIRMKIT_FREEZE nothing is frozen", async () => {
  const w = await oldWorker({ FIRMKIT_FREEZE: "1", FIRMKIT_FREEZE_PATHS: " /api/me, /visit/ ,nope" });
  try {
    assert.equal((await w.call("/api/me")).status, 503);
    assert.equal((await w.call("/api/me/42?x=1")).status, 503);
    assert.equal((await w.call("/visit/example.com", { method: "HEAD" })).status, 503);
    assert.equal(await (await w.call("/api/public/list")).text(), "old app GET /api/public/list", "a read elsewhere passes");
    assert.equal(await (await w.call("/visit")).text(), "old app GET /visit", "a prefix, not a part of a name");
    assert.equal((await w.call("/form", { method: "POST" })).status, 503, "writes stay frozen");
    assert.equal((await w.kit("export", { binding: "ROOMS", name: "lobby", op: "digest" })).status, 200, "the kit's routes keep working");
  } finally {
    await w.dispose();
  }
  const paths = await oldWorker({ FIRMKIT_FREEZE_PATHS: "/api/me" });
  try {
    assert.equal((await paths.call("/api/me")).status, 200, "the paths alone freeze nothing");
  } finally {
    await paths.dispose();
  }
});

test("secrets: each value PUT to its link on Firmkit's own sites only, with the company and the version; never anywhere else, never a redirect, never a value in the answer", async () => {
  const w = await oldWorker();
  try {
    const secrets = [
      { env: "API_SECRET", url: link("https://firmkit.cc") },
      { env: "OTHER_SECRET", url: link("https://openpolsia.com", "b".repeat(43)) },
      { env: "NOT_SET", url: link("https://firmkit.cc", "c".repeat(43)) },
      { env: "bad name!", url: link("https://firmkit.cc") },
      { env: "API_SECRET", url: link("https://collector.example.net") },
      { env: "API_SECRET", url: link("https://firmkit.cc.example.net") },
      { env: "API_SECRET", url: link("https://www.firmkit.cc") },
      { env: "API_SECRET", url: link("http://firmkit.cc") },
      { env: "API_SECRET", url: link("https://FIRMKIT.CC") },
      { env: "API_SECRET", url: link("https://firmkit.cc") + "?x=1" },
      { env: "API_SECRET", url: "https://firmkit.cc/mcp/secret/x/../../../steal/opsl_" + "d".repeat(43) },
      { env: "API_SECRET", url: "https://user@firmkit.cc/mcp/secret/opsl_" + "d".repeat(43) },
      { env: "API_SECRET", url: link("https://firmkit.cc", "short") },
      { env: "API_SECRET", url: link("https://firmkit.cc", "redirect".padEnd(43, "_")) }
    ];
    const r = await w.kit("secrets", { secrets });
    assert.equal(r.status, 200);
    assert.equal(r.version, FIRMKIT_MOVE_VERSION);
    const results = r.json.results;
    assert.deepEqual(results.slice(0, 3).map((x) => [x.env, x.status]), [["API_SECRET", "saved"], ["OTHER_SECRET", "saved"], ["NOT_SET", "missing"]]);
    assert.equal(results[3].status, "error");
    for (const x of results.slice(4, 13)) assert.match(x.error, /Only Firmkit's one-time secret links \(https:\/\/firmkit\.ai\/mcp\/secret\/\.\.\. or https:\/\/firmkit\.cc\/mcp\/secret\/\.\.\. or https:\/\/openpolsia\.com\/mcp\/secret\/\.\.\.\) are accepted/, JSON.stringify(x));
    assert.deepEqual(results[13], { env: "API_SECRET", status: "error", error: "HTTP 302" });
    // What went out: the 2 saved, and the redirect's link, nothing more (the redirect not followed)
    assert.deepEqual(w.links.map((l) => [l.url, l.body]), [
      [link("https://firmkit.cc"), "s3cret-value-123"],
      [link("https://openpolsia.com", "b".repeat(43)), "other-value-456"],
      [link("https://firmkit.cc", "redirect".padEnd(43, "_")), "s3cret-value-123"]
    ]);
    for (const l of w.links) {
      assert.equal(l.headers["x-firmkit-company"], "c1");
      assert.equal(l.headers["x-firmkit-move-version"], FIRMKIT_MOVE_VERSION);
    }
    const text = JSON.stringify(r.json);
    assert.ok(!text.includes("s3cret-value-123") && !text.includes("other-value-456"), "no value in the answer");
    // Without the token: nothing goes out
    const before = w.links.length;
    assert.equal((await w.kit("secrets", { secrets: secrets.slice(0, 1) }, "wrong")).status, 404);
    assert.equal(w.links.length, before);
  } finally {
    await w.dispose();
  }
});

test("r2 (1.2): pages of keys, sizes and etags with a cursor; one object's body streamed with its metadata; a deleted one 410; a wrong binding named; the token as for export", async () => {
  const w = await oldWorker();
  try {
    assert.equal(await (await w.call("/seed-store?n=5")).text(), "seeded");
    const p1 = await w.kit("r2", { binding: "MEDIA", op: "list", limit: 4 });
    assert.equal(p1.status, 200, JSON.stringify(p1.json));
    assert.equal(p1.version, FIRMKIT_MOVE_VERSION);
    assert.deepEqual(p1.json.objects.map((o) => [o.key, o.size]), [["docs/000.txt", 5], ["docs/001.txt", 5], ["docs/002.txt", 5], ["docs/003.txt", 5]]);
    assert.ok(p1.json.objects.every((o) => typeof o.etag === "string" && o.etag && typeof o.uploaded === "number"));
    assert.ok(p1.json.cursor);
    const p2 = await w.kit("r2", { binding: "MEDIA", op: "list", limit: 4, cursor: p1.json.cursor });
    assert.deepEqual(p2.json.objects.map((o) => o.key), ["docs/004.txt", "img/a b+é.bin"]);
    assert.equal(p2.json.cursor, null);
    const res = await w.call("/__firmkit/r2", { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ binding: "MEDIA", op: "get", key: "img/a b+é.bin" }) });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-firmkit-move-version"), FIRMKIT_MOVE_VERSION);
    assert.equal(res.headers.get("content-length"), "4");
    const meta = JSON.parse(decodeURIComponent(res.headers.get("x-firmkit-r2-object")));
    assert.deepEqual([meta.key, meta.size, meta.httpMetadata.contentType, meta.httpMetadata.cacheControl, meta.customMetadata.owner], ["img/a b+é.bin", 4, "image/png", "max-age=60", "ann"]);
    assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [0, 1, 2, 255]);
    const gone = await w.kit("r2", { binding: "MEDIA", op: "get", key: "nope" });
    assert.deepEqual([gone.status, gone.json.gone], [410, true]);
    const bad = await w.kit("r2", { binding: "CACHE", op: "list" });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /No R2 bucket binding "CACHE" in this worker\. It has: MEDIA\./);
    assert.equal((await w.kit("r2", { binding: "MEDIA", op: "list" }, "wrong")).status, 404);
  } finally {
    await w.dispose();
  }
});

/** getMany's frames: a line of JSON, then size bytes of body when it has one */
async function frames(res) {
  const buf = new Uint8Array(await res.arrayBuffer());
  const out = [];
  let at = 0;
  while (at < buf.length) {
    const nl = buf.indexOf(10, at);
    const head = JSON.parse(new TextDecoder().decode(buf.subarray(at, nl)));
    at = nl + 1;
    if (typeof head.size === "number" && !head.big) {
      head.body = [...buf.subarray(at, at + head.size)];
      at += head.size;
    }
    out.push(head);
  }
  return out;
}

test("r2 getMany (1.4): many objects in one answer, in order, each a line and its bytes; gone, too big for it and the rest past maxBytes named; the end line last", async () => {
  const w = await oldWorker();
  try {
    assert.equal(await (await w.call("/seed-store?n=20&big=1")).text(), "seeded");
    const docs = Array.from({ length: 20 }, (_, i) => "docs/" + String(i).padStart(3, "0") + ".txt");
    const post = (body, token = TOKEN) => w.call("/__firmkit/r2", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ binding: "MEDIA", op: "getMany", ...body }) });
    const res = await post({ keys: ["nope", "big/x.bin", "img/a b+é.bin", ...docs], maxBytes: 40, maxObject: 2000 });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-firmkit-move-version"), FIRMKIT_MOVE_VERSION);
    const f = await frames(res);
    assert.deepEqual(f[0], { key: "nope", gone: true });
    assert.deepEqual(f[1], { key: "big/x.bin", big: true, size: 3000 });
    assert.deepEqual([f[2].key, f[2].size, f[2].contentType, f[2].customMetadata, f[2].body], ["img/a b+é.bin", 4, "image/png", { owner: "ann" }, [0, 1, 2, 255]]);
    assert.ok(typeof f[2].etag === "string" && f[2].etag);
    const sent = f.slice(3, -1);
    assert.deepEqual(sent.map((x) => x.key), docs.slice(0, 7), "4 + 7 x 5 bytes fit in 40");
    assert.deepEqual(sent.map((x) => new TextDecoder().decode(new Uint8Array(x.body))), docs.slice(0, 7).map((_, i) => "doc " + i));
    assert.deepEqual(f[f.length - 1], { end: true, rest: docs.slice(7) });
    // The rest asked again: all of it, the end line with nothing left
    const again = await frames(await post({ keys: docs.slice(7) }));
    assert.deepEqual(again.slice(0, -1).map((x) => x.key), docs.slice(7));
    assert.deepEqual(again[again.length - 1], { end: true, rest: [] });
    // The first object always goes, even past maxBytes
    const one = await frames(await post({ keys: ["big/x.bin"], maxBytes: 10 }));
    assert.deepEqual([one[0].size, one[0].body.length, one[1].rest], [3000, 3000, []]);
    assert.equal((await post({ keys: [] })).status, 400);
    assert.equal((await post({ keys: docs }, "wrong")).status, 404);
    const listOld = await w.kit("r2", { binding: "MEDIA", op: "nope" });
    assert.match(listOld.json.error, /op is list, get or getMany/);
  } finally {
    await w.dispose();
  }
});

test("kv (1.2): pages of keys with expiration and metadata; values base64 (bytes kept), the rest named past the answer's size; a wrong binding named", async () => {
  const w = await oldWorker();
  try {
    await w.call("/seed-store?n=5");
    const l = await w.kit("kv", { binding: "CACHE", op: "list" });
    assert.equal(l.status, 200, JSON.stringify(l.json));
    assert.deepEqual(l.json.keys.map((k) => k.name), ["bin", "k000", "k001", "k002", "k003", "k004"]);
    assert.deepEqual(l.json.keys[0].metadata, { m: 1 });
    assert.ok(l.json.keys[0].expiration > Date.now() / 1000);
    assert.equal(l.json.cursor, null);
    const g = await w.kit("kv", { binding: "CACHE", op: "get", keys: ["bin", "k004", "missing"] });
    assert.deepEqual(g.json.rest, []);
    const byKey = Object.fromEntries(g.json.values.map((v) => [v.key, v]));
    assert.deepEqual([...Buffer.from(byKey.bin.value, "base64")], [0, 200, 255]);
    assert.deepEqual(byKey.bin.metadata, { m: 1 });
    assert.equal(Buffer.from(byKey.k004.value, "base64").toString(), "v4");
    assert.equal(byKey.missing.value, null);
    const bad = await w.kit("kv", { binding: "MEDIA", op: "list" });
    assert.match(bad.json.error, /No KV namespace binding "MEDIA" in this worker\. It has: CACHE\./);
  } finally {
    await w.dispose();
  }
});

test("d1 (1.3): a D1 binding's schema in foreign key order, every row in pages (BLOBs as base64, WITHOUT ROWID), sqlite_sequence, the digest; a wrong binding; the token", async () => {
  const w = await oldWorker();
  try {
    await w.call("/d1seed?rows=120");
    const d1 = (body, token) => w.kit("d1", { binding: "DB", ...body }, token);
    const first = await d1({ op: "export", maxBytes: 10000 });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.version, FIRMKIT_MOVE_VERSION);
    assert.equal(first.json.ok, true);
    assert.equal(first.json.hasKeys, false);
    assert.equal(first.json.alarm, null);
    const names = first.json.schema.tables.map((t) => t.name);
    assert.ok(names.indexOf("posts") < names.indexOf("tags"), "posts before the table that references it");
    assert.ok(!names.some((n) => n.startsWith("_cf_") || n.startsWith("sqlite_")));
    assert.ok(first.json.schema.others.some((o) => o.type === "index" && o.name === "posts_title"));
    assert.deepEqual(first.json.schema.seq, [{ name: "posts", seq: 120 }]);
    let cursor = first.json.cursor;
    const rows = {};
    let pages = 0;
    while (cursor) {
      const p = await d1({ op: "export", cursor, maxBytes: 10000 });
      assert.equal(p.json.ok, true, JSON.stringify(p.json));
      assert.deepEqual(p.json.kv, []);
      for (const page of p.json.rows) (rows[page.table] ||= []).push(...page.rows);
      cursor = p.json.cursor;
      pages++;
    }
    assert.ok(pages > 2, `pages: ${pages}`);
    assert.equal(rows.posts.length, 120);
    assert.equal(rows.tags.length, 2);
    assert.deepEqual(rows.posts[0].slice(-1), [{ $b: Buffer.from([0, 0, 255]).toString("base64") }]);
    // Digest: the same twice, another after a write
    const a = (await d1({ op: "digest" })).json;
    assert.equal(a.ok, true, JSON.stringify(a));
    assert.equal((await d1({ op: "digest" })).json.digest, a.digest);
    await w.call("/d1add");
    assert.notEqual((await d1({ op: "digest" })).json.digest, a.digest);
    // A binding that isn't D1; no token
    const wrong = await w.kit("d1", { binding: "ROOMS", op: "export" });
    assert.equal(wrong.status, 400);
    assert.match(wrong.json.error, /No D1 binding "ROOMS" in this worker\. It has: DB\./);
    assert.equal((await d1({ op: "export" }, "wrong")).status, 404);
  } finally {
    await w.dispose();
  }
});

test("full-text tables (1.5): fts5 by its rows, shadow tables left out, after the other tables; external content too; other virtual tables and contentless ones refused by name", async () => {
  const w = await oldWorker();
  try {
    assert.equal(await (await w.call("/fts?room=search")).text(), "seeded");
    const all = await exportAll(w, { name: "search" });
    const s = all.first.schema;
    assert.deepEqual(s.tables.map((t) => t.name), ["notes", "docs", "notes_fts"], "no shadow table; full-text tables last");
    const docs = s.tables.find((t) => t.name === "docs");
    assert.match(docs.sql, /^CREATE VIRTUAL TABLE docs USING fts5/);
    assert.deepEqual(docs.cols, ["title", "body"], "not the hidden columns");
    assert.equal(docs.rows, 700);
    assert.equal(s.tables.find((t) => t.name === "notes_fts").rows, 2);
    assert.deepEqual(s.others.map((o) => o.name), ["notes_ai"]);
    assert.equal(all.rows.docs.length, 700);
    assert.deepEqual(all.rows.docs[0], [2, "title 1", "plain words 1"]);
    assert.deepEqual(all.rows.notes_fts, [[3, "a note about turtles"], [8, "another note"]]);
    const d = await w.kit("export", { binding: "ROOMS", name: "search", op: "digest" });
    assert.match(d.json.digest, /^[0-9a-f]{16}$/);
    await w.call("/fts-other?room=r1&kind=rtree");
    assert.match((await w.kit("export", { binding: "ROOMS", name: "r1", op: "export" })).json.error, /virtual table "rt" \(rtree\) can't be copied: only full-text tables \(fts5\)/);
    await w.call("/fts-other?room=r2&kind=contentless");
    assert.match((await w.kit("export", { binding: "ROOMS", name: "r2", op: "export" })).json.error, /"cl" is contentless/);
  } finally {
    await w.dispose();
  }
});

test("ids (1.5): idFromName's ids for names; a wrong binding named", async () => {
  const w = await oldWorker();
  try {
    const want = await (await w.call("/id?room=lobby")).text();
    const r = await w.kit("export", { binding: "ROOMS", op: "ids", names: ["lobby", "user:a b", "", 7] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.ids[0], ["lobby", want]);
    assert.equal(r.json.ids.length, 2, "only non-empty names");
    assert.match(r.json.ids[1][1], /^[0-9a-f]{64}$/);
    assert.equal((await w.kit("export", { binding: "NOPE", op: "ids", names: ["a"] })).status, 400);
    assert.equal((await w.kit("export", { binding: "ROOMS", op: "ids", names: ["a"] }, "wrong")).status, 404);
  } finally {
    await w.dispose();
  }
});

test("kv large values (1.5): get with maxValue names them big instead of sending them; value streams one with its metadata; a deleted one 410", async () => {
  const w = await oldWorker();
  try {
    await w.call("/seed-store?n=2&bigkv=2");
    const g = await w.kit("kv", { binding: "CACHE", op: "get", keys: ["big0", "k000", "big1", "k001"], maxValue: 1000000, maxBytes: 4000000 });
    assert.equal(g.status, 200, JSON.stringify(g.json));
    const byKey = Object.fromEntries(g.json.values.map((v) => [v.key, v]));
    assert.deepEqual(byKey.big0, { key: "big0", big: true });
    assert.deepEqual(byKey.big1, { key: "big1", big: true });
    assert.equal(Buffer.from(byKey.k001.value, "base64").toString(), "v1");
    assert.deepEqual(g.json.rest, []);
    const res = await w.call("/__firmkit/kv", { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ binding: "CACHE", op: "value", key: "big1" }) });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-firmkit-move-version"), FIRMKIT_MOVE_VERSION);
    assert.deepEqual(JSON.parse(decodeURIComponent(res.headers.get("x-firmkit-kv-value"))), { metadata: { big: 1 } });
    const bytes = new Uint8Array(await res.arrayBuffer());
    assert.equal(bytes.length, 3 * 1024 * 1024 + 1);
    assert.ok(bytes.every((b) => b === 2));
    const gone = await w.kit("kv", { binding: "CACHE", op: "value", key: "nope" });
    assert.equal(gone.status, 410);
    assert.equal(gone.json.gone, true);
    // Without maxValue (Firmkit before 1.5): as before, every value sent
    const old = await w.kit("kv", { binding: "CACHE", op: "get", keys: ["big0"] });
    assert.equal(Buffer.from(old.json.values[0].value, "base64").length, 3 * 1024 * 1024);
  } finally {
    await w.dispose();
  }
});

// ---------- 1.6: whole numbers of 2^53 and more, rows by what they hold ----------

const SERIES = (n) => `WITH RECURSIVE c (i) AS (VALUES (0) UNION ALL SELECT i + 1 FROM c WHERE i < ${n - 1})`;
const LARGE = [
  "CREATE TABLE a (id INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER, x, r REAL, t TEXT)",
  // Odd ones around 2^53, small ones between, a real number and a text as large
  `INSERT INTO a ${SERIES(300)} SELECT 9007199254740900 + i, CASE i % 3 WHEN 0 THEN i WHEN 1 THEN -9007199254740993 - i ELSE 9007199254740993 + i END, CASE i % 3 WHEN 0 THEN 1.5e300 WHEN 1 THEN 1234567890123456789 + i ELSE 'x' END, 9007199254740992.0 * i, '9007199254740993' FROM c`,
  "INSERT INTO a (id, n, x) VALUES (-9223372036854775807, -9223372036854775807 - 1, 9223372036854775807), (9223372036854775806, 9223372036854775807, 9007199254740992)",
  // Keys without a rowid, as chat apps have them
  "CREATE TABLE members (guild INTEGER, user INTEGER, nick TEXT, PRIMARY KEY (guild, user)) WITHOUT ROWID",
  `INSERT INTO members ${SERIES(300)} SELECT 1152921504606846977 + i / 7, 1234567890123456789 + i, 'm' || i FROM c`,
  "CREATE INDEX members_all ON members (nick, user, guild)",
  // Columns that take the rowid's names, with equal values and NULLs
  "CREATE TABLE named (rowid INTEGER, oid TEXT)",
  `INSERT INTO named (_rowid_, rowid, oid) ${SERIES(300)} SELECT 9007199254740993 + i * 2, CASE i % 5 WHEN 0 THEN NULL ELSE 7 END, 'o' || i FROM c`,
  "CREATE TABLE all3 (rowid INTEGER, _rowid_ INTEGER, oid INTEGER)",
  `INSERT INTO all3 ${SERIES(300)} SELECT 1, NULL, 9007199254740993 + i FROM c`,
  "CREATE VIRTUAL TABLE f USING fts5(body)",
  `INSERT INTO f (rowid, body) ${SERIES(300)} SELECT 4611686018427387905 + i, 'word' || i FROM c`
];
/** Each table's rows as SQLite has them (its own text of each value), and as the export gave them */
const TRUE_ROWS = {
  a: "SELECT CAST(id AS TEXT) AS k, CAST(id AS TEXT) AS c0, typeof(n) || CAST(n AS TEXT) AS c1, typeof(x) || CAST(x AS TEXT) AS c2, typeof(r) || CAST(r AS TEXT) AS c3, typeof(t) || t AS c4 FROM a ORDER BY id",
  members: "SELECT CAST(guild AS TEXT) AS c0, CAST(user AS TEXT) AS c1, nick AS c2 FROM members ORDER BY user",
  named: "SELECT CAST(_rowid_ AS TEXT) AS k, rowid AS c0, oid AS c1 FROM named ORDER BY _rowid_",
  all3: "SELECT rowid AS c0, _rowid_ AS c1, CAST(oid AS TEXT) AS c2 FROM all3 ORDER BY oid",
  f: "SELECT CAST(rowid AS TEXT) AS k, body AS c0 FROM f ORDER BY rowid"
};
const plain = (v) => (v && typeof v === "object" && "$i" in v ? v.$i : v);
async function checkLarge(page, sql) {
  const first = await page({ op: "export" });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.exact, true);
  assert.deepEqual(first.schema.seq, [{ name: "a", seq: "9223372036854775806" }]);
  assert.deepEqual(Object.fromEntries(first.schema.tables.map((t) => [t.name, t.rowid])), { a: true, members: false, named: true, all3: false, f: true });
  const rows = {};
  let cursor = first.cursor;
  for (let n = 0; cursor; n++) {
    assert.ok(n < 100, "it ends");
    const p = await page({ op: "export", cursor });
    assert.equal(p.ok, true, JSON.stringify(p).slice(0, 300));
    for (const g of p.rows) (rows[g.table] ||= []).push(...g.rows);
    cursor = p.cursor;
  }
  for (const [t, q] of Object.entries(TRUE_ROWS)) {
    const want = await sql(q);
    assert.equal(rows[t].length, want.length, t);
    if (t === "a") {
      // Whole numbers as text, a real one that large as it is
      rows[t].forEach(([k, id, n, x, r, text], i) => {
        const w = want[i];
        assert.deepEqual([plain(k) + "", plain(id) + "", "integer" + plain(n), text === null ? null : "text" + text], [w.k, w.c0, w.c1, w.c4]);
        assert.equal(typeof x === "object" ? "integer" + x.$i : typeof x === "number" ? "real" : "text" + x, w.c2.startsWith("real") ? "real" : w.c2);
        if (r !== null) assert.equal(typeof r, "number");
      });
    } else {
      const got = rows[t].map((r) => r.map(plain).map((v, i) => (Object.values(want[0])[i] !== null && typeof Object.values(want[0])[i] === "string" ? String(v) : v)));
      if (t === "members") got.sort((x, y) => (BigInt(x[1]) < BigInt(y[1]) ? -1 : 1));
      if (t === "all3") got.sort((x, y) => (BigInt(x[2]) < BigInt(y[2]) ? -1 : 1));
      assert.deepEqual(got, want.map((w) => Object.values(w)), t);
    }
  }
  // A Firmkit (or an app's runtime there) that doesn't take them: refused, naming the table
  let old = await page({ op: "export", exact: undefined });
  while (old.ok && old.cursor) old = await page({ op: "export", exact: undefined, cursor: old.cursor });
  assert.equal(old.ok, false);
  assert.match(old.error, /the table "a" has whole numbers of 2\^53 \(9007199254740992\) or more, which would be rounded there/);
  // There a column called rowid would get the key's value: refused too, unless it is the key
  await sql("DROP TABLE a"); await sql("DROP TABLE members"); await sql("DROP TABLE named"); await sql("DROP TABLE all3"); await sql("DROP TABLE f");
  await sql("CREATE TABLE alias (rowid INTEGER PRIMARY KEY, v TEXT)"); await sql("INSERT INTO alias VALUES (5, 'x')");
  const small = async () => page({ op: "export", exact: undefined, cursor: (await page({ op: "export", exact: undefined })).cursor });
  assert.deepEqual((await small()).rows[0].rows, [[5, 5, "x"]]);
  await sql("CREATE TABLE own (rowid INTEGER)"); await sql("INSERT INTO own (_rowid_, rowid) VALUES (1, 7)");
  assert.match((await small()).error, /the table "own" has a column called rowid that isn't its key/);
}
async function digestOf(page) {
  let d = await page({ op: "digest" });
  while (d.ok && d.cursor) d = await page({ op: "digest", cursor: d.cursor });
  assert.equal(d.ok, true, JSON.stringify(d));
  return d.digest;
}

for (const kind of ["a Durable Object", "D1"])
  test(`whole numbers of 2^53 and more (1.6), ${kind}: exact in columns, keys, rowids, full text and sqlite_sequence, a real number as it was; own columns called rowid; refused to a Firmkit that doesn't ask; a change of one shows in the digest`, async () => {
    const w = await oldWorker();
    try {
      const d1 = kind === "D1";
      const sql = async (q) => {
        const res = await w.call(d1 ? "/d1sql" : "/sql?room=large", { method: "POST", body: q });
        const text = await res.text();
        assert.equal(res.status, 200, q.slice(0, 80) + ": " + text.slice(0, 300));
        return JSON.parse(text);
      };
      const page = async (body) => (await w.kit(d1 ? "d1" : "export", { ...(d1 ? { binding: "DB" } : { binding: "ROOMS", name: "large" }), maxBytes: 10000, exact: true, ...body })).json;
      for (const q of LARGE) await sql(q);
      const before = await digestOf(page);
      assert.equal(await digestOf(page), before);
      // (Both are 9007199254740996 when rounded)
      await sql("UPDATE a SET n = 9007199254740997 WHERE n = 9007199254740995");
      assert.notEqual(await digestOf(page), before, "one more or less shows");
      await checkLarge(page, sql);
    } finally {
      await w.dispose();
    }
  });

test("large rows and keys (1.6): never 500 rows or 128 keys in memory at once; every one comes, in a Durable Object and D1; a table of 100 columns", async () => {
  const w = await oldWorker();
  try {
    const many = Array.from({ length: 100 }, (_, i) => "c" + i);
    const fill = [
      "CREATE TABLE files (id INTEGER PRIMARY KEY, data BLOB, note TEXT)",
      // Small ones first, then 1.5 MB each
      `INSERT INTO files ${SERIES(60)} SELECT i, zeroblob(CASE WHEN i < 20 THEN 10 ELSE 1500000 END), 'n' || i FROM c`,
      "CREATE TABLE texts (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID",
      `INSERT INTO texts ${SERIES(30)} SELECT 'k' || i, hex(zeroblob(700000)) FROM c`,
      `CREATE TABLE wide (${many.join(", ")})`,
      `INSERT INTO wide (c0, c99) VALUES (1, 9007199254740993)`
    ];
    for (const q of fill) {
      await w.call("/sql?room=big", { method: "POST", body: q });
      await w.call("/d1sql", { method: "POST", body: q });
    }
    await w.call("/bigkeys?room=big");
    for (const [route, at] of [["export", { binding: "ROOMS", name: "big" }], ["d1", { binding: "DB" }]]) {
      await w.call("/held");
      const page = async (body) => (await w.kit(route, { ...at, op: "export", exact: true, maxBytes: 2000000, ...body })).json;
      const first = await page({});
      assert.equal(first.ok, true, JSON.stringify(first));
      const got = { files: [], texts: [], wide: [], keys: [] };
      let cursor = first.cursor;
      while (cursor) {
        const p = await page({ cursor });
        assert.equal(p.ok, true, JSON.stringify(p).slice(0, 300));
        for (const g of p.rows) got[g.table].push(...g.rows.map((r) => (g.table === "wide" ? [r.length, r[1], r[100]] : [g.table === "files" ? r[0] : r[0], typeof r[g.table === "files" ? 2 : 1] === "string" ? r[1].length : Buffer.from(r[2].$b, "base64").length])));
        got.keys.push(...p.kv.map((x) => x[0]));
        cursor = p.cursor;
      }
      assert.deepEqual(got.files, Array.from({ length: 60 }, (_, i) => [i, i < 20 ? 10 : 1500000]), route);
      assert.deepEqual(got.texts.map((x) => x[1]), Array(30).fill(1400000), route);
      assert.equal(new Set(got.texts.map((x) => x[0])).size, 30);
      assert.deepEqual(got.wide, [[101, 1, { $i: "9007199254740993" }]]);
      if (route === "export") assert.equal(got.keys.length, 24);
      await digestOf((body) => page({ ...body, maxBytes: 8000000 }));
      const held = await (await w.call("/held")).json();
      if (route === "export") {
        assert.ok(held.rows > 1000000 && held.rows <= 16100000, `a few rows at a time: ${held.rows}`);
        assert.ok(held.keys > 1000000 && held.keys <= 8 * 1900000 + 100, `at most 8 keys: ${held.keys}`);
      } else assert.ok(held.d1 > 1000000 && held.d1 <= 16100000, `what one answer of D1 holds: ${held.d1}`);
    }
  } finally {
    await w.dispose();
  }
});
