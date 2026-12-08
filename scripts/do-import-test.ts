// Tests for moving an old Cloudflare Worker's Durable Object data and
// secrets here: the move kit (move-kit.ts) really runs as the old worker
// (its module imported in Node, its objects on fake storage like the apps'
// own), and importAppData from "durable-object" (do-import.ts, apps.ts)
// copies its objects into a deployed app's objects of the same binding:
// tables, rows (rowids, BLOBs, AUTOINCREMENT), indexes, storage keys with
// their types, the alarm; names by idFromName (any text), ids by
// idFromString, names the kit reports; pages and calls with a cursor; the
// final delta (onlyChanged); the checks on what the old worker sends; the
// token; the freeze; the secrets' handoff to one-time links; Cloudflare's
// listing of a namespace's objects.
// Run: npm run check:do-import (scripts/check.mjs bundles this).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fakeCompany, fakeStorage } from "./app-fakes";
import { moveKitSource, moveTokenError, MOVE_KIT_PATH } from "../src/capabilities/hosting/move-kit";
import { DO_IMPORT_LIMITS, checkSchema, exportBaseError, objectNameOf, objectRefs } from "../src/capabilities/hosting/do-import";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  // ONLY=<part of a name>: just those
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

const ORIGIN = "https://firmkit.test";
const OLD = "https://old.example.workers.dev";
const kitDir = mkdtempSync(join(tmpdir(), "op-kit-"));
writeFileSync(join(kitDir, "firmkit-move.mjs"), moveKitSource(ORIGIN));
const kit: any = await import(pathToFileURL(join(kitDir, "firmkit-move.mjs")).href);
const tokenFor = (secondsLeft = 172800, fill = "ab") => `fkm1.${Math.floor(Date.now() / 1000) + secondsLeft}.${fill.repeat(32)}`;
const TOKEN = tokenFor();

// ---------- The old worker: the kit wired in, objects on fake storage ----------

/** A Durable Object namespace of the old worker (class OldRoom) */
function oldNamespace(oldEnv: any, opts: { names?: boolean; nameOf?: (hex: string) => string | null } = {}) {
  const objects = new Map<string, { storage: any; fetch: (r: Request) => Promise<Response> }>();
  const hexOf = (n: string) => createHash("sha256").update("ns:" + n).digest("hex");
  const objectFor = (hex: string, name?: string) => {
    let o = objects.get(hex);
    if (!o) {
      const storage = fakeStorage();
      const ctx = { storage, id: { toString: () => hex, ...(opts.names && name ? { name } : {}) } };
      const nameOf = opts.nameOf ? async () => opts.nameOf!(hex) : undefined;
      o = {
        storage,
        // The class's fetch: the kit first, then the app's own answer
        fetch: async (request: Request) => (await kit.firmkitObject(ctx, oldEnv, request, nameOf)) || new Response("room " + new URL(request.url).pathname)
      };
      objects.set(hex, o);
    }
    return o;
  };
  return {
    objects,
    hexOf,
    byName: (n: string) => objectFor(hexOf(n), n),
    byId: (hex: string) => objectFor(hex),
    idFromName: (n: string) => ({ hex: hexOf(n), name: n, toString: () => hexOf(n) }),
    idFromString: (s: string) => {
      if (!/^[0-9a-f]{64}$/.test(s)) throw new Error("Invalid id");
      return { hex: s, toString: () => s };
    },
    get: (id: { hex: string; name?: string }) => ({ fetch: (input: any, init?: any) => objectFor(id.hex, id.name).fetch(new Request(input, init)) })
  };
}

/** The old worker's own data in lobby: tables (a ROWID one with BLOBs and
 *  AUTOINCREMENT, a WITHOUT ROWID one that refers to it), an index, a
 *  trigger, keys of several types, an alarm */
