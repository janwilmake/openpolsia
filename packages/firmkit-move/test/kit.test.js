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
export class Room extends DurableObject {
  async fetch(request) {
    const moved = await firmkitObject(this.ctx, this.env, request);
    if (moved) return moved;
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
export default withFirmkitMove({
  async fetch(request, env) {
    const u = new URL(request.url);
    const room = u.searchParams.get("room");
    if (room && u.pathname === "/id") return new Response(env.ROOMS.idFromName(room).toString());
    if (room) return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch("http://room" + u.pathname + u.search, { method: "POST" });
    return new Response("old app " + request.method + " " + u.pathname);
  }
});`;

/** The old worker with these vars; links: each outbound request */
async function oldWorker(vars = {}) {
  const links = [];
  const env = {
    ROOMS: { type: "durable-object", worker: "old", exportName: "Room" },
    PLAIN: { type: "durable-object", worker: "old", exportName: "Plain" }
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
  assert.equal(FIRMKIT_MOVE_VERSION, "1.1.0");
  assert.equal(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version, FIRMKIT_MOVE_VERSION, "the package's version is the kit's");
  assert.deepEqual([...FIRMKIT_ORIGINS], ["https://firmkit.cc", "https://openpolsia.com"]);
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
    for (const x of results.slice(4, 13)) assert.match(x.error, /Only Firmkit's one-time secret links \(https:\/\/firmkit\.cc\/mcp\/secret\/\.\.\. or https:\/\/openpolsia\.com\/mcp\/secret\/\.\.\.\) are accepted/, JSON.stringify(x));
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
