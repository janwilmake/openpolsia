// Tests for moving an old Cloudflare Worker's Durable Object data and
// secrets here: the move kit (packages/firmkit-move) really runs as the old worker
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
import { fakeCompany, fakeStorage } from "./app-fakes";
import { moveKitVersionError, moveTokenCommand, moveTokenError, MOVE_COMPANY_HEADER, MOVE_KIT_VERSION_HEADER } from "../src/capabilities/hosting/move-kit";
// The package as founders install it (npm i firmkit-move): a change here
// that it doesn't follow (the token, the headers, the format) fails these tests
import * as firmkitMove from "../packages/firmkit-move/index.js";
import { DO_IMPORT_LIMITS, checkSchema, exportBaseError, idsOfNames, importObjects, objectNameOf, objectRefs } from "../src/capabilities/hosting/do-import";
import { ImportError } from "../src/capabilities/hosting/app-import";
import { APP_OBJECT_LIMITS } from "../src/capabilities/hosting/app-serve";
import { hasDefaultExport } from "../src/capabilities/hosting/app-runtime";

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

// Firmkit's own site: the kit sends secret values only there
const ORIGIN = "https://firmkit.cc";
const OLD = "https://old.example.workers.dev";
const kit: any = firmkitMove;
const tokenFor = (secondsLeft = 172800, fill = "ab", company = "c1", host = "old.example.workers.dev") => `fkm1.${Math.floor(Date.now() / 1000) + secondsLeft}.${company}.${host}.${fill.repeat(32)}`;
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
  const links: { url: string; body: string; company: string | null; version: string | null }[] = [];
  // version: the kit's answers say this format version instead
  const state: { version?: string } = {};
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (u.origin === OLD) {
      calls.push(`${req.method} ${u.pathname}`);
      const res: Response | null = await kit.firmkitRoute(req, env);
      if (res && state.version !== undefined) {
        const h = new Headers(res.headers);
        h.set(MOVE_KIT_VERSION_HEADER, state.version);
        return new Response(res.body, { status: res.status, headers: h });
      }
      return res || new Response("old app " + u.pathname);
    }
    // Firmkit's secret links, as the old worker calls them
    if (u.origin === ORIGIN && u.pathname.startsWith("/mcp/secret/")) {
      links.push({ url: req.url, body: await req.text(), company: req.headers.get(MOVE_COMPANY_HEADER), version: req.headers.get(MOVE_KIT_VERSION_HEADER) });
      return Response.json({ ok: true, name: "SAVED" });
    }
    return real(input, init);
  }) as typeof fetch;
  return { env, rooms: env.ROOMS as ReturnType<typeof oldNamespace>, calls, links, state, restore: () => (globalThis.fetch = real) };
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
    // Data of the app's own (a write the import didn't make)
    if (new URL(request.url).searchParams.get("put")) await this.ctx.storage.put("own", 1);
    // Schema the app makes in a request (not data)
    if (new URL(request.url).searchParams.get("ddl")) {
      sql.exec("CREATE TABLE IF NOT EXISTS made_by_request (x)");
      sql.exec("CREATE INDEX IF NOT EXISTS made_by_request_x ON made_by_request (x)");
    }
    const names = sql.exec("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_openpolsia_%' AND name NOT LIKE '_cf_%' ORDER BY name").toArray().map((r) => r.type + ":" + r.name);
    const has = (t) => names.includes("table:" + t);
    const msgs = has("msgs") ? sql.exec("SELECT id, body, hex(data) AS data FROM msgs ORDER BY id").toArray().map((r) => [r.id, r.body.slice(0, 7), r.data]) : [];
    const reads = has("reads") ? sql.exec("SELECT user, msg FROM reads ORDER BY user").toArray().map((r) => [r.user, r.msg]) : [];
    const kv = {};
    const kinds = {};
    for (const [k, v] of await this.ctx.storage.list()) {
      if (v && typeof v === "object") kinds[k] = [Object.getPrototypeOf(v) === Object.prototype, Object.prototype.hasOwnProperty.call(v, "__proto__"), (v.constructor && v.constructor.name) || null];
      kv[k] = v instanceof Date ? "date:" + v.toISOString() : v instanceof Map ? "map:" + JSON.stringify([...v]) : v instanceof Uint8Array ? "u8:" + [...v].join(",") : v && typeof v === "object" ? "obj:" + v.theme + ":" + typeof v.n : v;
    }
    let next = null;
    if (new URL(request.url).searchParams.get("insert") && has("msgs")) {
      next = sql.exec("INSERT INTO msgs (body) VALUES ('new one') RETURNING id").toArray()[0].id;
    }
    const log = has("log") ? sql.exec("SELECT COUNT(*) AS n FROM log").toArray()[0].n : null;
    return Response.json({ names, msgs, reads, kv, kinds, next, log, polluted: ({}).polluted ?? null });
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
  assert.equal(moveTokenError(TOKEN, "c1"), null);
  assert.match(moveTokenError("sk_live_abc", "c1")!, /isn't a move kit token/);
  assert.match(moveTokenError(tokenFor(-10), "c1")!, /expired/);
  assert.match(moveTokenError(tokenFor(8 * 86400), "c1")!, /more than 7 days/);
  assert.match(moveTokenError(tokenFor(3600, "ab", "c2"), "c1")!, /another company/);
  assert.equal(moveTokenError(TOKEN, "c1", "old.example.workers.dev"), null);
  assert.equal(moveTokenError(TOKEN, "c1", "OLD.example.workers.dev."), null, "host names compare as hosts");
  assert.match(moveTokenError(TOKEN, "c1", "collector.example.net")!, /is made for old\.example\.workers\.dev, and goes there only/);
  assert.match(moveTokenError(`fkm1.${Math.floor(Date.now() / 1000) + 3600}.c1.${"ab".repeat(32)}`, "c1")!, /isn't a move kit token/, "the format without a host");
  assert.match(moveTokenCommand("c1"), /printf 'fkm1\.%s\.c1\.%s\.%s' "\$\(\(.*\)\)" 'OLD_HOST' /);
  assert.match(moveTokenCommand("c1", "old.example.workers.dev"), /'old\.example\.workers\.dev'/);
  // The package and the platform agree: its format is read here, its
  // secret links are the platform's sites
  assert.equal(moveKitVersionError(kit.FIRMKIT_MOVE_VERSION), null, `firmkit-move ${kit.FIRMKIT_MOVE_VERSION}: a format the platform reads`);
  assert.equal(moveKitVersionError(null), null, "the kit served as /move-kit.js before the package (format 1)");
  assert.match(moveKitVersionError("2.0.0")!, /a kit format this platform doesn't read \(it reads 1\.x\): install firmkit-move@1/);
  assert.match(moveKitVersionError("banana")!, /doesn't read/);
  assert.deepEqual([...kit.FIRMKIT_ORIGINS], ["https://firmkit.ai", "https://firmkit.cc", "https://openpolsia.com"]);
});

await test("whole numbers of 2^53 and more (kit 1.6) are asked for as text only when the app's class runs a runtime that takes them (r45 on): not on r44, and again after the next deploy", async () => {
  const { c, secret, cleanup } = await deployed();
  const w = oldWorker();
  const asked: unknown[] = [];
  const old = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    if (req.url.startsWith(OLD)) {
      const body: any = await req.clone().json();
      if (body.op === "export") asked.push(body.exact);
    }
    return old(req);
  }) as typeof fetch;
  try {
    await secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    fillLobby(w.rooms.byName("lobby").storage);
    const run = async () => {
      asked.length = 0;
      const r = (await c.apps.importAppData({ ...base, objects: ["lobby"], replace: true })) as any;
      assert.equal(r.imported, 1, JSON.stringify(r));
      assert.ok(asked.length > 1);
      return [...new Set(asked)];
    };
    assert.deepEqual(await run(), [true]);
    c.sql.exec("UPDATE app_version SET runtime = 'r44' WHERE app = 'rooms'");
    c.apps.changed();
    assert.deepEqual(await run(), [false]);
    c.write("apps/rooms/index.js", NEW_APP + "\n// again");
    assert.equal(((await c.apps.deploy({ name: "rooms" }, "acme")) as any).error, undefined);
    assert.deepEqual(await run(), [true]);
  } finally {
    globalThis.fetch = old;
    w.restore();
    cleanup();
  }
});

await test("a wrangler bundle as it is: export { Room, worker_default as default } deploys (no edit), serves and takes the import", async () => {
  assert.equal(hasDefaultExport("export default { fetch() {} }"), true);
  assert.equal(hasDefaultExport("var worker_default = { fetch() {} };\nexport {\n  Counter,\n  worker_default as default\n};"), true);
  assert.equal(hasDefaultExport('export { default } from "./app.js";'), true);
  assert.equal(hasDefaultExport('export { default as App } from "./app.js";'), false, "re-exported under another name");
  assert.equal(hasDefaultExport("export { Room };"), false);
  const bundled = NEW_APP.replace("export class Room", "class Room").replace("export default {", "var worker_default = {") + "\nexport {\n  Room,\n  worker_default as default\n};\n";
  assert.doesNotMatch(bundled, /\bexport\s+default\b/);
  const c = fakeCompany();
  const w = oldWorker();
  try {
    c.write("apps/rooms/index.js", bundled);
    c.write("apps/rooms/wrangler.toml", WRANGLER);
    const out = (await c.apps.deploy({ name: "rooms" }, "acme")) as any;
    assert.equal(out.error, undefined, out.error);
    const { saveSecret } = await import("../src/platform/secrets");
    await saveSecret(c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: TOKEN });
    fillLobby(w.rooms.byName("lobby").storage);
    assert.equal(((await c.apps.importAppData({ ...base, objects: ["lobby"] })) as any).imported, 1);
    const r = await c.apps.serve("rooms", "preview", new Request("https://rooms--acme.openpolsia.app/?name=lobby"));
    const got = JSON.parse(await r.response.text());
    assert.deepEqual(got.msgs.map((m: any) => m[0]), [1, 3]);
  } finally {
    w.restore();
    c.cleanup();
  }
});