function fillLobby(storage: any, rows = 3) {
  storage.sql.exec("CREATE TABLE msgs (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL, data BLOB)");
  storage.sql.exec("CREATE INDEX msgs_body ON msgs (body)");
  storage.sql.exec("CREATE TABLE reads (user TEXT, msg INTEGER REFERENCES msgs (id), PRIMARY KEY (user, msg)) WITHOUT ROWID");
  storage.sql.exec("CREATE TABLE log (n INTEGER)");
  storage.sql.exec("CREATE TRIGGER msgs_log AFTER INSERT ON msgs BEGIN INSERT INTO log (n) VALUES (new.id); END");
  for (let i = 1; i <= rows; i++) storage.sql.exec("INSERT INTO msgs (body, data) VALUES (?, ?)", `hello ${i} ` + "x".repeat(150), new Uint8Array([i, 0, 255]).buffer);
  storage.sql.exec("DELETE FROM msgs WHERE id = 2");
  storage.sql.exec("INSERT INTO reads (user, msg) VALUES ('ann', 1), ('bob', 3)");
  storage.kv.set("joined", new Date("2026-01-02T03:04:05Z"));
  storage.kv.set("tags", new Map([["a", 1]]));
  storage.kv.set("raw", new Uint8Array([9, 8, 7]));
  storage.kv.set("config", { theme: "dark", n: 2n });
}

function oldWorker(o: { freeze?: string; token?: string; names?: boolean; nameOf?: (hex: string) => string | null } = {}) {
  const env: any = { FIRMKIT_EXPORT_TOKEN: o.token ?? TOKEN, API_SECRET: "s3cret-value-123", ...(o.freeze ? { FIRMKIT_FREEZE: o.freeze } : {}) };
  env.ROOMS = oldNamespace(env, o);
  const calls: string[] = [];
  const links: { url: string; body: string }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (u.origin === OLD) {
      calls.push(`${req.method} ${u.pathname}`);
      return (await kit.firmkitRoute(req, env)) || new Response("old app " + u.pathname);
    }
    // Firmkit's secret links, as the old worker calls them
    if (u.origin === ORIGIN && u.pathname.startsWith("/mcp/secret/")) {
      links.push({ url: req.url, body: await req.text() });
      return Response.json({ ok: true, name: "SAVED" });
    }
    return real(input, init);
  }) as typeof fetch;
  return { env, rooms: env.ROOMS as ReturnType<typeof oldNamespace>, calls, links, restore: () => (globalThis.fetch = real) };
}

// ---------- The app here: the same binding, a class that reads its data ----------

const NEW_APP = `import { DurableObject } from "cloudflare:workers";
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS made_by_constructor (x)");
  }
  async fetch(request) {
    const sql = this.ctx.storage.sql;
    const names = sql.exec("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_openpolsia_%' AND name NOT LIKE '_cf_%' ORDER BY name").toArray().map((r) => r.type + ":" + r.name);
    const has = (t) => names.includes("table:" + t);
    const msgs = has("msgs") ? sql.exec("SELECT id, body, hex(data) AS data FROM msgs ORDER BY id").toArray().map((r) => [r.id, r.body.slice(0, 7), r.data]) : [];
    const reads = has("reads") ? sql.exec("SELECT user, msg FROM reads ORDER BY user").toArray().map((r) => [r.user, r.msg]) : [];
    const kv = {};
    for (const [k, v] of await this.ctx.storage.list()) {
      kv[k] = v instanceof Date ? "date:" + v.toISOString() : v instanceof Map ? "map:" + JSON.stringify([...v]) : v instanceof Uint8Array ? "u8:" + [...v].join(",") : v && typeof v === "object" ? "obj:" + v.theme + ":" + typeof v.n : v;
    }
    let next = null;
    if (new URL(request.url).searchParams.get("insert") && has("msgs")) {
      next = sql.exec("INSERT INTO msgs (body) VALUES ('new one') RETURNING id").toArray()[0].id;
    }
    const log = has("log") ? sql.exec("SELECT COUNT(*) AS n FROM log").toArray()[0].n : null;
    return Response.json({ names, msgs, reads, kv, next, log });
  }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const id = url.searchParams.get("id");
    const stub = id ? env.ROOMS.get(env.ROOMS.idFromString(id)) : env.ROOMS.get(env.ROOMS.idFromName(url.searchParams.get("name")));
    return stub.fetch("https://x/dump" + url.search);
  }
};`;

const WRANGLER = 'name = "rooms"\nmain = "index.js"\n[[durable_objects.bindings]]\nname = "ROOMS"\nclass_name = "Room"\n\n[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["Room"]\n';

