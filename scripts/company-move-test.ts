// Checks for the move tool's app and its company halves (src/mcp/mcp-move.ts,
// src/capabilities/hosting/app-move.ts, src/platform/move-steps.ts, the
// wrapper's move operations in app-runtime.ts, AppHost's freeze):
// node scripts/check.mjs move-company. Two fake companies of one owner (the
// real CompanyApps, AppHosts and wrapper in Node, D1 on SQLite with every
// migration, an in-memory R2 bucket); each company DO's moveStep is the
// real runMoveStep, its arguments and answers copied as RPC copies them.
// Covered: an app with versions (rollback history), documents, a Durable
// Object's SQL rows (BLOBs too) and keys (a Date, a Map), a KV namespace,
// files (env.FILES), a secret (copied sealed; its value never in an
// answer), a cron, sign-ups; dryRun; name clashes; owner only; its own
// domain (refused without withDomains, moved with it); a failure on the way
// (the target's copy goes, the source runs and writes as before); an
// object's alarm (its own step, tried again) and a copy cut off (the object
// again from its start); the
// freeze (reads work, writes fail, then work again); the old copy in the
// source's trash; recorded in both companies' activity; the website as any
// app; another name there (as), also inside one company. The domain kind:
// scripts/domain-sales-test.ts; the repo kind: scripts/repo-import-test.ts.
// Payments along (withPayments, stripe-move.ts), Stripe faked: the dry run
// says what moves (open disputes and payment links staying are said);
// test and live accounts re-linked at the switch, the target's app keys
// made right then; a live event for the account then lands in the target
// and its app, also one stored just before; the source's keys stop; the
// history goes along (not the founder's own account's); undone with the
// switch and the events of meanwhile; refused for an app staying behind, a
// target with its own account, another owner, a builder's share, a
// client's account, other fees, no account, a handover or a new account
// during the move.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fakeCompany } from "./app-fakes";
// The second part first: its modules load in the order the worker needs
import "../src/late-part";
import { MoveOut } from "../src/capabilities/hosting/app-move";
import { runMoveTool, MOVE_SWITCH } from "../src/mcp/mcp-move";
import { analyticsSummary, applyHits, ensureAnalytics } from "../src/capabilities/analytics/analytics";
import { runMoveStep } from "../src/platform/move-steps";
import { saveSecret } from "../src/platform/secrets";
import { CompanyTrash } from "../src/platform/trash";
import { REPO_TABLE_SQL } from "../src/capabilities/git/repo-tables";
import { STATIC_SIGNUP_SQL } from "../src/capabilities/hosting/static-signups";
import { fanOutEvent, handleConnectWebhook, newApiKey, registerKey, resolveKey, stripeSignatureHeader } from "../src/capabilities/payments/stripe-connect";
import { seal } from "../src/platform/secrets";

const ROOT = process.env.OP_ROOT || process.cwd();
// No wait for the edge's host cache after a domain switch here
MOVE_SWITCH.waitMs = 0;
/** Objects of a fake company's AppHosts that are read-only for a move now */
const frozenHosts = (c: any) =>
  [...c.hosts.storages.values()].filter((st: any) => {
    try {
      return [...st.sql.exec("SELECT until FROM host_freeze WHERE id = 1")].some((r: any) => Number(r.until) > Date.now());
    } catch {
      return false;
    }
  }).length;
let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}

// ---------- D1 on Node's SQLite (every migration), R2 in memory ----------