await test("the move's order: deployApp with openpolsia.json before its secrets exist (a preview, with a warning; never live), the steps, the secrets, the import into preview, promote, the import into production", async () => {
  const c = fakeCompany();
  const w = oldWorker();
  const { saveSecret } = await import("../src/platform/secrets");
  try {
    c.write("apps/rooms/index.js", NEW_APP);
    c.write("apps/rooms/wrangler.toml", WRANGLER);
    c.write("apps/rooms/openpolsia.json", JSON.stringify({ secrets: ["API_SECRET"] }));
    assert.match(((await c.apps.deploy({ name: "rooms", goLive: true }, "acme")) as any).error, /lists secrets that don't exist: API_SECRET.*a preview deploy without goLive goes ahead/);
    const out = (await c.apps.deploy({ name: "rooms" }, "acme")) as any;
    assert.equal(out.error, undefined, out.error);
    assert.deepEqual(out.secretsMissing, ["API_SECRET"]);
    assert.match(out.secretsWarning, /The preview runs without them.*move kit.*promoteApp waits until they all exist/);
    // The steps say the order, the second worker's token, the listing, the cleanup
    const steps = (await c.apps.importAppData({ ...base, exportUrl: undefined })) as any;
    assert.match(steps.order, /preview deploy goes ahead while the secrets.*the import into preview, promoteApp, the import into production/);
    assert.match(steps.setup[1], /A second old worker.*"tokenSecret": "FIRMKIT_EXPORT_TOKEN_2"/);
    assert.match(steps.setup[3], /Before the first import, list the objects.*Account > Workers Scripts > Read.*"Authentication error".*"objects" alone copies only the names given/);
    assert.match(steps.setup[5], /setupDomain.*move mode.*exportUrl.*FIRMKIT_FREEZE:1.*onlyChanged.*write on GET.*FIRMKIT_FREEZE_PATHS.*once more right before the switch/);
    assert.match(steps.setup[6], /echo y \| npx wrangler secret delete FIRMKIT_EXPORT_TOKEN.*without routes and custom_domains/);
    // Not live without its secrets
    assert.match((c.apps.promote("rooms", "acme") as any).error, /lists secrets that don't exist yet: API_SECRET\. The app can't go live/);
    // The secrets arrive (here: as the kit's handoff saves them), then the import
    await saveSecret(c.sql, "test-auth-secret", "c1", { name: "API_SECRET", value: "s3cret-value-123" });
    await saveSecret(c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: TOKEN });
    fillLobby(w.rooms.byName("lobby").storage);
    assert.equal(((await c.apps.importAppData({ ...base, objects: ["lobby"] })) as any).imported, 1);
    assert.match(((await c.apps.importAppData({ ...base, env: "production", objects: ["lobby"] })) as any).error, /has no live version with code: deploy and promote it first/);
    await c.apps.accountSecrets(true);
    const live = c.apps.promote("rooms", "acme") as any;
    assert.equal(live.error, undefined, live.error);
    assert.equal(live.live, true);
    assert.equal(((await c.apps.importAppData({ ...base, env: "production", objects: ["lobby"] })) as any).imported, 1);
    // A deploy with all its secrets: no warning
    c.write("apps/rooms/index.js", NEW_APP + "\n// v2");
    const again = (await c.apps.deploy({ name: "rooms" }, "acme")) as any;
    assert.equal(again.secretsMissing, undefined);
  } finally {
    w.restore();
    c.cleanup();
  }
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
    assert.deepEqual(w.links, [{ url: link("a"), body: "s3cret-value-123", company: "c1", version: kit.FIRMKIT_MOVE_VERSION }], "only the Firmkit link got the value, with the token's company and the kit's version");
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
    assert.match(setup.setup[0], /^In the old worker's repo: npm i firmkit-move \(or without npm: curl -fsSL https:\/\/raw\.githubusercontent\.com\/janwilmake\/openpolsia\/main\/packages\/firmkit-move\/index\.js -o src\/firmkit-move\.js.*\)\. Wire it in its entry file: import \{ withFirmkitMove, firmkitObject \} from "firmkit-move"; export default withFirmkitMove\(/);
    assert.match(setup.setup[0], /firmkitObject\(this\.ctx, this\.env, request\) first in the fetch of class Room/);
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
    // A kit format this platform doesn't read: refused before anything is written
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    w.state.version = "2.0.0";
    assert.match((await t.c.apps.importAppData({ ...base, objects: ["lobby"] })).error as string, /runs firmkit-move "2\.0\.0", a kit format this platform doesn't read \(it reads 1\.x\): install firmkit-move@1/);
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

await test("importAppData durable-object, the final delta after setupDomain: exportUrl may be this app's own domain while it waits in move mode (the old worker still serves it); a live one, another app's or company's, a bare domain or a catch-all zone served here are refused before anything is sent", async () => {
  const t = await deployed();
  const w = oldWorker({ freeze: "1" });
  // D1's domain rows for the host of the old worker (the token's host) and a few others
  const domains = new Map<string, any>();
  const aliases = new Map<string, any>();
  const catchalls = new Set<string>();
  const realPrepare = t.c.workerEnv.DB.prepare;
  t.c.workerEnv.DB.prepare = (q: string) => {
    if (/FROM custom_domain WHERE hostname/.test(q)) return { bind: (h: string) => ({ first: async () => domains.get(h) ?? null }) };
    if (/FROM domain_alias a/.test(q)) return { bind: (h: string) => ({ first: async () => aliases.get(h) ?? null }) };
    if (/FROM domain_catchall WHERE zone/.test(q)) return { bind: (z: string) => ({ first: async () => (catchalls.has(z) ? { 1: 1 } : null) }) };
    return realPrepare(q);
  };
  const HOST = "old.example.workers.dev";
  const run = async (extra: Record<string, unknown> = {}) => (await t.c.apps.importAppData({ ...base, objects: ["lobby"], ...extra })) as any;
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    fillLobby(w.rooms.byName("lobby").storage);
    // The first import: no domain connected yet
    assert.equal((await run()).imported, 1);
    // setupDomain in move mode: connected to this app, its record not changed yet
    domains.set(HOST, { company_id: "c1", app_name: "rooms", move: "waiting" });
    w.rooms.byName("lobby").storage.sql.exec("UPDATE msgs SET body = 'frozen!' WHERE id = 1");
    const delta = await run({ onlyChanged: true });
    assert.equal(delta.error, undefined, delta.error);
    assert.deepEqual([delta.imported, delta.objects.map((o: any) => o.object)], [1, ["lobby"]]);
    assert.equal((await t.room("name=lobby")).msgs[0][1], "frozen!");
    assert.equal((await run({ onlyChanged: true })).unchanged, 1, "nothing changed since");
    // Each of these is served by an app here: refused, nothing sent
    const cases: [string, () => void, RegExp][] = [
      ["switched (move done)", () => domains.set(HOST, { company_id: "c1", app_name: "rooms", move: "done" }), /is live here.*workers\.dev address/],
      ["live (an ordinary connect)", () => domains.set(HOST, { company_id: "c1", app_name: "rooms", move: null }), /is live here/],
      ["another app's, in move mode", () => domains.set(HOST, { company_id: "c1", app_name: "shop", move: "waiting" }), /a domain of the app shop here/],
      ["another company's, in move mode", () => domains.set(HOST, { company_id: "c2", app_name: "rooms", move: "waiting" }), /a domain of another company/],
      ["a bare domain of another company", () => aliases.set(HOST, { company_id: "c2", app_name: "rooms", move: "waiting" }), /served by an app on this platform/],
      ["a bare domain of this app, live", () => aliases.set(HOST, { company_id: "c1", app_name: "rooms", move: null }), /served by an app on this platform/],
      ["a zone with a catch-all", () => catchalls.add("example.workers.dev"), /served by an app on this platform/]
    ];
    for (const [what, set, error] of cases) {
      domains.clear();
      aliases.clear();
      catchalls.clear();
      set();
      const before = w.calls.length;
      assert.match((await run({ onlyChanged: true })).error ?? "", error, what);
      assert.equal(w.calls.length, before, `${what}: nothing sent`);
    }
    // A bare domain of this app in move mode: allowed like the address
    domains.clear();
    catchalls.clear();
    aliases.set(HOST, { company_id: "c1", app_name: "rooms", move: "waiting" });
    assert.equal((await run({ onlyChanged: true })).unchanged, 1);
    // D1 can't be read: refused, never let through
    aliases.clear();
    t.c.workerEnv.DB.prepare = () => ({ bind: () => ({ first: async () => { throw new Error("D1 down"); } }) });
    assert.match((await run({ onlyChanged: true })).error ?? "", /couldn't be checked against this platform's domains/);
  } finally {
    t.c.workerEnv.DB.prepare = realPrepare;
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
    // names (kit 1.5): an id that idFromName(name) makes there comes under that name
    const odd = "user:ann b";
    w.rooms.byName(odd).storage.kv.set("who", "ann");
    const byName = (await t.c.apps.importAppData({ ...base, ids: [w.rooms.hexOf(odd), anon], names: [odd, "nobody"], replace: true })) as any;
    assert.equal(byName.byName, 1, JSON.stringify(byName));
    assert.deepEqual(byName.objects.map((o: any) => o.object), [odd, anon]);
    assert.deepEqual((await t.room(`name=${encodeURIComponent(odd)}`)).kv, { who: "ann" });
    assert.match((await t.c.apps.importAppData({ ...base, objects: ["x"], names: ["x"] })).error as string, /objects are names already/);
    assert.match((await t.c.apps.importAppData({ ...base, names: ["x"] })).error as string, /names go with ids/);
    // A kit before 1.5 (op "ids" reaches the object without a name): named
    await assert.rejects(idsOfNames(async () => { throw new ImportError("The old worker: Give name or id."); }, ["a"]), /names need firmkit-move 1\.5 or later/);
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
    // A KV-only token: Cloudflare's "Authentication error" (also with a 400)
    if (req.headers.get("authorization") === "Bearer kv-only-token-1234567890") return Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 400 });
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
    assert.match((await t.c.apps.importAppData(args)).error as string, /Cloudflare refused the token.*Account > Workers Scripts > Read; a token with only KV or R2 read gets "Authentication error"/);
    await t.secret("CLOUDFLARE_IMPORT_TOKEN", "kv-only-token-1234567890");
    assert.match((await t.c.apps.importAppData(args)).error as string, /Cloudflare refused the token \(10000: Authentication error\).*Account > Workers Scripts > Read/);
  } finally {
    globalThis.fetch = real;
    t.cleanup();
  }
});

// ---------- The security review (PR #362): each finding, as an attack ----------

/** Any HTTPS server answering the kit's protocol (the old worker's address
 *  and answers are another party's input): a digest, the first page with
 *  `schema` (and `first`'s fields), then `pages(n)`; `bodies` has what it got */
function evilWorker(schema: any, pages: (n: number) => any, first: Record<string, unknown> = {}) {
  const real = globalThis.fetch;
  let n = 0;
  const bodies: any[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    if (new URL(req.url).origin !== OLD) return real(input, init);
    const b = await req.json();
    bodies.push(b);
    if (b.op === "digest") return Response.json({ ok: true, digest: "d" + Date.now() + Math.random(), name: null });
    if (!b.cursor) return Response.json({ ok: true, schema, cursor: { p: 0 }, alarm: null, ...first });
    n++;
    return Response.json({ ok: true, ...pages(n) });
  }) as typeof fetch;
  return { bodies, restore: () => (globalThis.fetch = real) };
}
const lowLimits = (o: { soft: number; total: number }) => {
  const saved = { ...APP_OBJECT_LIMITS.paid };
  Object.assign(APP_OBJECT_LIMITS.paid as any, o);
  return () => Object.assign(APP_OBJECT_LIMITS.paid as any, saved);
};
const objectBytes = (t: any, name: string) => Number(([...t.c.sql.exec("SELECT bytes FROM app_object WHERE app = 'rooms' AND name = ?", name)][0] as any)?.bytes ?? -1);
const tableIn = async (t: any, object: string, table: string) =>
  (await t.c.apps.queryDb({ name: "rooms", env: "preview", sql: `SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '${table}'`, className: "Room", objectName: object })) as any;