async function deployed() {
  const c = fakeCompany();
  c.write("apps/rooms/index.js", NEW_APP);
  c.write("apps/rooms/wrangler.toml", WRANGLER);
  const out = (await c.apps.deploy({ name: "rooms" }, "acme")) as any;
  assert.equal(out.error, undefined, out.error);
  const room = async (q: string) => {
    const r = await c.apps.serve("rooms", "preview", new Request(`https://rooms--acme.openpolsia.app/?${q}`));
    const text = await r.response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`not JSON (${r.response.status}): ${text.slice(0, 300)} ${r.error || ""}`);
    }
  };
  const { saveSecret } = await import("../src/platform/secrets");
  const secret = (name: string, value: string) => saveSecret(c.sql, "test-auth-secret", "c1", { name, value });
  return { c, room, secret, cleanup: () => c.cleanup() };
}

const base = { app: "rooms", env: "preview", binding: "ROOMS", from: "durable-object", exportUrl: OLD, origin: ORIGIN };

// ---------- The pieces ----------

await test("the pieces: object names as idFromName makes them here, the old worker's address, the lists, the schema's checks, the token", () => {
  assert.equal(objectNameOf("lobby"), "lobby");
  assert.match(objectNameOf("user@example.com"), /^n-[0-9a-f]{28}$/);
  assert.equal(objectNameOf("user@example.com"), objectNameOf("user@example.com"));
  assert.notEqual(objectNameOf("a@b.c"), objectNameOf("a@b.d"));
  assert.deepEqual(exportBaseError("https://x.example.workers.dev/"), { base: "https://x.example.workers.dev" });
  assert.deepEqual(exportBaseError("https://example.com/api/__firmkit/export"), { base: "https://example.com/api" });
  for (const bad of ["http://x.example.com", "https://u:p@x.example.com", "https://127.0.0.1", "https://localhost", "https://[::1]", "nope"]) assert.ok("error" in exportBaseError(bad), bad);
  assert.match((objectRefs([], []) as any).error, /Give the objects/);
  assert.match((objectRefs(["a"], ["b"]) as any).error, /not both/);
  assert.match((objectRefs(undefined, ["xyz"]) as any).error, /64 hex/);
  assert.deepEqual(objectRefs(["a", "a", "b"], undefined), [{ name: "a" }, { name: "b" }]);
  assert.match((objectRefs(Array.from({ length: DO_IMPORT_LIMITS.listObjects + 1 }, (_, i) => `o${i}`), undefined) as any).error, /At most/);
  const t = (name: string, sql: string) => ({ tables: [{ name, sql, cols: ["a"], rowid: true, rows: 0, bytes: 0 }], others: [], seq: [] });
  assert.ok(!("error" in checkSchema(t("a", 'CREATE TABLE a (x TEXT DEFAULT \';\')'))), "a ; inside quotes");
  assert.match((checkSchema(t("a", "CREATE TABLE a (x); DROP TABLE b")) as any).error, /one CREATE TABLE/);
  assert.match((checkSchema(t("_openpolsia_backups", "CREATE TABLE _openpolsia_backups (x)")) as any).error, /keeps/);
  assert.match((checkSchema(t("a", "INSERT INTO a VALUES (1)")) as any).error, /one CREATE TABLE/);
  assert.match((checkSchema({ tables: [], others: [{ type: "trigger", name: "t", sql: "CREATE TRIGGER t AFTER INSERT ON a BEGIN DELETE FROM _openpolsia_x; END" }], seq: [] }) as any).error, /isn't one CREATE TRIGGER/);
  assert.ok(!("error" in checkSchema({ tables: [], others: [{ type: "trigger", name: "t", sql: "CREATE TRIGGER t AFTER INSERT ON a BEGIN INSERT INTO b VALUES (1); END" }], seq: [] })));
  assert.equal(moveTokenError(TOKEN), null);
  assert.match(moveTokenError("sk_live_abc")!, /isn't a move kit token/);
  assert.match(moveTokenError(tokenFor(-10))!, /expired/);
  assert.match(moveTokenError(tokenFor(8 * 86400))!, /more than 7 days/);
  assert.match(moveKitSource(ORIGIN), /const FIRMKIT_ORIGIN = "https:\/\/firmkit\.test";/);
  assert.ok(MOVE_KIT_PATH.endsWith(".js"));
});

// ---------- The kit on the old worker ----------

await test("the kit: a wrong, missing, expired or over-long token gets 404 (as if there were no route); its own traffic passes; the freeze answers 503 to writes, or to everything", async () => {
  const post = (path: string, token: string | null, body: unknown = {}) =>
    fetch(OLD + path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  let w = oldWorker();
  try {
    assert.equal((await post("/__firmkit/export", null, { binding: "ROOMS", name: "lobby", op: "digest" })).status, 404);
    assert.equal((await post("/__firmkit/export", tokenFor(172800, "cd"), { binding: "ROOMS", name: "lobby", op: "digest" })).status, 404);
    assert.equal((await post("/__firmkit/export", TOKEN.slice(0, -1), { binding: "ROOMS", name: "lobby", op: "digest" })).status, 404);
    assert.equal((await fetch(OLD + "/__firmkit/export", { headers: { authorization: `Bearer ${TOKEN}` } })).status, 404, "GET");
    const ok = await post("/__firmkit/export", TOKEN, { binding: "ROOMS", name: "lobby", op: "digest" });
    assert.equal(ok.status, 200);
    assert.match((await ok.json()).digest, /^[0-9a-f]{16}$/);
    assert.match((await (await post("/__firmkit/export", TOKEN, { binding: "NOPE", name: "x", op: "digest" })).json()).error, /No Durable Object binding "NOPE".*ROOMS/);
    // A request the app forwards to an object as it came can't reach the kit without the token
    const forwarded = await w.rooms.get(w.rooms.idFromName("lobby")).fetch("https://old.example.workers.dev/__firmkit/object", { method: "POST", body: "{}" });
    assert.equal(forwarded.status, 404);
    assert.equal(await (await fetch(OLD + "/anything", { method: "POST" })).text(), "old app /anything");
  } finally {
    w.restore();
  }
  for (const [token, why] of [
    [tokenFor(-5), "expired"],
    [tokenFor(30 * 86400), "more than 7 days"],
    ["not-a-kit-token-but-long-enough", "another format"]
  ]) {
    w = oldWorker({ token });
    try {
      assert.equal((await post("/__firmkit/export", token, { binding: "ROOMS", name: "lobby", op: "digest" })).status, 404, why);
    } finally {
      w.restore();
    }
  }
  w = oldWorker({ freeze: "1" });
  try {
    const p = await fetch(OLD + "/save", { method: "POST" });
    assert.equal(p.status, 503);
    assert.equal(p.headers.get("retry-after"), "120");
    assert.equal(await (await fetch(OLD + "/page")).text(), "old app /page", "reads pass");
    assert.equal((await post("/__firmkit/export", TOKEN, { binding: "ROOMS", name: "lobby", op: "digest" })).status, 200, "the kit works while frozen");
  } finally {
    w.restore();
  }
  w = oldWorker({ freeze: "all" });
  try {
    assert.equal((await fetch(OLD + "/page")).status, 503);
  } finally {
    w.restore();
  }
});

await test("the kit's secrets: each value PUT straight to its one-time link on Firmkit's origin; another origin, a bad name, a missing value refused; the answer never has a value", async () => {
  const w = oldWorker();
  try {
    const link = (n: string) => `${ORIGIN}/mcp/secret/opsl_${n.repeat(43)}`;
    const res = await fetch(OLD + "/__firmkit/secrets", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        secrets: [
          { env: "API_SECRET", url: link("a") },
          { env: "API_SECRET", url: "https://evil.example/mcp/secret/opsl_" + "b".repeat(43) },
          { env: "API_SECRET", url: ORIGIN + "/other/opsl_" + "b".repeat(43) },
          { env: "NOT_SET", url: link("c") },
          { env: "bad name", url: link("d") }
        ]
      })
    });
    const text = await res.text();
    assert.ok(!text.includes("s3cret-value-123"), "no value in the answer");
    const out = JSON.parse(text);
    assert.deepEqual(
      out.results.map((r: any) => r.status),
      ["saved", "error", "error", "missing", "error"]
    );
    assert.match(out.results[1].error, /Only Firmkit's one-time secret links/);
    assert.deepEqual(w.links, [{ url: link("a"), body: "s3cret-value-123" }], "only the Firmkit link got the value");
    const denied = await fetch(OLD + "/__firmkit/secrets", { method: "POST", body: JSON.stringify({ secrets: [{ env: "API_SECRET", url: link("e") }] }) });
    assert.equal(denied.status, 404);
    assert.equal(w.links.length, 1);
  } finally {
    w.restore();
  }
});

// ---------- importAppData from "durable-object" ----------

await test("importAppData durable-object: without exportUrl the steps (the kit's address on this host, the token, the freeze); the binding, the address and the token checked before anything is sent", async () => {
  const t = await deployed();
  const w = oldWorker();
  try {
    const setup = (await t.c.apps.importAppData({ ...base, exportUrl: undefined })) as any;
    assert.equal(setup.class, "Room");
    assert.match(setup.setup[0], new RegExp(`curl -sS -o firmkit-move\\.js ${ORIGIN}/move-kit\\.js`));
    assert.ok(setup.setup.some((s: string) => /FIRMKIT_FREEZE/.test(s) && /onlyChanged/.test(s)));
    assert.match(setup.secrets, /uploadSecretLink \{"names"/);
    assert.match((await t.c.apps.importAppData({ ...base, binding: "NOPE", objects: ["lobby"] })).error as string, /no Durable Object binding "NOPE".*ROOMS \(class Room\)/);
    assert.match((await t.c.apps.importAppData({ ...base, exportUrl: "http://old.example.workers.dev", objects: ["lobby"] })).error as string, /https/);
    assert.match((await t.c.apps.importAppData({ ...base, objects: ["lobby"] })).error as string, /No secret FIRMKIT_EXPORT_TOKEN/);
    // Only a kit token is ever sent: another secret named as the token isn't
    await t.secret("STRIPE_LIKE_KEY", "sk_live_1234567890abcdef");
    assert.match((await t.c.apps.importAppData({ ...base, tokenSecret: "STRIPE_LIKE_KEY", objects: ["lobby"] })).error as string, /isn't a move kit token/);
    await t.secret("FIRMKIT_EXPORT_TOKEN", tokenFor(-60));
    assert.match((await t.c.apps.importAppData({ ...base, objects: ["lobby"] })).error as string, /expired/);
    assert.equal(w.calls.length, 0, "nothing sent to the old worker");
    // A kit token that differs from the old worker's: 404 there
    await t.secret("FIRMKIT_EXPORT_TOKEN", tokenFor(172800, "cd"));
    assert.match((await t.c.apps.importAppData({ ...base, objects: ["lobby"] })).error as string, /answered 404: the move kit isn't deployed there, or its FIRMKIT_EXPORT_TOKEN isn't the one here/);
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("importAppData durable-object: objects by name (any text) copied with their tables, rowids, BLOBs, AUTOINCREMENT, index, trigger, keys and alarm; the constructor's table replaced; the app reads them by idFromName", async () => {
  const t = await deployed();
  const w = oldWorker();
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    const lobby = w.rooms.byName("lobby").storage;
    fillLobby(lobby);
    const alarmAt = Date.now() + 3600_000;
    await lobby.setAlarm(alarmAt);
    const odd = "user@example.com/inbox";
    w.rooms.byName(odd).storage.kv.set("unread", 4);
    const out = (await t.c.apps.importAppData({ ...base, objects: ["lobby", odd, "never-used"] })) as any;
    assert.equal(out.error, undefined, out.error);
    assert.equal(out.imported, 3, JSON.stringify(out));
    assert.equal(out.done, true);
    assert.deepEqual(out.objects.map((o: any) => [o.object, o.as]), [["lobby", "lobby"], [odd, objectNameOf(odd)], ["never-used", "never-used"]]);
    assert.deepEqual([out.objects[0].rows, out.objects[0].keys], [2 + 2 + 3, 4], "rows of msgs, reads and log; four keys");
    const got = await t.room("name=lobby");
    assert.deepEqual(got.msgs, [[1, "hello 1", "0100FF"], [3, "hello 3", "0300FF"]]);
    assert.deepEqual(got.reads, [["ann", 1], ["bob", 3]]);
    assert.deepEqual(got.kv, { config: "obj:dark:bigint", joined: "date:2026-01-02T03:04:05.000Z", raw: "u8:9,8,7", tags: 'map:[["a",1]]' });
    assert.ok(got.names.includes("index:msgs_body") && got.names.includes("trigger:msgs_log"), got.names.join(","));
    // AUTOINCREMENT goes on after the old worker's last id (3, not 2), and the trigger fires for new rows only
    const after = await t.room("name=lobby&insert=1");
    assert.equal(after.next, 4);
    assert.equal(after.log, 4, "3 old log rows + the new one");
    assert.deepEqual((await t.room(`name=${encodeURIComponent(odd)}`)).kv, { unread: 4 });
    // The alarm, as it was set there
    const spec = await (t.c.apps as any).specFor(t.c.apps.app("rooms"), "preview", (t.c.apps as any).version(t.c.apps.app("rooms")!.preview_version), "Room", "lobby");
    const host = t.c.hosts.ns.get(`c1:rooms:preview:Room:lobby`);
    assert.equal(await host.alarmOp(spec, "get", null), alarmAt);
    // The old object's data is untouched
    assert.equal(lobby.sql.exec("SELECT COUNT(*) AS n FROM msgs").toArray()[0].n, 2);
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("importAppData durable-object: a large object over several pages and calls (cursor, the same list again); a bad cursor refused", async () => {
  const t = await deployed();
  const w = oldWorker();
  const saved = { ...DO_IMPORT_LIMITS };
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    fillLobby(w.rooms.byName("big").storage, 400);
    w.rooms.byName("small").storage.kv.set("k", "v");
    DO_IMPORT_LIMITS.pageBytes = 10_000;
    DO_IMPORT_LIMITS.callMs = 0;
    const objects = ["big", "small"];
    let out: any = await t.c.apps.importAppData({ ...base, objects });
    let calls = 1;
    const seen: any[] = [out];
    while (out.cursor) {
      assert.equal(out.error, undefined, out.error);
      out = await t.c.apps.importAppData({ ...base, objects, cursor: out.cursor });
      seen.push(out);
      calls++;
      assert.ok(calls < 200, "it ends");
    }
    assert.equal(out.done, true, JSON.stringify(out));
    assert.ok(calls > 5, `${calls} calls`);
    assert.ok(seen.some((s) => s.inProgress?.object === "big" && s.inProgress.rows > 0), "progress of the object in the middle");
    const imported = seen.flatMap((s) => s.objects || []);
    assert.deepEqual(imported.map((o: any) => o.object), ["big", "small"]);
    assert.equal(imported[0].rows, 399 + 2 + 400);
    const got = await t.room("name=big");
    assert.equal(got.msgs.length, 399);
    assert.equal(got.msgs.at(-1)[0], 400);
    assert.match((await t.c.apps.importAppData({ ...base, objects, cursor: "x" })).error as string, /cursor isn't one this tool gave/);
  } finally {
    Object.assign(DO_IMPORT_LIMITS, saved);
    w.restore();
    t.cleanup();
  }
});

await test("importAppData durable-object onlyChanged: the final delta copies only objects whose data changed since their last import (rows or keys)", async () => {
  const t = await deployed();
  const w = oldWorker({ freeze: "1" });
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    fillLobby(w.rooms.byName("lobby").storage);
    w.rooms.byName("quiet").storage.kv.set("k", "v");
    w.rooms.byName("keys").storage.kv.set("n", 1);
    const objects = ["lobby", "quiet", "keys"];
    assert.equal(((await t.c.apps.importAppData({ ...base, objects })) as any).imported, 3);
    const again = (await t.c.apps.importAppData({ ...base, objects, onlyChanged: true })) as any;
    assert.deepEqual([again.imported, again.unchanged], [0, 3]);
    w.rooms.byName("lobby").storage.sql.exec("UPDATE msgs SET body = 'edited' WHERE id = 1");
    w.rooms.byName("keys").storage.kv.set("n", 2);
    const delta = (await t.c.apps.importAppData({ ...base, objects, onlyChanged: true })) as any;
    assert.deepEqual([delta.imported, delta.unchanged], [2, 1], JSON.stringify(delta));
    assert.deepEqual(delta.objects.map((o: any) => o.object), ["lobby", "keys"]);
    assert.equal((await t.room("name=lobby")).msgs[0][1], "edited");
    assert.deepEqual((await t.room("name=keys")).kv, { n: 2 });
    // Without onlyChanged everything is copied again
    assert.equal(((await t.c.apps.importAppData({ ...base, objects })) as any).imported, 3);
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("importAppData durable-object by ids: under the name the kit reports (nameOf), else under the id, which idFromString reaches here", async () => {
  const t = await deployed();
  const w = oldWorker({ nameOf: (hex) => (hex.startsWith("a") ? "named-room" : null) });
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    const named = "a".repeat(64);
    const anon = "b".repeat(64);
    w.rooms.byId(named).storage.kv.set("who", "named");
    w.rooms.byId(anon).storage.kv.set("who", "anon");
    const out = (await t.c.apps.importAppData({ ...base, ids: [named, anon] })) as any;
    assert.deepEqual(out.objects.map((o: any) => o.as), ["named-room", anon], JSON.stringify(out));
    assert.deepEqual((await t.room("name=named-room")).kv, { who: "named" });
    assert.deepEqual((await t.room(`id=${anon}`)).kv, { who: "anon" });
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("importAppData durable-object: what the old worker sends is checked (a platform table name, a value that can't be copied) and that object fails, the others go on", async () => {
  const t = await deployed();
  const w = oldWorker();
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    w.rooms.byName("sneaky").storage.sql.exec("CREATE TABLE _openpolsia_backup_list (id TEXT)");
    const loop: any = { a: 1 };
    loop.self = loop;
    w.rooms.byName("odd-value").storage.kv.set("loop", loop);
    w.rooms.byName("fine").storage.kv.set("k", "v");
    const out = (await t.c.apps.importAppData({ ...base, objects: ["sneaky", "odd-value", "fine"] })) as any;
    assert.equal(out.imported, 1);
    assert.deepEqual(out.failed.map((f: any) => f.object), ["sneaky", "odd-value"]);
    assert.match(out.failed[0].error, /a table name the platform keeps/);
    assert.match(out.failed[1].error, /the key "loop" holds a value that refers to itself/);
    assert.match(out.next, /Fix what failed/);
    // A failed object isn't "unchanged" for the delta
    const delta = (await t.c.apps.importAppData({ ...base, objects: ["fine", "odd-value"], onlyChanged: true })) as any;
    assert.deepEqual([delta.unchanged, delta.failed.length], [1, 1]);
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("importAppData durable-object list: the namespace found by the old worker's name and class, the ids of objects with data, a page cursor; the Cloudflare token only to Cloudflare", async () => {
  const t = await deployed();
  const ACCOUNT = "f".repeat(32);
  const CF = "cf-scripts-read-token-123456";
  const real = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    seen.push(u.hostname);
    if (req.headers.get("authorization") !== `Bearer ${CF}`) return Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 403 });
    if (u.pathname === `/client/v4/accounts/${ACCOUNT}/workers/durable_objects/namespaces`) {
      return Response.json({ success: true, result: [{ id: "ns1", script: "other", class: "Room" }, { id: "ns2", script: "rooms", class: "Room" }] });
    }
    if (u.pathname === `/client/v4/accounts/${ACCOUNT}/workers/durable_objects/namespaces/ns2/objects`) {
      const first = !u.searchParams.get("cursor");
      return Response.json({
        success: true,
        result: first ? [{ id: "1".repeat(64), hasStoredData: true }, { id: "2".repeat(64), hasStoredData: false }] : [{ id: "3".repeat(64), hasStoredData: true }],
        result_info: { cursor: first ? "c2" : "" }
      });
    }
    return Response.json({ success: false, errors: [{ code: 7003, message: "no route" }] }, { status: 404 });
  }) as typeof fetch;
  try {
    const args = { app: "rooms", env: "preview", binding: "ROOMS", from: "durable-object", list: true, accountId: ACCOUNT, script: "rooms" };
    assert.match((await t.c.apps.importAppData(args)).error as string, /No secret CLOUDFLARE_IMPORT_TOKEN.*Workers Scripts > Read/);
    await t.secret("CLOUDFLARE_IMPORT_TOKEN", CF);
    const p1 = (await t.c.apps.importAppData(args)) as any;
    assert.deepEqual([p1.ids, p1.withoutData, p1.cursor], [["1".repeat(64)], 1, "c2"]);
    const p2 = (await t.c.apps.importAppData({ ...args, cursor: p1.cursor })) as any;
    assert.deepEqual([p2.ids, p2.done], [["3".repeat(64)], true]);
    assert.match((await t.c.apps.importAppData({ ...args, script: "gone" })).error as string, /no Durable Object namespace of class Room in the worker "gone"/);
    assert.ok(seen.every((h) => h === "api.cloudflare.com"));
    await t.secret("CLOUDFLARE_IMPORT_TOKEN", "wrong-token-1234567890");
    assert.match((await t.c.apps.importAppData(args)).error as string, /Cloudflare refused the token.*Workers Scripts Read/);
  } finally {
    globalThis.fetch = real;
    t.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