function fakeD1(db: DatabaseSync) {
  const exec = (sql: string, args: any[]) => {
    const r = db.prepare(sql).run(...args);
    return { success: true, results: [], meta: { changes: Number(r.changes) } };
  };
  const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a);
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(sql, a.map(conv)),
    first: async (col?: string) => {
      const r = db.prepare(sql).get(...args) as any;
      return r ? (col ? r[col] : { ...r }) : null;
    },
    all: async () => ({ results: (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r })) }),
    run: async () => exec(sql, args),
    runNow: () => exec(sql, args)
  });
  // A batch is one transaction, as in D1
  const batch = async (list: any[]) => {
    db.exec("BEGIN");
    try {
      const out = list.map((s) => s.runNow());
      db.exec("COMMIT");
      return out;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
  return { prepare: (sql: string) => stmt(sql), batch, exec: async (q: string) => db.exec(q) } as unknown as D1Database;
}

function memoryR2() {
  const objects = new Map<string, { bytes: Uint8Array; contentType?: string; uploaded: Date }>();
  const meta = (key: string, o: { bytes: Uint8Array; contentType?: string; uploaded: Date }) => ({
    key,
    size: o.bytes.byteLength,
    uploaded: o.uploaded,
    etag: String(o.bytes.byteLength),
    httpEtag: `"${o.bytes.byteLength}"`,
    version: "v",
    httpMetadata: { contentType: o.contentType },
    customMetadata: {},
    writeHttpMetadata: (h: Headers) => o.contentType && h.set("content-type", o.contentType)
  });
  let tick = 0;
  return {
    objects,
    async head(key: string) {
      const o = objects.get(key);
      return o ? meta(key, o) : null;
    },
    async get(key: string) {
      const o = objects.get(key);
      if (!o) return null;
      const bytes = o.bytes.slice();
      return { ...meta(key, o), body: new Response(bytes).body, text: async () => new TextDecoder().decode(bytes), arrayBuffer: async () => bytes.buffer };
    },
    async put(key: string, value: any, opts?: { httpMetadata?: { contentType?: string } }) {
      const bytes = value instanceof Uint8Array ? value.slice() : typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(await new Response(value).arrayBuffer());
      objects.set(key, { bytes, contentType: opts?.httpMetadata?.contentType, uploaded: new Date(Date.now() + ++tick) });
      return meta(key, objects.get(key)!);
    },
    async list(o: { prefix?: string; cursor?: string; limit?: number; delimiter?: string } = {}) {
      const keys = [...objects.keys()].filter((k) => k.startsWith(o.prefix || "")).sort();
      const out: any[] = [];
      for (const k of keys) {
        if (o.cursor && k <= o.cursor) continue;
        if (out.length >= (o.limit || 1000)) return { objects: out, truncated: true, cursor: out[out.length - 1].key, delimitedPrefixes: [] };
        out.push(meta(k, objects.get(k)!));
      }
      return { objects: out, truncated: false, delimitedPrefixes: [] };
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    }
  };
}

// ---------- Two companies of one owner ----------

const SECRET_VALUE = "s3cret-value-0123456789";
const APP_JS = (version: string) => `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS note (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, data BLOB)");
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS note_text ON note (text)");
  }
  async fetch(request) {
    const url = new URL(request.url);
    const t = url.searchParams.get("t") || "";
    const sql = this.ctx.storage.sql;
    try {
      if (url.pathname === "/add") {
        sql.exec("INSERT INTO note (text, data) VALUES (?, ?)", t, new Uint8Array([1, 2, 3, t.length]));
        await this.ctx.storage.put("k:" + t, { at: new Date(0), m: new Map([["n", t.length]]) });
        await this.env.CACHE.put("c:" + t, "cached " + t);
        await this.env.FILES.put("f/" + t + ".txt", "file " + t);
        return Response.json({ ok: true });
      }
      if (url.pathname === "/alarm") {
        await this.ctx.storage.setAlarm(Number(url.searchParams.get("at")));
        return Response.json({ ok: true });
      }
      if (url.pathname === "/getalarm") return Response.json({ at: await this.ctx.storage.getAlarm() });
      if (url.pathname === "/list") {
        const k = await this.ctx.storage.get("k:a");
        const f = await this.env.FILES.get("f/a.txt");
        return Response.json({
          version: "${version}",
          notes: sql.exec("SELECT id, text, hex(data) AS d FROM note ORDER BY id").toArray(),
          keys: [...(await this.ctx.storage.list({ prefix: "k:" })).keys()],
          kDate: k ? k.at instanceof Date && k.at.getTime() === 0 : null,
          kMap: k ? k.m instanceof Map && k.m.get("n") : null,
          cache: await this.env.CACHE.get("c:a"),
          file: f ? await new Response(f.body).text() : null,
          secret: this.env.API_KEY === ${JSON.stringify(SECRET_VALUE)}
        });
      }
    } catch (e) {
      return Response.json({ error: String((e && e.message) || e) }, { status: 500 });
    }
    return new Response("not found", { status: 404 });
  }
  async scheduled() {
    this.ctx.storage.sql.exec("INSERT INTO note (text) VALUES ('cron')");
  }
}
export default { fetch: (request, env) => env.APP.get(env.APP.idFromName("main")).fetch(request) };
`;
const ALARM_AT = Date.now() + 3 * 3600_000;
const SETTINGS = JSON.stringify({ secrets: ["API_KEY"], kv: ["CACHE"], crons: [{ name: "tick", schedule: "0 * * * *" }] });

function world() {
  const db = new DatabaseSync(":memory:");
  const dir = join(ROOT, "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  const now = new Date().toISOString();
  db.exec(`
    INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'Ada', 'ada@acme.example', 1, '${now}', '${now}'), ('u2', 'Bob', 'bob@other.example', 1, '${now}', '${now}');
    INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c1', 'u1', 'Acme', 'acme', 'manual', '${now}', 1), ('c2', 'u1', 'Beta', 'beta', 'manual', '${now}', 1), ('c3', 'u2', 'Other', 'other', 'manual', '${now}', 1);
  `);
  const d1 = fakeD1(db);
  const r2 = memoryR2();
  const companies: Record<string, ReturnType<typeof fakeCompany>> = {};
  for (const id of ["c1", "c2"]) {
    const c = fakeCompany({ companyId: id });
    c.workerEnv.DB = d1;
    c.workerEnv.FILES = r2;
    companies[id] = c;
  }
  const copy = <T>(x: T): T => (x === undefined ? x : structuredClone(x));
  const notes: string[] = [];
  const steps: string[] = [];
  /** A step that fails (the failure tests): step name -> how often */
  const failing = new Map<string, number>();
  /** Steps before which the company slept: what it only had in memory is gone */
  const asleep = new Set<string>();
  /** Steps answered by the test (the repo steps: repos.ts has its own checks) */
  const stubs = new Map<string, (id: string, a: any) => unknown>();
  /** The company DO's step itself (a stub that lets it run) */
  const real = async (id: string, step: string, a: any) => {
    const c = companies[id];
    const { out } = await runMoveStep(
      {
        apps: c.apps,
        env: c.workerEnv,
        companyId: id,
        repoCtx: async () => {
          throw new Error("no repos here");
        }
      },
      step,
      copy(a)
    );
    return copy(out);
  };
  const COMPANY_DO = {
    idFromName: (n: string) => n,
    get: (id: string) => ({
      moveStep: async (companyId: string, step: string, a: any) => {
        steps.push(`${id}:${step}`);
        if (companyId !== id) return { error: "This step is for another company." };
        const stub = stubs.get(step);
        if (stub) return copy(await stub(id, copy(a)));
        const n = failing.get(step) || 0;
        if (n > 0) {
          failing.set(step, n - 1);
          return { error: `step ${step} failed (test)` };
        }
        const c = companies[id];
        if (asleep.has(step)) (c.apps as any).moveOut = new MoveOut((c.apps.moveOut as any).p);
        return real(id, step, a);
      },
      mcpAccountNote: async (what: string) => void notes.push(`${id}: ${what}`),
      // Stripe's events for the company's apps (company-do.ts /stripe/targets and /stripe/deliver)
      fetch: async (request: Request) => {
        const c = companies[id];
        const b = (await request.json()) as any;
        const path = new URL(request.url).pathname;
        if (path === "/stripe/targets") return Response.json({ targets: c ? c.apps.stripeWebhookTargets(b.mode === "live" ? "live" : "test", b.type) : [] });
        if (path === "/stripe/deliver") return Response.json(await c.apps.deliverStripeEvent(b.app, b.env === "production" ? "production" : "preview", b.payload, id === "c1" ? "acme" : "beta"));
        return new Response("not found", { status: 404 });
      }
    })
  };
  // OpenPolsia's Stripe keys (faked below: no network)
  const env = { DB: d1, FILES: r2, COMPANY_DO, BETTER_AUTH_SECRET: "test-auth-secret", STRIPE_TEST_SECRET_KEY: "sk_test_platform", STRIPE_CONNECT_LIVE_KEY: "sk_live_platform" } as any;
  const founder = (userId = "u1") => ({ grant: { id: "g1", user_id: userId, client_name: "Claude Code" }, sessionHash: null, company: null, origin: "https://openpolsia.com" }) as any;
  const move = async (a: Record<string, unknown>, userId = "u1") => {
    const r = await runMoveTool(env, founder(userId), { kind: "app", from: "acme", to: "beta", ...a });
    const text = (r as any).content[0].text as string;
    return { error: !!r.isError, body: JSON.parse(text), text };
  };
  const req = async (id: string, app: string, path: string, appEnv: "production" | "preview" = "production") => {
    const r = await companies[id].apps.serve(app, appEnv, new Request(`https://${app}--${id}.openpolsia.app${path}`));
    const text = await r.response.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: r.response.status, json, text, error: r.error };
  };
  const q = (sql: string, ...a: any[]) => (db.prepare(sql).all(...a) as any[]).map((r) => ({ ...r }));
  const cleanup = () => {
    for (const c of Object.values(companies)) c.cleanup();
  };
  return { db, d1, r2, companies, env, move, req, q, notes, steps, failing, asleep, stubs, real, cleanup };
}

/** The notes app in c1: two versions live (one to roll back to), a secret,
 *  data in its object, its KV and its files, a sign-up row. */
async function notesApp(w: ReturnType<typeof world>, name = "notes") {
  const c1 = w.companies.c1;
  const saved = await saveSecret(c1.sql, "test-auth-secret", "c1", { name: "API_KEY", value: SECRET_VALUE });
  assert.ok(!("error" in saved), JSON.stringify(saved));
  c1.write(`apps/${name}/openpolsia.json`, SETTINGS);
  c1.write(`apps/${name}/index.js`, APP_JS("v1"));
  const v1 = await c1.apps.deploy({ name, goLive: true }, "acme");
  assert.equal(v1.error, undefined, String(v1.error));
  c1.write(`apps/${name}/index.js`, APP_JS("v2"));
  const v2 = await c1.apps.deploy({ name, goLive: true }, "acme");
  assert.equal(v2.error, undefined, String(v2.error));
  for (const t of ["a", "bb"]) assert.deepEqual((await w.req("c1", name, `/add?t=${t}`)).json, { ok: true });
  assert.deepEqual((await w.req("c1", name, `/alarm?at=${ALARM_AT}`)).json, { ok: true });
  const listed = await w.req("c1", name, "/list");
  const before = listed.json;
  assert.ok(before, listed.status + " " + listed.text.slice(0, 300) + " " + listed.error);
  assert.equal(before.version, "v2", JSON.stringify(before));
  assert.equal(before.notes.length, 2);
  assert.equal(before.secret, true);
  assert.equal(before.cache, "cached a");
  assert.equal(before.file, "file a");
  for (const s of STATIC_SIGNUP_SQL) c1.sql.exec(s);
  c1.sql.exec("INSERT INTO static_signup (app, env, email, created_at) VALUES (?, 'production', 'x@example.com', ?)", name, new Date().toISOString());
  ensureAnalytics(c1.sql);
  applyHits(c1.sql, [{ app: name, env: "production", path: "/list", status: 200, agent: "human", view: true, at: Date.now() }]);
  return before;
}

await test("an app moves with everything: versions, documents, its object's rows and keys, KV, files, the secret (sealed, never shown), the cron, sign-ups; the old copy in the source's trash; both companies record it", async () => {
  const w = world();
  try {
    const before = await notesApp(w);
    const c1 = w.companies.c1;
    const c2 = w.companies.c2;
    const versions = [...c1.sql.exec("SELECT id FROM app_version WHERE app = 'notes'")].length;
    // dryRun: what moves and what stays; nothing changes
    const dry = await w.move({ name: "notes", dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.equal(dry.body.dryRun, true);
    const moves = dry.body.moves.join("\n");
    assert.match(moves, new RegExp(`notes \\(live\\) with ${versions} versions`));
    assert.match(moves, /documents in apps\/notes\//);
    assert.match(moves, /its data: \d+ Durable Objects?/);
    assert.match(moves, /files? \(/);
    assert.match(moves, /secrets API_KEY \(copied; values never shown\)/);
    assert.match(moves, /crons tick/);
    assert.match(moves, /1 sign-up/);
    assert.ok(c1.apps.list("acme").some((a: any) => a.name === "notes"));
    assert.equal(w.q(`SELECT COUNT(*) AS n FROM company_audit`)[0].n, 0, "a dry run isn't recorded");
    // The move
    const out = await w.move({ name: "notes" });
    assert.equal(out.error, false, out.text);
    assert.equal(out.body.moved, true);
    assert.ok(!out.text.includes(SECRET_VALUE), "a secret's value is never in an answer");
    assert.equal(typeof out.body.readOnlySeconds, "number");
    assert.match(out.body.oldCopy, /In acme's trash for 7 days \(trash id /);
    // In beta: the same data, version and secret
    const after = (await w.req("c2", "notes", "/list")).json;
    assert.deepEqual(after, before);
    assert.equal([...c2.sql.exec("SELECT id FROM app_version WHERE app = 'notes'")].length, versions, "every version (rollback history)");
    assert.ok([...c2.sql.exec("SELECT 1 FROM company_secret WHERE name = 'API_KEY'")].length);
    assert.equal(([...c2.sql.exec("SELECT COUNT(*) AS n FROM static_signup WHERE app = 'notes'")][0] as any).n, 1);
    assert.ok([...c2.sql.exec("SELECT 1 FROM document WHERE title = 'apps/notes/index.js'")].length, "its folder's documents");
    const numbers = analyticsSummary(c2.sql, "notes", "production", 7);
    assert.deepEqual([numbers.totals.views, numbers.pages], [1, [{ key: "/list", n: 1 }]], "its visits, with their pages");
    const row = [...c2.sql.exec("SELECT disabled_at, disabled_by FROM app WHERE name = 'notes'")][0] as any;
    assert.deepEqual({ ...row }, { disabled_at: null, disabled_by: null }, "turned on there");
    assert.ok(w.r2.objects.has("c2/apps/notes/production/f/a.txt"), [...w.r2.objects.keys()].join(", "));
    // The cron runs there, writing to the moved data
    const cron = [...c2.sql.exec("SELECT next_at FROM app_cron WHERE app = 'notes'")][0] as any;
    assert.ok(cron, "the cron is set up there");
    await c2.apps.runDueCrons(async () => true, Number(cron.next_at) + 500);
    await c2.hosts.settle();
    const notesThere = (await w.req("c2", "notes", "/list")).json.notes.map((n: any) => n.text);
    assert.deepEqual(notesThere, ["a", "bb", "cron"]);
    // New writes there work; the alarm is set there
    assert.deepEqual((await w.req("c2", "notes", "/add?t=c")).json, { ok: true });
    assert.deepEqual((await w.req("c2", "notes", "/getalarm")).json, { at: ALARM_AT });
    // Gone from acme, into its trash; its files stay until the trash is purged
    assert.ok(!c1.apps.list("acme").some((a: any) => a.name === "notes"));
    const trash = [...c1.sql.exec("SELECT kind, name, data FROM trash")] as any[];
    assert.ok(trash.some((t) => t.kind === "app" && t.name === "notes" && JSON.parse(t.data).movedTo === "beta"), JSON.stringify(trash));
    assert.ok(w.r2.objects.has("c1/apps/notes/production/f/a.txt"));
    // Both companies record it
    const audit = w.q(`SELECT company_id, action, ok, detail, via FROM company_audit ORDER BY company_id`);
    assert.deepEqual(
      audit.map((a) => [a.company_id, a.action, a.ok, a.via]),
      [
        ["c1", "move", 1, "Claude Code"],
        ["c2", "move", 1, "Claude Code"]
      ]
    );
    assert.match(audit[0].detail, /^app notes: acme -> beta$/);
    assert.deepEqual(w.notes, ["c1: moved app notes to Beta", "c2: moved app notes here from Acme"]);
  } finally {
    w.cleanup();
  }
});

await test("an app's own secret moves as the app's own, and leaves the old company (kept masked there): a later app of that name there doesn't get it", async () => {
  const w = world();
  try {
    await notesApp(w);
    const c1 = w.companies.c1;
    const c2 = w.companies.c2;
    assert.ok(!("error" in (await saveSecret(c1.sql, "test-auth-secret", "c1", { name: "API_KEY", value: SECRET_VALUE }, "app:notes"))));
    const out = await w.move({ name: "notes" });
    assert.equal(out.error, false, out.text);
    assert.equal(([...c2.sql.exec("SELECT COUNT(*) AS n FROM app_secret WHERE app = 'notes' AND name = 'API_KEY'")][0] as any).n, 1, "the app's own there");
    assert.equal(([...c1.sql.exec("SELECT COUNT(*) AS n FROM app_secret WHERE app = 'notes'")][0] as any).n, 0, "gone here");
    assert.equal(([...c1.sql.exec("SELECT COUNT(*) AS n FROM company_secret_retired WHERE app = 'notes'")][0] as any).n, 1, "kept masked here");
  } finally {
    w.cleanup();
  }
});

await test("refused: the same name in the target (never renamed), a company the founder doesn't own, the same company, an app that isn't there", async () => {
  const w = world();
  try {
    const c1 = w.companies.c1;
    const c2 = w.companies.c2;
    for (const c of [c1, c2]) {
      c.write("apps/dup/index.html", "<h1>dup</h1>");
      assert.equal((await c.apps.deploy({ name: "dup" }, "x")).error, undefined);
    }
    const dup = await w.move({ name: "dup" });
    assert.ok(dup.error);
    assert.match(dup.body.error, /beta already has an app named "dup"|already/);
    assert.ok(c1.apps.list("acme").some((a: any) => a.name === "dup"), "the source keeps it");
    assert.ok((await w.move({ name: "dup", to: "other" })).error, "someone else's company");
    assert.ok((await w.move({ name: "dup" }, "u2")).error, "not the founder's");
    assert.match((await w.move({ name: "dup", to: "acme" })).body.error, /same company/);
    assert.match((await w.move({ name: "nope" })).body.error, /No app named "nope"/);
    assert.match((await w.move({ name: "dup", withDomains: "yes", app: "x" })).body.error, /app is for kind "domain" only/);
    assert.match(JSON.parse((await runMoveTool(w.env, { grant: { user_id: "u1" } } as any, { kind: "file", name: "x", from: "acme", to: "beta" }) as any).content[0].text).error, /kind: "domain", "app", "repo"/);
  } finally {
    w.cleanup();
  }
});

await test("a failed move leaves the secrets the founder saved there before it; the ones it brought go", async () => {
  const w = world();
  try {
    const { c1, c2 } = w.companies;
    await notesApp(w);
    for (const [sql, id, name, app] of [[c1.sql, "c1", "API_KEY", "notes"], [c2.sql, "c2", "OTHER_KEY", "site"]] as const) {
      assert.ok(!("error" in (await saveSecret(sql, "test-auth-secret", id, { name, value: SECRET_VALUE }, `app:${app}`))));
    }
    const there = () => [...c2.sql.exec("SELECT name, value_enc FROM app_secret WHERE app = 'site'")];
    const before = there();
    assert.equal(before.length, 1);
    // Saved just before the move, by a clock that is ahead of the worker's
    c2.sql.exec("UPDATE app_secret SET created_at = ?1, updated_at = ?1 WHERE app = 'site'", new Date(Date.now() + 60_000).toISOString());
    for (const step of ["inSecrets", "outFreeze", "inEnable"]) {
      w.failing.set(step, 1);
      assert.match((await w.move({ name: "notes", as: "site" })).body.error, new RegExp(`step ${step} failed`));
      assert.deepEqual(there(), before, step);
    }
    // One cut off halfway, cleared by the next: also what was saved after it stays
    w.stubs.set("inAbort", () => ({ ok: true }));
    w.failing.set("inEnable", 1);
    assert.ok((await w.move({ name: "notes", as: "site" })).error);
    w.stubs.clear();
    assert.equal(there().length, 2);
    const long = new Date(Date.now() - 2 * 3600_000).toISOString();
    c2.sql.exec("UPDATE app SET created_at = ? WHERE name = 'site'", long);
    c2.sql.exec("UPDATE app_secret SET created_at = ? WHERE app = 'site' AND name = 'API_KEY'", long);
    assert.ok(!("error" in (await saveSecret(c2.sql, "test-auth-secret", "c2", { name: "LATER_KEY", value: SECRET_VALUE }, "app:site"))));
    w.failing.set("inSecrets", 1);
    assert.ok((await w.move({ name: "notes", as: "site" })).error);
    assert.deepEqual(there().map((s: any) => s.name).sort(), ["LATER_KEY", "OTHER_KEY"]);
  } finally {
    w.cleanup();
  }
});

await test("a failure on the way: the target's copy is deleted again (app, documents, secrets, files), the source runs and writes as before", async () => {
  const w = world();
  try {
    await notesApp(w);
    const c1 = w.companies.c1;
    const c2 = w.companies.c2;
    // The object's copy fails after its rows were copied
    w.failing.set("inEnable", 1);
    const out = await w.move({ name: "notes" });
    assert.ok(out.error);
    assert.match(out.body.error, /^Not moved: step inEnable failed \(test\) acme's notes is as it was \(writes work again\), and nothing of it is left in beta\.$/);
    assert.equal(w.steps.filter((s) => s === "c2:inAbort").length, 1);
    assert.ok(w.steps.includes("c1:outUnfreeze"));
    assert.ok(!c2.apps.list("beta").some((a: any) => a.name === "notes"));
    assert.equal([...c2.sql.exec("SELECT 1 FROM app WHERE name = 'notes'")].length, 0);
    assert.equal([...c2.sql.exec("SELECT 1 FROM document WHERE title LIKE 'apps/notes/%'")].length, 0, "its documents there go");
    for (const t of ["an_day", "an_dims"]) assert.equal([...c2.sql.exec(`SELECT 1 FROM ${t} WHERE app = 'notes'`)].length, 0, `its numbers there go (${t})`);
    assert.equal([...c2.sql.exec("SELECT 1 FROM company_secret WHERE name = 'API_KEY'")].length, 0, "the secret it added there goes");
    assert.ok(![...w.r2.objects.keys()].some((k) => k.startsWith("c2/apps/notes/")), "its files there are deleted");
    assert.ok(w.r2.objects.has("c1/apps/notes/production/f/a.txt"), "the source's stay");
    // The source as before: reads and writes
    assert.ok(c1.apps.list("acme").some((a: any) => a.name === "notes"));
    assert.deepEqual((await w.req("c1", "notes", "/add?t=ccc")).json, { ok: true });
    assert.equal((await w.req("c1", "notes", "/list")).json.notes.length, 3);
    assert.equal(w.q(`SELECT ok FROM company_audit WHERE company_id = 'c1'`)[0].ok, 0, "recorded as failed");
    // Once it works, it moves (the old files there replaced)
    w.failing.clear();
    const again = await w.move({ name: "notes" });
    assert.equal(again.error, false, again.text);
    assert.equal((await w.req("c2", "notes", "/list")).json.notes.length, 3);
  } finally {
    w.cleanup();
  }
});

await test("an object with an alarm: the alarm is set in a step of its own once that object's data is in (not in the switch's), tried again in a fresh step (Cloudflare's subrequest depth limit); a copy that stops on the way starts that object again (no row or key twice); one that keeps failing stops the move as before", async () => {
  const w = world();
  try {
    const before = await notesApp(w);
    const c2 = w.companies.c2;
    const DEPTH = "Subrequest depth limit exceeded. This request looped back into the Workers runtime too many times.";
    // The first alarm step fails as it did on Cloudflare, and the answer of
    // the first page of rows is lost after it was written there
    let alarmTries = 0;
    let rowsLost = 0;
    const enables: any[] = [];
    w.stubs.set("inAlarm", async (id, a) => (++alarmTries === 1 ? { error: `The alarm of ${a.object.cls} "${a.object.name}" couldn't be set here (${DEPTH})` } : w.real(id, "inAlarm", a)));
    w.stubs.set("inObject", async (id, a) => {
      const out = await w.real(id, "inObject", a);
      if (a.body.phase === "rows" && rowsLost++ === 0) throw new Error("Network connection lost.");
      return out;
    });
    let waits: any = null;
    w.stubs.set("inEnable", async (id, a) => {
      enables.push(a);
      // An alarm that fires before the switch comes back in seconds, not an hour
      const row = [...c2.sql.exec("SELECT created_at FROM app WHERE name = 'notes'")][0] as any;
      waits = await c2.apps.hostSpec("notes", "production", "App", "main", row.created_at);
      return w.real(id, "inEnable", a);
    });
    const out = await w.move({ name: "notes" });
    assert.equal(out.error, false, out.text);
    assert.equal(alarmTries, 2, "tried again in a fresh step");
    assert.equal(enables.length, 1);
    assert.equal(enables[0].alarms, undefined, "the switch sets no alarm");
    assert.deepEqual(waits, { wait: "The app is moving here.", ms: 30_000 });
    // Each object's alarm step comes after its data and before the switch
    const order = w.steps.filter((s) => /^c2:(inObject|inAlarm|inEnable)$/.test(s));
    const firstAlarm = order.indexOf("c2:inAlarm");
    assert.ok(firstAlarm > 0 && order.lastIndexOf("c2:inAlarm") < order.indexOf("c2:inEnable"), order.join(" "));
    assert.equal(order[firstAlarm - 1], "c2:inObject");
    // The data there as it was: no note or key twice
    assert.deepEqual((await w.req("c2", "notes", "/list")).json, before);
    assert.deepEqual((await w.req("c2", "notes", "/getalarm")).json, { at: ALARM_AT });
    assert.ok(rowsLost >= 2, "the object was copied again from its start");
  } finally {
    w.cleanup();
  }
  // An alarm that can't be set at all: nothing moves, the source writes again
  const w2 = world();
  try {
    await notesApp(w2);
    w2.failing.set("inAlarm", 3);
    const out = await w2.move({ name: "notes" });
    assert.ok(out.error);
    assert.match(out.body.error, /^Not moved: step inAlarm failed \(test\) acme's notes is as it was \(writes work again\), and nothing of it is left in beta\.$/);
    assert.equal(w2.steps.filter((s) => s === "c2:inAlarm").length, 3);
    assert.equal([...w2.companies.c2.sql.exec("SELECT 1 FROM app WHERE name = 'notes'")].length, 0);
    assert.deepEqual((await w2.req("c1", "notes", "/add?t=ccc")).json, { ok: true });
  } finally {
    w2.cleanup();
  }
});

await test("the switch fails (the old copy can't be put away): its domains point back at the old copy, the new one (turned on already) is deleted there, the old one writes again", async () => {
  const w = world();
  try {
    await notesApp(w);
    const c1 = w.companies.c1;
    const c2 = w.companies.c2;
    const now = new Date().toISOString();
    w.db
      .prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, status, token, cf_id, created_at, updated_at) VALUES ('notes.example.org', 'c1', 'notes', 'production', 'active', 't', 'cf_1', ?, ?)`)
      .run(now, now);
    w.failing.set("outFinish", 1);
    const out = await w.move({ name: "notes", withDomains: true });
    assert.ok(out.error);
    assert.match(out.body.error, /^Not moved: the old copy couldn't be put away \(step outFinish failed \(test\)\)\. acme's notes is as it was \(writes work again\), and nothing of it is left in beta\.$/);
    assert.deepEqual(w.q(`SELECT company_id, app_name FROM custom_domain WHERE hostname = 'notes.example.org'`), [{ company_id: "c1", app_name: "notes" }]);
    assert.equal([...c2.sql.exec("SELECT 1 FROM app WHERE name = 'notes'")].length, 0, "the copy there, turned on already, is gone");
    assert.equal([...c2.sql.exec("SELECT 1 FROM app_cron WHERE app = 'notes'")].length, 0, "and its crons");
    assert.ok(c1.apps.list("acme").some((a: any) => a.name === "notes"));
    assert.deepEqual((await w.req("c1", "notes", "/add?t=ccc")).json, { ok: true });
  } finally {
    w.cleanup();
  }
});

await test("a restore from the trash of a moved app brings the old copy back turned off (it never runs next to the new one)", async () => {
  const w = world();
  try {
    await notesApp(w);
    const c1 = w.companies.c1;
    const out = await w.move({ name: "notes" });
    assert.equal(out.error, false, out.text);
    // The old copy's object stays read-only after the switch (the edge may
    // still send a visitor there for a minute)
    assert.ok(frozenHosts(c1) >= 1, "the old copy's object is still read-only");
    const id = String(out.body.oldCopy.match(/trash id ([^,)]+)/)[1]);
    const r = (await new CompanyTrash(c1.sql, { app: c1.apps.trashHandler(() => "acme") }).restore(id)) as any;
    assert.ok(!r.error, JSON.stringify(r));
    assert.match(r.note, /turned off \(the app runs in beta\)/);
    const row = [...c1.sql.exec("SELECT disabled_at, disabled_by FROM app WHERE name = 'notes'")][0] as any;
    assert.ok(row.disabled_at);
    assert.equal(row.disabled_by, "founder");
    assert.equal(frozenHosts(c1), 0, "restored: its objects write again");
  } finally {
    w.cleanup();
  }
});

await test("the freeze: while its data is copied the app reads but can't write; after, it writes again; deploys of a moving app wait", async () => {
  const w = world();
  try {
    await notesApp(w);
    const c1 = w.companies.c1;
    const a = [...c1.sql.exec("SELECT created_at FROM app WHERE name = 'notes'")][0] as any;
    const plan = c1.apps.moveOut.plan("notes") as any;
    assert.match(String((c1.apps.moveOut as any).hold("notes", a.created_at, "other").error), /changed since the plan/);
    assert.match(String((await c1.apps.moveOut.freeze("notes", a.created_at, plan.fingerprint) as any).error), /isn't held/);
    assert.ok(!("error" in c1.apps.moveOut.hold("notes", a.created_at, plan.fingerprint)));
    // Held: no deploys (from the start of the copy)
    assert.match(String((await c1.apps.deploy({ name: "notes", goLive: true }, "acme")).error), /moving/i);
    const fz = await c1.apps.moveOut.freeze("notes", a.created_at, plan.fingerprint);
    assert.ok(!("error" in fz), JSON.stringify(fz));
    assert.equal((await w.req("c1", "notes", "/list")).json.notes.length, 2, "reads work");
    const write = await w.req("c1", "notes", "/add?t=zz");
    assert.equal(write.status, 500);
    assert.match(write.json.error, /read-only|read only|write/i);
    assert.match(String((await c1.apps.deploy({ name: "notes", goLive: true }, "acme")).error), /moving/i);
    await c1.apps.moveOut.unfreeze("notes");
    assert.deepEqual((await w.req("c1", "notes", "/add?t=zz")).json, { ok: true });
    assert.equal((await w.req("c1", "notes", "/list")).json.notes.length, 3);
    // A document edited during the copy: the freeze (and the switch) see it
    assert.ok(!("error" in c1.apps.moveOut.hold("notes", a.created_at, plan.fingerprint)));
    c1.write("apps/notes/README.md", "edited during the copy");
    assert.match(String((await c1.apps.moveOut.freeze("notes", a.created_at, plan.fingerprint) as any).error), /changed during the copy/);
    assert.deepEqual((await w.req("c1", "notes", "/add?t=yy")).json, { ok: true }, "unfrozen again");
  } finally {
    w.cleanup();
  }
});

await test("the old company sleeps while the move waits (nothing to do for seconds): the app is still held, and moves", async () => {
  const w = world();
  try {
    await notesApp(w);
    for (const step of ["outFreeze", "outObject", "outFinish"]) w.asleep.add(step);
    const out = await w.move({ name: "notes" });
    assert.ok(!out.error, out.text);
    assert.equal((await w.req("c2", "notes", "/list")).json.notes.length, 2);
    assert.deepEqual([...w.companies.c1.sql.exec("SELECT app FROM app_move_out")], [], "nothing held after it");
  } finally {
    w.cleanup();
  }
});

await test("its own domain: refused without withDomains (with the exact calls); with it, the address points at the new company at the switch", async () => {
  const w = world();
  try {
    await notesApp(w);
    const now = new Date().toISOString();
    w.db
      .prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, status, token, cf_id, created_at, updated_at) VALUES ('notes.example.org', 'c1', 'notes', 'production', 'active', 't', 'cf_1', ?, ?)`)
      .run(now, now);
    const no = await w.move({ name: "notes" });
    assert.ok(no.error);
    assert.match(no.body.error, /notes serves notes\.example\.org in acme\. Move it with its domains: the same call with withDomains: true/);
    assert.deepEqual(no.body.domains, ["notes.example.org"]);
    const dry = await w.move({ name: "notes", withDomains: true, dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.ok(dry.body.moves.some((m: string) => /^notes\.example\.org \(switches with the app\)$/.test(m)));
    const out = await w.move({ name: "notes", withDomains: true });
    assert.equal(out.error, false, out.text);
    assert.deepEqual(w.q(`SELECT company_id, app_name, cf_id FROM custom_domain WHERE hostname = 'notes.example.org'`), [{ company_id: "c2", app_name: "notes", cf_id: "cf_1" }]);
  } finally {
    w.cleanup();
  }
});

await test("an app with two hostnames (an app has several, like a Worker's custom domains): both move with it at the switch, each with its Cloudflare hostname; its main address stays main", async () => {
  const w = world();
  try {
    await notesApp(w);
    const now = new Date().toISOString();
    const later = new Date(Date.now() + 1000).toISOString();
    const ins = w.db.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, status, token, cf_id, created_at, updated_at, is_primary) VALUES (?, 'c1', 'notes', 'production', 'active', 't', ?, ?, ?, ?)`);
    ins.run("notes.example.org", "cf_1", now, now, 1);
    ins.run("api.notes.example.org", "cf_2", later, later, null);
    const no = await w.move({ name: "notes" });
    assert.match(no.body.error, /notes serves api\.notes\.example\.org, notes\.example\.org in acme/);
    const dry = await w.move({ name: "notes", withDomains: true, dryRun: true });
    assert.equal(dry.error, false, dry.text);
    for (const h of ["notes.example.org", "api.notes.example.org"]) assert.ok(dry.body.moves.includes(`${h} (switches with the app)`), h);
    const out = await w.move({ name: "notes", withDomains: true });
    assert.equal(out.error, false, out.text);
    assert.deepEqual(w.q(`SELECT hostname, company_id, app_name, cf_id, is_primary FROM custom_domain ORDER BY hostname`), [
      { hostname: "api.notes.example.org", company_id: "c2", app_name: "notes", cf_id: "cf_2", is_primary: null },
      { hostname: "notes.example.org", company_id: "c2", app_name: "notes", cf_id: "cf_1", is_primary: 1 }
    ]);
  } finally {
    w.cleanup();
  }
});

// ---------- The website moves like any app; another name there (as) ----------

/** A static website in a company: two versions, a sign-up, a visit, a subscriber */
async function staticSite(w: ReturnType<typeof world>, id: string, text: string, name = "site") {
  const c = w.companies[id];
  for (const v of ["old", "new"]) {
    c.write(`apps/${name}/index.html`, `<h1>${text} ${v}</h1><form method="post" action="/signup"></form>`);
    const d = await c.apps.deploy({ name, goLive: true }, id);
    assert.equal(d.error, undefined, String(d.error));
  }
  for (const s of STATIC_SIGNUP_SQL) c.sql.exec(s);
  c.sql.exec("INSERT INTO static_signup (app, env, email, created_at) VALUES (?, 'production', ?, ?)", name, `${text}@example.com`, new Date().toISOString());
  ensureAnalytics(c.sql);
  applyHits(c.sql, [{ app: name, env: "production", path: "/", status: 200, agent: "human", view: true, at: Date.now() }]);
  c.sql.exec("INSERT INTO list_subscriber (env, address, email, status, app, asked_at) VALUES ('production', ?, ?, 'confirmed', ?, 1)", `${text}@example.com`, `${text}@example.com`, name);
}
/** What a visitor of an app's own address gets */
async function visit(w: ReturnType<typeof world>, id: string, app = "site") {
  const r = await w.companies[id].apps.serveForCompany({ app, env: "production", via: "subdomain" }, new Request(`https://${id}.openpolsia.app/`));
  return { status: r.status, text: await r.text() };
}
const domain = (w: ReturnType<typeof world>, hostname: string, company: string, app: string, main = 1) => {
  const now = new Date().toISOString();
  w.db
    .prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, status, token, cf_id, created_at, updated_at, is_primary) VALUES (?, ?, ?, 'production', 'active', 't', ?, ?, ?, ?)`)
    .run(hostname, company, app, `cf_${hostname}`, now, now, main || null);
};
const n = (c: any, sql: string, ...a: any[]) => Number(([...c.sql.exec(sql, ...a)][0] as any).n);

await test("a static website moves to a company without one: versions, documents, sign-ups, visits; the old short address says Not live yet; the old company's other app is untouched", async () => {
  const w = world();
  try {
    const { c1, c2 } = w.companies;
    await staticSite(w, "c1", "acme");
    const before = await notesApp(w);
    assert.match((await visit(w, "c2")).text, /Not live yet/);
    const dry = await w.move({ name: "site", dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.match(dry.body.stays.join("\n"), /1 newsletter subscriber who joined on it: the list is acme's/);
    assert.match(dry.body.after.join("\n"), /acme's short address says "Not live yet"/);
    assert.match((await visit(w, "c1")).text, /acme new/, "a dry run changes nothing");
    const out = await w.move({ name: "site" });
    assert.equal(out.error, false, out.text);
    assert.match((await visit(w, "c2")).text, /acme new/);
    const gone = await visit(w, "c1");
    assert.equal(gone.status, 404);
    assert.match(gone.text, /Not live yet/);
    assert.equal(n(c2, "SELECT COUNT(*) AS n FROM static_signup WHERE app = 'site'"), 1);
    assert.equal(n(c2, "SELECT COUNT(*) AS n FROM document WHERE title = 'apps/site/index.html'"), 1);
    assert.equal(analyticsSummary(c2.sql, "site", "production", 7).totals.views, 1);
    assert.equal(c2.apps.rollback("site", "beta").error, undefined);
    assert.match((await visit(w, "c2")).text, /acme old/, "its rollback history came along");
    assert.equal(n(c1, "SELECT COUNT(*) AS n FROM document WHERE title LIKE 'apps/site/%'"), 0);
    assert.deepEqual((await w.req("c1", "notes", "/list")).json, before, "the other app as it was");
    assert.equal(n(c1, "SELECT COUNT(*) AS n FROM list_subscriber"), 1, "the list stays the company's");
  } finally {
    w.cleanup();
  }
});

await test("a website with code, data and domains to a company that has one: refused with how to give another name; with as, all of it under that name, and the website there as it was", async () => {
  const w = world();
  try {
    const { c1, c2 } = w.companies;
    const before = await notesApp(w, "site");
    const withFiles = (c: any, app: string) => n(c, "SELECT COUNT(*) AS n FROM app_version v WHERE app = ? AND EXISTS (SELECT 1 FROM app_file f WHERE f.version_id = v.id)", app);
    const versionsWithFiles = withFiles(c1, "site");
    assert.ok(!("error" in (await saveSecret(c1.sql, "test-auth-secret", "c1", { name: "API_KEY", value: SECRET_VALUE }, "app:site"))));
    await staticSite(w, "c2", "beta");
    domain(w, "example.org", "c1", "site");
    domain(w, "api.example.org", "c1", "site", 0);
    domain(w, "beta.example", "c2", "site");
    const no = await w.move({ name: "site", withDomains: true });
    assert.match(no.body.error, /already has an app named "site".* Or give it another name there: the same call with as, e\.g\. as: "acme-site"\.$/);
    assert.match((await w.move({ name: "site", as: "Not OK!" })).body.error, /^as: 2-20 lowercase/);
    assert.match((await w.move({ kind: "domain", name: "x.example", as: "y" })).body.error, /as is for kinds "app" and "repo" only/);
    const dry = await w.move({ name: "site", as: "brand", withDomains: true, dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.match(dry.body.moves.join("\n"), /^site, as brand \(live\)[^]*in apps\/site\/ \(to apps\/brand\/\)/);
    const versions = n(c1, "SELECT COUNT(*) AS n FROM app_version WHERE app = 'site'");
    const out = await w.move({ name: "site", as: "brand", withDomains: true });
    assert.equal(out.error, false, out.text);
    assert.deepEqual([out.body.app, out.body.was], ["brand", "site"]);
    assert.deepEqual((await w.req("c2", "brand", "/list")).json, before, "its data, files and secret");
    assert.deepEqual((await w.req("c2", "brand", "/getalarm")).json, { at: ALARM_AT });
    assert.equal(n(c2, "SELECT COUNT(*) AS n FROM app_version WHERE app = 'brand'"), versions);
    assert.ok(versionsWithFiles > 0);
    assert.equal(withFiles(c2, "brand"), versionsWithFiles, "each with its files");
    assert.equal(n(c2, "SELECT COUNT(*) AS n FROM app_version v WHERE app = 'brand' AND env = 'production' AND source_version NOT IN (SELECT id FROM app_version WHERE app = 'brand')"), 0);
    assert.equal(n(c2, "SELECT COUNT(*) AS n FROM app_secret WHERE app = 'brand' AND name = 'API_KEY'"), 1, "its own secret is brand's own");
    assert.equal(n(c2, "SELECT COUNT(*) AS n FROM app_cron WHERE app = 'brand'"), 1);
    assert.equal(n(c2, "SELECT COUNT(*) AS n FROM static_signup WHERE app = 'brand'"), 1);
    assert.equal(analyticsSummary(c2.sql, "brand", "production", 7).totals.views, 1);
    assert.equal(n(c2, "SELECT COUNT(*) AS n FROM document WHERE title = 'apps/brand/index.js'"), 1);
    assert.ok(w.r2.objects.has("c2/apps/brand/production/f/a.txt"));
    assert.ok(![...w.r2.objects.keys()].some((k) => k.startsWith("c2/apps/site/")));
    assert.deepEqual(w.q(`SELECT hostname, company_id, app_name, is_primary FROM custom_domain ORDER BY hostname`), [
      { hostname: "api.example.org", company_id: "c2", app_name: "brand", is_primary: null },
      { hostname: "beta.example", company_id: "c2", app_name: "site", is_primary: 1 },
      { hostname: "example.org", company_id: "c2", app_name: "brand", is_primary: 1 }
    ]);
    assert.match((await visit(w, "c2")).text, /beta new/, "the website there as it was");
    assert.match((await visit(w, "c1")).text, /Not live yet/);
    // A deploy there goes on from its documents, in its new folder
    const d = await c2.apps.deploy({ name: "brand" }, "beta");
    assert.equal(d.error, undefined, String(d.error));
    // Back again: its name waits in the trash there; another name works, next to the old copy
    assert.match((await w.move({ name: "brand", as: "site", from: "beta", to: "acme", withDomains: true })).body.error, /in the target company's trash: the name is free again on/);
    const back = await w.move({ name: "brand", as: "home", from: "beta", to: "acme", withDomains: true });
    assert.equal(back.error, false, back.text);
    assert.deepEqual((await w.req("c1", "home", "/list")).json, before);
    assert.deepEqual(w.q(`SELECT company_id, app_name FROM custom_domain WHERE hostname = 'example.org'`), [{ company_id: "c1", app_name: "home" }]);
    assert.equal(n(c1, "SELECT COUNT(*) AS n FROM app_version WHERE app = 'site'"), versions, "the old copy in the trash keeps its own");
    const old = [...c1.sql.exec("SELECT id FROM trash WHERE kind = 'app' AND name = 'site'")][0] as any;
    const r = (await new CompanyTrash(c1.sql, { app: c1.apps.trashHandler(() => "acme") }).restore(old.id)) as any;
    assert.match(r.note, /the app runs in beta as brand/);
  } finally {
    w.cleanup();
  }
});

await test("as: \"site\" makes an app the other company's website", async () => {
  const w = world();
  try {
    await staticSite(w, "c1", "promo", "promo");
    const out = await w.move({ name: "promo", as: "site" });
    assert.equal(out.error, false, out.text);
    assert.match(out.body.after.join("\n"), /It is beta's website/);
    assert.match((await visit(w, "c2")).text, /promo new/);
    assert.deepEqual(w.q(`SELECT detail FROM company_audit WHERE company_id = 'c1'`), [{ detail: "app promo: acme -> beta as site" }]);
  } finally {
    w.cleanup();
  }
});

await test("inside one company, as renames: data, files, domains, secrets, its repo's folder and the list's app follow; the old name is in the trash", async () => {
  const w = world();
  try {
    const { c1 } = w.companies;
    const before = await notesApp(w);
    await staticSite(w, "c1", "acme");
    c1.sql.exec("INSERT INTO list_subscriber (env, address, email, status, app, asked_at) VALUES ('production', 'r@example.com', 'r@example.com', 'pending', 'notes', 1)");
    c1.sql.exec(REPO_TABLE_SQL);
    c1.sql.exec("INSERT INTO repo (name, artifact_name, folder, created_at) VALUES ('notes', 'a1', 'apps/notes', 'x'), ('web', 'a2', 'apps/site', 'x')");
    domain(w, "notes.example.org", "c1", "notes");
    w.db.exec(`INSERT INTO stripe_app_rule (id, company_id, app, kind, created_at) VALUES ('r1', 'c1', 'notes', 'k', 'x'), ('r2', 'c2', 'notes', 'k', 'x')`);
    w.db.exec(`INSERT INTO meet_meeting (id, company_id, app, env, tier, max_participants, created_at) VALUES ('m1', 'c1', 'notes', 'production', 'paid', 2, 'x')`);
    assert.match((await w.move({ name: "notes", to: "acme" })).body.error, /same company: give as/);
    assert.match((await w.move({ name: "notes", to: "acme", as: "notes" })).body.error, /same company: give as/);
    assert.match((await w.move({ name: "notes", to: "acme", as: "site", withDomains: true })).body.error, /already has an app named "site"/);
    const go = { name: "notes", to: "acme", as: "journal", withDomains: true };
    const dry = await w.move({ ...go, dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.equal(dry.body.stays, undefined, dry.text);
    // Stopped halfway: as before
    w.failing.set("outFinish", 1);
    assert.match((await w.move(go)).body.error, /^Not moved: .*acme's notes is as it was \(writes work again\)/);
    assert.deepEqual((await w.req("c1", "notes", "/list")).json, before, "still notes");
    for (const [t, col] of [["app", "name"], ["app_version", "app"], ["an_day", "app"], ["static_signup", "app"], ["app_cron", "app"]]) assert.equal(n(c1, `SELECT COUNT(*) AS n FROM ${t} WHERE ${col} = 'journal'`), 0, t);
    assert.equal(n(c1, "SELECT COUNT(*) AS n FROM document WHERE title LIKE 'apps/journal/%'"), 0);
    assert.ok(![...w.r2.objects.keys()].some((k) => k.startsWith("c1/apps/journal/")));
    assert.deepEqual(w.q(`SELECT company_id, app_name FROM custom_domain`), [{ company_id: "c1", app_name: "notes" }]);
    // Also when the company sleeps while the move waits: the old name is held
    for (const step of ["outFreeze", "outObject", "outFinish"]) w.asleep.add(step);
    const out = await w.move(go);
    assert.equal(out.error, false, out.text);
    assert.equal(n(c1, "SELECT COUNT(*) AS n FROM app_move_out"), 0);
    assert.deepEqual((await w.req("c1", "journal", "/list")).json, before, "now journal");
    assert.deepEqual((await w.req("c1", "journal", "/add?t=c")).json, { ok: true });
    assert.deepEqual(w.q(`SELECT company_id, app_name FROM custom_domain`), [{ company_id: "c1", app_name: "journal" }]);
    assert.deepEqual([...c1.sql.exec("SELECT name, folder FROM repo ORDER BY name")].map((r: any) => ({ ...r })), [{ name: "notes", folder: "apps/journal" }, { name: "web", folder: "apps/site" }]);
    assert.equal(n(c1, "SELECT COUNT(*) AS n FROM list_subscriber WHERE app = 'journal'"), 1);
    assert.deepEqual(w.q("SELECT id, app FROM stripe_app_rule UNION SELECT id, app FROM meet_meeting ORDER BY id"), [{ id: "m1", app: "journal" }, { id: "r1", app: "journal" }, { id: "r2", app: "notes" }]);
    assert.ok(!c1.apps.list("acme").some((a: any) => a.name === "notes"));
    assert.equal(n(c1, "SELECT COUNT(*) AS n FROM trash WHERE kind = 'app' AND name = 'notes'"), 1);
    assert.match((await visit(w, "c1")).text, /acme new/, "the website as it was");
  } finally {
    w.cleanup();
  }
});

await test("a move under another name that was cut off: after the copy turned on, its crons wait while the old app (by its old name) is there; one left halfway is cleared by the next", async () => {
  const w = world();
  try {
    const { c1, c2 } = w.companies;
    await notesApp(w, "site");
    // (the apps' own way to the companies, as the worker has it)
    for (const c of [c1, c2]) {
      const own = c.workerEnv.COMPANY_DO;
      c.workerEnv.COMPANY_DO = { idFromName: own.idFromName, get: (id: string) => Object.assign(own.get(id), w.env.COMPANY_DO.get(id)) };
    }
    // The worker stops after the copy is on: nothing aborts, nothing finishes
    w.stubs.set("outFinish", () => { throw new Error("cut off"); });
    w.stubs.set("inAbort", () => ({ ok: true }));
    assert.ok((await w.move({ name: "site", as: "brand" })).error);
    w.stubs.clear();
    const old = () => c2.sql.exec("UPDATE app_move_in SET at = 1 WHERE app = 'brand'");
    old();
    assert.ok((await c2.apps.moveIn.waits("brand")) > 0, "the old one still runs");
    assert.ok(w.steps.includes("c1:outHas"));
    assert.equal((await c1.apps.deleteApp("site", "acme")).error, undefined);
    old();
    assert.equal(await c2.apps.moveIn.waits("brand"), 0, "gone there: they run");
    // Left while copying: turned off, cleared after an hour by the next move
    await notesApp(w, "again");
    w.stubs.set("inAbort", () => ({ ok: true }));
    w.stubs.set("inSecrets", () => { throw new Error("cut off"); });
    assert.ok((await w.move({ name: "again", as: "half" })).error);
    w.stubs.clear();
    assert.match((await w.move({ name: "again", as: "half" })).body.error, /being moved into the target company already/);
    c2.sql.exec("UPDATE app SET created_at = ? WHERE name = 'half'", new Date(Date.now() - 2 * 3600_000).toISOString());
    const out = await w.move({ name: "again", as: "half" });
    assert.equal(out.error, false, out.text);
    assert.equal((await w.req("c2", "half", "/list")).json.notes.length, 2);
  } finally {
    w.cleanup();
  }
});

await test("refused beforehand, also as a dry run: the company's numbers or a catch-all go to the app", async () => {
  const w = world();
  try {
    await staticSite(w, "c1", "acme");
    const now = new Date().toISOString();
    w.db.prepare(`INSERT INTO domain_catchall (zone, company_id, app_name, account, zone_id, state, created_at, updated_at) VALUES ('example.org', 'c1', 'site', 'registrar', 'z', 'live', ?, ?)`).run(now, now);
    for (const a of [{}, { as: "brand" }, { to: "acme", as: "brand" }]) assert.match((await w.move({ name: "site", dryRun: true, ...a })).body.error, /Every subdomain of example\.org goes to site in acme.*setupDomain remove "\*\.example\.org"/);
    w.db.exec("DELETE FROM domain_catchall");
    w.db.prepare(`INSERT INTO phone_number (sid, company_id, number, country, type, app, monthly_micros, paid_until, created_at, updated_at) VALUES ('PN1', 'c1', '+14155550123', 'US', 'local', 'site', 1, ?, ?, ?)`).run(now, now, now);
    assert.match((await w.move({ name: "site" })).body.error, /site answers \+14155550123 in acme: move the phone/);
    assert.match((await w.move({ name: "site", as: "brand" })).body.error, /in acme: point it at another app first/);
    assert.match((await visit(w, "c1")).text, /acme new/);
  } finally {
    w.cleanup();
  }
});

await test("a name taken in the target during the move: refused, and what has it there keeps its files; stored files without an app refuse it beforehand", async () => {
  const w = world();
  try {
    const { c2 } = w.companies;
    const before = await notesApp(w);
    const theirs = "c2/apps/site/production/photo.jpg";
    const put = async () => {
      await w.r2.put(theirs, "theirs");
      w.db.prepare("INSERT OR REPLACE INTO file_object (key, company_id, size, ver, updated_at) VALUES (?, 'c2', 6, 'v', ?)").run(theirs, new Date().toISOString());
    };
    // Between the check and the copy, beta deploys its own website
    w.stubs.set("outHold", async (_id, a) => {
      w.stubs.delete("outHold");
      await staticSite(w, "c2", "beta");
      await put();
      return w.companies.c1.apps.moveOut.hold(a.name, a.incarnation, a.fingerprint);
    });
    const out = await w.move({ name: "notes", as: "site" });
    assert.match(out.body.error, /^Not moved: The target company has an app named "site" now\./);
    assert.ok(w.r2.objects.has(theirs), "its files stay");
    assert.equal(n(c2, "SELECT COUNT(*) AS n FROM app WHERE name = 'site' AND disabled_at IS NULL"), 1);
    assert.match((await visit(w, "c2")).text, /beta new/);
    assert.deepEqual((await w.req("c1", "notes", "/list")).json, before);
    // The same when only the abort is asked (its answer was lost): not its copy, so nothing goes
    await w.env.COMPANY_DO.get("c2").moveStep("c2", "inAbort", { name: "site", incarnation: "2020-01-01T00:00:00.000Z", files: true });
    assert.ok(w.r2.objects.has(theirs));
    // Files stored under a name no app has
    const name = "c2/apps/album/production/photo.jpg";
    await w.r2.put(name, "theirs");
    w.db.prepare("INSERT INTO file_object (key, company_id, size, ver, updated_at) VALUES (?, 'c2', 6, 'v', 'x')").run(name);
    for (const dryRun of [true, false]) assert.match((await w.move({ name: "notes", as: "album", dryRun })).body.error, /already stores 1 file for an app named "album"\. .*give it another name there/);
    assert.ok(w.r2.objects.has(name));
  } finally {
    w.cleanup();
  }
});

await test("during a deploy: an old worker's calls (no new name) move the app under its own; an old company's rows stop a move under another", async () => {
  const w = world();
  try {
    const { c1, c2 } = w.companies;
    await notesApp(w);
    const plan = c1.apps.moveOut.plan("notes") as any;
    const step = (id: string, s: string, a: any) => w.env.COMPANY_DO.get(id).moveStep(id, s, a);
    const page = JSON.parse(await step("c1", "outRows", { name: "notes", incarnation: plan.incarnation, cursor: null }));
    assert.deepEqual([page.app.name, page.app.folder], ["notes", "apps/notes"]);
    assert.ok(page.rows.find((g: any) => g.table === "document").rows.every((r: any) => r.title.startsWith("apps/notes/")));
    assert.ok(page.rows.find((g: any) => g.table === "app_version").rows.every((r: any) => r.app === "notes"));
    w.stubs.set("outRows", () => JSON.stringify(page));
    assert.match((await w.move({ name: "notes", as: "brand" })).body.error, /^Not moved: the platform is being updated/);
    assert.equal(n(c2, "SELECT COUNT(*) AS n FROM app"), 0);
    w.stubs.clear();
    assert.equal((await w.move({ name: "notes", as: "brand" })).error, false);
  } finally {
    w.cleanup();
  }
});

await test("a free website that gets another name: the dry run says which limits it has then", async () => {
  const w = world();
  try {
    await staticSite(w, "c1", "acme");
    const says = /at most 2 MB at its next deploy \(the website: 8 MB\), and 2,000 visits a day/;
    assert.doesNotMatch((await w.move({ name: "site", as: "brand", dryRun: true })).text, says, "a paid company");
    (w.companies.c2.apps as any).tier = async () => "free";
    assert.match((await w.move({ name: "site", as: "brand", dryRun: true })).text, says);
    assert.doesNotMatch((await w.move({ name: "site", dryRun: true })).text, says);
  } finally {
    w.cleanup();
  }
});

await test("kind repo: copied, then the old one to its trash (its read token revoked either way); a name there with another history (refused, naming as), a dry run or a failed copy leave the old one as it was; the same history there: moved without a copy; as: another name there; the answer has both page addresses and the new clone address", async () => {
  const w = world();
  try {
    const done: any[] = [];
    let copies = 0;
    let copyFails = false;
    w.stubs.set("repoSource", (id, a) => (id === "c1" && a.name === "shop" ? { name: "shop", folder: "repos/shop", public: true, empty: false, remote: "https://art.example/x.git", secret: "tok-secret", tokenId: "t1", artifactName: "c1--shop" } : { error: `No repo named "${a.name}" here (listRepos).` }));
    w.stubs.set("repoCopy", (id, a) => {
      assert.equal(id, "c2");
      assert.equal(a.public, true);
      copies++;
      return copyFails ? { error: "The copy didn't match." } : { repo: { name: "shop" }, branches: 2, tags: 1, commits: 7 };
    });
    w.stubs.set("repoDone", (id, a) => {
      assert.equal(id, "c1");
      done.push(a);
      return a.trash ? { trashId: "tr1" } : {};
    });
    const repo = (a: Record<string, unknown> = {}) => w.move({ kind: "repo", name: "shop", ...a });
    const dry = await repo({ dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.equal(copies, 0);
    assert.deepEqual(done.map((d) => d.trash), [false], "the read token is revoked after a dry run too");
    assert.ok(!dry.text.includes("tok-secret"), "the token never shows");
    w.db.prepare(`INSERT INTO company_repo (company_id, name) VALUES ('c2', 'shop')`).run();
    // The one there has another history: refused, naming as; the old one as it was
    const SAME = { "refs/heads/main": "a".repeat(40), "refs/tags/v1": "b".repeat(40) };
    let theirs: Record<string, string> = { ...SAME, "refs/heads/main": "c".repeat(40) };
    let theirHead = "refs/heads/main";
    let theirPublic = true;
    let mine: Record<string, string> = SAME;
    w.stubs.set("repoRefs", (id, a) =>
      id === "c1"
        ? a.name === "shop"
          ? { refs: mine, head: Object.keys(mine).length ? "refs/heads/main" : null, public: true }
          : { error: "no such repo" }
        : a.name === "shop"
          ? { refs: theirs, head: Object.keys(theirs).length ? theirHead : null, public: theirPublic }
          : { error: "no such repo" }
    );
    const clash = await repo();
    assert.match(clash.body.error, /^beta already has a repo named "shop" with another history \(main at another commit or only on one side\)\. Give it another name there: the same call with as, e\.g\. as: "acme-shop"\./);
    assert.equal(copies, 0);
    assert.equal(done.at(-1).trash, false, "the old one stays (its read token revoked)");
    // The same commits, another default branch: refused too
    theirs = { ...SAME };
    theirHead = "refs/heads/dev";
    assert.match((await repo()).body.error, /with another history \(the default branch is main here and dev there\)/);
    theirHead = "refs/heads/main";
    // The same history there (an earlier copy): moved, only the old one to its trash
    const sameDry = await repo({ dryRun: true });
    assert.equal(sameDry.error, false, sameDry.text);
    assert.match(sameDry.body.alreadyThere, /beta has "shop" already, with the same history .*nothing is copied, only acme's goes to its trash/);
    assert.equal(done.at(-1).trash, false);
    const same = await repo();
    assert.equal(same.error, false, same.text);
    assert.equal(same.body.moved, true);
    assert.match(same.body.alreadyThere, /same history/);
    assert.match(same.body.oldCopy, /trash id tr1/);
    assert.equal(copies, 0, "nothing copied");
    assert.deepEqual([done.at(-1).trash, done.at(-1).refs], [true, SAME], "checked again as it goes (a push meanwhile keeps it)");
    // The one there is private: the answer says so, and gives no public clone address
    theirPublic = false;
    const priv = await repo();
    assert.equal(priv.body.public, false);
    assert.match(priv.body.note, /<a clone link from listRepos clone in beta>/);
    theirPublic = true;
    // Both empty: moved the same way (the old one checked still empty as it goes)
    mine = {};
    theirs = {};
    const empty = await repo();
    assert.equal(empty.error, false, empty.text);
    assert.deepEqual([done.at(-1).trash, done.at(-1).refs], [true, {}]);
    mine = SAME;
    // Under another name there: copied as that, its own folder follows the name
    const named: any[] = [];
    w.stubs.set("repoCopy", (_id, a) => (named.push(a), { repo: { name: a.name }, branches: 1, tags: 0, commits: 3 }));
    const asOut = await repo({ as: "shop-old" });
    assert.equal(asOut.error, false, asOut.text);
    assert.deepEqual([named[0].name, named[0].folder], ["shop-old", "repos/shop-old"]);
    assert.deepEqual([asOut.body.repo, asOut.body.was], ["shop-old", "shop"]);
    assert.deepEqual(asOut.body.addresses, { before: "https://openpolsia.com/repo/acme/shop", after: "https://openpolsia.com/repo/beta/shop-old" });
    assert.match(asOut.body.moves[0], /^shop, as shop-old with its whole history/);
    // A taken new name counts as a clash too; a bad one or the same company: refused
    w.db.prepare(`INSERT INTO company_repo (company_id, name) VALUES ('c2', 'shop-old')`).run();
    assert.match((await repo({ as: "shop-old" })).body.error, /^beta already has a repo named "shop-old" and the two histories couldn't be compared \(no such repo\)\. Give it another name there/);
    assert.match((await repo({ as: "Shop Old!" })).body.error, /^as: a repo's name, lowercase letters/);
    assert.match((await w.move({ kind: "repo", name: "shop", to: "acme", as: "shop-2" })).body.error, /^from and to are the same company\.$/);
    w.stubs.delete("repoRefs");
    w.stubs.set("repoCopy", (id, a) => {
      assert.equal(id, "c2");
      assert.equal(a.public, true);
      copies++;
      return copyFails ? { error: "The copy didn't match." } : { repo: { name: "shop" }, branches: 2, tags: 1, commits: 7 };
    });
    w.db.exec(`DELETE FROM company_repo`);
    done.length = 0;
    copyFails = true;
    const bad = await repo();
    assert.match(bad.body.error, /^Not moved: The copy didn't match\. acme's repo is unchanged\.$/);
    copyFails = false;
    const out = await repo();
    assert.equal(out.error, false, out.text);
    assert.deepEqual([out.body.branches, out.body.tags, out.body.commits], [2, 1, 7]);
    assert.deepEqual(out.body.addresses, { before: "https://openpolsia.com/repo/acme/shop", after: "https://openpolsia.com/repo/beta/shop" });
    assert.match(out.body.note, /git remote set-url origin https:\/\/openpolsia\.com\/repo\/beta\/shop\.git/);
    assert.match(out.body.oldCopy, /trash id tr1/);
    assert.deepEqual(done.map((d) => d.trash), [false, true]);
    assert.ok(!out.text.includes("tok-secret"));
    assert.match((await repo({ name: "nope" })).body.error, /No repo named "nope"/);
    // The original changed during the copy: the copy there goes, the original stays
    const drops: string[] = [];
    w.stubs.set("repoDone", (_id, a) => (a.trash ? { error: "It changed during the copy (a push or a commit), or couldn't be checked.", changed: true } : {}));
    w.stubs.set("repoDrop", (id, a) => (drops.push(`${id}:${a.name}`), { ok: true }));
    const changed = await repo();
    assert.match(changed.body.error, /^Not moved: It changed during the copy .*acme's repo is unchanged\. Try again\.$/);
    assert.deepEqual(drops, ["c2:shop"]);
  } finally {
    w.cleanup();
  }
});

// ---------- Payments along (withPayments, stripe-move.ts) ----------

/** Stripe, faked: what a payments move asks (open disputes) and writes (the account's tag) */
const stripeFake = { disputes: new Map<string, any[]>(), calls: [] as string[], down: false };
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.hostname !== "api.stripe.com") return realFetch(input, init);
  const h = new Headers(init?.headers);
  const account = h.get("stripe-account") || "";
  const auth = h.get("authorization");
  const mode = auth === "Bearer sk_live_platform" ? "live" : auth === "Bearer sk_test_platform" ? "test" : null;
  const method = init?.method || "GET";
  stripeFake.calls.push([mode, method, url.pathname + url.search, account, init?.body ? decodeURIComponent(String(init.body)) : ""].filter(Boolean).join(" "));
  if (!mode) return Response.json({ error: { message: "Invalid API Key provided" } }, { status: 401 });
  if (stripeFake.down) return Response.json({ error: { message: "Stripe is down (test)" } }, { status: 500 });
  if (method === "GET" && url.pathname === "/v1/disputes") return Response.json({ object: "list", data: stripeFake.disputes.get(account) || [], has_more: false });
  const acct = url.pathname.match(/^\/v1\/accounts\/(acct_\w+)$/);
  if (method === "POST" && acct) return Response.json({ id: acct[1], object: "account", metadata: Object.fromEntries(new URLSearchParams(String(init.body))) });
  return Response.json({ error: { message: `not faked: ${method} ${url.pathname}` } }, { status: 404 });
}) as typeof fetch;

const SHOP_JS = `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/stripe/webhook") {
      const seen = (await this.ctx.storage.get("seen")) || [];
      seen.push(JSON.parse(await request.text()).id);
      await this.ctx.storage.put("seen", seen);
      return new Response("ok");
    }
    if (url.pathname === "/seen") return Response.json({ seen: (await this.ctx.storage.get("seen")) || [] });
    return new Response("shop");
  }
}
export default { fetch: (request, env) => env.APP.get(env.APP.idFromName("main")).fetch(request) };
`;
const SHOP_STRIPE = { webhook: "/stripe/webhook", events: ["checkout.session.completed"] };
const WHSEC = "whsec_connect_test_0123456789";
const LATER = () => new Date(Date.now() + 60_000).toISOString();

/** acme with its own test and live Stripe accounts and the shop app that
 *  takes payments (otherShop: a second one; linkSite: a static site with a
 *  payment link); its AI's keys for both modes; a past charge and event of
 *  the live account. beta can make keys (OpenPolsia's test key is set). */
async function shopWorld(o: { otherShop?: boolean; linkSite?: boolean } = {}) {
  const w = world();
  const now = new Date().toISOString();
  w.db
    .prepare(
      "INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, payouts_enabled, details_submitted, created_at, updated_at) VALUES ('c1', 'test', 'acct_test1', 1, 1, 1, ?1, ?1), ('c1', 'live', 'acct_live1', 1, 1, 1, ?1, ?1)"
    )
    .run(now);
  for (const name of ["shop", ...(o.otherShop ? ["shop2"] : [])]) {
    w.companies.c1.write(`apps/${name}/openpolsia.json`, JSON.stringify({ stripe: SHOP_STRIPE }));
    w.companies.c1.write(`apps/${name}/index.js`, SHOP_JS);
    const d = await w.companies.c1.apps.deploy({ name, goLive: true }, "acme");
    assert.equal(d.error, undefined, String(d.error));
  }
  if (o.linkSite) {
    w.companies.c1.write("apps/site/index.html", '<a href="https://buy.stripe.com/test_abc">Buy</a>');
    assert.equal((await w.companies.c1.apps.deploy({ name: "site", goLive: true }, "acme")).error, undefined);
  }
  w.companies.c2.workerEnv.STRIPE_TEST_SECRET_KEY = "sk_test_platform";
  const keys = { live: newApiKey("live"), test: newApiKey("test") };
  for (const [mode, holder] of [["live", "ai_live"], ["test", "ai"]] as const) {
    await registerKey(w.d1, { id: `k_${holder}`, key: keys[mode], companyId: "c1", mode, holder });
    w.companies.c1.sql.exec("INSERT INTO stripe_local_key (holder, key_id, mode, key_enc, created_at) VALUES (?, ?, ?, 'sealed', ?)", holder, `k_${holder}`, mode, now);
  }
  w.db.prepare("INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, created_at, updated_at) VALUES ('ch_old', 'c1', 'live', 'eur', 499, ?1, ?1)").run(now);
  w.db
    .prepare("INSERT INTO stripe_event (id, company_id, mode, type, payload, fanned_out, received_at) VALUES ('evt_old', 'c1', 'live', 'charge.succeeded', ?, 1, ?)")
    .run(JSON.stringify({ id: "evt_old", account: "acct_live1", type: "charge.succeeded" }), now);
  stripeFake.disputes.clear();
  stripeFake.calls.length = 0;
  stripeFake.down = false;
  return { w, keys };
}
const accountsOf = (w: ReturnType<typeof world>) => w.q("SELECT company_id, mode, account_id FROM stripe_account ORDER BY account_id");
const eventRow = (w: ReturnType<typeof world>, id: string, company: string, received: string, fannedOut = 1) =>
  w.db
    .prepare("INSERT INTO stripe_event (id, company_id, mode, type, payload, fanned_out, received_at) VALUES (?, ?, 'live', 'checkout.session.completed', ?, ?, ?)")
    .run(id, company, JSON.stringify({ id, account: "acct_live1", type: "checkout.session.completed", livemode: true }), fannedOut, received);

await test("withPayments: the dry run says what moves; the move re-links acme's test and live accounts to beta; beta's shop has its keys at the switch; a live event lands there; acme's keys stop; the history goes along; both record it", async () => {
  const { w, keys } = await shopWorld();
  try {
    const { c1, c2 } = w.companies;
    // Without it: the answer says the account stays, and how to take it along
    const plain = await w.move({ name: "shop", dryRun: true });
    assert.equal(plain.error, false, plain.text);
    assert.match(plain.body.after.join("\n"), /acme's own live Stripe account stays there: withPayments: true takes it along instead\./);
    // The dry run: exactly what moves; Stripe asked for open disputes (live only); nothing changes
    const dry = await w.move({ name: "shop", withPayments: true, dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.deepEqual(dry.body.payments, { test: "acct_test1", live: "acct_live1" });
    assert.match(
      dry.body.moves.join("\n"),
      /its payments: acme's Stripe accounts \(test acct_test1, live acct_live1\) as they are: products, prices, customers, subscriptions and payouts stay in them \(nothing is copied, charged or refunded\); its events and revenue go along, and Stripe's events for them reach beta from the switch/
    );
    const after = dry.body.after.join("\n");
    assert.match(after, /beta takes these payments from the switch on; acme can't use those accounts any more \(its keys for them stop\), and shop's live payment rules go along\./);
    assert.match(after, /At Stripe the account keeps its business name and website, and payment links their after-payment addresses: change them if they name acme/);
    assert.ok(!after.includes("Payments run on beta's Stripe account"));
    assert.ok(!after.includes("doesn't ask for"), "shop asks for stripe");
    assert.deepEqual(stripeFake.calls, ["live GET /v1/disputes?limit=100 acct_live1"], "only the live account's disputes; no payouts; nothing written");
    assert.deepEqual(accountsOf(w).map((r) => r.company_id), ["c1", "c1"]);
    assert.equal(w.q("SELECT COUNT(*) AS n FROM company_audit")[0].n, 0);
    // What goes along, and what doesn't
    const now = new Date().toISOString();
    w.db.prepare("INSERT INTO stripe_app_rule (id, company_id, app, kind, created_at) VALUES ('r1', 'c1', 'shop', 'POST /v1/refunds', ?)").run(now);
    w.db.prepare("INSERT INTO stripe_account_attempt (company_id, mode, at) VALUES ('c1', 'live', ?), ('c1', 'test', ?)").run(now, now);
    w.db.prepare("INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, created_at, updated_at) VALUES ('ch_shared', 'c1', 'live', 'eur', 900, ?1, ?1)").run(now);
    w.db.prepare("INSERT INTO stripe_shared_charge (charge_id, company_id, account_id, ref, created_at) VALUES ('ch_shared', 'c1', 'acct_owner', 'ref1', ?)").run(now);
    w.db.prepare("INSERT INTO stripe_fee_month (company_id, mode, month, state, due_at) VALUES ('c1', 'live', '2026-11', 'done', ?)").run(now);
    // An event that comes during the move and no app got (sent again after), an old one (not)
    eventRow(w, "evt_during", "c1", LATER());
    // The move
    stripeFake.calls.length = 0;
    const out = await w.move({ name: "shop", withPayments: true });
    assert.equal(out.error, false, out.text);
    assert.equal(out.body.moved, true);
    assert.deepEqual(out.body.payments, { test: "acct_test1", live: "acct_live1" });
    assert.equal(out.body.warnings, undefined, JSON.stringify(out.body.warnings));
    assert.deepEqual(
      stripeFake.calls.filter((c) => / POST /.test(c)),
      ["test POST /v1/accounts/acct_test1 metadata[openpolsia_company]=c2", "live POST /v1/accounts/acct_live1 metadata[openpolsia_company]=c2"],
      "only Stripe's tag of each account changes: nothing charged, refunded or copied"
    );
    assert.deepEqual(accountsOf(w), [
      { company_id: "c2", mode: "live", account_id: "acct_live1" },
      { company_id: "c2", mode: "test", account_id: "acct_test1" }
    ]);
    assert.deepEqual(w.q("SELECT company_id, app FROM stripe_app_rule"), [{ company_id: "c2", app: "shop" }]);
    // beta's shop got its keys and signing secret right after the switch, before the old copy went
    const stepAt = (x: string) => w.steps.indexOf(x);
    assert.ok(stepAt("c2:stripeMoved") > -1 && stepAt("c2:stripeMoved") < stepAt("c1:outFinish"), w.steps.join(" "));
    const local = [...c2.sql.exec("SELECT holder, mode, whsec_enc IS NOT NULL AS whsec FROM stripe_local_key ORDER BY holder")].map((r: any) => ({ ...r }));
    assert.deepEqual(local, [
      { holder: "app:shop:preview", mode: "test", whsec: 1 },
      { holder: "app:shop:production", mode: "live", whsec: 1 }
    ]);
    const k = await resolveKey(w.d1, (await c2.apps.stripe.keyOf("app:shop:production"))!);
    assert.deepEqual([k?.companyId, k?.mode, k?.accountId], ["c2", "live", "acct_live1"]);
    // acme can't act on it any more: its keys are revoked and forgotten, and no new one reaches it
    for (const key of [keys.live, keys.test]) assert.equal(await resolveKey(w.d1, key), null);
    assert.equal([...c1.sql.exec("SELECT holder FROM stripe_local_key")].length, 0);
    assert.equal(await c1.apps.stripe.aiLiveKey(true), null, "no live account in acme: no live key");
    // acme may set up an account of its own later
    assert.equal(w.q("SELECT COUNT(*) AS n FROM stripe_account_attempt WHERE company_id = 'c1'")[0].n, 0);
    // The history: beta's now, but not what was sold on the founder's own account; fee months checked again for beta
    assert.deepEqual(w.q("SELECT charge_id, company_id FROM stripe_charge ORDER BY charge_id"), [
      { charge_id: "ch_old", company_id: "c2" },
      { charge_id: "ch_shared", company_id: "c1" }
    ]);
    assert.deepEqual(w.q("SELECT company_id, month, state FROM stripe_fee_month ORDER BY company_id"), [
      { company_id: "c1", month: "2026-11", state: "done" },
      { company_id: "c2", month: "2026-11", state: "due" }
    ]);
    assert.deepEqual(w.q("SELECT id, company_id, fanned_out FROM stripe_event ORDER BY id"), [
      { id: "evt_during", company_id: "c2", fanned_out: 0 },
      { id: "evt_old", company_id: "c2", fanned_out: 1 }
    ]);
    // A live event for the account: routed to beta, delivered to its shop
    w.db.prepare("INSERT INTO stripe_connect_webhook (mode, endpoint_id, secret_enc, created_at) VALUES ('live', 'we_1', ?, ?)").run(await seal("test-auth-secret", "platform", "stripe:connect-webhook:live", WHSEC), new Date().toISOString());
    const payload = JSON.stringify({ id: "evt_new", object: "event", type: "checkout.session.completed", livemode: true, account: "acct_live1", created: Math.floor(Date.now() / 1000), data: { object: { id: "cs_1", object: "checkout.session" } } });
    const waits: Promise<unknown>[] = [];
    const res = await handleConnectWebhook(
      new Request("https://openpolsia.com/webhooks/stripe-connect/live", { method: "POST", headers: { "stripe-signature": await stripeSignatureHeader(payload, WHSEC) }, body: payload }),
      w.env,
      "live",
      (p) => void waits.push(p)
    );
    assert.equal(res.status, 200, await res.clone().text());
    await Promise.allSettled(waits);
    assert.deepEqual(w.q("SELECT company_id FROM stripe_event WHERE id = 'evt_new'"), [{ company_id: "c2" }]);
    assert.deepEqual(w.q("SELECT company_id, app, env, status FROM stripe_delivery WHERE event_id = 'evt_new'"), [{ company_id: "c2", app: "shop", env: "production", status: "delivered" }]);
    // One stored under acme just before the switch and sent out after: to beta, where the account is
    eventRow(w, "evt_edge", "c1", new Date().toISOString(), 0);
    await fanOutEvent(w.env, "evt_edge");
    assert.deepEqual(w.q("SELECT company_id, app, status FROM stripe_delivery WHERE event_id = 'evt_edge'"), [{ company_id: "c2", app: "shop", status: "delivered" }]);
    assert.deepEqual((await w.req("c2", "shop", "/seen")).json, { seen: ["evt_new", "evt_edge"] });
    // Both companies record it, with the accounts
    const audit = w.q("SELECT company_id, detail FROM company_audit ORDER BY company_id");
    assert.deepEqual(
      audit.map((a) => [a.company_id, a.detail]),
      [
        ["c1", "app shop: acme -> beta with payments (test acct_test1, live acct_live1)"],
        ["c2", "app shop: acme -> beta with payments (test acct_test1, live acct_live1)"]
      ]
    );
    assert.deepEqual(w.notes, ["c1: moved app shop with its payments to Beta", "c2: moved app shop with its payments here from Acme"]);
  } finally {
    w.cleanup();
  }
});

await test("withPayments, the switch undone (the old copy can't be put away): the accounts, acme's keys, the app's rules and the events that came meanwhile are acme's again, exactly", async () => {
  const { w, keys } = await shopWorld();
  try {
    w.db.prepare("INSERT INTO stripe_key (id, key_hash, company_id, mode, holder, created_at, revoked_at) VALUES ('k_old', 'h_old', 'c1', 'live', 'app:gone:production', ?1, ?1)").run("2026-01-01T00:00:00.000Z");
    w.db.prepare("INSERT INTO stripe_app_rule (id, company_id, app, kind, created_at) VALUES ('r1', 'c1', 'shop', 'POST /v1/refunds', ?)").run(new Date().toISOString());
    // An event that came after the switch (routed to beta) and its delivery to beta's copy
    eventRow(w, "evt_meanwhile", "c2", LATER());
    w.db
      .prepare("INSERT INTO stripe_delivery (id, event_id, company_id, app, env, type, status, created_at, updated_at) VALUES ('d1', 'evt_meanwhile', 'c2', 'shop', 'production', 'checkout.session.completed', 'pending', ?1, ?1)")
      .run(new Date().toISOString());
    w.failing.set("outFinish", 1);
    const out = await w.move({ name: "shop", withPayments: true });
    assert.ok(out.error);
    assert.match(out.body.error, /^Not moved: the old copy couldn't be put away/);
    assert.deepEqual(accountsOf(w).map((r) => r.company_id), ["c1", "c1"]);
    assert.equal((await resolveKey(w.d1, keys.live))?.accountId, "acct_live1", "acme's keys work again");
    assert.equal((await resolveKey(w.d1, keys.test))?.accountId, "acct_test1");
    assert.deepEqual(w.q("SELECT revoked_at FROM stripe_key WHERE id = 'k_old'"), [{ revoked_at: "2026-01-01T00:00:00.000Z" }], "a key revoked before stays revoked");
    assert.deepEqual(w.q("SELECT company_id, app FROM stripe_app_rule"), [{ company_id: "c1", app: "shop" }]);
    assert.deepEqual(w.q("SELECT company_id FROM stripe_charge"), [{ company_id: "c1" }]);
    assert.deepEqual(w.q("SELECT company_id FROM stripe_event WHERE id = 'evt_meanwhile'"), [{ company_id: "c1" }]);
    assert.deepEqual(w.q("SELECT company_id, app FROM stripe_delivery WHERE id = 'd1'"), [{ company_id: "c1", app: "shop" }]);
    assert.equal([...w.companies.c1.sql.exec("SELECT holder FROM stripe_local_key")].length, 2);
    assert.ok(!stripeFake.calls.some((c) => / POST /.test(c)), "Stripe's tag unchanged");
    assert.match(w.q("SELECT detail FROM company_audit WHERE company_id = 'c1'")[0].detail, /with payments \(test acct_test1, live acct_live1\) \(failed\)$/);
  } finally {
    w.cleanup();
  }
});

await test("withPayments: a target with its own test account takes only the live one (the test one stays, said in the dry run)", async () => {
  const { w } = await shopWorld();
  try {
    w.db.prepare("INSERT INTO stripe_account (company_id, mode, account_id, created_at, updated_at) VALUES ('c2', 'test', 'acct_test2', ?1, ?1)").run(new Date().toISOString());
    const dry = await w.move({ name: "shop", withPayments: true, dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.deepEqual(dry.body.payments, { live: "acct_live1" });
    assert.match(dry.body.stays.join("\n"), /acme's test Stripe account \(acct_test1\): beta has its own, so the app's preview uses that one/);
    const out = await w.move({ name: "shop", withPayments: true });
    assert.equal(out.error, false, out.text);
    assert.deepEqual(accountsOf(w), [
      { company_id: "c2", mode: "live", account_id: "acct_live1" },
      { company_id: "c1", mode: "test", account_id: "acct_test1" },
      { company_id: "c2", mode: "test", account_id: "acct_test2" }
    ]);
    assert.deepEqual(
      w.q("SELECT holder FROM stripe_key WHERE company_id = 'c1' AND revoked_at IS NULL").map((r) => r.holder),
      ["ai"],
      "acme's test key still reaches its test account"
    );
    assert.deepEqual([...w.companies.c1.sql.exec("SELECT holder FROM stripe_local_key")].map((r: any) => r.holder), ["ai"]);
  } finally {
    w.cleanup();
  }
});

await test("withPayments: an open dispute or a payout on its way doesn't stop it (said in the dry run; the test account isn't asked); Stripe not answering is said too; a static site with a payment link staying behind is said", async () => {
  const { w } = await shopWorld({ linkSite: true });
  try {
    stripeFake.disputes.set("acct_live1", [{ id: "dp_1", status: "needs_response", amount: 499, currency: "eur" }]);
    stripeFake.disputes.set("acct_test1", [{ id: "dp_2", status: "needs_response", amount: 100, currency: "eur" }]);
    const dry = await w.move({ name: "shop", withPayments: true, dryRun: true });
    assert.equal(dry.error, false, dry.text);
    const after = dry.body.after.join("\n");
    assert.match(after, /acme's live Stripe account has an open dispute \(€4\.99\): it goes along, and answering it is beta's from the switch/);
    assert.ok(!after.includes("€1.00"), "the test account isn't asked");
    assert.match(after, /site in acme links to payment pages on this account and stays: the links keep selling, but the payments are beta's from the switch \(move it too\)\./);
    assert.ok(!stripeFake.calls.some((c) => /payouts|acct_test1/.test(c)), stripeFake.calls.join("; "));
    stripeFake.down = true;
    const down = await w.move({ name: "shop", withPayments: true, dryRun: true });
    assert.equal(down.error, false, down.text);
    assert.match(down.body.after.join("\n"), /Stripe couldn't be asked for open disputes \(.*Stripe is down \(test\).*\): any go along with the account\./);
    stripeFake.down = false;
    const out = await w.move({ name: "shop", withPayments: true });
    assert.equal(out.error, false, out.text);
    assert.deepEqual(accountsOf(w).map((r) => r.company_id), ["c2", "c2"]);
    // The site itself (no "stripe", but a payment link) may take payments along too: nothing to warn about there
    const { w: w2 } = await shopWorld({ linkSite: true });
    try {
      w2.db.prepare("DELETE FROM stripe_account WHERE company_id = 'c1' AND mode = 'test'").run();
      assert.equal((await w2.move({ name: "shop", as: "store" })).error, false);
      const site = await w2.move({ name: "site", withPayments: true, dryRun: true });
      assert.equal(site.error, false, site.text);
      assert.ok(!site.body.after.join("\n").includes("doesn't ask for"), site.text);
    } finally {
      w2.cleanup();
    }
  } finally {
    w.cleanup();
  }
});

await test("withPayments refused, nothing changed: an app staying behind uses it, the target has its own live account or sells through the founder's, another owner, a builder's share, a client's account, other fees, no account", async () => {
  const { w } = await shopWorld({ otherShop: true });
  try {
    const refused = async (a: Record<string, unknown>, re: RegExp, userId = "u1") => {
      const r = await w.move({ name: "shop", withPayments: true, ...a }, userId);
      assert.ok(r.error, r.text);
      assert.match(r.body.error, re);
      assert.deepEqual(w.q("SELECT DISTINCT company_id FROM stripe_account WHERE account_id IN ('acct_test1', 'acct_live1')"), [{ company_id: "c1" }]);
      assert.ok(w.companies.c1.apps.list("acme").some((x: any) => x.name === "shop"));
    };
    await refused({}, /^shop2 in acme uses its Stripe account too and stays there, so its payments can't go along\. Payments go with the last app that uses them/);
    await refused({ dryRun: true }, /^shop2 in acme uses its Stripe account too/);
    // The last one that uses it may take it (shop2 moved first)
    assert.equal((await w.move({ name: "shop2", as: "shop-two" })).error, false);
    const now = new Date().toISOString();
    w.db.prepare("INSERT INTO stripe_account (company_id, mode, account_id, created_at, updated_at) VALUES ('c2', 'live', 'acct_live9', ?1, ?1)").run(now);
    await refused({}, /^beta has its own live Stripe account already \(acct_live9\), and two Stripe accounts can't be merged: acme's customers, subscriptions and payouts would stay behind\./);
    w.db.prepare("DELETE FROM stripe_account WHERE account_id = 'acct_live9'").run();
    w.db.prepare("INSERT INTO stripe_shared_company (company_id, account_id, user_id, confirmed_at) VALUES ('c2', 'acct_owner', 'u1', ?)").run(now);
    await refused({}, /^beta sells through the founder's own Stripe account, and two Stripe accounts can't be merged\./);
    w.db.prepare("DELETE FROM stripe_shared_company").run();
    await refused({ to: "other" }, /./);
    await refused({}, /./, "u2");
    // A builder's share runs on either company: refused, unless both have the same builder; an ended one doesn't count
    w.db.prepare("INSERT INTO company_builder (company_id, builder_user_id, first_owner_id, handed_over_at) VALUES ('c1', 'u2', 'u1', ?)").run(now);
    await refused({}, /^acme was built by someone else and handed over: they get a share of the fee on its payments until \d{4}-\d\d-\d\d, and moving the payments would change what they get\./);
    w.db.prepare("UPDATE company_builder SET company_id = 'c2' WHERE company_id = 'c1'").run();
    await refused({}, /^beta was built by someone else and handed over/);
    w.db.prepare("INSERT INTO company_builder (company_id, builder_user_id, first_owner_id, handed_over_at) VALUES ('c1', 'u2', 'u1', ?)").run(now);
    assert.equal((await w.move({ name: "shop", withPayments: true, dryRun: true })).error, false, "the same builder on both");
    w.db.prepare("DELETE FROM company_builder WHERE company_id = 'c1'").run();
    w.db.prepare("UPDATE company_builder SET handed_over_at = '2024-01-01T00:00:00.000Z'").run();
    assert.equal((await w.move({ name: "shop", withPayments: true, dryRun: true })).error, false, "a share that ended");
    w.db.prepare("DELETE FROM company_builder").run();
    w.db.prepare("UPDATE company SET fee_bps = 500 WHERE id = 'c1'").run();
    await refused({}, /^acme and beta have different fees on payments \(5% and 10%\)/);
    w.db.prepare("UPDATE company SET fee_bps = NULL WHERE id = 'c1'").run();
    w.db.prepare("UPDATE stripe_account SET created_for_email = 'client@example.com' WHERE account_id = 'acct_live1'").run();
    await refused({}, /^acme's live Stripe account is in a client's name/);
    w.db.prepare("UPDATE stripe_account SET created_for_email = NULL WHERE account_id = 'acct_live1'").run();
    // Not for other kinds, nor inside one company
    const domain = JSON.parse(((await runMoveTool(w.env, { grant: { user_id: "u1" } } as any, { kind: "domain", name: "x.example", from: "acme", to: "beta", withPayments: true })) as any).content[0].text);
    assert.equal(domain.error, 'withPayments is for kind "app" only.');
    await refused({ to: "acme", as: "store" }, /^withPayments is for a move to another company/);
    // No account of its own: nothing to take along
    w.db.prepare("DELETE FROM stripe_account WHERE company_id = 'c1'").run();
    const none = await w.move({ name: "shop", withPayments: true, dryRun: true });
    assert.match(none.body.error, /^acme has no Stripe account of its own, so there are no payments to move: move it without withPayments\.$/);
    // It moves fine after all (with its payments), once everything is clear
    w.db.prepare("INSERT INTO stripe_account (company_id, mode, account_id, created_at, updated_at) VALUES ('c1', 'live', 'acct_live1', ?1, ?1)").run(now);
    const ok = await w.move({ name: "shop", withPayments: true });
    assert.equal(ok.error, false, ok.text);
    assert.deepEqual(accountsOf(w), [{ company_id: "c2", mode: "live", account_id: "acct_live1" }]);
  } finally {
    w.cleanup();
  }
});

await test("withPayments at the switch: a handover meanwhile, or an account the target got meanwhile, stops it with nothing changed", async () => {
  const { w, keys } = await shopWorld();
  try {
    // The target gets a live account of its own while the app is copied
    w.stubs.set("outFreeze", async (id) => {
      w.stubs.delete("outFreeze");
      w.db.prepare("INSERT INTO stripe_account (company_id, mode, account_id, created_at, updated_at) VALUES ('c2', 'live', 'acct_live9', ?1, ?1)").run(new Date().toISOString());
      const c = w.companies[id];
      return (await runMoveStep({ apps: c.apps, env: c.workerEnv, companyId: id, repoCtx: async () => ({}) as any }, "outFreeze", { name: "shop", incarnation: lastPlan.incarnation, fingerprint: lastPlan.fingerprint })).out;
    });
    let lastPlan: any = null;
    w.stubs.set("outPlan", async (id, a) => (lastPlan = (await runMoveStep({ apps: w.companies[id].apps, env: w.companies[id].workerEnv, companyId: id, repoCtx: async () => ({}) as any }, "outPlan", a)).out));
    const out = await w.move({ name: "shop", withPayments: true });
    assert.ok(out.error);
    assert.match(out.body.error, /^Not moved: beta got a Stripe account of its own during the move, and two can't be merged/);
    assert.deepEqual(w.q("SELECT DISTINCT company_id FROM stripe_account WHERE account_id IN ('acct_test1', 'acct_live1')"), [{ company_id: "c1" }]);
    assert.equal((await resolveKey(w.d1, keys.live))?.accountId, "acct_live1");
    w.db.prepare("DELETE FROM stripe_account WHERE account_id = 'acct_live9'").run();
    // beta is handed over to someone else while the app is copied
    w.stubs.set("outFreeze", async (id) => {
      w.stubs.delete("outFreeze");
      w.db.prepare("UPDATE company SET user_id = 'u2' WHERE id = 'c2'").run();
      const c = w.companies[id];
      return (await runMoveStep({ apps: c.apps, env: c.workerEnv, companyId: id, repoCtx: async () => ({}) as any }, "outFreeze", { name: "shop", incarnation: lastPlan.incarnation, fingerprint: lastPlan.fingerprint })).out;
    });
    const handed = await w.move({ name: "shop", withPayments: true });
    assert.ok(handed.error);
    assert.match(handed.body.error, /^Not moved: acme's Stripe account, or whose the companies are, changed during the move/);
    assert.deepEqual(w.q("SELECT DISTINCT company_id FROM stripe_account WHERE account_id IN ('acct_test1', 'acct_live1')"), [{ company_id: "c1" }]);
    assert.equal((await resolveKey(w.d1, keys.live))?.accountId, "acct_live1", "acme's keys work again");
  } finally {
    w.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