const GEN = "WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM c WHERE x<3000) SELECT randomblob(2000) FROM c";

await test("review 1: schema SQL that writes data (CREATE TABLE AS, a statement after a /* */ comment, a statement after a trigger's END, a statement that makes another object) is refused before anything is written", async () => {
  const cases: [string, any, RegExp][] = [
    ["CTAS", { tables: [{ name: "big", sql: "CREATE TABLE big AS " + GEN.replace("randomblob(2000)", "randomblob(2000) AS b"), cols: ["b"], rowid: true, rows: 0, bytes: 0 }], others: [], seq: [] }, /isn't one CREATE TABLE statement/],
    ["CTAS in parentheses", { tables: [{ name: "big", sql: "CREATE TABLE big AS (SELECT 1 AS b)", cols: ["b"], rowid: true, rows: 0, bytes: 0 }], others: [], seq: [] }, /isn't one CREATE TABLE statement/],
    ["comment-quote", { tables: [{ name: "a", sql: "CREATE TABLE a(b) /* ' */; INSERT INTO a " + GEN + "; -- '", cols: ["b"], rowid: true, rows: 0, bytes: 0 }], others: [], seq: [] }, /isn't one CREATE TABLE statement/],
    ["trigger-tail", { tables: [{ name: "a", sql: "CREATE TABLE a(b)", cols: ["b"], rowid: true, rows: 0, bytes: 0 }], others: [{ type: "trigger", name: "t", sql: "CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; END; INSERT INTO a " + GEN }], seq: [] }, /isn't one CREATE TRIGGER statement/],
    // Passes the text checks; the wrapper sees it make another table than its name
    ["another object", { tables: [{ name: "a", sql: "CREATE TABLE b (x)", cols: ["x"], rowid: true, rows: 0, bytes: 0 }], others: [], seq: [] }, /isn't one CREATE TABLE statement that makes just itself/]
  ];
  for (const [label, schema, why] of cases) {
    const t = await deployed();
    const e = evilWorker(schema, () => ({ rows: [], kv: [], cursor: null }));
    const usage: any[] = [];
    const u = (t.c.apps as any).usage;
    const orig = u.add.bind(u);
    u.add = (a: string, x: any) => (usage.push(x), orig(a, x));
    try {
      await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
      const out: any = await t.c.apps.importAppData({ ...base, objects: ["x1"] });
      assert.equal(out.imported, 0, label);
      assert.match(out.failed?.[0]?.error || "", why, `${label}: ${JSON.stringify(out)}`);
      for (const table of ["a", "b", "big"]) {
        const r = await tableIn(t, "x1", table);
        if (!r.error) assert.equal(r.rows?.[0]?.n ?? 0, 0, `${label}: no table ${table}`);
      }
      assert.ok(objectBytes(t, "x1") < 200_000, `${label}: ${objectBytes(t, "x1")} bytes`);
    } finally {
      e.restore();
      t.cleanup();
    }
  }
  // The text checks themselves: comments and strings read as SQLite reads them
  const one = (sql: string) => ({ tables: [{ name: "a", sql, cols: ["x"], rowid: true, rows: 0, bytes: 0 }], others: [], seq: [] });
  assert.ok(!("error" in checkSchema(one("CREATE TABLE a (x TEXT DEFAULT 'it''s; AS SELECT') /* a; comment */"))));
  assert.ok(!("error" in checkSchema(one("CREATE TABLE a (x INTEGER, y INTEGER GENERATED ALWAYS AS (x * 2))"))), "a generated column");
  assert.ok(!("error" in checkSchema({ tables: [], others: [{ type: "trigger", name: "t", sql: "CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE a SET x = CASE WHEN new.x > 1 THEN 1 ELSE 0 END; END;" }], seq: [] })), "CASE ... END inside");
  assert.match((checkSchema({ tables: [], others: [{ type: "trigger", name: "t", sql: "CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; END /* x */; DELETE FROM a" }], seq: [] }) as any).error, /isn't one CREATE TRIGGER/);
});

await test("review 2: storage keys (and rows) are measured here after every page, never the sizes the old worker declares: over the object's or the company's limit the object fails and is emptied again", async () => {
  const big = "x".repeat(100_000);
  for (const [label, limits, schemaBytes, why] of [
    ["the object's limit, 0 declared", { soft: 1_000_000, total: 50_000_000 }, 0, /grew to .* more than an object may hold/],
    ["the object's limit, a negative size declared", { soft: 1_000_000, total: 50_000_000 }, -1e12, /grew to .* more than an object may hold/],
    ["the company's total", { soft: 50_000_000, total: 1_000_000 }, 0, /would hold more than/]
  ] as const) {
    const t = await deployed();
    const restoreLimits = lowLimits(limits);
    const e = evilWorker({ tables: [{ name: "t", sql: "CREATE TABLE t (x)", cols: ["x"], rowid: true, rows: 0, bytes: schemaBytes }], others: [], seq: [] }, (n) => ({ rows: [], kv: Array.from({ length: 20 }, (_, i) => [`k${n}-${i}`, big]), cursor: n < 5 ? { p: n } : null }));
    try {
      await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
      const out: any = await t.c.apps.importAppData({ ...base, objects: ["x2"] });
      assert.equal(out.imported, 0, `${label}: ${JSON.stringify(out)}`);
      assert.match(out.failed?.[0]?.error || "", why, label);
      assert.match(out.failed[0].error, /removed again/);
      assert.ok(e.bodies.filter((b) => b.cursor).length <= 2, `${label}: stopped at the first page over it`);
      assert.ok(objectBytes(t, "x2") < 500_000, `${label}: emptied again (${objectBytes(t, "x2")} bytes)`);
    } finally {
      e.restore();
      restoreLimits();
      t.cleanup();
    }
  }
});

await test("review 3: data here is never replaced unasked: the app's writes since an import, data no import brought, an empty export over data; replace: true does it and the activity says what was emptied", async () => {
  const { mcpWriteNote } = await import("../src/mcp/mcp-tools");
  const t = await deployed();
  const w = oldWorker();
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    fillLobby(w.rooms.byName("lobby").storage);
    assert.equal(((await t.c.apps.importAppData({ ...base, objects: ["lobby"] })) as any).imported, 1);
    // Imported, untouched: a new import replaces it (no wipe of the app's own data)
    const clean: any = await t.c.apps.importAppData({ ...base, objects: ["lobby"] });
    assert.equal(clean.imported, 1, JSON.stringify(clean));
    // The app writes (after the switch); the same import again, by mistake
    await t.room("name=lobby&insert=1");
    const again: any = await t.c.apps.importAppData({ ...base, objects: ["lobby"] });
    assert.equal(again.imported, 0);
    assert.match(again.failed[0].error, /the app wrote to the object here since its last import: replace: true/);
    assert.deepEqual((await t.room("name=lobby")).msgs.map((m: any) => m[0]), [1, 3, 4], "the new row is still there");
    assert.equal(mcpWriteNote("importAppData", { ...base, objects: ["lobby"] }, again, false), null, "nothing changed");
    // A name the old worker never had (an empty export) over data here
    w.rooms.objects.clear();
    const empty: any = await t.c.apps.importAppData({ ...base, objects: ["lobby"], replace: false });
    assert.match(empty.failed[0].error, /the old worker has no data for this object, and the object here has data: check the name/);
    assert.equal((await t.room("name=lobby")).msgs.length, 3);
    // Data of the app's own, never imported
    await t.room("name=fresh&put=1");
    w.rooms.byName("fresh").storage.kv.set("old", 1);
    const own: any = await t.c.apps.importAppData({ ...base, objects: ["fresh"] });
    assert.match(own.failed[0].error, /the object here has data that wasn't imported: replace: true/);
    assert.deepEqual((await t.room("name=fresh")).kv, { own: 1 });
    // replace: true replaces, and says so
    const replaced: any = await t.c.apps.importAppData({ ...base, objects: ["fresh"], replace: true });
    assert.equal(replaced.imported, 1, JSON.stringify(replaced));
    assert.deepEqual(replaced.wiped, ["fresh"]);
    assert.deepEqual((await t.room("name=fresh")).kv, { old: 1 });
    assert.match(mcpWriteNote("importAppData", { ...base, objects: ["fresh"], replace: true }, replaced, false)!, /imported 1 Durable Object .*; emptied the data that object of `ROOMS` of `rooms` \(preview\) had \(`fresh`\)/);
    // Also when the call failed after emptying one
    assert.match(mcpWriteNote("importAppData", base, { error: "The old worker didn't answer", imported: 0, wiped: ["a", "b"] }, true)!, /emptied the data that 2 objects/);
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("review 4: onlyChanged never skips a stale copy: the digest is taken again after the copy and kept only when nothing changed there meanwhile", async () => {
  const t = await deployed();
  const w = oldWorker();
  const st = w.rooms.byName("q").storage;
  st.sql.exec("CREATE TABLE jobs (id INTEGER PRIMARY KEY, what TEXT)");
  const kitFetch = globalThis.fetch;
  let phase = 0;
  // A queue row added right after the digest (during the copy)
  globalThis.fetch = (async (input: any, init?: any) => {
    const res = await kitFetch(input, init);
    if (new URL(new Request(input, init).url).pathname === "/__firmkit/export" && phase === 0) {
      phase = 1;
      st.sql.exec("INSERT INTO jobs (what) VALUES ('charge card')");
    }
    return res;
  }) as typeof fetch;
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    const first: any = await t.c.apps.importAppData({ ...base, objects: ["q"] });
    assert.equal(first.imported, 1);
    assert.match(first.objects[0].note, /changed while it was copied/);
    // The old worker ran the job; its data is as at the first digest again
    st.sql.exec("DELETE FROM jobs");
    const delta: any = await t.c.apps.importAppData({ ...base, objects: ["q"], onlyChanged: true });
    assert.deepEqual([delta.imported, delta.unchanged], [1, undefined], JSON.stringify(delta));
    const r: any = await t.c.apps.queryDb({ name: "rooms", env: "preview", sql: "SELECT COUNT(*) AS n FROM jobs", className: "Room", objectName: "q" });
    assert.equal(r.rows[0].n, 0, "the job isn't run twice");
    // Now it is unchanged
    assert.equal(((await t.c.apps.importAppData({ ...base, objects: ["q"], onlyChanged: true })) as any).unchanged, 1);
  } finally {
    globalThis.fetch = kitFetch;
    w.restore();
    t.cleanup();
  }
});

await test("review 5: a large key stops a page inside it (the kit's cursor at the last key sent); an answer over the size fails only its object, the run goes on", async () => {
  const t = await deployed();
  const w = oldWorker();
  const saved = { ...DO_IMPORT_LIMITS };
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    const docs = w.rooms.byName("docs").storage;
    for (let i = 0; i < 130; i++) docs.kv.set("doc" + String(i).padStart(3, "0"), "y".repeat(110_000));
    w.rooms.byName("after").storage.kv.set("k", 1);
    const out: any = await t.c.apps.importAppData({ ...base, objects: ["docs", "after"] });
    assert.equal(out.error, undefined, out.error);
    assert.deepEqual(out.objects.map((o: any) => [o.object, o.keys]), [["docs", 130], ["after", 1]]);
    // One value larger than an answer may be: that object fails, the next one comes in
    DO_IMPORT_LIMITS.responseBytes = 100_000;
    w.rooms.byName("huge").storage.kv.set("v", "z".repeat(200_000));
    const next: any = await t.c.apps.importAppData({ ...base, objects: ["huge", "after"] });
    assert.equal(next.error, undefined, next.error);
    assert.deepEqual(next.failed.map((f: any) => f.object), ["huge"]);
    assert.match(next.failed[0].error, /larger than/);
    assert.deepEqual(next.objects.map((o: any) => o.object), ["after"]);
  } finally {
    Object.assign(DO_IMPORT_LIMITS, saved);
    w.restore();
    t.cleanup();
  }
});

await test("review 6: before the object here is emptied, its state says so (the last import's digest gone): onlyChanged can't skip an object left half-copied", async () => {
  const saves: any[] = [];
  const order: string[] = [];
  const port: any = {
    objectMax: 1e9,
    remote: async (b: any) =>
      b.op === "digest" ? { ok: true, digest: "same" } : !b.cursor ? { ok: true, schema: { tables: [], others: [], seq: [] }, hasKeys: true, cursor: { p: 1 } } : { ok: true, rows: [], kv: [], cursor: null },
    local: async (_target: string, body: any) => {
      order.push(`local:${body.phase}`);
      // The call dies with the begin (an eviction, a deploy)
      if (body.phase === "begin") throw new ImportError("gone");
      return { answer: { ok: true }, bytes: 0 };
    },
    done: async () => null,
    room: () => null,
    state: () => ({ state: null, lastDigest: "same", lastTarget: "o" }),
    save: (_ref: any, s: any) => (saves.push(JSON.parse(JSON.stringify(s))), order.push(`save:${s.phase}`)),
    wrote: () => {}
  };
  const r = await importObjects({ refs: [{ name: "o" }], onlyChanged: false, port, newRun: () => "run123456" });
  assert.match(r.error!, /gone/);
  assert.ok(order.indexOf("save:export") >= 0 && order.indexOf("save:export") < order.indexOf("local:begin"), order.join(" "));
  assert.equal(saves.find((s) => s.phase === "export").ec, undefined, "the first page again on resume");
  assert.equal(r.cursor, "0.run123456", "a cursor to go on from");
});

await test("usage: an import counts the rows the database says it wrote, also of a phase that failed or was removed again for its size", async () => {
  let last: any;
  const run = async (answers: Record<string, any>, bytes = 1) => {
    const wrote: number[] = [];
    const port: any = {
      objectMax: 1000,
      remote: async (b: any) =>
        b.op === "digest"
          ? { ok: true, digest: "d" }
          : !b.cursor
            ? { ok: true, schema: { tables: [{ name: "t", sql: "CREATE TABLE t (id TEXT PRIMARY KEY)", cols: ["id"], rowid: false, rows: 2, bytes: 10 }], others: [{ type: "index", name: "i", sql: "CREATE INDEX i ON t (id)" }], seq: [] }, cursor: { p: 1 } }
            : { ok: true, rows: [{ table: "t", cols: ["id"], rowid: false, rows: [["a"], ["b"]] }], kv: [["k", 1]], cursor: null },
      local: async (_t: string, b: any) => {
        // (undo: the begin that would empty it again)
        const a = answers[b.phase === "begin" && !("replace" in b && "emptySource" in b) ? "undo" : b.phase] || {};
        return a.error ? a : { answer: { ok: true, tables: { t: { rows: 2 } }, ...a }, bytes: b.phase === "rows" ? bytes : 1 };
      },
      done: async () => null,
      room: () => null,
      state: () => ({ state: null, lastDigest: null, lastTarget: null }),
      save: () => {},
      wrote: (n: number) => n && wrote.push(n)
    };
    const r = await importObjects({ refs: [{ name: "o" }], onlyChanged: false, port, newRun: () => "run123456" });
    last = r;
    return [wrote, r.failed.length];
  };
  assert.deepEqual(await run({ tables: { written: 3 }, rows: { rows: 2, written: 4 }, kv: { keys: 1, written: 1 }, finish: { written: 3 } }), [[3, 4, 1, 3, 3], 0]);
  assert.deepEqual(await run({ rows: { error: "UNIQUE", written: 200 } }), [[200], 1], "failed");
  assert.deepEqual(await run({ rows: { rows: 2, written: 4 } }, 5000), [[4], 1], "too large: removed again");
  assert.match(last.failed[0].error, /it grew to .*: what came in was removed again\.$/);
  // What the app wrote meanwhile is never removed, and the error doesn't say it was
  await run({ rows: { rows: 2 }, undo: { error: "the app wrote to the object here since its last import", kept: true } }, 5000);
  assert.match(last.failed[0].error, /it grew to .*: the app here wrote to it meanwhile, so nothing was removed/);
});

await test("usage: the rows a failed phase wrote reach the app's usage", async () => {
  const t = await deployed();
  const w = oldWorker();
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    const st = w.rooms.byName("bad").storage;
    st.sql.exec("CREATE TABLE t (n INTEGER CHECK (n < 5))");
    st.sql.exec("PRAGMA ignore_check_constraints = ON");
    for (const n of [1, 2, 3, 9]) st.sql.exec("INSERT INTO t VALUES (?)", n);
    const u = (t.c.apps as any).usage;
    const orig = u.add.bind(u);
    const written: number[] = [];
    u.add = (a: string, x: any) => (x.rows_written && written.push(x.rows_written), orig(a, x));
    const r: any = await t.c.apps.importAppData({ ...base, objects: ["bad"] });
    assert.match(r.failed?.[0]?.error || "", /CHECK/);
    // The table, then three rows before the one that failed
    assert.deepEqual(written.slice(0, 2), [3, 3], JSON.stringify(written));
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("review 7: a token goes to one host only (the one it was made for), and only a token of this company is used", async () => {
  const t = await deployed();
  const w = oldWorker();
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    w.rooms.byName("a").storage.kv.set("k", 1);
    assert.equal(((await t.c.apps.importAppData({ ...base, objects: ["a"] })) as any).imported, 1);
    const calls = w.calls.length;
    const other: any = await t.c.apps.importAppData({ ...base, exportUrl: "https://collector.example.net", objects: ["a"] });
    assert.match(other.error, /is made for old\.example\.workers\.dev, and goes there only/);
    assert.equal(w.calls.length, calls);
    await t.secret("FIRMKIT_EXPORT_TOKEN", tokenFor(3600, "ef", "c2"));
    assert.match(((await t.c.apps.importAppData({ ...base, objects: ["a"] })) as any).error, /a move token of another company/);
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("review 8: after an error of the old worker the answer has a cursor that goes on (the object in progress not emptied again); one import per app at a time; a state over 64 KB refused", async () => {
  const t = await deployed();
  const w = oldWorker();
  const saved = { ...DO_IMPORT_LIMITS };
  const kitFetch = globalThis.fetch;
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    fillLobby(w.rooms.byName("big").storage, 300);
    w.rooms.byName("first").storage.kv.set("k", 1);
    DO_IMPORT_LIMITS.pageBytes = 10_000;
    const sent: any[] = [];
    let down = false;
    let pages = 0;
    globalThis.fetch = (async (input: any, init?: any) => {
      const req = new Request(input, init);
      if (new URL(req.url).origin === OLD) {
        const b = await req.clone().json();
        sent.push(b);
        if (b.name === "big" && b.op === "export" && b.cursor && ++pages === 3) down = true;
        if (down) throw new TypeError("fetch failed");
      }
      return kitFetch(input, init);
    }) as typeof fetch;
    const out: any = await t.c.apps.importAppData({ ...base, objects: ["first", "big"] });
    assert.match(out.error, /didn't answer/);
    assert.match(out.cursor, /^1\./);
    assert.equal(out.imported, 1);
    down = false;
    const firstPages = sent.filter((b) => b.name === "big" && b.op === "export" && !b.cursor).length;
    let next: any = await t.c.apps.importAppData({ ...base, objects: ["first", "big"], cursor: out.cursor });
    for (let i = 0; next.cursor && i < 50; i++) next = await t.c.apps.importAppData({ ...base, objects: ["first", "big"], cursor: next.cursor });
    assert.equal(next.done, true, JSON.stringify(next));
    assert.equal(sent.filter((b) => b.name === "big" && b.op === "export" && !b.cursor).length, firstPages, "not begun again");
    assert.equal((await t.room("name=big")).msgs.length, 299);

    // Two at once: the second waits its turn
    globalThis.fetch = kitFetch;
    const [x, y]: any[] = await Promise.all([t.c.apps.importAppData({ ...base, objects: ["first"] }), t.c.apps.importAppData({ ...base, objects: ["first"] })]);
    assert.ok([x, y].some((o) => /An import into rooms is running/.test(o.error || "")), JSON.stringify([x, y]));
  } finally {
    globalThis.fetch = kitFetch;
    Object.assign(DO_IMPORT_LIMITS, saved);
    w.restore();
    t.cleanup();
  }
  // A cursor (or schema) too large to keep between calls: that object fails, nothing emptied for a schema
  const t2 = await deployed();
  const e = evilWorker({ tables: [], others: [], seq: [] }, () => ({ rows: [], kv: [["k", 1]], cursor: { junk: "j".repeat(100_000) } }), { hasKeys: true });
  try {
    await t2.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    const out: any = await t2.c.apps.importAppData({ ...base, objects: ["s"] });
    assert.match(out.failed?.[0]?.error || "", /more than the 64 KB kept between calls/, JSON.stringify(out));
    const many = Array.from({ length: 40 }, (_, i) => ({ type: "view", name: `v${i}`, sql: `CREATE VIEW v${i} AS SELECT '${"w".repeat(2000)}' AS x` }));
    e.restore();
    const e2 = evilWorker({ tables: [], others: many, seq: [] }, () => ({ rows: [], kv: [], cursor: null }));
    try {
      await t2.room("name=kept&put=1");
      const out2: any = await t2.c.apps.importAppData({ ...base, objects: ["kept"], replace: true });
      assert.match(out2.failed?.[0]?.error || "", /more than the 64 KB/, JSON.stringify(out2));
      assert.deepEqual((await t2.room("name=kept")).kv, { own: 1 }, "not emptied");
    } finally {
      e2.restore();
    }
  } finally {
    e.restore();
    t2.cleanup();
  }
});

await test("review 9: exportUrl never the platform's hosts, an app's host or a company's domain here (a trailing dot too); a tagged value names only typed arrays and never sets a prototype", async () => {
  for (const url of ["https://openpolsia.com", "https://acme.openpolsia.app", "https://x.firmkit.cloud.", "https://y.firmkit.dev", "https://firmkit.cc./x"]) {
    assert.ok("error" in exportBaseError(url), url);
  }
  assert.deepEqual(exportBaseError("https://old.example.workers.dev./"), { base: "https://old.example.workers.dev" });
  const t = await deployed();
  const realPrepare = t.c.workerEnv.DB.prepare;
  t.c.workerEnv.DB.prepare = (q: string) =>
    /FROM custom_domain WHERE hostname/.test(q) ? { bind: (h: string) => ({ first: async () => (h === "shop.example.com" ? { company_id: "c2", app_name: "shop", move: null } : null) }) } : realPrepare(q);
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    assert.match(((await t.c.apps.importAppData({ ...base, exportUrl: "https://shop.example.com", objects: ["a"] })) as any).error, /a domain of another company on this platform/);
  } finally {
    t.c.workerEnv.DB.prepare = realPrepare;
  }
  const e = evilWorker({ tables: [], others: [], seq: [] }, () => ({
    rows: [],
    kv: [
      ["fn", { $t: "Function", $b: Buffer.from("return 1").toString("base64") }],
      // An own "__proto__" key, as JSON.parse makes it
      ["proto", { $o: JSON.parse('{"__proto__": {"polluted": "yes"}, "a": 1}') }],
      ["u16", { $t: "Uint16Array", $b: Buffer.from([1, 0, 2, 0]).toString("base64") }]
    ],
    cursor: null
  }), { hasKeys: true });
  try {
    const out: any = await t.c.apps.importAppData({ ...base, objects: ["vals"] });
    assert.equal(out.imported, 1, JSON.stringify(out));
    const got = await t.room("name=vals");
    assert.equal(got.polluted, null);
    assert.deepEqual(got.kinds.fn, [false, false, "DataView"]);
    assert.deepEqual(got.kinds.proto, [true, true, "Object"]);
    assert.deepEqual(got.kinds.u16, [false, false, "Uint16Array"]);
  } finally {
    e.restore();
    t.cleanup();
  }
});

// ---------- The second review (PR #362, measured on workerd) ----------

await test("review2 1: the fake counts schema rows in rowsWritten as workerd does (CREATE TABLE 3, AUTOINCREMENT 4, VIEW 2, TRIGGER 1, INDEX 1 + its rows), never in total_changes(); honest CREATEs still import", async () => {
  const st = fakeStorage();
  const w = (q: string) => st.sql.exec(q).rowsWritten;
  const tc = () => st.sql.exec("SELECT total_changes() AS n").toArray()[0].n;
  assert.equal(w("CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b TEXT UNIQUE)"), 3);
  assert.equal(w("CREATE TABLE s (id INTEGER PRIMARY KEY AUTOINCREMENT, v)"), 4);
  assert.equal(w("CREATE TABLE IF NOT EXISTS t (x)"), 0);
  for (let i = 0; i < 5; i++) st.sql.exec("INSERT INTO t (a) VALUES (?)", `r${i}`);
  const before = tc();
  assert.equal(w("CREATE INDEX t_a ON t (a)"), 6);
  assert.equal(w("CREATE VIEW v AS SELECT * FROM t"), 2);
  assert.equal(w("CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END"), 1);
  assert.equal(tc(), before, "total_changes() doesn't move for schema");
  // The import with them (the first import test covers rows, index, trigger, AUTOINCREMENT)
  const t = await deployed();
  const old = oldWorker();
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    fillLobby(old.rooms.byName("lobby").storage);
    const out: any = await t.c.apps.importAppData({ ...base, objects: ["lobby"] });
    assert.equal(out.imported, 1, JSON.stringify(out));
  } finally {
    old.restore();
    t.cleanup();
  }
});

await test("review2 2: rows a script (runAppScript) changed after an import mark the object written: a new import asks for replace instead of wiping them", async () => {
  const t = await deployed();
  const w = oldWorker();
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    fillLobby(w.rooms.byName("lobby").storage);
    fillLobby(w.rooms.byName("quiet").storage);
    assert.equal(((await t.c.apps.importAppData({ ...base, objects: ["lobby", "quiet"] })) as any).imported, 2);
    // A read-only script changes nothing: no mark
    t.c.write("apps/rooms/scripts/look.sql", "SELECT COUNT(*) AS n FROM msgs;");
    assert.equal(((await t.c.apps.runScript({ app: "rooms", script: "scripts/look.sql", env: "preview", className: "Room", objectName: "quiet" }, "test", "acme")) as any).ok, true);
    t.c.write("apps/rooms/scripts/fix.sql", "INSERT INTO msgs (body) VALUES ('fixed by a script');");
    const run: any = await t.c.apps.runScript({ app: "rooms", script: "scripts/fix.sql", env: "preview", className: "Room", objectName: "lobby" }, "test", "acme");
    assert.equal(run.ok, true, JSON.stringify(run));
    const again: any = await t.c.apps.importAppData({ ...base, objects: ["lobby", "quiet"] });
    assert.deepEqual(again.objects.map((o: any) => o.object), ["quiet"], JSON.stringify(again));
    assert.match(again.failed[0].error, /the app wrote to the object here since its last import: replace: true/);
    assert.deepEqual(again.wiped, ["quiet"], "only the object the script left alone (its data was the last import's)");
    const rows: any = await t.c.apps.queryDb({ name: "rooms", env: "preview", sql: "SELECT body FROM msgs WHERE body = 'fixed by a script'", className: "Room", objectName: "lobby" });
    assert.equal(rows.rows.length, 1, "the script's row is kept");
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("review3 host: a token is made for one host and sent there only: a typo in exportUrl, or a server that answers as the kit, never gets it", async () => {
  const t = await deployed();
  const w = oldWorker();
  const kitFetch = globalThis.fetch;
  const elsewhere: string[] = [];
  // Other hosts answer as the kit would (ok), and note what they got
  globalThis.fetch = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    const host = new URL(req.url).hostname;
    if (host === "old.exmaple.workers.dev" || host === "evil.example.net") {
      elsewhere.push(host + " " + (req.headers.get("authorization") || ""));
      return Response.json({ ok: true, digest: "d", name: null });
    }
    return kitFetch(input, init);
  }) as typeof fetch;
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    w.rooms.byName("lobby").storage.kv.set("k", 1);
    for (const host of ["old.exmaple.workers.dev", "evil.example.net"]) {
      const r: any = await t.c.apps.importAppData({ ...base, exportUrl: `https://${host}`, objects: ["lobby"] });
      assert.match(r.error, /is made for old\.example\.workers\.dev, and goes there only/, host);
    }
    assert.deepEqual(elsewhere, [], "nothing was sent to another host");
    const right: any = await t.c.apps.importAppData({ ...base, objects: ["lobby"] });
    assert.equal(right.imported, 1, JSON.stringify(right));
    // Its host as the URL gives it (upper case, a trailing dot)
    assert.equal(((await t.c.apps.importAppData({ ...base, exportUrl: "https://OLD.example.workers.dev./", objects: ["lobby"] })) as any).error, undefined);
  } finally {
    globalThis.fetch = kitFetch;
    w.restore();
    t.cleanup();
  }
});

await test("review2 4: schema the app makes (its constructor after the import's restart, CREATE ... IF NOT EXISTS in a request) isn't a write: the final delta copies the object again without replace", async () => {
  const t = await deployed();
  const w = oldWorker({ freeze: "1" });
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    const lobby = w.rooms.byName("lobby").storage;
    fillLobby(lobby);
    assert.equal(((await t.c.apps.importAppData({ ...base, objects: ["lobby"] })) as any).imported, 1);
    // The restarted object's constructor makes made_by_constructor again (begin dropped it); a request makes a table and an index
    const got = await t.room("name=lobby&ddl=1");
    assert.ok(got.names.includes("table:made_by_constructor") && got.names.includes("table:made_by_request"), got.names.join(","));
    await t.room("name=lobby");
    lobby.sql.exec("UPDATE msgs SET body = 'edited' WHERE id = 1");
    const delta: any = await t.c.apps.importAppData({ ...base, objects: ["lobby"], onlyChanged: true });
    assert.equal(delta.imported, 1, JSON.stringify(delta));
    assert.deepEqual(delta.wiped, ["lobby"], "its data was the last import's, replaced");
    // A row the app changes still counts
    await t.room("name=lobby&insert=1");
    lobby.sql.exec("UPDATE msgs SET body = 'edited again' WHERE id = 1");
    const after: any = await t.c.apps.importAppData({ ...base, objects: ["lobby"], onlyChanged: true });
    assert.match(after.failed?.[0]?.error || "", /the app wrote to the object here/, JSON.stringify(after));
  } finally {
    w.restore();
    t.cleanup();
  }
});

const CTOR = 'ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS made_by_constructor (x)");';
/** The app with constructor setup of its own: seed rows, and a key put in
 *  a blockConcurrencyWhile after an await */
const SEEDING_APP = NEW_APP.replace(
  CTOR,
  CTOR +
    ` ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS settings (k PRIMARY KEY, v)"); ctx.storage.sql.exec("INSERT OR IGNORE INTO settings VALUES ('theme', 'light')");` +
    ` ctx.blockConcurrencyWhile(async () => { if (!(await ctx.storage.get("bootedAt"))) await ctx.storage.put("bootedAt", 1); });`
);

await test("review3 A: an honest first import into an object never served here goes in although its constructor stored rows and a key; an object the app served first still needs replace", async () => {
  const t = await deployed();
  const w = oldWorker();
  try {
    assert.ok(SEEDING_APP !== NEW_APP);
    t.c.write("apps/rooms/index.js", SEEDING_APP);
    assert.equal(((await t.c.apps.deploy({ name: "rooms" }, "acme")) as any).error, undefined);
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    fillLobby(w.rooms.byName("lobby").storage);
    fillLobby(w.rooms.byName("used").storage);
    const first: any = await t.c.apps.importAppData({ ...base, objects: ["lobby"] });
    assert.equal(first.imported, 1, JSON.stringify(first));
    assert.equal(first.wiped, undefined, "the constructor's seed isn't data the import replaced");
    const got = await t.room("name=lobby");
    assert.deepEqual(got.msgs.map((m: any) => m[0]), [1, 3]);
    // Served by the app before the import: its seed is the app's data
    await t.room("name=used");
    const used: any = await t.c.apps.importAppData({ ...base, objects: ["used"] });
    assert.match(used.failed?.[0]?.error || "", /has data that wasn't imported/, JSON.stringify(used));
    assert.equal(((await t.c.apps.importAppData({ ...base, objects: ["used"], replace: true })) as any).imported, 1);
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("review3 A: the wrapper takes fresh only from an instance that served nothing else and has no import mark", async () => {
  const t = await deployed();
  const w = oldWorker();
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    fillLobby(w.rooms.byName("lobby").storage);
    // Served: the app's own key
    await t.room("name=lobby&put=1");
    // As if the platform's record were missing: the instance says it served a request
    const apps = t.c.apps as any;
    const own = apps.importAppData.bind(apps);
    (apps.sql as any).exec("DELETE FROM app_object WHERE name = 'lobby'");
    const r: any = await own({ ...base, objects: ["lobby"] });
    assert.match(r.failed?.[0]?.error || r.error || "", /has data that wasn't imported/, JSON.stringify(r));
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("review3 B: setup in the constructor's blockConcurrencyWhile (after an await) isn't the app's write: the final delta goes in without replace", async () => {
  const t = await deployed();
  const w = oldWorker({ freeze: "1" });
  try {
    t.c.write("apps/rooms/index.js", SEEDING_APP);
    assert.equal(((await t.c.apps.deploy({ name: "rooms" }, "acme")) as any).error, undefined);
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    const lobby = w.rooms.byName("lobby").storage;
    fillLobby(lobby);
    assert.equal(((await t.c.apps.importAppData({ ...base, objects: ["lobby"] })) as any).imported, 1);
    // The restarted object: its constructor seeds again (begin emptied it), then a request reads
    const got = await t.room("name=lobby");
    assert.equal(got.kv.bootedAt, 1, JSON.stringify(got.kv));
    lobby.kv.set("n", 9);
    const delta: any = await t.c.apps.importAppData({ ...base, objects: ["lobby"], onlyChanged: true });
    assert.equal(delta.imported, 1, JSON.stringify(delta));
    // A put by a request still counts
    await t.room("name=lobby&put=1");
    lobby.kv.set("n", 10);
    const after: any = await t.c.apps.importAppData({ ...base, objects: ["lobby"], onlyChanged: true });
    assert.match(after.failed?.[0]?.error || "", /the app wrote to the object here/, JSON.stringify(after));
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("review3 hardening: at most 200 indexes, views and triggers; the rows an index's CREATE writes count as the app's usage", async () => {
  const many = { tables: [], others: Array.from({ length: DO_IMPORT_LIMITS.schemaObjects + 1 }, (_, i) => ({ type: "index", name: `i${i}`, sql: `CREATE INDEX i${i} ON a (x)` })), seq: [] };
  assert.match((checkSchema(many) as any).error, /more than 200/);
  assert.ok(!("error" in checkSchema({ ...many, others: many.others.slice(1) })));
  const t = await deployed();
  const w = oldWorker();
  const usage: number[] = [];
  const u = (t.c.apps as any).usage;
  const orig = u.add.bind(u);
  u.add = (a: string, x: any) => (usage.push(Number(x.rows_written) || 0), orig(a, x));
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    fillLobby(w.rooms.byName("lobby").storage, 300);
    const r: any = await t.c.apps.importAppData({ ...base, objects: ["lobby"] });
    assert.equal(r.imported, 1, JSON.stringify(r));
    const { rows, keys } = r.objects[0];
    const total = usage.reduce((a, b) => a + b, 0);
    // msgs_body over msgs' 299 rows, and the trigger
    assert.ok(total - rows - keys >= 300, `usage ${total}, rows ${rows}, keys ${keys}`);
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("review4 T3: an object the app served keeps a mark of it: without its platform record and after a restart, an import without replace is refused", async () => {
  const t = await deployed();
  const w = oldWorker();
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    fillLobby(w.rooms.byName("lobby").storage);
    // Served: the app's own key
    await t.room("name=lobby&put=1");
    // The platform's record gone, every instance restarted (nothing in memory)
    (t.c.apps as any).sql.exec("DELETE FROM app_object WHERE name = 'lobby'");
    for (const name of [...t.c.facets.running.keys()]) t.c.facets.facets.abort(name);
    const r: any = await t.c.apps.importAppData({ ...base, objects: ["lobby"] });
    assert.match(r.failed?.[0]?.error || r.error || "", /has data that wasn't imported/, JSON.stringify(r));
    assert.equal(r.wiped, undefined);
    assert.equal((await t.room("name=lobby")).kv.own, 1, "the app's data is kept");
  } finally {
    w.restore();
    t.cleanup();
  }
});

// ---------- Bulk jobs (import-jobs.ts): the alarm imports them all ----------

const runJobs = async (apps: any, most = 100) => {
  let steps = 0;
  while (apps.importJobNextAt() !== null && steps < most) {
    await apps.importJobTick(Number.MAX_SAFE_INTEGER);
    steps++;
  }
  return steps;
};

await test("importAppData durable-object bulk: by names, the alarm imports every object with all the checks; pages refused meanwhile; onlyChanged as a job; by Cloudflare's listing (ids with data), the tokens each to their own host", async () => {
  const t = await deployed();
  const w = oldWorker();
  const ACCOUNT = "f".repeat(32);
  const CF = "cf-scripts-read-token-123456";
  const withKit = globalThis.fetch;
  const seen: string[] = [];
  let nsLookups = 0;
  globalThis.fetch = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (u.hostname !== "api.cloudflare.com") {
      // The kit's token, never Cloudflare's, to the old worker
      if (u.origin === OLD) assert.ok(!JSON.stringify([...req.headers]).includes(CF));
      return withKit(input, init);
    }
    seen.push(req.headers.get("authorization") || "");
    if (u.pathname === `/client/v4/accounts/${ACCOUNT}/workers/durable_objects/namespaces`) {
      nsLookups++;
      return Response.json({ success: true, result: [{ id: "ns2", script: "rooms", class: "Room" }] });
    }
    if (u.pathname === `/client/v4/accounts/${ACCOUNT}/workers/durable_objects/namespaces/ns2/objects`) {
      const first = !u.searchParams.get("cursor");
      const ids = first ? ["a1", "a2"] : ["a3"];
      return Response.json({
        success: true,
        result: [...ids.map((n) => ({ id: w.rooms.hexOf(n), hasStoredData: true })), ...(first ? [{ id: "9".repeat(64), hasStoredData: false }] : [])],
        result_info: { cursor: first ? "c2" : "" }
      });
    }
    return Response.json({ success: false, errors: [{ code: 7003, message: "no route" }] }, { status: 404 });
  }) as typeof fetch;
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    const names = Array.from({ length: 30 }, (_, i) => `room-${i}`);
    for (const [i, n] of names.entries()) w.rooms.byName(n).storage.kv.set("n", i);
    assert.match((await t.c.apps.importAppData({ ...base, bulk: true, objects: names, ids: ["1".repeat(64)] })).error as string, /leave ids out/);
    const start = (await t.c.apps.importAppData({ ...base, bulk: true, objects: names })) as any;
    assert.equal(start.started, true, JSON.stringify(start));
    assert.match((await t.c.apps.importAppData({ ...base, objects: ["room-1"] })).error as string, /A bulk import into rooms \(preview, ROOMS\) is running/);
    await runJobs(t.c.apps);
    let job = ((await t.c.apps.importAppData({ app: "rooms", status: true })) as any).jobs[0];
    assert.deepEqual([job.status, job.done, job.listed, job.failed, job.kind], ["done", 30, 30, 0, "Durable Objects"], JSON.stringify(job));
    assert.deepEqual((await t.room("name=room-7")).kv, { n: 7 });
    // The final delta as a job: nothing changed but room-3
    w.rooms.byName("room-3").storage.kv.set("n", 333);
    await t.c.apps.importAppData({ ...base, bulk: true, objects: names, onlyChanged: true });
    await runJobs(t.c.apps);
    job = ((await t.c.apps.importAppData({ app: "rooms", status: true })) as any).jobs[0];
    assert.deepEqual([job.status, job.done, job.unchanged], ["done", 1, 29], JSON.stringify(job));
    assert.deepEqual((await t.room("name=room-3")).kv, { n: 333 });
    // By the listing: without objects, Cloudflare's ids of objects with data
    for (const n of ["a1", "a2", "a3"]) w.rooms.byName(n).storage.kv.set("from", n);
    assert.match((await t.c.apps.importAppData({ ...base, bulk: true })).error as string, /give accountId/);
    assert.match((await t.c.apps.importAppData({ ...base, bulk: true, accountId: ACCOUNT, script: "rooms" })).error as string, /No secret CLOUDFLARE_IMPORT_TOKEN.*Workers Scripts > Read/);
    await t.secret("CLOUDFLARE_IMPORT_TOKEN", CF);
    assert.equal(((await t.c.apps.importAppData({ ...base, bulk: true, accountId: ACCOUNT, script: "rooms" })) as any).started, true);
    await runJobs(t.c.apps);
    job = ((await t.c.apps.importAppData({ app: "rooms", status: true })) as any).jobs[0];
    assert.deepEqual([job.status, job.done, job.listed, job.skipped], ["done", 3, 3, 1], JSON.stringify(job));
    assert.equal(nsLookups, 1, "the namespace looked up once, kept for the next pages");
    assert.ok(seen.length && seen.every((h) => h === `Bearer ${CF}`), "only Cloudflare's token to Cloudflare");
    // The listing with names (kit 1.5): the ids they make there come under the name
    const before = w.calls.length;
    assert.equal(((await t.c.apps.importAppData({ ...base, bulk: true, accountId: ACCOUNT, script: "rooms", names: ["a1", "a3", "never"] })) as any).started, true);
    await runJobs(t.c.apps);
    job = ((await t.c.apps.importAppData({ app: "rooms", status: true })) as any).jobs[0];
    assert.deepEqual([job.status, job.done], ["done", 3], JSON.stringify(job));
    assert.deepEqual((await t.room("name=a1")).kv, { from: "a1" });
    assert.deepEqual((await t.room("name=a3")).kv, { from: "a3" });
    assert.deepEqual((await t.room("name=a2")).kv, {}, "a2 isn't one of the names: under its id");
    assert.deepEqual((await t.room(`id=${w.rooms.hexOf("a2")}`)).kv, { from: "a2" });
    assert.equal(w.calls.slice(before).filter((c) => c === "POST /__firmkit/export").length > 0, true);
    assert.ok(!JSON.stringify([...t.c.sql.exec("SELECT * FROM app_import_job")]).includes(TOKEN.slice(0, 20)) && !JSON.stringify([...t.c.sql.exec("SELECT * FROM app_import_job")]).includes(CF));
  } finally {
    globalThis.fetch = withKit;
    w.restore();
    t.cleanup();
  }
});

await test("importAppData durable-object bulk: the old worker unreachable is retried with a growing wait, then pauses the job; resumed, it goes on where it was", async () => {
  const t = await deployed();
  const w = oldWorker();
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    const names = Array.from({ length: 6 }, (_, i) => `r${i}`);
    for (const n of names) w.rooms.byName(n).storage.kv.set("x", n);
    const withKit = globalThis.fetch;
    let down = true;
    globalThis.fetch = (async (input: any, init?: any) => (down && new URL(new Request(input, init).url).origin === OLD ? Promise.reject(new Error("connection refused")) : withKit(input, init))) as typeof fetch;
    try {
      await t.c.apps.importAppData({ ...base, bulk: true, objects: names });
      const before = Date.now();
      await t.c.apps.importJobTick(Number.MAX_SAFE_INTEGER);
      const next = t.c.apps.importJobNextAt()!;
      assert.ok(next >= before + 1500, "a wait after an error");
      for (let i = 0; i < 10; i++) await t.c.apps.importJobTick(Number.MAX_SAFE_INTEGER);
      const job = ((await t.c.apps.importAppData({ app: "rooms", status: true })) as any).jobs[0];
      assert.equal(job.status, "paused");
      assert.match(job.lastError, /didn't answer.*8 times in a row/);
      down = false;
      assert.equal(((await t.c.apps.importAppData({ ...base, bulk: true, objects: names })) as any).resumed, true);
      await runJobs(t.c.apps);
      const done = ((await t.c.apps.importAppData({ app: "rooms", status: true })) as any).jobs[0];
      assert.deepEqual([done.status, done.done], ["done", 6], JSON.stringify(done));
      assert.deepEqual((await t.room("name=r5")).kv, { x: "r5" });
    } finally {
      globalThis.fetch = withKit;
    }
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("importAppData durable-object bulk: the old worker failing mid-object keeps that object's place (saved, not emptied again); a cancelled job names the objects copied in part", async () => {
  const t = await deployed();
  const w = oldWorker();
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    // big: several export pages (6 MB of rows); small: one
    const big = w.rooms.byName("big").storage;
    big.sql.exec("CREATE TABLE blobs (b BLOB)");
    big.sql.exec("INSERT INTO blobs " + GEN);
    w.rooms.byName("small").storage.kv.set("x", 1);
    const withKit = globalThis.fetch;
    let pages = 0;
    let down = false;
    globalThis.fetch = (async (input: any, init?: any) => {
      const req = new Request(input, init);
      if (new URL(req.url).origin === OLD) {
        const body = await req.clone().json().catch(() => ({}));
        // Only big's requests fail (small finishes beside it)
        if (down && body.name === "big") return Promise.reject(new Error("connection refused"));
        if (body.name === "big" && body.op === "export" && body.cursor && ++pages === 2) {
          down = true;
          return Promise.reject(new Error("connection refused"));
        }
      }
      return withKit(input, init);
    }) as typeof fetch;
    try {
      const start = (await t.c.apps.importAppData({ ...base, bulk: true, objects: ["big", "small"] })) as any;
      await t.c.apps.importJobTick(Number.MAX_SAFE_INTEGER);
      const row = [...t.c.sql.exec("SELECT state, last_error FROM app_import_job WHERE id = ?", start.job)][0] as any;
      const state = JSON.parse(row.state);
      assert.ok(state.doing["n:big"], `big keeps its place: ${row.state.slice(0, 200)}`);
      assert.match(row.last_error, /didn't answer/);
      const c = (await t.c.apps.importAppData({ app: "rooms", env: "preview", binding: "ROOMS", cancel: true })) as any;
      assert.deepEqual(c.halfCopied, ["big"], JSON.stringify(c));
      const job = ((await t.c.apps.importAppData({ app: "rooms", status: true })) as any).jobs[0];
      assert.deepEqual([job.status, job.halfCopied], ["cancelled", ["big"]]);
    } finally {
      globalThis.fetch = withKit;
    }
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("importAppData durable-object bulk: the company's storage full (the budget, #377) mid-job pauses it, no object counted as failed (one in progress is kept to do); lifted and resumed, every object comes", async () => {
  const t = await deployed();
  const w = oldWorker();
  const month = new Date().toISOString().slice(0, 7);
  const full = (on: boolean) => t.c.apps.usage.setStorageValue("storage_full", on ? month : "");
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    const names = Array.from({ length: 12 }, (_, i) => `s${i}`);
    for (const n of names) w.rooms.byName(n).storage.kv.set("x", n);
    const withKit = globalThis.fetch;
    let exports = 0;
    globalThis.fetch = (async (input: any, init?: any) => {
      const req = new Request(input, init);
      if (new URL(req.url).origin === OLD) {
        const body = await req.clone().json().catch(() => ({}));
        // Storage turns full while the fifth object is being copied
        if (body.op === "export" && ++exports === 5) full(true);
      }
      return withKit(input, init);
    }) as typeof fetch;
    try {
      const start = (await t.c.apps.importAppData({ ...base, bulk: true, objects: names })) as any;
      assert.equal(start.started, true, JSON.stringify(start));
      await runJobs(t.c.apps);
      let job = ((await t.c.apps.importAppData({ app: "rooms", status: true })) as any).jobs[0];
      assert.equal(job.status, "paused", JSON.stringify(job));
      assert.match(job.lastError, /storage can't grow this month/);
      assert.equal(job.failed, 0, "nothing counted as failed");
      assert.ok(job.done < 12, JSON.stringify(job));
      // Still full: a resume pauses again at once, nothing copied
      assert.equal(((await t.c.apps.importAppData({ ...base, bulk: true, objects: names })) as any).resumed, true);
      const before = job.done;
      await runJobs(t.c.apps);
      job = ((await t.c.apps.importAppData({ app: "rooms", status: true })) as any).jobs[0];
      assert.deepEqual([job.status, job.done, job.failed], ["paused", before, 0], JSON.stringify(job));
      assert.match(job.lastError, /Then resume: the same importAppData call with bulk: true/);
      // Lifted (a top-up): resumed, the rest comes
      full(false);
      assert.equal(((await t.c.apps.importAppData({ ...base, bulk: true, objects: names })) as any).resumed, true);
      await runJobs(t.c.apps);
      job = ((await t.c.apps.importAppData({ app: "rooms", status: true })) as any).jobs[0];
      assert.deepEqual([job.status, job.done, job.failed], ["done", 12, 0], JSON.stringify(job));
      for (const n of names) assert.deepEqual((await t.room(`name=${n}`)).kv, { x: n });
    } finally {
      globalThis.fetch = withKit;
    }
  } finally {
    full(false);
    w.restore();
    t.cleanup();
  }
});

await test("importAppData durable-object bulk: retryFailed takes every failed object of the job, a page at a time (more than one page)", async () => {
  const t = await deployed();
  const w = oldWorker();
  try {
    await t.secret("FIRMKIT_EXPORT_TOKEN", TOKEN);
    const names = Array.from({ length: 230 }, (_, i) => `f${i}`);
    for (const n of names) w.rooms.byName(n).storage.kv.set("x", n);
    const withKit = globalThis.fetch;
    let broken = true;
    globalThis.fetch = (async (input: any, init?: any) => {
      const req = new Request(input, init);
      if (broken && new URL(req.url).origin === OLD) {
        // Each object's own error (500 with the kit's JSON): it fails, the run goes on
        return Response.json({ ok: false, error: "nope" }, { status: 500, headers: { "x-firmkit-move-version": "1.2.0" } });
      }
      return withKit(input, init);
    }) as typeof fetch;
    try {
      await t.c.apps.importAppData({ ...base, bulk: true, objects: names });
      await runJobs(t.c.apps, 500);
      let job = ((await t.c.apps.importAppData({ app: "rooms", status: true })) as any).jobs[0];
      assert.deepEqual([job.status, job.failed], ["done-with-failures", 230], JSON.stringify(job).slice(0, 300));
      broken = false;
      const again = (await t.c.apps.importAppData({ app: "rooms", env: "preview", binding: "ROOMS", retryFailed: true })) as any;
      assert.deepEqual([again.started, again.retrying], [true, 230], JSON.stringify(again));
      await runJobs(t.c.apps, 500);
      job = ((await t.c.apps.importAppData({ app: "rooms", status: true })) as any).jobs[0];
      assert.deepEqual([job.status, job.done, job.failed, job.listed], ["done", 230, 0, 230], JSON.stringify(job).slice(0, 300));
      assert.deepEqual((await t.room("name=f229")).kv, { x: "f229" });
    } finally {
      globalThis.fetch = withKit;
    }
  } finally {
    w.restore();
    t.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
