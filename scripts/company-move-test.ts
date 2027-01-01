// Checks for the move tool's app and its company halves (src/mcp/mcp-move.ts,
// src/capabilities/hosting/app-move.ts, src/platform/move-steps.ts, the
// wrapper's move operations in app-runtime.ts, AppHost's freeze):
// node scripts/check.mjs move-company. Two fake companies of one owner (the
// real CompanyApps, AppHosts and wrapper in Node, D1 on SQLite with every
// migration, an in-memory R2 bucket); each company DO's moveStep is the
// real runMoveStep, its arguments and answers copied as RPC copies them.
// Covered: an app with versions (rollback history), documents, a Durable
// Object's SQL rows (BLOBs too) and keys (a Date, a Map), full-text tables
// (fts5, also over external content; another virtual table refused), a KV namespace,
// files (env.FILES), a secret (copied sealed; its value never in an
// answer), a cron, sign-ups; dryRun; name clashes; owner only; its own
// domain (refused without withDomains, moved with it); a failure on the way
// (the target's copy goes, the source runs and writes as before); an
// object's alarm (its own step, tried again) and a copy cut off (the object
// again from its start); the
// freeze (reads work, writes fail, then work again); the old copy in the
// source's trash; recorded in both companies' activity; the website as any
// app; another name there (as), also inside one company. A big app (over
// MOVE_LIMITS) in the background (app-move-job.ts): 205 objects and one of
// many pages, cut off mid-page and resumed, written to while it copies
// (copied again), serving all along, the switch only at the end, the
// counts equal; stopped on errors (paused: writes work, deploys wait),
// going on, cancelled; and what the reviews found. Every app in the
// background in production (MOVE_LIMITS.inOneCall; here true for the steps
// above): a small one answers at once with its job; the phone, withPayments
// and a job's refusal still in the call. A copy a stopped move left in the
// target: kept while its move sends steps or its job runs or waits, then
// "incomplete" in listApps and replaced by the next move (not an hour
// later); a job from before the copy's record gets one. The domain kind:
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
import { MoveInSteps, MoveOutSteps } from "../src/capabilities/hosting/app-move-steps";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { thereForMove } from "../src/capabilities/files/copy-object";
import { fileIndex } from "../src/capabilities/files/file-index";
import { readFileSync, readdirSync } from "node:fs";
import { setFlagsFromString } from "node:v8";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fakeCompany } from "./app-fakes";
// The second part first: its modules load in the order the worker needs
import "../src/late-part";
import { MOVE_LIMITS, MoveOut } from "../src/capabilities/hosting/app-move";
import { MOVE_JOB_LIMITS, MOVE_JOB_TRIED_RETRIES, checksAhead, freezeMovedAlarm, moveJobEstimate, moveJobMinutesLeft, moveGroupStatus, moveJobTick, moveJobView, passingError, readOnlyMsOf, readOnlyOpen } from "../src/capabilities/hosting/app-move-job";
import { MOVE_COUNTS_OP, MOVE_EXPORT_OP, OP_HEADER } from "../src/capabilities/hosting/runtime-api";
import { runMoveTool, MOVE_SWITCH, countsDiffer } from "../src/mcp/mcp-move";
import { applyHits, ensureAnalytics } from "../src/capabilities/analytics/analytics";
import { analyticsSummary } from "../src/capabilities/analytics/analytics-summary";
import { runMoveStep } from "../src/platform/move-steps";
import { catchallTarget } from "../src/capabilities/domains/host-routes";
import { DOMAINS_READ, planDomainMove } from "../src/capabilities/domains/domain-manage";
import { lockCompany } from "../src/platform/company-lock";
import { completeTransfer, transferBlockers } from "../src/platform/handover";
import { appTools } from "../src/capabilities/hosting/apps-tools";
import { saveSecret } from "../src/platform/secrets";
import { CompanyTrash } from "../src/platform/trash";
import { REPO_TABLE_SQL } from "../src/capabilities/git/repo-tables";
import { STATIC_SIGNUP_SQL } from "../src/capabilities/hosting/static-signups";
import { fanOutEvent, handleConnectWebhook, newApiKey, registerKey, resolveKey, retryStripeDeliveries, stripeSignatureHeader } from "../src/capabilities/payments/stripe-connect";
import { seal } from "../src/platform/secrets";
import { fileObjects, withFileIndex } from "./file-index-fakes";
import { COMPANY_MOVE_LIMITS, PLAN_LIMITS } from "../src/mcp/mcp-move-company";
import { COMPANY_FILES_PAGE } from "../src/capabilities/files/doc-files";
import { DOCS_PAGE } from "../src/platform/company-move-steps";
import { DOC_REV_SQL } from "../src/platform/doc-store";
import { regionEnv } from "../src/platform/region-files";
import { FREEZE_LIMITS } from "../src/capabilities/hosting/app-host";
import { resetCompanyRegions } from "../src/platform/company-region";
import { forgetOutsideEu } from "../src/platform/outside-eu";
import { open as openSealed } from "../src/platform/secrets";

// So many worlds' regexes, compiled, fill V8's code space on an arm Mac (an
// "out of memory" with the heap half empty): read them instead
if (process.arch === "arm64") setFlagsFromString("--regexp-interpret-all");
const ROOT = process.env.OP_ROOT || process.cwd();
// No wait for the edge's host cache after a domain switch here
MOVE_SWITCH.waitMs = 0;
// A small app moves in the call here (the move's own steps, checked one by
// one); production moves every app in the background (MOVE_LIMITS.inOneCall
// false): the tests of that set it back
MOVE_LIMITS.inOneCall = true;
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
/** "late": the tests from here on run in a process of their own too
 *  (company-move-late-test.ts), for the same reason */
let part = "";
// (OP_ONLY=<regex>: only those, while writing one)
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  if (process.env.OP_ONLY && !new RegExp(process.env.OP_ONLY).test(name)) return;
  // The one with 11 apps in a process of its own (company-move-many-test.ts): each start of
  // an app imports its code again (app-fakes.ts), and Node has room for so much compiled code
  if ((name.startsWith("payments with 11 apps") ? "many" : part) !== (process.env.OP_PART ?? "")) return;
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

const md5 = (b: Uint8Array) => createHash("md5").update(b).digest("hex");
function memoryR2() {
  const objects = new Map<string, { bytes: Uint8Array; contentType?: string; uploaded: Date; custom?: Record<string, string> }>();
  const meta = (key: string, o: { bytes: Uint8Array; contentType?: string; uploaded: Date; custom?: Record<string, string> }) => ({
    key,
    size: o.bytes.byteLength,
    uploaded: o.uploaded,
    etag: md5(o.bytes),
    httpEtag: `"${md5(o.bytes)}"`,
    version: "v",
    httpMetadata: { contentType: o.contentType },
    customMetadata: { ...o.custom },
    writeHttpMetadata: (h: Headers) => o.contentType && h.set("content-type", o.contentType)
  });
  // (each write later than the one before, never ahead of the clock by more than its own ms)
  let last = 0;
  /** Runs between a put's body being read and stored */
  const hooks: { put?: (key: string) => Promise<void> } = {};
  return {
    objects,
    hooks,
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
    async put(key: string, value: any, opts?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string>; onlyIf?: Headers | { etagMatches?: string } }) {
      const bytes = value instanceof Uint8Array ? value.slice() : typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(await new Response(value).arrayBuffer());
      await hooks.put?.(key);
      const there = objects.get(key);
      const only = opts?.onlyIf;
      if (only instanceof Headers ? only.get("if-none-match") === "*" && there : only?.etagMatches && (!there || md5(there.bytes) !== only.etagMatches)) return null;
      // (never the same ms twice, and never ahead of the clock)
      while (Date.now() <= last);
      last = Date.now();
      objects.set(key, { bytes, contentType: opts?.httpMetadata?.contentType, custom: opts?.customMetadata, uploaded: new Date(last) });
      return meta(key, objects.get(key)!);
    },
    async list(o: { prefix?: string; cursor?: string; startAfter?: string; limit?: number; delimiter?: string } = {}) {
      const keys = [...objects.keys()].filter((k) => k.startsWith(o.prefix || "")).sort();
      const out: any[] = [];
      for (const k of keys) {
        if (o.cursor && k <= o.cursor) continue;
        // (R2's startAfter: the keys after this one)
        if (o.startAfter && k <= o.startAfter) continue;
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
  // The companies' file index: in their objects (file-index.ts)
  const files = fileObjects(d1);
  for (const id of ["c1", "c2"]) {
    const c = fakeCompany({ companyId: id });
    c.workerEnv.DB = d1;
    c.workerEnv.FILES = r2;
    c.workerEnv.COMPANY_DO = withFileIndex(c.workerEnv.COMPANY_DO, files);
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
      ...files.door(id),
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
  // A company DO asks another's moveStep (MoveIn: whether a copy's move
  // still holds it) as the worker does
  for (const id of ["c1", "c2"]) {
    const ns = companies[id].workerEnv.COMPANY_DO;
    const get = ns.get;
    ns.get = (x: any) => {
      const st = get(x);
      const other = String(typeof x?.name === "string" ? x.name : x);
      return new Proxy(st, { get: (t, k, r) => (k === "moveStep" ? (COMPANY_DO.get(other) as any).moveStep : Reflect.get(t, k, r)) });
    };
  }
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
  return { db, d1, r2, files, companies, env, move, req, q, notes, steps, failing, asleep, stubs, real, cleanup };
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
    // An image of its folder: a company file at its path (doc-files.ts)
    await w.r2.put("c1/files/apps/notes/img/logo.png", "png bytes");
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
    assert.ok(w.r2.objects.has("c2/files/apps/notes/img/logo.png"), "its folder's image, there too");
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
    // ... and its folder's image went to the trash with its documents (one entry)
    const docEntry = trash.find((t) => t.kind === "document");
    assert.ok(!w.r2.objects.has("c1/files/apps/notes/img/logo.png") && [...w.r2.objects.keys()].some((k) => k.startsWith("c1/trash/") && k.endsWith("/apps/notes/img/logo.png")), [...w.r2.objects.keys()].join(", "));
    assert.equal(JSON.parse(docEntry.data).files, 1, docEntry.data);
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

/** An app with full-text search in its object: fts5 with its text stored,
 *  and one over an external content table kept by a trigger. */
const SEARCH_JS = `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, txt TEXT, published INTEGER NOT NULL DEFAULT 1)");
    sql.exec("CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(title, body, tokenize = 'porter')");
    sql.exec("CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(txt, content = 'notes', content_rowid = 'id')");
    sql.exec("CREATE TRIGGER IF NOT EXISTS notes_ai AFTER INSERT ON notes WHEN new.published = 1 BEGIN INSERT INTO notes_fts (rowid, txt) VALUES (new.id, new.txt); END");
  }
  async fetch(request) {
    const url = new URL(request.url);
    const sql = this.ctx.storage.sql;
    try {
      if (url.pathname === "/seed") {
        for (let i = 1; i <= 300; i++) sql.exec("INSERT INTO docs (rowid, title, body) VALUES (?, ?, ?)", i * 3, "title " + i, i % 5 === 0 ? "running foxes" : "plain words " + i);
        sql.exec("INSERT INTO notes (id, txt, published) VALUES (4, 'a note about turtles', 1), (6, 'a secret draft note', 0), (9, 'another note', 1)");
        // An index setting of the app's own
        sql.exec("INSERT INTO docs (docs, rank) VALUES ('rank', 'bm25(5.0, 1.0)')");
        return Response.json({ ok: true });
      }
      if (url.pathname === "/rtree") {
        sql.exec("CREATE VIRTUAL TABLE IF NOT EXISTS boxes USING rtree(id, x0, x1)");
        return Response.json({ ok: true });
      }
      if (url.pathname === "/note") {
        sql.exec("INSERT INTO notes (id, txt) VALUES (?, ?)", Number(url.searchParams.get("id")), url.searchParams.get("t"));
        return Response.json({ ok: true });
      }
      if (url.pathname === "/search") {
        const hits = (t, q) => sql.exec("SELECT rowid AS r FROM " + t + " WHERE " + t + " MATCH ? ORDER BY rowid", q).toArray().map((x) => x.r);
        return Response.json({ run: hits("docs", "run"), plain: hits("docs", "plain").length, turtles: hits("notes_fts", "turtles"), note: hits("notes_fts", "note"), draft: hits("notes_fts", "draft"), zebra: hits("notes_fts", "zebra"), rank: sql.exec("SELECT v FROM docs_config WHERE k = 'rank'").toArray().map((x) => x.v) });
      }
    } catch (e) {
      return Response.json({ error: String((e && e.message) || e) }, { status: 500 });
    }
    return new Response("not found", { status: 404 });
  }
}
export default { fetch: (request, env) => env.APP.get(env.APP.idFromName("main")).fetch(request) };
`;

await test("an app with full-text search (fts5: its text stored, and over an external content table indexing published notes only) moves: the same hits there, new notes indexed by its trigger; an rtree table refuses the move, naming its module", async () => {
  const w = world();
  try {
    const c1 = w.companies.c1;
    c1.write("apps/search/index.js", SEARCH_JS);
    const v = await c1.apps.deploy({ name: "search", goLive: true }, "acme");
    assert.equal(v.error, undefined, String(v.error));
    assert.deepEqual((await w.req("c1", "search", "/seed")).json, { ok: true });
    const before = (await w.req("c1", "search", "/search")).json;
    assert.deepEqual([before.run.length, before.plain, before.turtles, before.note, before.draft, before.rank], [60, 240, [4], [4, 9], [], ["bm25(5.0, 1.0)"]], JSON.stringify(before));
    const out = await w.move({ name: "search" });
    assert.equal(out.error, false, out.text);
    assert.equal(out.body.moved, true);
    assert.deepEqual((await w.req("c2", "search", "/search")).json, before, "the same hits after the move: the draft (never indexed) still not found, the rank setting along");
    assert.deepEqual((await w.req("c2", "search", "/note?id=20&t=a%20zebra")).json, { ok: true });
    assert.deepEqual((await w.req("c2", "search", "/search")).json.zebra, [20], "the trigger indexes new notes there");
    // Another virtual table: refused before anything moves, naming it
    c1.write("apps/other/index.js", SEARCH_JS);
    assert.equal((await c1.apps.deploy({ name: "other", goLive: true }, "acme")).error, undefined);
    assert.deepEqual((await w.req("c1", "other", "/rtree")).json, { ok: true });
    const no = await w.move({ name: "other" });
    assert.equal(no.error, true, no.text);
    assert.match(no.text, /the virtual table \\?"boxes\\?" \(rtree\) can't be copied: only full-text tables \(fts5\) can/);
    assert.ok(c1.apps.list("acme").some((a: any) => a.name === "other"), "it stays");
    assert.deepEqual((await w.req("c1", "other", "/search")).json.turtles, [], "and runs as before");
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

await test("an app out of a company whose owner blocks AI and phone outside the EU, into one that doesn't: refused beforehand, also as a dry run, with who decides and where; both blocked, or the block off: it moves", async () => {
  const w = world();
  const set = (id: string, region: string | null, blocked: boolean) => {
    w.db.prepare(`UPDATE "company" SET region = ?, outside_eu_blocked_at = ? WHERE id = ?`).run(region, blocked ? new Date().toISOString() : null, id);
    resetCompanyRegions();
    forgetOutsideEu();
  };
  try {
    w.companies.c1.write("apps/dup/index.html", "<h1>dup</h1>");
    assert.equal((await w.companies.c1.apps.deploy({ name: "dup" }, "x")).error, undefined);
    set("c2", "eu", false);
    set("c1", "eu", true);
    const apps = () => [w.companies.c1, w.companies.c2].map((c) => c.apps.list("x").map((a: any) => a.name));
    const before = apps();
    for (const dryRun of [true, false]) {
      const r = await w.move({ name: "dup", dryRun });
      assert.ok(r.error);
      assert.match(r.body.error, /^Not moved: AI and phone outside the EU are off in .*Only the owner decides this, signed in\. They block them in .* too \(off again there with their passkey\): .*dashboard\/c2#outside-eu\. Or the owner turns them on in .*dashboard\/c1#outside-eu$/);
      assert.deepEqual(apps(), before, "nothing moved");
    }
    set("c2", null, false);
    assert.match((await w.move({ name: "dup", dryRun: true })).body.error, /isn't an EU company and has no such block, so the owner first turns them on in/);
    set("c2", "eu", true);
    assert.equal((await w.move({ name: "dup", dryRun: true })).error, false, "blocked in both");
    set("c2", "eu", false);
    assert.ok((await w.move({ name: "dup" })).error);
    set("c1", "eu", false);
    assert.equal((await w.move({ name: "dup", dryRun: true })).error, false, "the block off");
    // Turned on while it copies: stopped before the switch, nothing left there
    w.stubs.set("inEnable", async (id, x) => {
      set("c1", "eu", true);
      return w.real(id, "inEnable", x);
    });
    const late = await w.move({ name: "dup" });
    w.stubs.clear();
    assert.match(late.body.error, /^Not moved: AI and phone outside the EU are off in .*'s dup is as it was/);
    assert.deepEqual(apps(), before, "nothing moved");
  } finally {
    w.cleanup();
    resetCompanyRegions();
    forgetOutsideEu();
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
    assert.deepEqual(waits, { wait: "The app is turned off.", ms: 30_000 });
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
    const plan = (await new MoveOutSteps(c1.apps.moveOut).plan("notes")) as any;
    assert.match(String(((await new MoveOutSteps(c1.apps.moveOut).hold("notes", a.created_at, "other")) as any).error), /changed since the plan/);
    assert.match(String((await new MoveOutSteps(c1.apps.moveOut).freeze("notes", a.created_at, plan.fingerprint) as any).error), /isn't held/);
    assert.ok(!("error" in (await new MoveOutSteps(c1.apps.moveOut).hold("notes", a.created_at, plan.fingerprint))));
    // Held: no deploys (from the start of the copy)
    assert.match(String((await c1.apps.deploy({ name: "notes", goLive: true }, "acme")).error), /moving/i);
    const fz = await new MoveOutSteps(c1.apps.moveOut).freeze("notes", a.created_at, plan.fingerprint);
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
    assert.ok(!("error" in (await new MoveOutSteps(c1.apps.moveOut).hold("notes", a.created_at, plan.fingerprint))));
    c1.write("apps/notes/README.md", "edited during the copy");
    assert.match(String((await new MoveOutSteps(c1.apps.moveOut).freeze("notes", a.created_at, plan.fingerprint) as any).error), /changed during the copy/);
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
    // Left while copying: turned off, replaced by the next move once its
    // move is silent (MOVE_LIMITS.copyBeatMs), not an hour later
    await notesApp(w, "again");
    w.stubs.set("inAbort", () => ({ ok: true }));
    w.stubs.set("inSecrets", () => { throw new Error("cut off"); });
    assert.ok((await w.move({ name: "again", as: "half" })).error);
    w.stubs.clear();
    assert.match((await w.move({ name: "again", as: "half" })).body.error, /being moved into the target company already\. If that move stopped, its copy there is replaced from \d\d:\d\d UTC \(5 minutes after its last step\)/);
    c2.sql.exec("UPDATE app_move_copy SET beat = beat - ? WHERE app = 'half'", MOVE_LIMITS.copyBeatMs + 1000);
    const out = await w.move({ name: "again", as: "half" });
    assert.equal(out.error, false, out.text);
    assert.equal((await w.req("c2", "half", "/list")).json.notes.length, 2);
  } finally {
    w.cleanup();
  }
});

/** Every subdomain of a zone registered in acme to an app there (domain-catchall.ts), live at Cloudflare */
function catchallOf(w: ReturnType<typeof world>, app: string, zone = "example.org", o: { state?: string; registered?: boolean } = {}) {
  const now = "2026-12-01T00:00:00.000Z";
  if (o.registered !== false)
    w.db.prepare(`INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at) VALUES (?, ?, 'c1', 'u1', 1, 'registered', 1000, 1000, 1300, '{}', ?, ?, ?)`).run(`dr_${zone}`, zone, now, now, now);
  w.db.prepare(`INSERT INTO domain_catchall (zone, company_id, app_name, account, zone_id, route_id, skip_routes, dns_record_id, state, created_at, updated_at) VALUES (?, 'c1', ?, 'registrar', 'z1', 'route_1', '{"api.example.org":"route_2"}', 'rec_1', ?, ?, ?)`).run(zone, app, o.state ?? "live", now, now);
}
const catchalls = (w: ReturnType<typeof world>) => w.q(`SELECT zone, company_id, app_name, route_id, skip_routes, dns_record_id, state FROM domain_catchall ORDER BY zone`) as any[];
const CATCHALL = { zone: "example.org", route_id: "route_1", skip_routes: '{"api.example.org":"route_2"}', dns_record_id: "rec_1", state: "live" };

await test("refused beforehand, also as a dry run: the company's numbers go to the app", async () => {
  const w = world();
  try {
    await staticSite(w, "c1", "acme");
    const now = new Date().toISOString();
    w.db.prepare(`INSERT INTO phone_number (sid, company_id, number, country, type, app, monthly_micros, paid_until, created_at, updated_at) VALUES ('PN1', 'c1', '+14155550123', 'US', 'local', 'site', 1, ?, ?, ?)`).run(now, now, now);
    assert.match((await w.move({ name: "site" })).body.error, /site answers \+14155550123 in acme: move the phone/);
    assert.match((await w.move({ name: "site", as: "brand" })).body.error, /in acme: point it at another app first/);
    assert.match((await visit(w, "c1")).text, /acme new/);
  } finally {
    w.cleanup();
  }
});

await test("a catch-all (every subdomain of a domain to the app): refused without withDomains; with it, it goes to the new company at the switch with its Cloudflare route and records as they were, served there though the domain's registration is still in the old one; a subdomain never has no app", async () => {
  const w = world();
  try {
    await notesApp(w);
    catchallOf(w, "notes");
    const at = async (h = "anything.example.org") => {
      const t = await catchallTarget(w.env.DB, h);
      return t && `${t.companyId}:${t.app}`;
    };
    assert.equal(await at(), "c1:notes");
    const no = await w.move({ name: "notes" });
    assert.match(no.body.error, /notes serves \*\.example\.org in acme\. Move it with its domains: the same call with withDomains: true/);
    assert.deepEqual(no.body.domains, ["*.example.org"]);
    const dry = await w.move({ name: "notes", withDomains: true, dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.ok(dry.body.moves.some((m: string) => /^\*\.example\.org: every subdomain \(switches with the app/.test(m)), dry.text);
    assert.deepEqual(catchalls(w), [{ ...CATCHALL, company_id: "c1", app_name: "notes" }], "a dry run changes nothing");
    // Asked at every step of the move: always one of the two apps
    const seen: (string | null)[] = [];
    for (const step of ["inEnable", "outFinish", "inDone"]) w.stubs.set(step, async (id, a) => (seen.push(await at()), w.real(id, step, a)));
    const out = await w.move({ name: "notes", withDomains: true });
    assert.equal(out.error, false, out.text);
    assert.deepEqual([...new Set(seen)], ["c1:notes", "c2:notes"], seen.join());
    assert.deepEqual(catchalls(w), [{ ...CATCHALL, company_id: "c2", app_name: "notes" }]);
    assert.equal(await at(), "c2:notes");
    assert.equal((w.q(`SELECT company_id FROM domain_registration`)[0] as any).company_id, "c1", "the registration moves by its own step");
    // The old company handed over to someone else: it stops at once
    w.db.exec(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`);
    assert.equal(await at(), null);
    w.db.exec(`UPDATE "company" SET user_id = 'u1' WHERE id = 'c1'`);
    // The same back, under another name; then a rename inside one company
    const back = await w.move({ name: "notes", from: "beta", to: "acme", as: "memo", withDomains: true });
    assert.equal(back.error, false, back.text);
    assert.equal(await at(), "c1:memo");
    const renamed = await w.move({ name: "memo", from: "acme", to: "acme", as: "pad", withDomains: true });
    assert.equal(renamed.error, false, renamed.text);
    assert.deepEqual(catchalls(w), [{ ...CATCHALL, company_id: "c1", app_name: "pad" }]);
  } finally {
    w.cleanup();
  }
});

await test("a catch-all with a move that fails at the switch: back at the old app with everything as it was; one being removed stays behind; one that changed meanwhile stops the move with nothing moved", async () => {
  const w = world();
  try {
    await notesApp(w);
    catchallOf(w, "notes");
    catchallOf(w, "notes", "gone.example", { state: "removing" });
    const was = catchalls(w);
    w.failing.set("outFinish", 1);
    const failed = await w.move({ name: "notes", withDomains: true });
    assert.ok(failed.error);
    assert.deepEqual(catchalls(w), was);
    assert.equal((await w.req("c1", "notes", "/add?t=after")).status, 200, "the old app writes on");
    // Sent to another app right before the switch
    w.stubs.set("inEnable", async (id, a) => {
      w.db.exec(`UPDATE domain_catchall SET app_name = 'other' WHERE zone = 'example.org'`);
      return w.real(id, "inEnable", a);
    });
    const changed = await w.move({ name: "notes", withDomains: true });
    assert.ok(changed.error);
    assert.match(changed.text, /changed meanwhile/);
    assert.deepEqual(catchalls(w).map((c) => [c.zone, c.company_id, c.app_name]), [["example.org", "c1", "other"], ["gone.example", "c1", "notes"]]);
    w.stubs.clear();
    w.db.exec(`UPDATE domain_catchall SET app_name = 'notes' WHERE zone = 'example.org'`);
    const out = await w.move({ name: "notes", withDomains: true });
    assert.equal(out.error, false, out.text);
    assert.deepEqual(catchalls(w).map((c) => [c.zone, c.company_id, c.state]), [["example.org", "c2", "live"], ["gone.example", "c1", "removing"]]);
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
      w.files.rows("c2").set({ key: theirs, size: 6, ver: "v", updated_at: new Date().toISOString() });
    };
    // Between the check and the copy, beta deploys its own website
    w.stubs.set("outHold", async (_id, a) => {
      w.stubs.delete("outHold");
      await staticSite(w, "c2", "beta");
      await put();
      return await new MoveOutSteps(w.companies.c1.apps.moveOut).hold(a.name, a.incarnation, a.fingerprint);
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
    w.files.rows("c2").set({ key: name, size: 6, ver: "v", updated_at: "x" });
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
    const plan = (await new MoveOutSteps(c1.apps.moveOut).plan("notes")) as any;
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
    const says = /at most 2 MB at its next deploy \(the website: 8 MB\), and 5,000 visits a day/;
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
async function shopWorld(o: { otherShop?: boolean; more?: string[]; linkSite?: boolean } = {}) {
  const w = world();
  const now = new Date().toISOString();
  w.db
    .prepare(
      "INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, payouts_enabled, details_submitted, created_at, updated_at) VALUES ('c1', 'test', 'acct_test1', 1, 1, 1, ?1, ?1), ('c1', 'live', 'acct_live1', 1, 1, 1, ?1, ?1)"
    )
    .run(now);
  for (const name of ["shop", ...(o.otherShop ? ["shop2"] : []), ...(o.more ?? [])]) {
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

// ---------- A big app, in the background (app-move-job.ts) ----------

const BIG_JS = `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS big (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)");
  }
  async fetch(request) {
    const url = new URL(request.url);
    const sql = this.ctx.storage.sql;
    // A write the app doesn't catch (its error is the runtime's 500)
    if (url.pathname === "/put") {
      sql.exec("INSERT INTO big (body) VALUES (?)", "put");
      return Response.json({ ok: true });
    }
    try {
      if (url.pathname === "/fill") {
        const n = Number(url.searchParams.get("n"));
        const pad = "x".repeat(1000);
        for (let i = 0; i < n; i++) sql.exec("INSERT INTO big (body) VALUES (?)", pad + (url.searchParams.get("t") || "") + i);
        await this.ctx.storage.put("filled:" + (url.searchParams.get("t") || ""), n);
        return Response.json({ ok: true });
      }
      if (url.pathname === "/item") {
        const r = await this.env.OBJECTS.Item.get("i" + url.searchParams.get("k")).fetch("https://x/add?t=" + (url.searchParams.get("t") || ""));
        return new Response(await r.text(), { status: r.status, headers: { "content-type": "application/json" } });
      }
      if (url.pathname === "/file") {
        await this.env.FILES.put("f/" + url.searchParams.get("t") + ".txt", "file " + url.searchParams.get("t"));
        return Response.json({ ok: true });
      }
      if (url.pathname === "/fdel") {
        await this.env.FILES.delete("f/" + url.searchParams.get("t") + ".txt");
        return Response.json({ ok: true });
      }
      if (url.pathname === "/fget") {
        const f = await this.env.FILES.get("f/" + url.searchParams.get("t") + ".txt");
        return Response.json({ file: f ? await new Response(f.body).text() : null });
      }
      if (url.pathname === "/alarm") {
        await this.ctx.storage.setAlarm(Number(url.searchParams.get("at")));
        return Response.json({ ok: true });
      }
      if (url.pathname === "/delalarm") { await this.ctx.storage.deleteAlarm(); return Response.json({ ok: true }); }
      if (url.pathname === "/getalarm") return Response.json({ at: await this.ctx.storage.getAlarm() });
      // A visitor's WebSocket, to its Item (the fakes have none: "not found" once it may open)
      if (url.pathname === "/ws") return await this.env.OBJECTS.Item.get("i" + url.searchParams.get("k")).fetch("https://x/ws", { headers: { Upgrade: "websocket" } });
      if (["/mk", "/tables", "/hold", "/visit", "/due"].includes(url.pathname)) {
        const r = await this.env.OBJECTS.Item.get("i" + url.searchParams.get("k")).fetch("https://x" + url.pathname + url.search);
        return new Response(await r.text(), { status: r.status, headers: { "content-type": "application/json" } });
      }
      if (url.pathname === "/all") {
        const n = Number(url.searchParams.get("n"));
        const items = [];
        for (let k = 0; k < n; k++) items.push((await (await this.env.OBJECTS.Item.get("i" + k).fetch("https://x/list")).json()).rows);
        const big = sql.exec("SELECT COUNT(*) AS n, SUM(length(body)) AS b FROM big").toArray()[0];
        return Response.json({ big, keys: [...(await this.ctx.storage.list({ prefix: "filled:" })).keys()], items });
      }
    } catch (e) {
      return Response.json({ error: String((e && e.message) || e) }, { status: 500 });
    }
    return new Response("not found", { status: 404 });
  }
}
export class Item extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS row (id INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT)");
  }
  async fetch(request) {
    const url = new URL(request.url);
    const sql = this.ctx.storage.sql;
    // A visitor who comes back: the object plans its next clean-up, then stores the visit
    if (url.pathname === "/visit") {
      await this.ctx.storage.setAlarm(Number(url.searchParams.get("at")));
      sql.exec("INSERT INTO row (t) VALUES ('visit')");
      return Response.json({ ok: true });
    }
    if (url.pathname === "/due") return Response.json({ at: await this.ctx.storage.getAlarm() });
    try {
      if (url.pathname === "/add") {
        sql.exec("INSERT INTO row (t) VALUES (?)", url.searchParams.get("t"));
        return Response.json({ ok: true });
      }
      if (url.pathname === "/list") return Response.json({ rows: sql.exec("SELECT t FROM row ORDER BY id").toArray().map((r) => r.t) });
      // A request that runs until the test lets it end (globalThis.__testHolds)
      if (url.pathname === "/hold") {
        await new Promise((r) => (globalThis.__testHolds ||= []).push(r));
        return Response.json({ ok: true });
      }
      // A change of its schema alone (no row written)
      if (url.pathname === "/mk") {
        sql.exec("CREATE TABLE IF NOT EXISTS extra (a TEXT)");
        return Response.json({ ok: true });
      }
      if (url.pathname === "/tables") return Response.json({ tables: sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_openpolsia%' ORDER BY name").toArray().map((r) => r.name) });
    } catch (e) {
      return Response.json({ error: String((e && e.message) || e) }, { status: 500 });
    }
    return new Response("not found", { status: 404 });
  }
  // A WebSocket's message (Hibernation API): "ping" writes nothing
  async webSocketMessage(ws, message) {
    if (message !== "ping") this.ctx.storage.sql.exec("INSERT INTO row (t) VALUES (?)", String(message));
  }
}
export default { fetch: (request, env) => env.APP.get(env.APP.idFromName("main")).fetch(request) };
`;
const ITEMS = 205;
/** How many background moves a company has (none: no table yet either) */
const jobsIn = (c: any) => [...c.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'app_move_job'")].length ? [...c.sql.exec("SELECT 1 FROM app_move_job")].length : 0;

/** The big app in c1: ITEMS objects of class Item, App "main" over many
 *  export pages, keys, files. Fast and paced only by the test. */
async function bigApp(w: ReturnType<typeof world>) {
  const c1 = w.companies.c1;
  // More objects busy at once than a company's usual most (the test makes them in a row)
  for (const c of Object.values(w.companies)) (c.apps as any).busyObjectsMax = 10_000;
  c1.write("apps/big/index.js", BIG_JS);
  const v = await c1.apps.deploy({ name: "big", goLive: true }, "acme");
  assert.equal(v.error, undefined, String(v.error));
  const ok = async (path: string) => {
    const r = await w.req("c1", "big", path);
    assert.deepEqual(r.json, { ok: true }, `${path}: ${r.status} ${r.text.slice(0, 300)} ${r.error || ""}`);
  };
  await ok("/fill?n=300&t=a");
  await ok(`/alarm?at=${ALARM_AT}`);
  for (let k = 0; k < ITEMS; k++) await ok(`/item?k=${k}&t=v${k}`);
  for (const t of ["a", "b", "c"]) await ok(`/file?t=${t}`);
}

/** The same app with few objects, moved in the background (MOVE_LIMITS.objects
 *  lowered): fast, for what a job does in between. */
async function smallApp(w: ReturnType<typeof world>, items = 4) {
  const c1 = w.companies.c1;
  for (const c of Object.values(w.companies)) (c.apps as any).busyObjectsMax = 10_000;
  c1.write("apps/big/index.js", BIG_JS);
  assert.equal((await c1.apps.deploy({ name: "big", goLive: true }, "acme")).error, undefined);
  for (let k = 0; k < items; k++) assert.deepEqual((await w.req("c1", "big", `/item?k=${k}&t=v${k}`)).json, { ok: true });
  MOVE_LIMITS.objects = 2;
}

/** A step with what it answered as the real company DO would */
function realStep(w: ReturnType<typeof world>, id: string, step: string, a: any) {
  return runMoveStep({ apps: w.companies[id].apps, env: w.companies[id].workerEnv, companyId: id, repoCtx: async () => { throw new Error("no"); } }, step, a).then((r) => r.out);
}

/** The running facet of an object of the app (started by a read first) */
async function facetOf(w: ReturnType<typeof world>, id: string, objectName: string) {
  await w.req(id, "big", `/all?n=0`);
  const c = w.companies[id];
  let key = [...c.facets.running.keys()].find((k: string) => k.endsWith(`:production:Item:${objectName}`));
  if (!key) {
    await w.req(id, "big", `/item?k=${objectName.slice(1)}&t=wake`);
    key = [...c.facets.running.keys()].find((k: string) => k.endsWith(`:production:Item:${objectName}`));
  }
  return c.facets.running.get(key!).inst;
}

/** The job's steps until it ends, or until stop says so (each step's phase) */
async function runJob(w: ReturnType<typeof world>, o: { max?: number; stop?: (phase: string, status: string) => boolean; between?: (phase: string) => Promise<void> } = {}) {
  const deps = {
    env: w.env,
    sql: w.companies.c1.apps.moveOut.p.sql,
    companyId: "c1",
    src: (step: string, a: any = {}) => w.env.COMPANY_DO.get("c1").moveStep("c1", step, a),
    dst: (id: string) => (step: string, a: any = {}) => w.env.COMPANY_DO.get(id).moveStep(id, step, a)
  };
  const job = () => [...w.companies.c1.sql.exec("SELECT * FROM app_move_job ORDER BY started_at DESC LIMIT 1")][0] as any;
  const phases: string[] = [];
  for (let i = 0; i < (o.max ?? 2000); i++) {
    const j = job();
    const phase = JSON.parse(j.state).phase;
    if (phases[phases.length - 1] !== phase) phases.push(phase);
    if (j.status !== "running" || o.stop?.(phase, j.status)) return { job: job(), phases };
    w.companies.c1.sql.exec("UPDATE app_move_job SET next_at = 0 WHERE id = ?", j.id);
    await moveJobTick(deps as any);
    await w.companies.c1.hosts.settle();
    await w.companies.c2.hosts.settle();
    if (o.between) await o.between(JSON.parse(job().state).phase);
  }
  throw new Error(`the job didn't end: ${JSON.stringify(job())}`);
}

function fastJobs() {
  const keep = { ...MOVE_JOB_LIMITS, pageBytes: MOVE_LIMITS.pageBytes };
  Object.assign(MOVE_JOB_LIMITS, { gapMs: 0, settleMs: 0, socketLagMs: 0, bytesPerSecond: 1e12, objectsPerSecond: 1e9, filesPerSecond: 1e9, tryMs: 0, stepCalls: 60, filesPage: 1, restOver: 1e9 });
  // A page of an object's export at its smallest (10 KB): App "main" is many pages
  MOVE_LIMITS.pageBytes = 10_000;
  return () => {
    const { pageBytes, ...rest } = keep;
    Object.assign(MOVE_JOB_LIMITS, rest);
    MOVE_LIMITS.pageBytes = pageBytes;
  };
}

await test("the owner's block of services outside the EU turned on after a background move began: it stops before the switch, writes work again, the copy is kept; a stopped one isn't resumed; the block off, the same call goes on and it moves", async () => {
  // "copying": while it copies; "switch": at the switch itself; "paused": while it is stopped
  for (const at of ["copying", "switch", "paused"] as const) {
    const w = world();
    const restore = fastJobs();
    const most = MOVE_LIMITS.objects;
    const block = (on: boolean) => {
      w.db.prepare(`UPDATE "company" SET region = 'eu', outside_eu_blocked_at = ? WHERE id = 'c1'`).run(on ? new Date().toISOString() : null);
      w.db.prepare(`UPDATE "company" SET region = 'eu' WHERE id = 'c2'`).run();
      resetCompanyRegions();
      // (Not forgetOutsideEu: the move reads it afresh itself)
    };
    const there = (id: string) => [...w.companies[id].sql.exec("SELECT 1 FROM app WHERE name = 'big'")].length;
    const again = (o: any = {}) => w.move({ name: "big", ...o });
    try {
      forgetOutsideEu();
      block(false);
      await smallApp(w);
      const out = await again();
      assert.equal(out.body.started, true, out.text);
      if (at === "copying") await runJob(w, { stop: (phase) => phase === "verify" || phase === "delta" });
      if (at === "paused") {
        w.failing.set("inEnable", 1000);
        assert.equal((await runJob(w)).job.status, "paused");
        w.failing.clear();
      }
      // (At the switch: its first try fails on something else, the block comes before the second)
      if (at === "switch") w.failing.set("outReady", 1);
      else block(true);
      if (at !== "paused") {
        // Its check of once a minute is due
        if (at === "copying") w.companies.c1.sql.exec("UPDATE app_move_job SET state = json_remove(state, '$.locksAt')");
        const end = (await runJob(w, { between: async (phase) => (at === "switch" && phase === "switch" ? block(true) : undefined) })).job;
        assert.equal(end.status, "paused", at);
        assert.match(end.last_error, /^It stopped before the switch: big runs and writes in .* as before, and its copy is kept\. .*Not moved: AI and phone outside the EU are off in /);
      }
      assert.deepEqual([there("c1"), there("c2")], [1, 1], "the old one runs, the copy is kept");
      assert.deepEqual((await w.req("c1", "big", "/item?k=1&t=later")).json, { ok: true }, "writes work again");
      const no = await again();
      assert.ok(no.error, no.text);
      assert.match(no.body.error, /^Not moved: AI and phone outside the EU are off in .*Only the owner decides this/);
      assert.equal((await runJob(w)).job.status, "paused", "not resumed");
      block(false);
      const go = await again();
      assert.equal(go.body.resumed, true, go.text);
      assert.equal((await runJob(w)).job.status, "done", at);
      assert.deepEqual([there("c1"), there("c2")], [0, 1]);
      assert.equal((await w.req("c2", "big", "/item?k=1")).status, 200);
    } finally {
      restore();
      MOVE_LIMITS.objects = most;
      w.cleanup();
      resetCompanyRegions();
      forgetOutsideEu();
    }
  }
});

await test("a big app moves in the background: 205 objects and one of many pages; cut off mid-page and resumed; written to while it copies; it serves all along; the switch only at the end; every object the same there", async () => {
  const w = world();
  const restore = fastJobs();
  try {
    const c1 = w.companies.c1;
    const c2 = w.companies.c2;
    await bigApp(w);
    // The dry run says it runs in the background, with its sizes
    const dry = await w.move({ name: "big", dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.equal(dry.body.background.objects, ITEMS + 1);
    assert.equal(typeof dry.body.background.minutes, "number");
    assert.match(dry.body.next, /starts in the background/);
    assert.equal(jobsIn(c1), 0, "a dry run starts nothing");
    // The move answers at once with its job
    const out = await w.move({ name: "big" });
    assert.equal(out.error, false, out.text);
    assert.equal(out.body.started, true);
    assert.match(out.body.job, /^mv_/);
    assert.equal(w.q(`SELECT COUNT(*) AS n FROM company_audit`)[0].n, 0, "recorded when it ends");
    // Held: no deploys; but it serves, writes and makes objects
    assert.match(String((await c1.apps.deploy({ name: "big", goLive: true }, "acme")).error), /moving/i);
    assert.deepEqual((await w.req("c1", "big", `/item?k=${ITEMS + 1}&t=new`)).json, { ok: true }, "a new object while it moves");
    // Its progress, by the same call and in listApps
    const status = await w.move({ name: "big" });
    assert.equal(status.body.status, "running", status.text);
    assert.equal(status.body.job, out.body.job);
    assert.match(String(moveJobView(c1.sql, "big")?.objects), / of /, "listApps shows it (move)");
    // Cut off once after a page of App "main" went in, before the job saved
    // it (a restart): that page again is refused by its rows' keys, counted done
    let cut = 0;
    let deleted = false;
    w.stubs.set("inObject", async (id, a) => {
      const out = await realStep(w, id, "inObject", a);
      if (a.object.cls === "App" && a.body.phase === "rows" && cut++ === 3) throw new Error("the worker restarted (test)");
      return out;
    });
    const written: string[] = [];
    const seen = new Set<string>();
    const locks = () => w.q(`SELECT day, kind FROM daily_cap WHERE day LIKE 'lock:%'`);
    const { job, phases } = await runJob(w, {
      between: async (phase) => {
        const switched = phase === "after" || phase === "unmark";
        // Neither company can be deleted while it runs
        if (!switched) assert.deepEqual(locks().map((l: any) => l.day).sort(), ["lock:c1", "lock:c2"], phase);
        // It serves all along; it writes until the freeze
        const r = await w.req("c1", "big", "/all?n=3");
        if (!switched) assert.equal(r.status, 200, r.text);
        const frozen = ["verify", "restart", "alarms", "final", "switch"].includes(phase);
        // (In the freeze, a batch at a time: read-only or not yet)
        if (!switched && phase !== "freeze" && !seen.has(phase)) {
          seen.add(phase);
          const t = `w-${phase}`;
          const wr = await w.req("c1", "big", `/item?k=1&t=${t}`);
          if (frozen) assert.equal(wr.status, 500, `read-only in ${phase}`);
          else {
            assert.deepEqual(wr.json, { ok: true }, `${phase}: ${wr.text}`);
            written.push(t);
          }
          if (phase === "objects") assert.deepEqual((await w.req("c1", "big", "/fill?n=5&t=late")).json, { ok: true });
          // A file deleted after its copy: deleted there too
          if (phase === "objects" && !deleted) deleted = !!(await w.req("c1", "big", "/fdel?t=c")).json?.ok;
        }
        // Not switched before the end: the new copy stays off
        if (!switched && phase !== "switch") {
          const there = [...c2.sql.exec("SELECT disabled_by FROM app WHERE name = 'big'")][0] as any;
          if (there) assert.equal(there.disabled_by, "move", `off there in ${phase}`);
          assert.ok(c1.apps.list("acme").some((a: any) => a.name === "big"), `still here in ${phase}`);
        }
      }
    });
    w.stubs.clear();
    assert.equal(job.status, "done", job.last_error);
    assert.deepEqual(locks(), [], "its locks go when it ends");
    assert.equal([...c1.sql.exec("SELECT 1 FROM app_move_job_object")].length, 0, "its object rows go when it ends");
    // Its alarm there, set before the app turned on there
    assert.deepEqual((await w.req("c2", "big", "/getalarm")).json, { at: ALARM_AT });
    assert.ok(w.steps.includes("c2:filesPrune"), "files pruned by a step there (with its incarnation)");
    const alarmAndOn = w.steps.filter((x) => x === "c2:inAlarm" || x === "c2:inEnable");
    assert.ok(alarmAndOn.length >= 2 && alarmAndOn[alarmAndOn.length - 1] === "c2:inEnable" && alarmAndOn.indexOf("c2:inAlarm") < alarmAndOn.indexOf("c2:inEnable"), alarmAndOn.join(" "));
    assert.ok(deleted);
    assert.deepEqual((await w.req("c2", "big", "/fget?t=c")).json, { file: null }, "a file deleted during the move isn't there");
    assert.deepEqual((await w.req("c2", "big", "/fget?t=b")).json, { file: "file b" });
    assert.ok(cut > 3, "it was cut off");
    // (Phases as seen between steps: a step goes on into the next while it has time)
    const order = ["prepare", "files", "objects", "scan", "delta", "prune", "freeze", "verify", "restart", "alarms", "final", "switch", "after", "unmark"];
    for (const p of ["objects", "verify", "unmark"]) assert.ok(phases.includes(p), `${p} in ${phases.join(" ")}`);
    // (Its background rounds, objects then scan, may come again: only before the freeze)
    const once = phases.filter((x, i) => phases.indexOf(x) === i);
    assert.deepEqual(phases.filter((x, i) => phases.indexOf(x) === i || x === "objects" || x === "scan"), phases, "only its rounds again: " + phases.join(" "));
    assert.ok(phases.filter((x) => x === "objects").length <= MOVE_JOB_LIMITS.rounds && Math.max(phases.lastIndexOf("objects"), phases.lastIndexOf("scan")) < phases.indexOf("freeze"), phases.join(" "));
    assert.deepEqual(once, [...once].sort((a, b) => order.indexOf(a) - order.indexOf(b)), "in order: " + phases.join(" "));
    // There: the same data, every object, with what was written meanwhile
    const there = (await w.req("c2", "big", `/all?n=${ITEMS + 2}`)).json;
    assert.ok(there?.items, JSON.stringify(there).slice(0, 300));
    assert.equal(there.big.n, 305, "the big object, with the rows written during the copy");
    assert.equal(there.big.b, 305 * 1000 + [...Array(300).keys()].reduce((n, i) => n + ("a" + i).length, 0) + [...Array(5).keys()].reduce((n, i) => n + ("late" + i).length, 0));
    assert.deepEqual(there.keys, ["filled:a", "filled:late"]);
    for (let k = 0; k < ITEMS; k++) assert.deepEqual(there.items[k], k === 1 ? ["v1", ...written] : [`v${k}`], `item ${k}`);
    assert.deepEqual(there.items[ITEMS + 1], ["new"], "the object made while it moved");
    assert.ok(written.includes("w-objects"), written.join());
    assert.ok(w.r2.objects.has("c2/apps/big/production/f/b.txt"));
    // On there, gone here (in the trash); both companies record it
    assert.equal(([...c2.sql.exec("SELECT disabled_at FROM app WHERE name = 'big'")][0] as any).disabled_at, null);
    assert.ok(!c1.apps.list("acme").some((a: any) => a.name === "big"));
    assert.ok([...c1.sql.exec("SELECT 1 FROM trash WHERE kind = 'app' AND name = 'big'")].length);
    assert.deepEqual(w.q(`SELECT company_id, ok FROM company_audit ORDER BY company_id`), [{ company_id: "c1", ok: 1 }, { company_id: "c2", ok: 1 }]);
    // The same call gives its result
    const result = await w.move({ name: "big" });
    assert.equal(result.body.moved, true, result.text);
    assert.equal(typeof result.body.readOnlySeconds, "number");
    assert.match(result.body.oldCopy, /In acme's trash for 7 days/);
    // Writes there
    assert.deepEqual((await w.req("c2", "big", "/item?k=2&t=after")).json, { ok: true });
  } finally {
    restore();
    w.cleanup();
  }
});

await test("a background move that keeps failing stops (paused): writes work again, deploys wait; the same call goes on; cancel takes the copy away and the app is as before", async () => {
  const w = world();
  const restore = fastJobs();
  try {
    const c1 = w.companies.c1;
    const c2 = w.companies.c2;
    await bigApp(w);
    const out = await w.move({ name: "big" });
    assert.equal(out.error, false, out.text);
    // Into the freeze, then every step fails
    await runJob(w, { stop: (phase) => phase === "verify" });
    assert.equal((await w.req("c1", "big", "/item?k=3&t=frozen")).status, 500, "read-only in the freeze");
    // A write the app doesn't catch: a 503 to try again soon, not its 500
    const put = await c1.apps.serve("big", "production", new Request("https://big--c1.openpolsia.app/put"));
    assert.equal(put.response.status, 503, await put.response.clone().text());
    assert.equal(put.response.headers.get("retry-after"), "5");
    assert.match(await put.response.text(), /moving/);
    w.failing.set("outObject", 1000);
    const { job } = await runJob(w);
    w.failing.clear();
    assert.equal(job.status, "paused");
    assert.match(job.last_error, /failed \(test\)/);
    assert.deepEqual((await w.req("c1", "big", "/item?k=3&t=after-pause")).json, { ok: true }, "writes work again");
    assert.match(String((await c1.apps.deploy({ name: "big", goLive: true }, "acme")).error), /moving/i, "deploys still wait");
    const st = await w.move({ name: "big", dryRun: true });
    assert.equal(st.body.status, "paused", st.text);
    assert.match(st.body.lastError, /failed \(test\)/);
    // Goes on, and is cancelled
    const on = await w.move({ name: "big" });
    assert.equal(on.body.resumed, true, on.text);
    await runJob(w, { stop: (phase) => phase === "objects" || phase === "verify" });
    const cancel = await w.move({ name: "big", cancel: true });
    assert.equal(cancel.body.status, "cancelling", cancel.text);
    const end = await runJob(w);
    assert.equal(end.job.status, "cancelled");
    assert.equal([...c2.sql.exec("SELECT 1 FROM app WHERE name = 'big'")].length, 0, "the copy there is gone");
    assert.deepEqual((await w.req("c1", "big", "/item?k=3&t=x")).json, { ok: true });
    assert.equal((await c1.apps.deploy({ name: "big", goLive: true }, "acme")).error, undefined, "deploys again");
    assert.equal(frozenHosts(c1), 0);
    assert.deepEqual(w.q(`SELECT company_id, ok FROM company_audit ORDER BY company_id`), [{ company_id: "c1", ok: 0 }, { company_id: "c2", ok: 0 }]);
  } finally {
    restore();
    w.cleanup();
  }
});

/** A small background move with what a test needs around it */
async function smallJobTest(name: string, fn: (w: ReturnType<typeof world>) => Promise<void>) {
  await test(name, async () => {
    const w = world();
    const restore = fastJobs();
    const objects = MOVE_LIMITS.objects;
    try {
      await smallApp(w);
      await fn(w);
    } finally {
      MOVE_LIMITS.objects = objects;
      restore();
      w.cleanup();
    }
  });
}
await test("a background move of an app with its own folder (website/): its images, fonts, PDFs and audio come from that folder (doc-files.ts), and the old company's go to its trash", async () => {
  const w = world();
  const restore = fastJobs();
  const objects = MOVE_LIMITS.objects;
  try {
    const c1 = w.companies.c1;
    for (const c of Object.values(w.companies)) (c.apps as any).busyObjectsMax = 10_000;
    c1.write("website/index.js", BIG_JS);
    assert.equal((await c1.apps.deploy({ name: "big", folder: "website", goLive: true }, "acme")).error, undefined);
    for (let k = 0; k < 4; k++) assert.deepEqual((await w.req("c1", "big", `/item?k=${k}&t=v${k}`)).json, { ok: true });
    MOVE_LIMITS.objects = 2;
    await w.r2.put("c1/files/website/img/logo.png", "png bytes");
    assert.equal((await w.move({ name: "big" })).body.started, true);
    const { job } = await runJob(w);
    assert.equal(job.status, "done", job.last_error);
    assert.ok(w.r2.objects.has("c2/files/website/img/logo.png"), [...w.r2.objects.keys()].filter((k) => k.includes("logo")).join(", "));
    assert.ok(!w.r2.objects.has("c1/files/website/img/logo.png") && [...w.r2.objects.keys()].some((k) => k.startsWith("c1/trash/") && k.endsWith("/website/img/logo.png")), "the old company's copy: in its trash");
  } finally {
    MOVE_LIMITS.objects = objects;
    restore();
    w.cleanup();
  }
});

const hostOf = (w: ReturnType<typeof world>, cls: string, name: string, id = "c1") => {
  const hosts = w.companies[id].hosts as any;
  const key = [...hosts.hosts.keys()].find((k: string) => k.endsWith(`:production:${cls}:${name}`));
  return { key, host: hosts.ns.get(key) as any, storage: hosts.storages.get(key) as any };
};
const jobState = (w: ReturnType<typeof world>) => JSON.parse(([...w.companies.c1.sql.exec("SELECT state FROM app_move_job")][0] as any).state);
/** The app's own object gets this alarm although it is read-only */
const setLate = async (w: ReturnType<typeof world>, at: number) => {
  const { host, storage } = hostOf(w, "App", "main");
  host.restOver();
  await storage.setAlarm(at);
};
const jobRow = (w: ReturnType<typeof world>) => [...w.companies.c1.sql.exec("SELECT * FROM app_move_job ORDER BY started_at DESC LIMIT 1")][0] as any;

await smallJobTest("a background move: a write its AppHost never sees (a WebSocket handler's, the object woken by the socket) is in the copy; a ping that writes nothing copies nothing again", async (w) => {
  const { c1 } = w.companies;
  let injected = false;
  const begun: string[] = [];
  w.stubs.set("inObject", async (id, a) => {
    if (a.body?.phase === "begin") begun.push(a.object.name);
    return realStep(w, id, "inObject", a);
  });
  // Every object copied, before the freeze: a socket's message writes in
  // i2 (straight into its facet: no request, call or AppHost), pings in all
  w.stubs.set("outFreezeSome", async (id, a) => {
    if (!injected) {
      injected = true;
      const rows = [...c1.sql.exec("SELECT status FROM app_move_job_object")].map((r: any) => r.status);
      assert.ok(rows.every((x) => x === "copied"), rows.join());
      for (const k of [0, 1, 2, 3]) await (await facetOf(w, "c1", `i${k}`)).webSocketMessage({}, "ping");
      await (await facetOf(w, "c1", "i2")).webSocketMessage({}, "socket");
    }
    return realStep(w, id, "outFreezeSome", a);
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.ok(injected);
  const there = (await w.req("c2", "big", "/all?n=4")).json;
  assert.deepEqual(there.items, [["v0"], ["v1"], ["v2", "wake", "socket"], ["v3"]].map((x, i) => (i === 2 ? x : x)).map((x) => x.filter((t) => t !== "wake" || there.items[2].includes("wake"))));
  assert.ok(there.items[2].includes("socket"), JSON.stringify(there.items));
  // Copied once each, i2 twice (it wrote); the pings changed nothing
  assert.equal(begun.filter((n) => n === "i2").length, 2, begun.join());
  for (const n of ["i0", "i1", "i3", "main"]) assert.equal(begun.filter((x) => x === n).length, 1, `${n}: ${begun.join()}`);
});

await smallJobTest("a background move: the freeze closes the objects' sockets (their facets restart), and a restore of a moving app's database waits", async (w) => {
  const { c1 } = w.companies;
  const restore = await c1.apps.restoreFromCard({ app: "big", run: "nope" });
  assert.doesNotMatch(String((restore as any).error), /moving/, "not moving yet: another refusal");
  assert.equal((await w.move({ name: "big" })).body.started, true);
  assert.match(String(((await c1.apps.restoreFromCard({ app: "big", run: "nope" })) as any).error), /moving to another company/);
  const before = c1.facets.aborted.length;
  await runJob(w);
  assert.ok(c1.facets.aborted.slice(before).some((n: string) => n.endsWith(":production:Item:i0")), c1.facets.aborted.slice(before).join());
});

await smallJobTest("a background move whose switch can't be put back stays half moved: not thawed, nothing copied again, cancel refused", async (w) => {
  const { c1, c2 } = w.companies;
  const now = new Date().toISOString();
  w.db.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, status, token, cf_id, created_at, updated_at) VALUES ('big.example.org', 'c1', 'big', 'production', 'active', 't', 'cf_1', ?, ?)`).run(now, now);
  // The old app can't be put away, and acme is being deleted meanwhile: its domains can't come back
  w.stubs.set("outFinish", async () => {
    w.db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES ('lock:c1', 'delete test', ?)`).run(Date.now());
    return { error: "the trash is full (test)" };
  });
  assert.equal((await w.move({ name: "big", withDomains: true })).body.started, true);
  const { job } = await runJob(w);
  w.stubs.clear();
  assert.equal(job.status, "half", job.last_error);
  assert.match(job.last_error, /^Half moved: big runs in beta and its domains point there/);
  assert.deepEqual(w.q(`SELECT company_id FROM custom_domain WHERE hostname = 'big.example.org'`), [{ company_id: "c2" }]);
  assert.equal(([...c2.sql.exec("SELECT disabled_by FROM app WHERE name = 'big'")][0] as any).disabled_by, null, "on there");
  assert.ok(frozenHosts(c1) > 0, "the old copy stays read-only (not thawed)");
  const steps = w.steps.length;
  const again = await runJob(w);
  assert.equal(again.job.status, "half");
  assert.equal(w.steps.length, steps, "no step runs after");
  w.db.exec(`DELETE FROM daily_cap WHERE kind = 'delete test'`);
  assert.match(String((await w.move({ name: "big", cancel: true })).body.error), /half done/);
  assert.equal((await w.move({ name: "big" })).body.status, "half");
});

DOMAINS_READ.waits = [1, 1];
await test("the switch and a lost answer: what is said goes by where the domains are, never by what the switch answered (review of #1022)", async () => {
  // committed: it happened, its answer lost. reads: D1 doesn't say where they are, this often. back: the undo is refused
  const cases = [
    { committed: true, reads: 0, says: /^Not moved/, at: "c1", copy: 0 },
    // One read that fails is asked again: nothing switched, so nothing is half moved
    { committed: false, reads: 1, says: /^Not moved/, at: "c1", copy: 0 },
    { committed: true, reads: 1, says: /^Not moved/, at: "c1", copy: 0 },
    // Never readable: both copies stay, and none is said to be turned off
    { committed: true, reads: 1e9, says: /^Not known where notes's domains point now/, at: "c2", copy: 1 },
    { committed: false, reads: 1e9, says: /^Not known where notes's domains point now/, at: "c1", copy: 1 },
    // Readable, the undo refused (a delete's lock on the old company): the undo's "ok" isn't enough
    { committed: true, reads: 0, refused: true, says: /^Half moved: notes runs in beta/, at: "c2", copy: 1 }
  ];
  for (const x of cases) {
    const w = world();
    try {
      await notesApp(w);
      catchallOf(w, "notes");
      const { batch, prepare } = w.env.DB;
      let lost = false;
      let reads = x.reads;
      w.env.DB.batch = async (l: any) => {
        if (lost && (x.reads > 1 || x.refused)) {
          if (x.refused) return l.map(() => ({ success: true, results: [], meta: { changes: 0 } }));
          throw new Error("D1_ERROR: Network connection lost.");
        }
        const before = catchalls(w)[0].company_id;
        if (lost || !l.length) return batch.call(w.env.DB, l);
        w.db.exec("SAVEPOINT t");
        const r = l.map((s: any) => s.runNow());
        const isSwitch = catchalls(w)[0].company_id !== before;
        if (!isSwitch || x.committed) w.db.exec("RELEASE t");
        else w.db.exec("ROLLBACK TO t; RELEASE t");
        if (!isSwitch) return r;
        lost = true;
        throw new Error("D1_ERROR: Network connection lost.");
      };
      w.env.DB.prepare = (sql: string) => {
        if (lost && /^SELECT 1 AS x FROM domain_catchall/.test(sql) && reads-- > 0) throw new Error("D1_ERROR: Network connection lost.");
        return prepare.call(w.env.DB, sql);
      };
      const out = await w.move({ name: "notes", withDomains: true });
      assert.ok(lost && out.error, JSON.stringify(x));
      assert.match(out.body.error, x.says);
      if (/Not known/.test(String(x.says))) assert.doesNotMatch(out.body.error, /setAppEnabled|deleteApp/);
      assert.equal(catchalls(w)[0].company_id, x.at);
      assert.equal([...w.companies.c2.sql.exec("SELECT name FROM app WHERE name = 'notes'")].length, x.copy, JSON.stringify(x));
      assert.equal([...w.companies.c1.sql.exec("SELECT name FROM app WHERE name = 'notes'")].length, 1);
      if (!x.copy) assert.equal((await w.req("c1", "notes", "/add?t=after")).status, 200);
    } finally {
      w.cleanup();
    }
  }
});

await test("a catch-all given to the app while it is copied: not moved, said; one stopped between the switch and its undo doesn't hold the undo of the addresses up", async () => {
  const w = world();
  try {
    await notesApp(w);
    w.stubs.set("inEnable", async (id, a) => (catchallOf(w, "notes"), w.real(id, "inEnable", a)));
    const out = await w.move({ name: "notes" });
    assert.match(out.body.error, /its domains changed meanwhile \(\*\.example\.org now\)/);
    assert.equal((await w.req("c1", "notes", "/add?t=after")).status, 200);
    w.stubs.clear();
    const now = new Date().toISOString();
    w.db.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, status, created_at, updated_at) VALUES ('own.example.net', 'c1', 'notes', 'production', 't', ?, 'active', ?, ?)`).run(now, now, now);
    w.stubs.set("outFinish", async () => (w.db.exec(`DELETE FROM domain_catchall`), { error: "busy" }));
    const undone = await w.move({ name: "notes", withDomains: true });
    assert.match(undone.body.error, /^Not moved/);
    assert.deepEqual(w.q(`SELECT company_id FROM custom_domain WHERE hostname = 'own.example.net'`).map((r: any) => r.company_id), ["c1"]);
  } finally {
    w.cleanup();
  }
});

await smallJobTest("a background move takes the app's catch-all: refused without withDomains; cut off right before its domains switched, or refused by a change meanwhile, nothing is half moved: the old app stays on and it moves on the next try", async (w) => {
  const { c1 } = w.companies;
  catchallOf(w, "big");
  assert.match((await w.move({ name: "big" })).body.error, /big serves \*\.example\.org in acme/);
  assert.equal((await w.move({ name: "big", withDomains: true })).body.started, true);
  // At its first switch the zone goes to another app for a moment: applyDomainMove refuses, and has put nothing there
  let tries = 0;
  let enabled = false;
  w.stubs.set("inEnable", async (id, a) => ((enabled = true), realStep(w, id, "inEnable", a)));
  const { batch } = w.env.DB;
  w.env.DB.batch = async (l: any) => {
    if (enabled && ++tries === 1) w.db.exec(`UPDATE domain_catchall SET app_name = 'other'`);
    return batch.call(w.env.DB, l);
  };
  const at1 = await runJob(w, { stop: () => tries === 1 });
  assert.equal(at1.job.status, "running", at1.job.last_error);
  assert.match(at1.job.last_error, /its domains couldn't switch/);
  assert.equal(([...c1.sql.exec("SELECT disabled_by FROM app WHERE name = 'big'")][0] as any).disabled_by, null, "the old app is on");
  w.db.exec(`UPDATE domain_catchall SET app_name = 'big'`);
  // As a step cut off between recording the switch and doing it
  const s = JSON.parse(jobRow(w).state);
  const plan = await planDomainMove(w.env.DB, { userId: "u1", from: { id: "c1", slug: "acme" }, to: { id: "c2", slug: "beta" }, name: "example.org", ofApp: "big", targetApps: async (names) => Object.fromEntries(names.map((n) => [n, "pending" as const])) });
  assert.ok(!("error" in plan));
  assert.deepEqual(plan.catchalls, [{ zone: "example.org", fromApp: "big", toApp: "big" }]);
  c1.sql.exec("UPDATE app_move_job SET state = ?", JSON.stringify({ ...s, switching: { domains: plan } }));
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.deepEqual(catchalls(w), [{ ...CATCHALL, company_id: "c2", app_name: "big" }]);
});

await smallJobTest("a background move whose catch-all switched, then nothing could be read: it neither stops, thaws nor cancels until it knows; then the old app has it again. A catch-all given to it while its rows were copied goes along (review of #1022)", async (w) => {
  const { c1, c2 } = w.companies;
  const { prepare } = w.env.DB;
  let given = false;
  w.stubs.set("inEnable", async (id, a) => {
    if (!given) catchallOf(w, "big");
    given = true;
    return realStep(w, id, "inEnable", a);
  });
  assert.equal((await w.move({ name: "big", withDomains: true })).body.started, true);
  const first = await runJob(w, { stop: () => given });
  assert.match(first.job.last_error, /its domains changed meanwhile \(\*\.example\.org now\)/);
  assert.equal(catchalls(w)[0].company_id, "c1");
  // The next switch: the old app can't be put away, and D1 doesn't say where the zone is
  let blind = false;
  w.stubs.set("outFinish", async () => ((blind = true), { error: "busy" }));
  w.env.DB.prepare = (sql: string) => {
    if (blind && /^SELECT 1 AS x FROM domain_catchall|^UPDATE domain_catchall/.test(sql)) throw new Error("D1_ERROR: Network connection lost.");
    return prepare.call(w.env.DB, sql);
  };
  await runJob(w, { stop: () => blind });
  assert.equal(catchalls(w)[0].company_id, "c2");
  const deps = { env: w.env, sql: c1.sql, companyId: "c1", src: (step: string, a: any = {}) => w.env.COMPANY_DO.get("c1").moveStep("c1", step, a) };
  assert.equal((await w.move({ name: "big", cancel: true })).error, false);
  for (let i = 0; i < MOVE_JOB_LIMITS.retries + 3; i++) {
    c1.sql.exec("UPDATE app_move_job SET next_at = 0");
    await moveJobTick(deps as any);
  }
  assert.equal(jobRow(w).status, "running", "not stopped, not cancelled");
  assert.ok(JSON.parse(jobRow(w).state).switching);
  assert.match(jobRow(w).last_error, /where its domains point couldn't be read/);
  assert.equal([...c2.sql.exec("SELECT name FROM app WHERE name = 'big'")].length, 1, "the copy they reach stays");
  // Readable again: back at the old app, then the cancel
  blind = false;
  w.stubs.delete("outFinish");
  const { job } = await runJob(w);
  assert.equal(job.status, "cancelled", job.last_error);
  assert.equal(catchalls(w)[0].company_id, "c1");
  assert.equal([...c2.sql.exec("SELECT name FROM app WHERE name = 'big'")].length, 0);
});

for (const then of ["its freeze ended", "the target handed over, then back", "the target deleted", "its copy there deleted", "its copy there deleted, and cancelled"]) {
  await smallJobTest(`a background move whose switch couldn't be read back, then ${then}: the new copy is off once the domains are back (never two live copies), and it goes on (review of #1022)`, async (w) => {
    const { c1, c2 } = w.companies;
    const { prepare } = w.env.DB;
    DOMAINS_READ.waits = [1];
    catchallOf(w, "big");
    let blind = false;
    w.stubs.set("outFinish", async () => ((blind = true), { error: "busy" }));
    w.env.DB.prepare = (sql: string) => {
      if (blind && /^SELECT 1 AS x FROM domain_catchall|^UPDATE domain_catchall/.test(sql)) throw new Error("D1_ERROR: Network connection lost.");
      return prepare.call(w.env.DB, sql);
    };
    const disabled = (c: any) => ([...c.sql.exec("SELECT disabled_by FROM app WHERE name = 'big'")][0] as any)?.disabled_by;
    const patch = (x: any) => c1.sql.exec("UPDATE app_move_job SET next_at = 0, state = ?", JSON.stringify({ ...JSON.parse(jobRow(w).state), ...x }));
    const deps = { env: w.env, sql: c1.sql, companyId: "c1", src: (step: string, a: any = {}) => w.env.COMPANY_DO.get("c1").moveStep("c1", step, a) };
    assert.equal((await w.move({ name: "big", withDomains: true })).body.started, true);
    await runJob(w, { stop: () => blind });
    assert.equal(disabled(c2), null, "live there");
    // Neither company is handed over or deleted meanwhile, however long it takes
    w.db.exec("UPDATE daily_cap SET n = n - 600000 WHERE day LIKE 'lock:%'");
    patch({});
    await moveJobTick(deps as any);
    for (const co of ["c1", "c2"]) {
      assert.deepEqual(await lockCompany(w.env.DB, co, "delete"), { busy: "move" });
      const no = await transferBlockers(w.env.DB, co, "u2");
      assert.ok(no.some((x) => /^Something is moving to or from the company right now/.test(x)), no.join());
    }
    // (A domain bought in c1 would refuse it by itself)
    w.db.exec("UPDATE domain_registration SET company_id = 'c2'");
    w.db.prepare("INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES ('c1', 'u2', 'member', 'u1', '')").run();
    w.db.prepare("INSERT INTO company_transfer (company_id, token_hash, from_user, to_user, created_at, expires_at) VALUES ('c1', 'th', 'u1', 'u2', ?1, 9e15)").run(new Date().toISOString());
    assert.equal(await completeTransfer(w.env.DB, "c1", "th", "u2"), null, "not while its domains may come back to it");
    // Not known for long: the old app's freeze is renewed, all its objects
    patch({ frozenUntil: Date.now() + 60_000 });
    const frozen = new Set<string>();
    w.stubs.set("outFreezeSome", async (id, a) => {
      for (const o of a.objects) frozen.add(o.name);
      return realStep(w, id, "outFreezeSome", a);
    });
    await moveJobTick(deps as any);
    const s = JSON.parse(jobRow(w).state);
    assert.ok(s.switching && s.frozenUntil > Date.now() + 10 * 60_000, "read-only for longer");
    assert.equal(frozen.size, ([...c1.sql.exec("SELECT COUNT(*) AS n FROM app_move_job_object")][0] as any).n);
    if (then === "its freeze ended") {
      patch({ frozenUntil: Date.now() - 1 });
      await moveJobTick(deps as any);
      assert.equal(JSON.parse(jobRow(w).state).lapsed, true, "it ended: what was written since is looked for again");
    } else if (then.startsWith("its copy there")) {
      // (Allowed: it runs in the target as any app)
      assert.equal(((await c2.apps.deleteApp("big", "founder")) as any).error, undefined);
      if (then.endsWith("cancelled")) assert.equal((await w.move({ name: "big", cancel: true })).error, false);
    } else {
      patch({ locksAt: 0 });
      w.db.exec("PRAGMA foreign_keys = OFF");
      w.db.exec(then === "the target deleted" ? "DELETE FROM company WHERE id = 'c2'" : "UPDATE company SET user_id = 'u9' WHERE id = 'c2'");
      if (then === "the target deleted") w.db.exec("DELETE FROM domain_catchall");
    }
    blind = false;
    w.stubs.delete("outFinish");
    let at: any;
    w.stubs.set("inUndoSwitch", async (id, a) => {
      const r = await realStep(w, id, "inUndoSwitch", a);
      at ??= { new: disabled(c2), zone: catchalls(w)[0]?.company_id };
      return r;
    });
    let { job } = await runJob(w);
    if (then === "the target deleted") {
      assert.equal(job.status, "cancelled", job.last_error);
      assert.equal(disabled(c1), null);
      return;
    }
    if (then.endsWith("cancelled")) {
      assert.deepEqual([job.status, disabled(c1), catchalls(w)[0].company_id], ["cancelled", null, "c1"], job.last_error);
      return;
    }
    if (!then.startsWith("its copy there")) assert.deepEqual(at, { new: "move", zone: "c1" });
    if (then.startsWith("the target")) {
      assert.equal(job.status, "paused", job.last_error);
      assert.deepEqual([disabled(c1), disabled(c2)], [null, "move"], "only the old one runs");
      w.db.exec("UPDATE company SET user_id = 'u1' WHERE id = 'c2'");
      assert.equal((await w.move({ name: "big", withDomains: true })).error, false);
      job = (await runJob(w)).job;
    }
    assert.equal(job.status, "done", job.last_error);
    assert.deepEqual([catchalls(w)[0].company_id, disabled(c2)], ["c2", null]);
  });
}

await smallJobTest("a background move cut off after its domains switched, before the old app went: the next step puts them back before it touches the copy, then moves", async (w) => {
  const { c1, c2 } = w.companies;
  const now = new Date().toISOString();
  w.db.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, status, token, cf_id, created_at, updated_at) VALUES ('big.example.org', 'c1', 'big', 'production', 'active', 't', 'cf_1', ?, ?)`).run(now, now);
  const where = () => (w.q(`SELECT company_id FROM custom_domain WHERE hostname = 'big.example.org'`)[0] as any).company_id;
  let hung = false;
  const atUndo: string[] = [];
  w.stubs.set("outFinish", async (id, a) => {
    if (!hung) {
      hung = true;
      // The worker stops here (a deploy): this step never ends
      return new Promise(() => {});
    }
    return realStep(w, id, "outFinish", a);
  });
  w.stubs.set("inUndoSwitch", async (id, a) => {
    atUndo.push(where());
    return realStep(w, id, "inUndoSwitch", a);
  });
  assert.equal((await w.move({ name: "big", withDomains: true })).body.started, true);
  const deps = { env: w.env, sql: c1.sql, companyId: "c1", src: (step: string, a: any = {}) => w.env.COMPANY_DO.get("c1").moveStep("c1", step, a) };
  for (let i = 0; i < 200 && !hung; i++) {
    c1.sql.exec("UPDATE app_move_job SET next_at = 0");
    const t = moveJobTick(deps as any);
    for (let k = 0; k < 50 && !hung; k++) await new Promise((r) => setTimeout(r, 2));
    if (!hung) await t;
  }
  assert.ok(hung, "it reached the switch");
  assert.equal(where(), "c2", "cut off with its domains switched");
  assert.ok(JSON.parse(jobRow(w).state).switching, "recorded before they switched");
  atUndo.length = 0;
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.equal(atUndo[0], "c1", `the domains were back before the copy was turned off there (${atUndo.join()})`);
  assert.equal(where(), "c2");
  assert.ok(!c1.apps.list("acme").some((a: any) => a.name === "big"));
  assert.equal(([...c2.sql.exec("SELECT disabled_by FROM app WHERE name = 'big'")][0] as any).disabled_by, null);
});

await smallJobTest("an object the app writes during each of its background copies (a visits table on every request): not copied again and again while it runs; the next round, then the freeze copies it; the job ends with every row (24 Dec: one copied over and over for an hour)", async (w) => {
  const { c2 } = w.companies;
  assert.deepEqual((await w.req("c1", "big", "/fill?n=30&t=a")).json, { ok: true });
  // Each page of the main object put there: a visit writes to it meanwhile (read-only in the freeze)
  let writes = 0;
  let copies = 0;
  w.stubs.set("inObject", async (id, a) => {
    if (a.object.cls === "App" && a.body?.phase === "begin") copies++;
    if (a.object.cls === "App" && a.body?.phase === "rows") {
      const r = await w.req("c1", "big", `/fill?n=1&t=v${writes}`);
      if (r.json?.ok) writes++;
    }
    return realStep(w, id, "inObject", a);
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  const { job, phases } = await runJob(w, { max: 600 });
  assert.equal(job.status, "done", job.last_error);
  // Its background rounds only, then the freeze
  assert.ok(phases.filter((x) => x === "objects").length <= MOVE_JOB_LIMITS.rounds, phases.join(" "));
  assert.ok(phases.includes("freeze"), phases.join(" "));
  // Copied a few times a round in the background (MOVE_JOB_TRIED_RETRIES + 1), and again under the freeze (not dozens of times)
  assert.ok(copies <= MOVE_JOB_LIMITS.rounds * (MOVE_JOB_TRIED_RETRIES + 1) + 3, `copied ${copies} times`);
  assert.ok(writes > 0);
  // There: every row, those written during its copies too
  const there = (await w.req("c2", "big", "/all?n=0")).json;
  assert.equal(there.big.n, 30 + writes, JSON.stringify(there));
  assert.equal(([...c2.sql.exec("SELECT disabled_by FROM app WHERE name = 'big'")][0] as any).disabled_by, null);
});

for (const parallel of [0, 1]) {
  await smallJobTest(`an object written once during its background copy${parallel ? " (one at a time)" : ""}: copied again at once in the background, not left for the freeze (review of #933)`, async (w) => {
    if (parallel) MOVE_JOB_LIMITS.parallel = 1;
    assert.deepEqual((await w.req("c1", "big", "/fill?n=300&t=a")).json, { ok: true });
    let writes = 0;
    let first = true;
    w.stubs.set("inObject", async (id, a) => {
      if (first && a.object.cls === "App" && a.body?.phase === "rows") {
        first = false;
        const r = await w.req("c1", "big", "/fill?n=1&t=once");
        if (r.json?.ok) writes++;
      }
      return realStep(w, id, "inObject", a);
    });
    assert.equal((await w.move({ name: "big" })).body.started, true);
    const { job, phases } = await runJob(w, { max: 600 });
    assert.equal(job.status, "done", job.last_error);
    assert.equal(writes, 1);
    // Copied again in the background: no freeze-time copy of it
    assert.ok(!phases.includes("verify"), phases.join(" "));
    const there = (await w.req("c2", "big", "/all?n=0")).json;
    assert.equal(there.big.n, 301, JSON.stringify(there));
  });
}

for (const variant of ["", "a job from before the short pass (no deltaFrom)"]) {
  await smallJobTest(`an app that writes files all the time (a crawler: a new one after each page the move reads)${variant ? `, ${variant}` : ""}: one try at the switch, the job ends, and the short pass and the one after the switch alone bring every file (26 Dec: crawler4 looped for days)`, async (w) => {
    // (no margin: the short pass's end is exact, so what is written during it comes after the switch)
    MOVE_JOB_LIMITS.sinceMarginMs = 0;
    // (its copy there checked each step, as a job of hours has had it checked lately: keptAt is recent)
    if (variant) MOVE_JOB_LIMITS.checkMs = 0;
    for (const t of ["a", "b", "c"]) assert.deepEqual((await w.req("c1", "big", `/file?t=${t}`)).json, { ok: true });
    const state = () => JSON.parse(([...w.companies.c1.sql.exec("SELECT state FROM app_move_job ORDER BY started_at DESC LIMIT 1")][0] as any)?.state || "{}");
    const written: string[] = [];
    let inShort = 0;
    let fullAfter = 0;
    w.stubs.set("filesPage", async (id, a) => {
      // The pass after the switch: its walk over every file stubbed out, so
      // only the short pass and the look at what was written since bring the newest
      if (state().afterStep === 2 && !a.since) {
        fullAfter++;
        return { copied: 0, bytes: 0, cursor: null };
      }
      const r = await realStep(w, id, "filesPage", a);
      // After each page the job reads, in every pass: one more file (until
      // the old copy is off), paced under an object's 100 file operations a second
      if (written.length < 400) {
        await new Promise((res) => setTimeout(res, 15));
        const t = `w${written.length}`;
        if ((await w.req("c1", "big", `/file?t=${t}`)).json?.ok) {
          written.push(t);
          if (a.since) inShort++;
        }
      }
      return r;
    });
    // Each try at the switch counts the old copy's files once
    let tries = 0;
    let removed = 0;
    w.stubs.set("filesSize", async (id, a) => {
      if (id === "c1") tries++;
      return realStep(w, id, "filesSize", a);
    });
    assert.equal((await w.move({ name: "big" })).body.started, true);
    // (the move's plan counted them once before the job began)
    tries = 0;
    const { job } = await runJob(w, {
      max: 400,
      // (a job that was in its full pass when the short pass was deployed: no deltaFrom)
      between: async () => {
        const st = state();
        if (variant && (st.phase === "delta" || st.phase === "prune") && !st.filesSince && st.deltaFrom) {
          delete st.deltaFrom;
          removed++;
          w.companies.c1.sql.exec("UPDATE app_move_job SET state = ?", JSON.stringify(st));
        }
      }
    });
    if (variant) assert.ok(removed > 0, "deltaFrom taken away during the full pass");
    assert.equal(job.status, "done", job.last_error);
    assert.equal(tries, 1, `tries at the switch: ${tries}`);
    assert.ok(written.length > 3 && written.length < 400, `written ${written.length}`);
    assert.ok(inShort > 0, "files written during the short pass too");
    assert.ok(fullAfter > 0, "the walk after the switch was asked (and stubbed out)");
    // Every file there (read back slowly: at most 100 file operations a second in an object)
    const all = ["a", "b", "c", ...written];
    for (let i = 0; i < all.length; i++) {
      if (i && i % 60 === 0) await new Promise((r) => setTimeout(r, 1100));
      assert.deepEqual((await w.req("c2", "big", `/fget?t=${all[i]}`)).json, { file: "file " + all[i] }, all[i]);
    }
  });
}

await smallJobTest("a move paused in its short pass begins that pass again when it goes on: what the app wrote while it stood still is there before the switch (review of #983)", async (w) => {
  MOVE_JOB_LIMITS.sinceMarginMs = 0;
  // (a few calls a step: the short pass spans several steps)
  MOVE_JOB_LIMITS.stepCalls = 3;
  const write = async (t: string) => assert.deepEqual((await w.req("c1", "big", `/file?t=${t}`)).json, { ok: true }, t);
  for (const t of ["a", "b", "c"]) await write(t);
  const state = () => JSON.parse(([...w.companies.c1.sql.exec("SELECT state FROM app_move_job ORDER BY started_at DESC LIMIT 1")][0] as any)?.state || "{}");
  // Files written during the full pass: the short pass has pages
  let n = 0;
  w.stubs.set("filesPage", async (id, a) => {
    const r = await realStep(w, id, "filesPage", a);
    if (!a.since && state().phase === "delta" && n < 8) {
      await new Promise((res) => setTimeout(res, 15));
      await write(`d${n++}`);
    }
    return r;
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  await runJob(w, { stop: () => !!state().filesSince && !!state().filesCursor });
  assert.ok(state().filesSince && state().filesCursor, "stopped half-way through its short pass");
  // (the stub goes: it would answer past the failures)
  w.stubs.delete("filesPage");
  w.failing.set("filesPage", 1000);
  const paused = await runJob(w);
  w.failing.clear();
  assert.equal(paused.job.status, "paused", paused.job.last_error);
  // Written while it stood still
  for (const t of ["p1", "p2"]) await write(t);
  // (The pass ends at the millisecond it begins: one written in that very
  // millisecond comes with the pass after the switch)
  await new Promise((r) => setTimeout(r, 5));
  let there: boolean | null = null;
  w.stubs.set("inEnable", async (id, a) => {
    there ??= ["p1", "p2"].every((t) => !!w.files.rows("c2").get(`c2/apps/big/production/f/${t}.txt`));
    return realStep(w, id, "inEnable", a);
  });
  await w.move({ name: "big" });
  MOVE_JOB_LIMITS.stepCalls = 60;
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.equal(there, true, "the files written during the pause were there at the switch");
});

await smallJobTest("a switch whose count of files fails, a second freeze, then the switch: readOnlySeconds adds up the freeze windows, not the time since the first freeze (a move said 9.1 h read-only for a few short freezes)", async (w) => {
  // (no margin: the switch counts the files written before its short pass began, these three)
  MOVE_JOB_LIMITS.sinceMarginMs = 0;
  for (const t of ["a", "b", "c"]) assert.deepEqual((await w.req("c1", "big", `/file?t=${t}`)).json, { ok: true });
  const state = () => JSON.parse(([...w.companies.c1.sql.exec("SELECT state FROM app_move_job ORDER BY started_at DESC LIMIT 1")][0] as any)?.state || "{}");
  const setState = (st: any) => w.companies.c1.sql.exec("UPDATE app_move_job SET state = ?", JSON.stringify(st));
  // The first try at the switch: its copy there counts no files (an app that writes files all the time)
  let tries = 0;
  let since: string | undefined;
  let between: string | undefined;
  w.stubs.set("filesSize", async (id, a) => {
    const r: any = await realStep(w, id, "filesSize", a);
    if (id === "c2" && state().phase === "switch" && ++tries === 1) return { ...r, files: 0 };
    // The second try: the status says since when it is read-only now
    if (id === "c2" && tries === 2) since = (await w.move({ name: "big", job: jobRow(w).id })).body.readOnlySince;
    return r;
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  const hour = 3_600_000;
  let shifted = false;
  const { job } = await runJob(w, {
    between: async (phase) => {
      const st = state();
      // Back to the short pass after the failed count: as if its freeze began an
      // hour ago and ended by itself after its limit (writes worked meanwhile)
      if (!shifted && tries === 1 && phase === "delta") {
        shifted = true;
        // (still read-only meanwhile, until its freeze ends)
        between = (await w.move({ name: "big", job: jobRow(w).id })).body.readOnlySince;
        for (const k of ["frozenAt", "readOnlyFrom", "frozenUntil"]) if (typeof st[k] === "number") st[k] -= hour;
        setState(st);
      }
    }
  });
  assert.equal(job.status, "done", job.last_error);
  // (a second try at the switch: after a second freeze)
  assert.equal(tries, 2, "one try failed its count, the next switched");
  assert.ok(shifted, "back to the short pass after the failed count");
  const ro = JSON.parse(job.result).readOnlySeconds;
  // The first window (its whole limit: it ended by itself) and the second (seconds), not the hour and more since the first freeze
  const first = MOVE_JOB_LIMITS.freezeMs / 1000;
  assert.ok(ro >= first && ro < first + 120, `readOnlySeconds ${ro} (first window ${first} s)`);
  // The status: read-only in the short pass while the first freeze held, and the second window began after it ended
  assert.ok(between, "readOnlySince in the short pass while its freeze still holds");
  assert.ok(since && Date.parse(since) > Date.now() - hour / 2, `readOnlySince ${since}`);
});

await smallJobTest("a background move writes only to its own copy in the target: another app of the name there (another move's) is refused, untouched", async (w) => {
  const { c2 } = w.companies;
  MOVE_JOB_LIMITS.checkMs = 3_600_000;
  let swapped = false;
  const wrote: string[] = [];
  w.stubs.set("inObject", async (id, a) => {
    const r: any = await realStep(w, id, "inObject", a);
    if (swapped && !(r && r.error)) wrote.push(a.object.name);
    return r;
  });
  w.stubs.set("filesPage", async (id, a) => {
    // Once its versions are there: another move's copy takes the name
    if (!swapped && id === "c2") {
      swapped = true;
      c2.sql.exec("UPDATE app SET created_at = '2026-01-01T00:00:00.000Z' WHERE name = 'big'");
    }
    return realStep(w, id, "filesPage", a);
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  const { job } = await runJob(w);
  MOVE_JOB_LIMITS.checkMs = 0;
  assert.ok(swapped);
  assert.equal(job.status, "paused", job.last_error);
  assert.match(job.last_error, /isn't this move's copy here/);
  assert.deepEqual(wrote, [], "nothing written to the other app's objects");
  assert.equal(([...c2.sql.exec("SELECT created_at FROM app WHERE name = 'big'")][0] as any).created_at, "2026-01-01T00:00:00.000Z", "the other app stays");
});

await smallJobTest("a background move's cancel asked during a step is never lost to that step's save", async (w) => {
  const { c1, c2 } = w.companies;
  let asked = false;
  w.stubs.set("inObject", async (id, a) => {
    if (!asked) {
      asked = true;
      assert.equal((await w.move({ name: "big", cancel: true })).body.status, "cancelling");
    }
    return realStep(w, id, "inObject", a);
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  const { job } = await runJob(w);
  assert.ok(asked);
  assert.equal(job.status, "cancelled", job.last_error);
  assert.equal([...c2.sql.exec("SELECT 1 FROM app WHERE name = 'big'")].length, 0);
  assert.ok(c1.apps.list("acme").some((a: any) => a.name === "big"));
});

await smallJobTest("a background move: an object whose copy doesn't match (unwritten) is copied again from its start, not finished again and again", async (w) => {
  const begins = new Map<string, number>();
  w.stubs.set("inObject", async (id, a) => {
    if (a.body?.phase === "begin") begins.set(a.object.name, (begins.get(a.object.name) || 0) + 1);
    const out: any = await realStep(w, id, "inObject", a);
    // i1's copy counts one row short until it was copied twice
    if (a.object.name === "i1" && a.body?.phase === "finish" && (begins.get("i1") || 0) < 2 && typeof out === "string") {
      const j = JSON.parse(out);
      j.tables.row.rows -= 1;
      return JSON.stringify(j);
    }
    return out;
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.equal(begins.get("i1"), 2);
});

await smallJobTest("a background move whose freeze stops half-way thaws all it froze when cancelled", async (w) => {
  const { c1 } = w.companies;
  MOVE_JOB_LIMITS.batch = 3;
  let failed = false;
  w.stubs.set("outFreezeSome", async (id, a) => {
    const out: any = await realStep(w, id, "outFreezeSome", a);
    // Frozen, but the answer is lost (the step was cut off)
    if (a.objects.length && !failed) {
      failed = true;
      throw new Error("the worker restarted (test)");
    }
    return out;
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  await runJob(w, { stop: () => failed });
  w.stubs.clear();
  assert.ok(frozenHosts(c1) > 0);
  assert.equal((await w.move({ name: "big", cancel: true })).body.status, "cancelling");
  const { job } = await runJob(w);
  MOVE_JOB_LIMITS.batch = 20;
  assert.equal(job.status, "cancelled", job.last_error);
  assert.equal(frozenHosts(c1), 0, "every object writes again");
  assert.deepEqual((await w.req("c1", "big", "/item?k=0&t=after")).json, { ok: true });
});

/** Requests of the test app's /hold still running (each one's end) */
const holds = (): (() => void)[] => ((globalThis as any).__testHolds ||= []);
async function holding(n: number) {
  for (let i = 0; i < 400 && holds().length < n; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(holds().length, n, "the request runs");
}

await smallJobTest("a background move whose freeze finds an object busy (a request still running): writes work again at once, the freeze is tried again after a wait, at most freezeTries times, then it stops (paused): too busy; the same call goes on later (26 Dec: a busy app answered 500 for minutes)", async (w) => {
  const { c1 } = w.companies;
  const drain = FREEZE_LIMITS.drainMs;
  FREEZE_LIMITS.drainMs = 50;
  (globalThis as any).__testHolds = [];
  const stuck = w.req("c1", "big", "/hold?k=1");
  try {
    await holding(1);
    let tries = 0;
    let seen = 0;
    const waits: number[] = [];
    w.stubs.set("outFreezeSome", async (id, a) => {
      const out: any = await realStep(w, id, "outFreezeSome", a);
      if (a.objects.length && out.error) tries++;
      return out;
    });
    assert.equal((await w.move({ name: "big" })).body.started, true);
    const { job } = await runJob(w, {
      between: async () => {
        if (tries === seen) return;
        seen = tries;
        // Right after the failed freeze: nothing read-only, every object writes
        assert.equal(frozenHosts(c1), 0, `nothing frozen after try ${tries}`);
        for (const k of [0, 1]) assert.deepEqual((await w.req("c1", "big", `/item?k=${k}&t=busy${tries}`)).json, { ok: true });
        const j = [...c1.sql.exec("SELECT * FROM app_move_job ORDER BY started_at DESC LIMIT 1")][0] as any;
        if (j.status === "running") {
          waits.push(Number(j.next_at) - Date.now());
          assert.match(String((await w.move({ name: "big", dryRun: true })).body.step), /too busy to freeze: writes work, it tries again at/);
        }
      }
    });
    w.stubs.clear();
    assert.equal(job.status, "paused", job.last_error);
    assert.equal(tries, MOVE_JOB_LIMITS.freezeTries, "tried at most freezeTries times");
    assert.match(job.last_error, /was too busy to freeze for the switch: 3 times an object still had requests running/);
    // Waits between the tries (doubling), not back to back
    assert.equal(waits.length, MOVE_JOB_LIMITS.freezeTries - 1);
    waits.forEach((ms, i) => assert.ok(ms > MOVE_JOB_LIMITS.freezeWaitMs * 2 ** i - 5_000, `wait ${i + 1}: ${ms} ms`));
    assert.equal(frozenHosts(c1), 0);
    assert.deepEqual((await w.req("c1", "big", "/item?k=1&t=after")).json, { ok: true });
    // Quiet again: the same call goes on and moves it
    holds().forEach((r) => r());
    assert.deepEqual((await stuck).json, { ok: true });
    assert.equal((await w.move({ name: "big" })).body.resumed, true);
    const end = await runJob(w);
    assert.equal(end.job.status, "done", end.job.last_error);
    assert.deepEqual((await w.req("c2", "big", "/all?n=2")).json.items[1].slice(-2), ["busy3", "after"]);
  } finally {
    holds().forEach((r) => r());
    FREEZE_LIMITS.drainMs = drain;
  }
});

await smallJobTest("an object's freeze waits only for the requests that began before it (a later one can't write: a busy app still freezes); a renewal waits for none; one the freeze's restart cuts off gets a 503 (review of #998)", async (w) => {
  const { c1 } = w.companies;
  const drain = FREEZE_LIMITS.drainMs;
  FREEZE_LIMITS.drainMs = 3_000;
  (globalThis as any).__testHolds = [];
  try {
    const early = w.req("c1", "big", "/hold?k=1");
    await holding(1);
    const p = c1.apps.moveOut.p as any;
    const a = p.app("big");
    const host = p.host(a, "production", await p.companyId(), "Item", "i1");
    const fz = host.freeze(a.created_at, 60_000);
    await new Promise((r) => setTimeout(r, 30));
    // Begins during the freeze (read-only), still running when the earlier one ends
    const later = w.req("c1", "big", "/hold?k=1");
    await holding(2);
    holds()[0]();
    const r = await fz;
    assert.ok(r.ok, JSON.stringify(r));
    assert.ok(r.waitedMs < 2_000, `waited ${r.waitedMs} ms`);
    assert.equal(frozenHosts(c1), 1);
    assert.deepEqual((await early).json, { ok: true });
    // Renewed while the later one runs: nothing to wait for
    const renewed = await host.freeze(a.created_at, 60_000);
    assert.ok(renewed.ok && renewed.waitedMs < 500, JSON.stringify(renewed));
    // The freeze's restart (freezeSome) cuts the later one off: try again soon, not the app's 500
    await host.abortApp("This app is moving to another company: connect again in a moment.");
    const cut = await later;
    assert.equal(cut.status, 503, cut.text);
    assert.match(cut.text, /moving/);
    await host.unfreeze();
  } finally {
    holds().forEach((r) => r());
    FREEZE_LIMITS.drainMs = drain;
  }
});

await smallJobTest("a paused background move is cancelled with only the old company there (the target deleted), and one running is cancelled by itself", async (w) => {
  const { c1 } = w.companies;
  assert.equal((await w.move({ name: "big" })).body.started, true);
  w.failing.set("outObject", 1000);
  const paused = await runJob(w);
  w.failing.clear();
  assert.equal(paused.job.status, "paused");
  assert.match(String((await c1.apps.deploy({ name: "big", goLive: true }, "acme")).error), /moving/i);
  w.db.exec(`DELETE FROM "company" WHERE id = 'c2'`);
  const cancel = await w.move({ name: "big", cancel: true });
  assert.equal(cancel.body.status, "cancelling", cancel.text);
  const { job } = await runJob(w);
  assert.equal(job.status, "cancelled", job.last_error);
  assert.equal((await c1.apps.deploy({ name: "big", goLive: true }, "acme")).error, undefined, "deploys again");
});

await smallJobTest("a running background move whose target company is deleted cancels itself", async (w) => {
  const { c1 } = w.companies;
  MOVE_JOB_LIMITS.stepCalls = 6;
  assert.equal((await w.move({ name: "big" })).body.started, true);
  await runJob(w, { stop: (phase) => phase === "objects" });
  MOVE_JOB_LIMITS.stepCalls = 60;
  w.db.exec(`DELETE FROM "company" WHERE id = 'c2'`);
  const { job } = await runJob(w);
  assert.equal(job.status, "cancelled", job.last_error);
  assert.equal(frozenHosts(c1), 0);
  assert.equal((await c1.apps.deploy({ name: "big", goLive: true }, "acme")).error, undefined);
});

/** Whether the moved app's old objects (in acme, in its trash) still hold a move's mark */
const marksLeft = (w: ReturnType<typeof world>) =>
  [...w.companies.c1.facets.storages.entries()].filter(([k, st]: [string, any]) => k.includes(":production:") && [...st.sql.exec("SELECT 1 FROM sqlite_master WHERE name = '_openpolsia_import'")].length).map(([k]) => k);

await smallJobTest("a background move: a change of an object's schema alone after its copy (no row written) is copied too", async (w) => {
  let injected = false;
  w.stubs.set("outFreezeSome", async (id, a) => {
    if (!injected) {
      injected = true;
      assert.deepEqual((await w.req("c1", "big", "/mk?k=2")).json, { ok: true });
    }
    return realStep(w, id, "outFreezeSome", a);
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.ok(injected);
  const t = await w.req("c2", "big", "/tables?k=2");
  assert.deepEqual(t.json, { tables: ["extra", "row", "sqlite_sequence"] }, t.status + " " + t.text.slice(0, 300));
});

await smallJobTest("a background move asks every object once more right before the switch: a write that slipped past the freeze is copied again; the old objects' marks are taken away when it is done", async (w) => {
  let injected = false;
  w.stubs.set("inRestart", async (id, a) => {
    if (!injected) {
      injected = true;
      // Straight into i3, past what refuses it (its AppHost, its sockets' handlers)
      const inst = await facetOf(w, "c1", "i3");
      inst.__openpolsia.mode = "";
      inst.ctx.storage.sql.exec("INSERT INTO row (t) VALUES ('late')");
    }
    return realStep(w, id, "inRestart", a);
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  const { job, phases } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.ok(injected);
  assert.ok((await w.req("c2", "big", "/all?n=4")).json.items[3].includes("late"), phases.join(" "));
  assert.deepEqual(marksLeft(w), [], "no mark of the move left in the old objects");
});

await smallJobTest("a background move whose target the founder no longer owns: the same call only says how far it is (never goes on); one running stops when it is lost", async (w) => {
  const { c1 } = w.companies;
  assert.equal((await w.move({ name: "big" })).body.started, true);
  w.failing.set("outObject", 1000);
  await runJob(w);
  w.failing.clear();
  w.db.exec(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c2'`);
  const st = await w.move({ name: "big", job: jobRow(w).id });
  assert.equal(st.body.status, "paused", st.text);
  assert.equal(st.body.resumed, undefined);
  assert.equal(jobRow(w).status, "paused", "not resumed");
  // Owned again, it goes on; lost again while it runs: it stops
  w.db.exec(`UPDATE "company" SET user_id = 'u1' WHERE id = 'c2'`);
  assert.equal((await w.move({ name: "big" })).body.resumed, true);
  MOVE_JOB_LIMITS.lockMs = 0;
  w.db.exec(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c2'`);
  const { job } = await runJob(w);
  MOVE_JOB_LIMITS.lockMs = 60_000;
  assert.equal(job.status, "paused");
  assert.match(job.last_error, /no longer owns both/);
  assert.ok(c1.apps.list("acme").some((a: any) => a.name === "big"));
});

await smallJobTest("a background move is refused while an import into the app runs, and on the free plan (its objects there are read-only)", async (w) => {
  const { c1 } = w.companies;
  (c1.apps as any).doImportBusy.add("big");
  assert.match((await w.move({ name: "big", dryRun: true })).body.error, /An import into big is running/);
  (c1.apps as any).doImportBusy.delete("big");
  const tier = c1.apps.tier;
  (c1.apps as any).tier = async () => "free";
  assert.match((await w.move({ name: "big" })).body.error, /read-only without a saved card/);
  (c1.apps as any).tier = tier;
  assert.equal(jobsIn(c1), 0);
});

await smallJobTest("a background move that ends half moved turns the old app off and takes its marks away", async (w) => {
  const { c1 } = w.companies;
  const now = new Date().toISOString();
  w.db.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, status, token, cf_id, created_at, updated_at) VALUES ('big.example.org', 'c1', 'big', 'production', 'active', 't', 'cf_1', ?, ?)`).run(now, now);
  w.stubs.set("outFinish", async () => {
    w.db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES ('lock:c1', 'delete test', ?)`).run(Date.now());
    return { error: "the trash is full (test)" };
  });
  assert.equal((await w.move({ name: "big", withDomains: true })).body.started, true);
  const { job } = await runJob(w);
  assert.equal(job.status, "half", job.last_error);
  assert.match(job.last_error, /The old one in acme is turned off/);
  const row = [...c1.sql.exec("SELECT disabled_at, disabled_by FROM app WHERE name = 'big'")][0] as any;
  assert.ok(row.disabled_at, "turned off");
  assert.equal(row.disabled_by, "founder", "the founder may turn it on or delete it");
  assert.deepEqual(marksLeft(w), []);
});

await smallJobTest("a background move cancelled never takes away a secret of the founder's of the same name in the target", async (w) => {
  const { c1, c2 } = w.companies;
  assert.ok(!("error" in (await saveSecret(c1.sql, "test-auth-secret", "c1", { name: "API_KEY", value: SECRET_VALUE }))));
  c1.write("apps/big/openpolsia.json", JSON.stringify({ secrets: ["API_KEY"] }));
  assert.equal((await c1.apps.deploy({ name: "big", goLive: true }, "acme")).error, undefined);
  w.stubs.set("inSecrets", async (id, a) => {
    // The founder saves one of the same name there meanwhile
    assert.ok(!("error" in (await saveSecret(c2.sql, "test-auth-secret", "c2", { name: "API_KEY", value: SECRET_VALUE }))));
    throw new Error("the worker restarted (test)");
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  await runJob(w, { stop: () => w.steps.includes("c2:inSecrets") });
  w.stubs.clear();
  assert.equal((await w.move({ name: "big", cancel: true })).body.status, "cancelling");
  const { job } = await runJob(w);
  assert.equal(job.status, "cancelled", job.last_error);
  assert.equal([...c2.sql.exec("SELECT 1 FROM company_secret WHERE name = 'API_KEY'")].length, 1, "the founder's stays");
});

await smallJobTest("a background move's switch that is undone keeps the sign-ups the new copy got meanwhile (the next try adds the old copy's)", async (w) => {
  const { c1, c2 } = w.companies;
  for (const q of STATIC_SIGNUP_SQL) c1.sql.exec(q);
  c1.sql.exec("INSERT INTO static_signup (app, env, email, created_at) VALUES ('big', 'production', 'old@example.com', ?)", new Date().toISOString());
  let failed = false;
  w.stubs.set("outFinish", async (id, a) => {
    if (!failed) {
      failed = true;
      // On there: a visitor signs up, then the old app can't be put away
      c2.sql.exec("INSERT INTO static_signup (app, env, email, created_at) VALUES ('big', 'production', 'new@example.com', ?)", new Date().toISOString());
      return { error: "the trash is busy (test)" };
    }
    return realStep(w, id, "outFinish", a);
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.deepEqual([...c2.sql.exec("SELECT email FROM static_signup WHERE app = 'big' ORDER BY email")].map((r: any) => r.email), ["new@example.com", "old@example.com"]);
});

await smallJobTest("a background move's cancel that lands as it stops, or during its switch, still cancels", async (w) => {
  const { c1, c2 } = w.companies;
  // During its switch: undone, cancelled (not moved)
  w.stubs.set("inEnable", async (id, a) => {
    assert.equal((await w.move({ name: "big", cancel: true })).body.status, "cancelling");
    return realStep(w, id, "inEnable", a);
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  const one = await runJob(w);
  w.stubs.clear();
  assert.equal(one.job.status, "cancelled", one.job.last_error);
  assert.equal([...c2.sql.exec("SELECT 1 FROM app WHERE name = 'big'")].length, 0);
  assert.ok(c1.apps.list("acme").some((a: any) => a.name === "big"));
  // As it stops (paused after errors): asked while it thaws
  w.failing.set("outObject", 1000);
  w.stubs.set("outThawSome", async (id, a) => {
    if (a.last) {
      w.failing.clear();
      assert.equal((await w.move({ name: "big", cancel: true })).body.status, "cancelling");
    }
    return realStep(w, id, "outThawSome", a);
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  const two = await runJob(w);
  assert.equal(two.job.status, "cancelled", two.job.last_error);
});

await smallJobTest("a background move carries an alarm the freeze put off with its own time", async (w) => {
  const { c1 } = w.companies;
  const at = Date.now() + 120_000;
  assert.deepEqual((await w.req("c1", "big", `/alarm?at=${at}`)).json, { ok: true });
  let put = false;
  w.stubs.set("outFreezeSome", async (id, a) => {
    const out = await realStep(w, id, "outFreezeSome", a);
    if (!put && a.objects.some((o: any) => o.cls === "App")) {
      put = true;
      // Its alarm runs while it is read-only: put off past the freeze
      const key = [...c1.hosts.hosts.keys()].find((k: string) => k.endsWith(":production:App:main"))!;
      await c1.hosts.hosts.get(key).alarm();
    }
    return out;
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.ok(put);
  assert.deepEqual((await w.req("c2", "big", "/getalarm")).json, { at });
});

await smallJobTest("visitors whose object sets an alarm while it is read-only: refused as a write is, so the last check finds nothing changed and the app isn't read-only for longer; no alarm is lost", async (w) => {
  MOVE_JOB_LIMITS.stepCalls = 1;
  const at = Date.now() + 3600_000;
  for (const k of [1, 2]) assert.deepEqual((await w.req("c1", "big", `/visit?k=${k}&at=${at + k}`)).json, { ok: true });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  let n = 0;
  const { job, phases } = await runJob(w, {
    between: async (phase) => {
      if (!["verify", "restart", "alarms", "final"].includes(phase)) return;
      const r = await w.req("c1", "big", `/visit?k=1&at=${at + 1000 + ++n}`);
      assert.ok(r.json?.ok !== true, "the visit isn't stored");
    }
  });
  assert.ok(n > 2, `${n} visits`);
  assert.equal(job.status, "done", job.last_error);
  assert.equal(phases.filter((p) => p === "final").length, 1, `one last check: ${phases.join(" ")}`);
  for (const k of [1, 2]) assert.deepEqual((await w.req("c2", "big", `/due?k=${k}`)).json, { at: at + k }, "its own alarm there");
  assert.deepEqual((await w.req("c2", "big", `/visit?k=1&at=${at + 5}`)).json, { ok: true }, "there it sets it");
  assert.deepEqual((await w.req("c2", "big", "/all?n=3")).json.items, [["v0"], ["v1", "visit", "visit"], ["v2", "visit"]]);
});

await smallJobTest("a move that is cancelled in the freeze: alarms are as they were, and are set again", async (w) => {
  MOVE_JOB_LIMITS.stepCalls = 1;
  const at = Date.now() + 3600_000;
  assert.deepEqual((await w.req("c1", "big", `/visit?k=1&at=${at}`)).json, { ok: true });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  await runJob(w, { stop: (phase) => phase === "final" });
  assert.ok((await w.req("c1", "big", `/visit?k=1&at=${at + 1}`)).json?.ok !== true);
  await w.move({ name: "big", cancel: true });
  assert.equal((await runJob(w)).job.status, "cancelled");
  assert.deepEqual((await w.req("c1", "big", "/due?k=1")).json, { at });
  assert.deepEqual((await w.req("c1", "big", `/visit?k=1&at=${at + 2}`)).json, { ok: true });
  assert.deepEqual((await w.req("c1", "big", "/due?k=1")).json, { at: at + 2 });
});

/** A small job stopped at its last check, then with n more objects that are
 *  only rows and answers of the steps (their AppHosts would take minutes to
 *  make); calls: what the old company was asked, per object */
async function manyAtFinal(w: ReturnType<typeof world>, n: number) {
  // (one thing per step, so the test stops between any two; as fast as it is while many are left)
  MOVE_JOB_LIMITS.stepCalls = 1;
  assert.equal((await w.move({ name: "big" })).body.started, true);
  await runJob(w, { stop: (phase) => phase === "final" });
  const sql = w.companies.c1.sql;
  const job = jobRow(w).id;
  const until = JSON.parse(jobRow(w).state).frozenUntil;
  for (let i = 0; i < n; i++) sql.exec("INSERT INTO app_move_job_object (job, env, cls, name, status, epoch, schema, frozen, until) VALUES (?, 'production', 'Item', ?, 'ok', '1:0', '[]', 1, ?)", job, `v${i}`, until);
  const calls = { stop: [] as string[], written: [] as string[], renewed: [] as string[], steps: 0 };
  // Saved in one of these phases: its step ends there
  const own = w.companies.c1.apps.moveOut.p.sql as any;
  const exec = own.exec.bind(own);
  own.exec = (q: string, ...a: any[]) => {
    const state = a.find((x) => typeof x === "string" && x.startsWith('{"phase"'));
    if (state && q.startsWith("UPDATE app_move_job SET") && calls.stop.includes(JSON.parse(state).phase)) MOVE_JOB_LIMITS.stepCalls = 0;
    return exec(q, ...a);
  };
  const fake = (name: string) => name.startsWith("v");
  w.stubs.set("outObject", async (id, a) => {
    if (a.op === "written") calls.written.push(a.object.name);
    if (!fake(a.object.name)) return realStep(w, id, "outObject", a);
    if (a.op === "alarm") return JSON.stringify({ alarm: null });
    assert.equal(a.op, "written");
    return JSON.stringify({ written: false });
  });
  w.stubs.set("outFreezeSome", async (id, a) => {
    calls.steps++;
    calls.renewed.push(...a.objects.map((o: any) => o.name));
    assert.ok(a.renew === true || a.rest || !a.objects.length, "a renewal restarts nothing");
    const real = a.objects.filter((o: any) => !fake(o.name));
    if (real.length) assert.ok(!("error" in ((await realStep(w, id, "outFreezeSome", { ...a, objects: real })) as any)));
    return { ok: true, alarms: [] };
  });
  return calls;
}
/** The job until it comes to one of these phases (not a step further) */
const until = async (w: ReturnType<typeof world>, calls: { stop: string[]; written: string[]; renewed: string[] }, stop: string[]) => {
  calls.stop = stop;
  calls.written.length = calls.renewed.length = 0;
  MOVE_JOB_LIMITS.stepCalls = 300;
  let first = true;
  const { phases } = await runJob(w, { stop: (phase) => !(first && !(first = false)) && stop.includes(phase) });
  return phases;
};
await smallJobTest("the last check of 7,700 objects: it renews the freeze of each one it asks, so no renewal of all of them comes after it", async (w) => {
  const n = 7_700;
  const calls = await manyAtFinal(w, n);
  w.companies.c1.sql.exec("UPDATE app_move_job SET state = ?", JSON.stringify({ ...jobState(w), scan: 0 }));
  assert.deepEqual(await until(w, calls, ["switch"]), ["final", "switch"]);
  const all = n + 5;
  assert.equal(calls.written.length, all);
  assert.equal(new Set(calls.renewed).size, all, "each renewed as it was asked");
  assert.equal(calls.renewed.length, all, "once");
  assert.ok(JSON.parse(jobRow(w).state).frozenUntil > Date.now() + MOVE_JOB_LIMITS.renewMs, "no renewal due");
});

await smallJobTest("a renewal of 7,700 objects' freeze: one short call each, 50 at once; those the last check renewed already aren't asked", async (w) => {
  const n = 7_700;
  const calls = await manyAtFinal(w, n);
  const sql = w.companies.c1.sql;
  const now = Date.now();
  // Most of the freeze has passed; the last check has asked (and renewed) the first 7,000
  const soon = now + MOVE_JOB_LIMITS.renewMs - 1000;
  sql.exec("UPDATE app_move_job_object SET until = CASE WHEN name GLOB 'v*' AND CAST(substr(name, 2) AS INTEGER) < 7000 THEN ? ELSE ? END", now + MOVE_JOB_LIMITS.freezeMs - 60_000, soon);
  sql.exec("UPDATE app_move_job SET state = ?", JSON.stringify({ ...JSON.parse(jobRow(w).state), frozenUntil: soon, scan: 1 }));
  assert.deepEqual(await until(w, calls, ["final"]), ["final", "freeze", "final"]);
  assert.equal(calls.renewed.length, 705);
  assert.ok(calls.steps <= 705 / 50 + 3, `${calls.steps} calls of the step`);
  assert.ok(JSON.parse(jobRow(w).state).frozenUntil >= now + MOVE_JOB_LIMITS.renewOverMs, "until the first of them ends");
});

for (const opened of ["before the freeze", "in the freeze"])
  await smallJobTest(`a WebSocket opened ${opened} whose message wakes its object without its AppHost, after the object's own last check and while another is copied again: it can't write there, and nothing is lost`, async (w) => {
    MOVE_JOB_LIMITS.stepCalls = 1;
    const wake = async () => {
      // What Cloudflare does: a new instance of the class the facet has, and only the message
      const { host } = hostOf(w, "Item", "i1");
      const { startedFrom } = host;
      host.host.facets.abort("obj");
      const inst = await facetOf(w, "c1", "i1");
      inst.__openpolsia.mode = "";
      return { startedFrom, write: await inst.webSocketMessage({ close() {} }, "late").then(() => "written", (e: Error) => e.message) };
    };
    assert.equal((await w.move({ name: "big" })).body.started, true);
    let slipped = false;
    let woke: any = null;
    w.stubs.set("outObject", async (id, a) => {
      if (a.op === "written" && a.object.name === "i3" && !slipped && jobState(w).phase === "final") {
        slipped = true;
        return JSON.stringify({ written: true, why: "test" });
      }
      return realStep(w, id, "outObject", a);
    });
    w.stubs.set("outFreezeSome", async (id, a) => {
      const r = await realStep(w, id, "outFreezeSome", a);
      if (opened === "in the freeze" && !a.renew && a.objects.length) assert.equal((await w.req("c1", "big", "/ws?k=1")).status, 503, "no new socket");
      return r;
    });
    const { job } = await runJob(w, {
      between: async (phase) => {
        if (slipped && !woke && phase === "verify") woke = await wake();
      }
    });
    assert.ok(woke, "it woke");
    assert.match(woke.startedFrom, /:moving$/);
    assert.match(woke.write, /its data is read-only/);
    assert.equal(job.status, "done", job.last_error);
    assert.deepEqual((await w.req("c2", "big", "/all?n=4")).json.items, [["v0"], ["v1"], ["v2"], ["v3"]]);
  });

await smallJobTest("a renewal that arrives just after an object's freeze ended by its own clock says so: frozen from the start again, and what was written in between goes along", async (w) => {
  MOVE_JOB_LIMITS.stepCalls = 1;
  assert.equal((await w.move({ name: "big" })).body.started, true);
  await runJob(w, { stop: (phase) => phase === "final" });
  const sql = w.companies.c1.sql;
  const { host } = hostOf(w, "Item", "i1");
  host.host.storage.sql.exec("DELETE FROM host_freeze");
  host.frozenUntil = null;
  const at = Date.now() + 9_000_000;
  assert.deepEqual((await w.req("c1", "big", `/visit?k=1&at=${at}`)).json, { ok: true });
  sql.exec("UPDATE app_move_job_object SET until = 0");
  sql.exec("UPDATE app_move_job SET state = ?", JSON.stringify({ ...jobState(w), phase: "freeze", frozenUntil: Date.now() + 2000, freezing: { rid: 0, started: Date.now(), renewal: true, back: "switch", held: true } }));
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.deepEqual((await w.req("c2", "big", "/all?n=2")).json.items, [["v0"], ["v1", "visit"]]);
  assert.deepEqual((await w.req("c2", "big", "/due?k=1")).json, { at });
});

await smallJobTest("AppHosts of an earlier release, which can't say that their freeze held: the freeze starts over lateTries times, then the move stops and writes work; once they are updated it goes on, and notes in which class each object's code ran", async (w) => {
  let old = true;
  let full = 0;
  w.stubs.set("outFreezeSome", async (id, a) => {
    if (!a.renew && !a.rest && a.objects.length) full++;
    const r = (await realStep(w, id, "outFreezeSome", a)) as any;
    return old && a.renew ? { ...r, late: true } : r;
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  const { job } = await runJob(w, { max: 600 });
  assert.equal(job.status, "paused", job.last_error);
  assert.match(job.last_error, /ended before it was renewed 4 times .*Writes work again/);
  assert.ok(full >= MOVE_JOB_LIMITS.lateTries && full < 30, `${full} batches`);
  assert.deepEqual((await w.req("c1", "big", "/item?k=1&t=after")).json, { ok: true });
  old = false;
  assert.equal((await w.move({ name: "big" })).body.resumed, true);
  const done = await runJob(w);
  assert.equal(done.job.status, "done", done.job.last_error);
  const { finalChecks, inFreeze } = JSON.parse(done.job.result);
  assert.equal(finalChecks, 1);
  assert.deepEqual(inFreeze, { moving: 5, own: 0, unknown: 0, woke: 0 });
});

await smallJobTest("a renewal that comes too late (the freeze ended half-way) is a freeze from the start: each object restarted, all checked again", async (w) => {
  const calls = await manyAtFinal(w, 0);
  const sql = w.companies.c1.sql;
  const now = Date.now();
  const s = JSON.parse(jobRow(w).state);
  sql.exec("UPDATE app_move_job SET state = ?", JSON.stringify({ ...s, phase: "freeze", frozenUntil: now - 1, freezing: { rid: 0, started: now - 60_000, renewal: true, back: "switch", held: true } }));
  const full: string[] = [];
  w.stubs.set("outFreezeSome", async (id, a) => {
    if (!a.renew && !a.rest) full.push(...a.objects.map((o: any) => o.name));
    return realStep(w, id, "outFreezeSome", a);
  });
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.equal(new Set(full).size, 5);
  assert.equal(new Set(calls.written).size, 5);
});

/** An object's move mark in acme (its dirty flag), or null */
const markOf = (w: ReturnType<typeof world>, obj: string) => {
  const st = [...w.companies.c1.facets.storages.entries()].find(([k]: [string, any]) => k.endsWith(`:production:Item:${obj}`))?.[1] as any;
  try {
    return (([...st.sql.exec("SELECT dirty FROM _openpolsia_import WHERE id = 1")][0] as any)?.dirty ?? null) as number | null;
  } catch {
    return null;
  }
};

await smallJobTest("a background move that moved never stops or thaws while it puts the old objects' marks back (an error there is tried again); then a thaw never touches the copy that switched", async (w) => {
  const { c2 } = w.companies;
  let locked = 0;
  const statuses = new Set<string>();
  w.stubs.set("outObject", async (id, a) => {
    // The old company is being deleted meanwhile: its lock can't be renewed
    if (a.op === "unmark" && !locked) {
      locked = 1;
      // A step at a time from here (one mark each), its lock renewed each time and refused
      Object.assign(MOVE_JOB_LIMITS, { lockMs: 0, batch: 1, stepCalls: 1 });
      w.db.exec(`DELETE FROM daily_cap WHERE day = 'lock:c1'`);
      w.db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES ('lock:c1', 'delete test', ?)`).run(Date.now());
    }
    return realStep(w, id, "outObject", a);
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  const { job } = await runJob(w, {
    between: async () => {
      statuses.add(jobRow(w).status);
      if (locked && locked++ > 4) w.db.exec(`DELETE FROM daily_cap WHERE kind = 'delete test'`);
    }
  });
  Object.assign(MOVE_JOB_LIMITS, { lockMs: 60_000, batch: 20, stepCalls: 60 });
  assert.ok(locked > 1, "it was stopped there a few times");
  assert.ok(!statuses.has("paused"), [...statuses].join());
  assert.equal(job.status, "done", job.last_error);
  assert.equal(([...c2.sql.exec("SELECT disabled_by FROM app WHERE name = 'big'")][0] as any).disabled_by, null);
  assert.deepEqual((await w.req("c2", "big", "/all?n=4")).json.items, [["v0"], ["v1"], ["v2"], ["v3"]]);
});

await smallJobTest("a background move that switched: a thaw meant to cancel (asked too late) never undoes or aborts the copy there", async (w) => {
  const { c2 } = w.companies;
  MOVE_JOB_LIMITS.stepCalls = 6;
  assert.equal((await w.move({ name: "big" })).body.started, true);
  await runJob(w, { stop: (phase) => phase === "unmark" });
  MOVE_JOB_LIMITS.stepCalls = 60;
  // As a cancel that got through would leave it
  const st = JSON.parse(jobRow(w).state);
  assert.ok(st.fin);
  w.companies.c1.sql.exec("UPDATE app_move_job SET state = ?", JSON.stringify({ ...st, phase: "thaw", thawThen: "cancelled", thawFrom: "unmark" }));
  const steps = w.steps.length;
  await runJob(w);
  assert.ok(!w.steps.slice(steps).some((x) => x === "c2:inAbort" || x === "c2:inUndoSwitch"), w.steps.slice(steps).join(" "));
  assert.equal(([...c2.sql.exec("SELECT disabled_by FROM app WHERE name = 'big'")][0] as any).disabled_by, null, "the copy there stays on");
});

await smallJobTest("a background move half moved: while it puts the marks back no copy check restarts it, and a cancel is refused", async (w) => {
  const now = new Date().toISOString();
  w.db.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, status, token, cf_id, created_at, updated_at) VALUES ('big.example.org', 'c1', 'big', 'production', 'active', 't', 'cf_1', ?, ?)`).run(now, now);
  w.stubs.set("outFinish", async () => {
    w.db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES ('lock:c1', 'delete test', ?)`).run(Date.now());
    // From here the copy there looks gone to a copy check; a step at a time
    Object.assign(MOVE_JOB_LIMITS, { checkMs: 0, batch: 1, stepCalls: 2 });
    w.stubs.set("inKeep", () => ({ error: "big isn't being moved here." }));
    return { error: "the trash is full (test)" };
  });
  let cancel: any = null;
  w.stubs.set("outObject", async (id, a) => {
    if (a.op === "unmark" && !cancel) cancel = await w.move({ name: "big", cancel: true });
    return realStep(w, id, "outObject", a);
  });
  assert.equal((await w.move({ name: "big", withDomains: true })).body.started, true);
  const steps = () => w.steps.filter((x) => x === "c2:inBegin").length;
  const { job } = await runJob(w);
  Object.assign(MOVE_JOB_LIMITS, { checkMs: 0, batch: 20, stepCalls: 60 });
  assert.equal(job.status, "half", job.last_error);
  assert.equal(steps(), 1, "never begun again");
  assert.ok(cancel?.error, JSON.stringify(cancel?.body));
  assert.match(cancel.body.error, /half moved/);
});

await smallJobTest("a background move cut off between an object's watch and its record puts a written mark back on cancel (never its own clean one)", async (w) => {
  let cut = false;
  w.stubs.set("outObject", async (id, a) => {
    const out = await realStep(w, id, "outObject", a);
    if (a.op === "watch" && a.object.name === "i1" && !cut) {
      cut = true;
      throw new Error("the worker restarted (test)");
    }
    return out;
  });
  MOVE_JOB_LIMITS.stepCalls = 6;
  assert.equal((await w.move({ name: "big" })).body.started, true);
  await runJob(w, { stop: (phase) => phase === "scan" || phase === "delta" || phase === "freeze" });
  MOVE_JOB_LIMITS.stepCalls = 60;
  assert.ok(cut);
  assert.equal((await w.move({ name: "big", cancel: true })).body.status, "cancelling");
  const { job } = await runJob(w);
  assert.equal(job.status, "cancelled", job.last_error);
  assert.equal(markOf(w, "i1"), 1, "a written mark: a later import asks for replace");
  assert.equal(markOf(w, "i2"), null, "no mark before, none after");
});

await smallJobTest("a background move's file pruning is only for its own copy (into), and a resume with withPayments is refused", async (w) => {
  const pruned: any = await realStep(w, "c2", "filesPrune", { from: "c1", fromApp: "big", name: "big", cursor: null, limit: 5 });
  assert.match(String(pruned?.error), /into/);
  assert.equal((await w.move({ name: "big" })).body.started, true);
  w.failing.set("outObject", 1000);
  await runJob(w);
  w.failing.clear();
  assert.equal(jobRow(w).status, "paused");
  const r = await w.move({ name: "big", withPayments: true });
  assert.match(String(r.body.error), /withPayments isn't for this move, which began without it/);
  assert.equal(jobRow(w).status, "paused");
});

await smallJobTest("a background move: an alarm that changes after its check all the same is carried over", async (w) => {
  const later = Date.now() + 3_600_000;
  let set = false;
  w.stubs.set("inRestart", async (id, a) => {
    // (by what began before the freeze; a request in it is refused: AppHost.alarmOpOf)
    if (!set) await setLate(w, later);
    set = true;
    return realStep(w, id, "inRestart", a);
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.ok(set);
  assert.deepEqual((await w.req("c2", "big", "/getalarm")).json, { at: later });
});

await test("a background move whose copy in the target is cleared mid-way (by another move): writes work again, and it starts over and moves", async () => {
  const w = world();
  const restore = fastJobs();
  const objects = MOVE_LIMITS.objects;
  try {
    const { c1, c2 } = w.companies;
    for (const c of Object.values(w.companies)) (c.apps as any).busyObjectsMax = 10_000;
    c1.write("apps/big/index.js", BIG_JS);
    assert.equal((await c1.apps.deploy({ name: "big", goLive: true }, "acme")).error, undefined);
    for (let k = 0; k < 4; k++) assert.deepEqual((await w.req("c1", "big", `/item?k=${k}&t=v${k}`)).json, { ok: true });
    MOVE_LIMITS.objects = 2;
    MOVE_JOB_LIMITS.checkMs = 0;
    MOVE_JOB_LIMITS.stepCalls = 6;
    assert.equal((await w.move({ name: "big" })).body.started, true);
    // Stopped once its objects are read-only (small steps: before the switch)
    await runJob(w, { stop: () => frozenHosts(c1) > 0 });
    MOVE_JOB_LIMITS.stepCalls = 60;
    const ro = await w.req("c1", "big", "/item?k=0&t=x");
    assert.equal(ro.status, 500, "read-only " + ro.text.slice(0, 300) + " " + ro.error);
    const there = [...c2.sql.exec("SELECT created_at FROM app WHERE name = 'big'")][0] as any;
    new MoveInSteps(c2.apps.moveIn).abort("big", { incarnation: there.created_at });
    const before = JSON.parse(([...c1.sql.exec("SELECT params FROM app_move_job")][0] as any).params).targetIncarnation;
    let wrote = false;
    const { job } = await runJob(w, {
      between: async (phase) => {
        // After the step that found the copy gone: it writes again (copied anew)
        if (!wrote) wrote = !!(await w.req("c1", "big", "/item?k=3&t=again")).json?.ok;
      }
    });
    assert.equal(job.status, "done", job.last_error);
    assert.ok(wrote, "it wrote again while it started over");
    assert.notEqual(JSON.parse(job.params).targetIncarnation, before, "a new copy");
    assert.deepEqual((await w.req("c2", "big", "/all?n=4")).json.items, [["v0"], ["v1"], ["v2"], ["v3", "again"]]);
  } finally {
    MOVE_LIMITS.objects = objects;
    MOVE_JOB_LIMITS.checkMs = 60_000;
    restore();
    w.cleanup();
  }
});

await test("a background move is refused above its own limit, and with the phone", async () => {
  const w = world();
  const keep = { ...MOVE_LIMITS };
  try {
    await bigApp(w);
    MOVE_LIMITS.jobObjects = 100;
    const out = await w.move({ name: "big", dryRun: true });
    assert.ok(out.error);
    assert.match(out.body.error, /a move takes at most 100 Durable Objects with 5 GB of data, and 1,000,000 files of 20 GB\. Write to support/);
  } finally {
    Object.assign(MOVE_LIMITS, keep);
    w.cleanup();
  }
});

// gcombinator's crawler4 (22 Dec 2026): 246 MB in 33 objects and 665,673
// files of 5.2 GB was refused, its files counted against the objects' 5 GB
await test("a background move: its files have a limit of their own, not the objects' data's; over it, refused", async () => {
  const w = world();
  const keep = { ...MOVE_LIMITS };
  try {
    await bigApp(w);
    const plan = await realStep(w, "c1", "outPlan", { name: "big" });
    assert.ok(plan.objectBytes > 0);
    // The objects' data right at its limit: with its 3 files on top it was refused before
    MOVE_LIMITS.jobBytes = plan.objectBytes;
    const ok = await w.move({ name: "big", dryRun: true });
    assert.equal(ok.error, false, ok.text);
    assert.equal(ok.body.background.files, 3);
    assert.match(ok.body.next, /starts in the background/);
    // Past the files' own limits (count, then bytes): refused, nothing started
    MOVE_LIMITS.jobFiles = 2;
    const many = await w.move({ name: "big" });
    assert.equal(many.error, true);
    assert.match(many.body.error, /^big's data is .*, 3 files \(0 MB\); a move takes at most 5,000 Durable Objects with .* GB of data, and 2 files of 20 GB\. Write to support/);
    MOVE_LIMITS.jobFiles = keep.jobFiles;
    MOVE_LIMITS.jobFileBytes = 17;
    assert.match((await w.move({ name: "big" })).body.error, /a move takes at most .*, and 1,000,000 files of .* GB\. Write to support/);
    assert.equal(jobsIn(w.companies.c1), 0, "nothing started");
  } finally {
    Object.assign(MOVE_LIMITS, keep);
    w.cleanup();
  }
});

// ----- Files deleted or overwritten late in a move (review of #1033) -----
part = "late";

const FA = "c1/apps/big/production/f/";
const FB = "c2/apps/big/production/f/";
const textOf = (w: ReturnType<typeof world>, key: string) => {
  const o = w.r2.objects.get(key);
  return o ? new TextDecoder().decode(o.bytes) : null;
};
/** smallJobTest with files a, b and c, the move begun */
const lateFiles = (name: string, fn: (w: ReturnType<typeof world>) => Promise<void>) =>
  smallJobTest(name, async (w) => {
    for (const t of ["a", "b", "c"]) assert.deepEqual((await w.req("c1", "big", `/file?t=${t}`)).json, { ok: true });
    // (the bucket's clock runs a few ms ahead here; the freeze takes longer than that)
    w.stubs.set("outFreezeSome", async (id, a) => (await new Promise((r) => setTimeout(r, 20)), realStep(w, id, "outFreezeSome", a)));
    await fn(w);
  });
const begin = async (w: ReturnType<typeof world>) => {
  const out = await w.move({ name: "big" });
  assert.equal(out.error, false, out.text);
};

for (const when of ["filesPage", "outFreezeSome", "outFinish"])
  await lateFiles(`a file the app deletes after the prune (at ${when}) doesn't come back in the new company; what stays, stays`, async (w) => {
    await begin(w);
    let pruned = false;
    let done = false;
    w.stubs.set("filesPrune", async (id, a) => ((pruned = true), realStep(w, id, "filesPrune", a)));
    w.stubs.set(when, async (id, a) => {
      if (pruned && !done) {
        done = true;
        await w.r2.delete(FA + "b.txt");
      }
      return realStep(w, id, when, a);
    });
    const { job } = await runJob(w);
    assert.ok(done);
    assert.equal(job.status, "done", job.last_error);
    assert.equal(textOf(w, FB + "b.txt"), null, "gone there too");
    assert.equal(textOf(w, FB + "a.txt"), "file a");
    assert.equal(textOf(w, FB + "c.txt"), "file c");
    assert.equal(JSON.parse(job.result).warnings, undefined);
  });

await lateFiles("after the switch the prune leaves the new copy's own files alone, new or written over one of the move's, and one written while it looks", async (w) => {
  await begin(w);
  let live = false;
  w.stubs.set("inDone", async (id, a) => {
    // The new copy writes at once, the old one's last deletes
    live = true;
    await w.r2.put(FB + "own.txt", "its own");
    // (one it copied or renamed itself has a mark too)
    await w.r2.put(FB + "renamed.txt", "its own too", { customMetadata: { copyof: "x" } });
    await w.r2.put(FB + "b.txt", "its b", { customMetadata: { copyof: "x" } });
    for (const k of ["a", "c"]) await w.r2.delete(`${FA}${k}.txt`);
    return realStep(w, id, "inDone", a);
  });
  w.stubs.set("filesGone", async (id, a) => {
    // c: written there between the look and the delete
    if (a.keys) await w.r2.put(FB + "c.txt", "its c");
    return realStep(w, id, "filesGone", a);
  });
  const { job } = await runJob(w);
  assert.ok(live);
  assert.equal(job.status, "done", job.last_error);
  assert.deepEqual(["a", "b", "c", "own", "renamed"].map((k) => textOf(w, `${FB}${k}.txt`)), [null, "its b", "its c", "its own", "its own too"]);
  // Without a move's mark it isn't the move's, whatever the clocks say
  const at = (iso: string, custom = {}) => ({ size: 1, etag: iso, uploaded: new Date(iso), customMetadata: custom }) as unknown as R2Object;
  const [old, there] = ["2026-12-27T10:00:00Z", "2026-12-27T10:00:01Z"];
  const before = "2026-12-27T10:00:02Z";
  assert.equal(thereForMove(at(there), at(old), before), true);
  assert.equal(thereForMove(at(there, { copyof: "x" }), at(old), before), false);
  // Before the switch: the move's older version goes, a newer one of somebody's stays, an older one goes
  assert.equal(thereForMove(at(there, { copyof: "x" }), at(old)), false);
  assert.equal(thereForMove(at(there, { copyof: old }), at(old)), true);
  assert.equal(thereForMove(at(there), at(old)), true);
  assert.equal(thereForMove(at(old), at(there)), false);
});

for (const how of ["purged", "purging", "purge failed half-way", "the target runs the version before"])
  await lateFiles(`the prune after the switch deletes nothing when the old copy may not be whole: ${how}`, async (w) => {
    await begin(w);
    const sql = w.companies.c1.sql;
    let end: (() => void) | null = null;
    w.stubs.set("filesGone", async (id, a) => {
      if (how === "the target runs the version before") return { error: "Unknown step filesGone" };
      const trash = [...sql.exec("SELECT id FROM trash WHERE kind = 'app'")][0] as any;
      if (!a.keys && trash && !end) {
        const files = async () => { for (const k of ["a", "b", "c"]) await w.r2.delete(`${FA}${k}.txt`); };
        const t = new CompanyTrash(sql, { app: { restore: async () => ({ error: "no" }), purge: async () => {
          await files();
          if (how === "purging") await new Promise<void>((r) => (end = r));
          if (how === "purge failed half-way") throw new Error("half (test)");
        } } } as any);
        const p = t.purge(trash.id);
        end ??= () => {};
        if (how !== "purging") await p;
        else await new Promise((r) => setTimeout(r, 5));
      }
      return realStep(w, id, "filesGone", a);
    });
    const { job } = await runJob(w);
    (end as (() => void) | null)?.();
    assert.equal(job.status, "done", job.last_error);
    assert.deepEqual(["a", "b", "c"].map((k) => textOf(w, `${FB}${k}.txt`)), ["file a", "file b", "file c"], "all still there");
    assert.match(JSON.stringify(JSON.parse(job.result).warnings), /deleted in the move's last minutes may still be there/);
  });

for (const last of ["before the switch", "in the last pass before the freeze"])
  await lateFiles(`a file overwritten while its copy is on its way (${last}) isn't left old there; the new copy's own write is never replaced`, async (w) => {
    await begin(w);
    let short = false;
    let n = 0;
    w.stubs.set("filesPage", async (id, a) => ((short = !!a.since), realStep(w, id, "filesPage", a)));
    if (last !== "before the switch") {
      // b is written again after the full pass: the short pass copies it
      let once = false;
      w.stubs.set("filesPrune", async (id, a) => {
        if (!once) {
          once = true;
          assert.deepEqual((await w.req("c1", "big", "/file?t=b")).json, { ok: true });
          // (the short pass takes what was written before its own ms)
          await new Promise((r) => setTimeout(r, 20));
        }
        return realStep(w, id, "filesPrune", a);
      });
    }
    w.r2.hooks.put = async (key) => {
      if (key === FB + "b.txt" && !n && (last === "before the switch" || short)) {
        n++;
        // The app writes it while the old bytes are on their way
        await w.r2.put(FA + "b.txt", "newer");
      }
    };
    w.stubs.set("inDone", async (id, a) => {
      await w.r2.put(FB + "a.txt", "its own a");
      return realStep(w, id, "inDone", a);
    });
    const { job } = await runJob(w);
    assert.equal(n, 1);
    assert.equal(job.status, "done", job.last_error);
    assert.equal(textOf(w, FB + "b.txt"), "newer");
    assert.equal(textOf(w, FB + "a.txt"), "its own a");
  });

await test("a move within the call: a file deleted or overwritten while it copies is so in the new company too", async () => {
  const w = world();
  const objects = MOVE_LIMITS.objects;
  try {
    await smallApp(w);
    // (small enough for the call)
    MOVE_LIMITS.objects = 100;
    for (const t of ["a", "b", "c", "d"]) assert.deepEqual((await w.req("c1", "big", `/file?t=${t}`)).json, { ok: true });
    let [b, d] = [0, 0];
    w.stubs.set("outFreeze", async (id, a) => (await w.r2.delete(FA + "a.txt"), await fileIndex(w.env as any, "c1").forget([FA + "a.txt"]), realStep(w, id, "outFreeze", a)));
    w.stubs.set("inEnable", async (id, a) => {
      // The old copy's last write; the new copy's own
      await w.r2.put(FA + "c.txt", "last");
      return realStep(w, id, "inEnable", a);
    });
    // (never in the ms of the copy before it)
    w.stubs.set("filesPrune", async (id, a) => (await new Promise((r) => setTimeout(r, 20)), realStep(w, id, "filesPrune", a)));
    w.r2.hooks.put = async (key) => {
      if (key === FB + "b.txt" && !b++) await w.r2.put(FA + "b.txt", "newer");
      // d: overwritten in its own first copy, and again in the read-only pass
      if (key === FB + "d.txt" && d++ < 2) {
        await w.r2.put(FA + "d.txt", `newer ${d}`);
      }
    };
    const out = await w.move({ name: "big" });
    assert.equal(out.error, false, out.text);
    assert.equal(out.body.moved, true);
    assert.deepEqual(["a", "b", "c", "d"].map((k) => textOf(w, `${FB}${k}.txt`)), [null, "newer", "last", "newer 2"]);
  } finally {
    MOVE_LIMITS.objects = objects;
    w.cleanup();
  }
});

await lateFiles("after the switch: a file of the move's that the new copy writes while the newer version is on its way stays the new copy's", async (w) => {
  await begin(w);
  let live = false;
  w.stubs.set("inDone", async (id, a) => {
    live = true;
    // The old copy's very last write
    await w.r2.put(FA + "b.txt", "late");
    return realStep(w, id, "inDone", a);
  });
  let n = 0;
  w.r2.hooks.put = async (key) => {
    if (live && key === FB + "b.txt" && !n++) await w.r2.put(FB + "b.txt", "its own");
  };
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.ok(n >= 1);
  assert.equal(textOf(w, FB + "b.txt"), "its own");
});

await lateFiles("the prune after the switch: a file the new copy writes while the old company is asked about it stays", async (w) => {
  await begin(w);
  w.stubs.set("inDone", async (id, a) => {
    for (const k of ["a", "b"]) await w.r2.delete(`${FA}${k}.txt`);
    return realStep(w, id, "inDone", a);
  });
  let n = 0;
  let deleting = false;
  const head = w.r2.head.bind(w.r2);
  w.r2.head = async (k: string) => {
    const r = await head(k);
    if (deleting && k === FA + "b.txt" && !n++) await w.r2.put(FB + "b.txt", "its own b");
    return r;
  };
  w.stubs.set("filesGone", async (id, a) => {
    deleting = !!a.keys;
    try {
      return await realStep(w, id, "filesGone", a);
    } finally {
      deleting = false;
    }
  });
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.equal(n, 1);
  assert.deepEqual(["a", "b", "c"].map((k) => textOf(w, `${FB}${k}.txt`)), [null, "its own b", "file c"]);
  assert.deepEqual((await fileIndex(w.env as any, "c2").rows([FB + "a.txt", FB + "c.txt"])).map((r) => r.key), [FB + "c.txt"]);
});

for (const when of ["the first pass", "a later pass", "a later pass's copy", "after the switch"])
  await lateFiles(`an image saved in the new company's app folder during ${when} isn't written over; one the old app changed meanwhile comes along`, async (w) => {
    const [A, B] = ["c1/files/apps/big/", "c2/files/apps/big/"];
    for (const k of ["logo", "photo"]) await w.r2.put(`${A}${k}.png`, `old ${k}`);
    await begin(w);
    let n = 0;
    const save = async () => {
      if (n++) return;
      await new Promise((r) => setTimeout(r, 20));
      if (when === "a later pass" || when === "a later pass's copy") await w.r2.put(A + "photo.png", "newer photo");
      await w.r2.put(B + "logo.png", "their new logo");
    };
    let later = false;
    w.stubs.set("filesPage", async (id, a) => {
      later = !!a.onlyChanged && !a.before;
      if (when === "the first pass" ? !a.onlyChanged : when === "a later pass" ? later : when === "after the switch" && a.before) await save();
      return realStep(w, id, "filesPage", a);
    });
    if (when === "a later pass's copy") {
      // The old one changed too, so it is on its way when they save theirs
      w.stubs.set("filesPrune", async (id, a) => realStep(w, id, "filesPrune", a));
      w.r2.hooks.put = async (key) => {
        if (later && key === B + "logo.png") await save();
      };
      const page = w.stubs.get("filesPage")!;
      let first = true;
      w.stubs.set("filesPage", async (id, a) => {
        if (first && a.onlyChanged) {
          first = false;
          await new Promise((r) => setTimeout(r, 20));
          await w.r2.put(A + "logo.png", "old logo 2");
        }
        return page(id, a);
      });
    }
    const { job } = await runJob(w);
    assert.equal(job.status, "done", job.last_error);
    assert.ok(n >= 1);
    assert.equal(textOf(w, B + "logo.png"), "their new logo");
    assert.equal(textOf(w, B + "photo.png"), textOf(w, A + "photo.png") ?? (when.startsWith("a later") ? "newer photo" : "old photo"));
  });

await lateFiles("after the switch: what the new copy wrote stays, also when a request still running in the old app writes the same file later", async (w) => {
  await begin(w);
  w.stubs.set("inDone", async (id, a) => {
    await w.r2.put(FB + "b.txt", "its own b");
    await new Promise((r) => setTimeout(r, 20));
    for (const k of ["a", "b"]) await w.r2.put(`${FA}${k}.txt`, `late ${k}`);
    return realStep(w, id, "inDone", a);
  });
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.deepEqual(["a", "b", "c"].map((k) => textOf(w, `${FB}${k}.txt`)), ["late a", "its own b", "file c"]);
});

for (const when of ["inEnable", "outFinish", "purged"])
  await test(`a move within the call: a file deleted at its switch ${when === "purged" ? "is left, with a warning, when the old copy may not be whole" : `(${when}) doesn't come back`}`, async () => {
    const w = world();
    const objects = MOVE_LIMITS.objects;
    try {
      await smallApp(w);
      MOVE_LIMITS.objects = 100;
      for (const t of ["a", "b"]) assert.deepEqual((await w.req("c1", "big", `/file?t=${t}`)).json, { ok: true });
      const at = when === "purged" ? "inEnable" : when;
      w.stubs.set(at, async (id, a) => (await new Promise((r) => setTimeout(r, 20)), await w.r2.delete(FA + "a.txt"), realStep(w, id, at, a)));
      if (when === "purged") w.stubs.set("outWhole", async () => ({ whole: false }));
      const out = await w.move({ name: "big" });
      assert.equal(out.body.moved, true, out.text);
      assert.deepEqual(["a", "b"].map((k) => textOf(w, `${FB}${k}.txt`)), [when === "purged" ? "file a" : null, "file b"]);
      assert.equal(/last minutes/.test(JSON.stringify(out.body.warnings ?? [])), when === "purged");
    } finally {
      MOVE_LIMITS.objects = objects;
      w.cleanup();
    }
  });

for (const [errors, what] of [[2, "two errors"], [1000, "only errors"]] as const)
  for (const inCall of [false, true])
    await lateFiles(`a file the old app renames at the switch, then ${what} in the last pass (${inCall ? "within the call" : "background"}): there under one of its names, a warning when it isn't the new one`, async (w) => {
      const objects = MOVE_LIMITS.objects;
      const wait = MOVE_JOB_LIMITS.checkWaitMs;
      MOVE_JOB_LIMITS.checkWaitMs = 1;
      if (inCall) MOVE_LIMITS.objects = 100;
      try {
        let switched = false;
        let n = 0;
        w.stubs.set("outFinish", async (id, a) => {
          await w.r2.put(FA + "a-new.txt", "file a");
          await w.r2.delete(FA + "a.txt");
          const r = await realStep(w, id, "outFinish", a);
          switched = true;
          return r;
        });
        w.stubs.set("filesPage", async (id, a) => (switched && n++ < errors ? { error: "R2 is away (test)" } : realStep(w, id, "filesPage", a)));
        const out = await w.move({ name: "big" });
        assert.equal(out.error, false, out.text);
        let result = out.body;
        if (!inCall) {
          const { job } = await runJob(w);
          assert.equal(job.status, "done", job.last_error);
          result = JSON.parse(job.result);
        } else assert.equal(out.body.moved, true);
        const lost = errors > 2;
        assert.deepEqual(["a", "a-new"].map((k) => textOf(w, `${FB}${k}.txt`)), lost ? ["file a", null] : [null, "file a"]);
        assert.equal((result.warnings ?? []).length, lost ? 2 : 0, JSON.stringify(result.warnings));
      } finally {
        MOVE_LIMITS.objects = objects;
        MOVE_JOB_LIMITS.checkWaitMs = wait;
      }
    });

await lateFiles("the prune after the switch goes on after an error that passes, and leaves the row of a write under way", async (w) => {
  await begin(w);
  const wait = MOVE_JOB_LIMITS.checkWaitMs;
  MOVE_JOB_LIMITS.checkWaitMs = 1;
  try {
    const index = fileIndex(w.env as any, "c2");
    const n: Record<string, number> = {};
    w.stubs.set("inDone", async (id, a) => (await w.r2.delete(FA + "a.txt"), await w.r2.delete(FA + "b.txt"), realStep(w, id, "inDone", a)));
    w.stubs.set("outWhole", async (id, a) => ((n.whole = (n.whole || 0) + 1) === 1 ? { error: "Network connection lost." } : realStep(w, id, "outWhole", a)));
    w.stubs.set("filesGone", async (id, a) => {
      const k = a.keys ? "keys" : "page";
      if ((n[k] = (n[k] || 0) + 1) === 1) return { error: "Network connection lost." };
      if (!a.keys) return realStep(w, id, "filesGone", a);
      // The new app writes b: its row is there, its file only after the delete
      await index.put([{ key: FB + "b.txt", size: 5, ver: "own" }]);
      const r = await realStep(w, id, "filesGone", a);
      await w.r2.put(FB + "b.txt", "own b");
      return r;
    });
    const { job } = await runJob(w);
    assert.equal(job.status, "done", job.last_error);
    assert.equal(JSON.parse(job.result).warnings, undefined);
    assert.deepEqual(["a", "b", "c"].map((k) => textOf(w, `${FB}${k}.txt`)), [null, "own b", "file c"]);
    assert.deepEqual((await index.rows([FB + "a.txt", FB + "b.txt"])).map((r) => [r.key, r.ver]), [[FB + "b.txt", "own"]]);
  } finally {
    MOVE_JOB_LIMITS.checkWaitMs = wait;
  }
});

await lateFiles("a file somebody uploads into the app's files in the new company during the move isn't written over", async (w) => {
  await begin(w);
  let n = 0;
  w.stubs.set("filesPage", async (id, a) => {
    if (a.onlyChanged && !n++) {
      await new Promise((r) => setTimeout(r, 20));
      await w.r2.put(FB + "b.txt", "uploaded b");
    }
    return realStep(w, id, "filesPage", a);
  });
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.deepEqual(["a", "b"].map((k) => textOf(w, `${FB}${k}.txt`)), ["file a", "uploaded b"]);
});

// ----- Many objects: those not in use are at rest before the freeze (settleSome, AppHost.rest) -----

/** A small background move that puts its objects at rest; fromC1: what its
 *  steps in the old company got */
async function restTest(name: string, fn: (w: ReturnType<typeof world>, x: { got: { step: string; a: any }[]; rows: () => any[]; items: (n: number, id?: string) => Promise<any> }) => Promise<void>) {
  await smallJobTest(name, async (w) => {
    // (a step does one thing: the test stops between any two)
    Object.assign(MOVE_JOB_LIMITS, { restOver: 2, stepCalls: 1 });
    w.env.BIG_MOVES = "c1";
    const got: { step: string; a: any }[] = [];
    for (const step of ["outFreezeSome", "outSettleSome", "outRested", "outObject"])
      w.stubs.set(step, async (id, a) => {
        got.push({ step, a });
        return realStep(w, id, step, a);
      });
    const rows = () => [...w.companies.c1.sql.exec("SELECT * FROM app_move_job_object ORDER BY cls, name")] as any[];
    const items = async (n: number, id = "c2") => (await w.req(id, "big", `/all?n=${n}`)).json.items;
    await fn(w, { got, rows, items });
  });
}
const start = async (w: ReturnType<typeof world>) => {
  const out = await w.move({ name: "big" });
  assert.equal(out.error, false, out.text);
};

await restTest("many objects: those not in use are checked before the freeze, while the app runs; in the freeze one short call each, nothing read again; every object the same there, the switch still only at the end", async (w, { got, rows, items }) => {
  await start(w);
  let wrote = false;
  let atFreeze = -1;
  const { job, phases } = await runJob(w, {
    between: async (phase) => {
      if (phase === "rest" || (phase === "freeze" && !wrote)) {
        if (!wrote) assert.deepEqual((await w.req("c1", "big", "/item?k=1&t=while")).json, { ok: true }, "it writes while they are put at rest");
        wrote = true;
      }
      if (phase === "freeze" && atFreeze < 0) atFreeze = got.length;
    }
  });
  assert.equal(job.status, "done", job.last_error);
  assert.ok(got.some((x) => x.step === "outSettleSome"), phases.join(" "));
  const inFreeze = got.slice(got.findIndex((x) => x.step === "outFreezeSome"));
  const rested = inFreeze.filter((x) => x.step === "outFreezeSome" && x.a.rest).flatMap((x) => x.a.objects.map((o: any) => o.name));
  assert.ok(rested.includes("i0") && rested.includes("i3"), rested.join());
  const read = inFreeze.filter((x) => x.step === "outObject" && x.a.op !== "unmark").map((x) => x.a.object.name);
  for (const k of ["i0", "i2", "i3"]) assert.ok(!read.includes(k), `${k} isn't read again: ${read.join()}`);
  assert.deepEqual(await items(4), [["v0"], ["v1", "while"], ["v2"], ["v3"]]);
  assert.equal(rows().length, 0);
});

await restTest("many objects: one written, only read, or made after it was put at rest is checked in the freeze like any other, and nothing is lost", async (w, { rows, items, got }) => {
  await start(w);
  await runJob(w, { stop: (phase) => phase === "delta" && rows().some((o) => o.rest) });
  assert.equal(rows().filter((o) => o.rest).length >= 4, true, JSON.stringify(rows().map((o) => [o.name, o.status, o.rest])));
  assert.equal(frozenHosts(w.companies.c1), 0, "all of them write again");
  assert.deepEqual((await w.req("c1", "big", "/item?k=1&t=late")).json, { ok: true });
  assert.deepEqual((await w.req("c1", "big", "/mk?k=2")).json, { ok: true });
  assert.deepEqual((await w.req("c1", "big", "/item?k=9&t=new")).json, { ok: true });
  // i3 only read
  assert.equal((await w.req("c1", "big", "/tables?k=3")).status, 200);
  got.length = 0;
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  const read = new Set(got.filter((x) => x.step === "outObject" && x.a.op === "written").map((x) => x.a.object.name));
  for (const k of ["i1", "i2", "i3", "i9"]) assert.ok(k === "i9" || read.has(k), `${k} was asked again: ${[...read].join()}`);
  assert.ok(!read.has("i0"), "i0 stayed at rest");
  assert.deepEqual(await items(4), [["v0"], ["v1", "late"], ["v2"], ["v3"]]);
  assert.deepEqual((await w.req("c2", "big", "/tables?k=2")).json.tables, ["extra", "row", "sqlite_sequence"]);
  assert.deepEqual((await items(10))[9], ["new"]);
});

await restTest("many objects: one started again while read-only (a visitor's read) loses its mark; the last check then asks it in full, and it moves", async (w, { rows, items, got }) => {
  await start(w);
  let visited = false;
  w.stubs.set("outFreezeSome", async (id, a) => {
    if (!visited && a.rest && jobState(w).phase === "final") {
      visited = true;
      assert.equal((await w.req("c1", "big", "/item?k=0&t=no")).status, 500, "read-only");
      assert.equal((await w.req("c1", "big", "/tables?k=0")).status, 200, "it reads");
      got.length = 0;
    }
    return realStep(w, id, "outFreezeSome", a);
  });
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.ok(visited);
  assert.ok(got.some((x) => x.step === "outObject" && x.a.op === "written" && x.a.object.name === "i0"), "asked in full: " + JSON.stringify(got.map((x) => [x.step, x.a.op, x.a.object?.name, x.a.objects?.length, x.a.rest?.length])));
  assert.deepEqual(await items(4), [["v0"], ["v1"], ["v2"], ["v3"]]);
  assert.equal(rows().length, 0);
});

for (const step of ["outSettleSome", "outFreezeSome", "outRested", "inRestart"]) {
  await restTest(`many objects: ${step} cut off after it ran, once: the same step again, and every object is there`, async (w, { items }) => {
    await start(w);
    await runJob(w, { stop: (phase) => phase === "prune" || phase === "rest" });
    if (step === "outRested") {
      // (asked after a stop)
      await runJob(w, { stop: (phase) => phase === "delta" && jobState(w).phase === "delta" });
      w.companies.c1.sql.exec("UPDATE app_move_job SET state = ?", JSON.stringify({ ...jobState(w), phase: "scan", scan: 0, restAt: 0 }));
    }
    let cut = 0;
    w.stubs.set(step, async (id, a) => {
      const r = await realStep(w, id, step, a);
      if (cut++ === 0) throw new Error("the worker restarted (test)");
      return r;
    });
    const { job } = await runJob(w, { between: async () => {} });
    assert.ok(cut > 1, `${step} was cut off and asked again`);
    assert.equal(job.status, "done", job.last_error);
    assert.deepEqual(await items(4), [["v0"], ["v1"], ["v2"], ["v3"]]);
    assert.equal((await w.req("c2", "big", "/item?k=0&t=x")).json.ok, true);
  });
}

await restTest("many objects: stopped in the freeze, it writes again; resumed, what was written meanwhile goes along and those still at rest aren't checked again; cancelled instead, all as before", async (w, { rows, items, got }) => {
  await start(w);
  w.failing.set("inUndoSwitch", 1000);
  const { job } = await runJob(w);
  assert.equal(job.status, "paused", job.last_error);
  assert.equal(frozenHosts(w.companies.c1), 0);
  assert.ok(w.companies.c1.apps.list("acme").some((a: any) => a.name === "big"), "still here");
  assert.deepEqual((await w.req("c1", "big", "/item?k=2&t=paused")).json, { ok: true });
  assert.ok(rows().filter((o) => o.rest).length >= 4, JSON.stringify([rows().map((o) => [o.name, o.status, o.rest]), got.slice(-30).map((x) => [x.step, x.a.op, x.a.object?.name, x.a.objects?.length, x.a.rest?.length])]));
  w.failing.clear();
  got.length = 0;
  assert.equal((await w.move({ name: "big" })).body.resumed, true);
  await runJob(w, { stop: (phase) => phase === "final" });
  const settled = got.filter((x) => x.step === "outSettleSome").flatMap((x) => x.a.objects.map((o: any) => o.name));
  assert.ok(settled.includes("i2") && !settled.includes("i0") && !settled.includes("i3"), `put at rest again: ${settled.join()}; ${JSON.stringify(rows().map((o) => [o.name, o.status, o.rest]))}; ${got.map((x) => x.step + ":" + (x.a.op ?? "") + ":" + (x.a.object?.name ?? "")).join(" ")}`);
  // Cancelled now: writes work, nothing left there
  assert.equal((await w.move({ name: "big", cancel: true })).body.status, "cancelling");
  assert.equal((await runJob(w)).job.status, "cancelled");
  assert.equal(frozenHosts(w.companies.c1), 0);
  assert.equal([...w.companies.c2.sql.exec("SELECT 1 FROM app WHERE name = 'big'")].length, 0);
  assert.deepEqual((await w.req("c1", "big", "/item?k=0&t=after")).json, { ok: true });
  // And from the start again: the marks of the move before mean nothing to this one
  await start(w);
  const end = await runJob(w);
  assert.equal(end.job.status, "done", end.job.last_error);
  assert.deepEqual(await items(4), [["v0", "after"], ["v1"], ["v2", "paused"], ["v3"]]);
});

await restTest("many objects: one busy with a request isn't stopped for it, nor put at rest", async (w, { rows }) => {
  await start(w);
  (globalThis as any).__testHolds = [];
  await runJob(w, { stop: (phase) => phase === "prune" || phase === "rest" });
  const held = w.req("c1", "big", "/hold?k=3");
  for (let i = 0; i < 200 && !(globalThis as any).__testHolds.length; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal((globalThis as any).__testHolds.length, 1);
  await runJob(w, { stop: (phase) => phase === "delta" || phase === "freeze" });
  const at = (n: string) => rows().find((o) => o.name === n);
  assert.equal(at("i3").rest, 0, "busy: left for the freeze");
  assert.equal(at("i0").rest, 1);
  for (const r of holds().splice(0)) r();
  assert.deepEqual((await held).json, { ok: true }, "its request ended as usual");
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
});

for (const soon of [false, true])
  await restTest(`many objects: one with an alarm ${soon ? "due soon isn't put at rest: the freeze has it" : "is put at rest, its alarm set there too"}`, async (w, { rows }) => {
    const at = soon ? Date.now() + 90_000 : ALARM_AT;
    assert.deepEqual((await w.req("c1", "big", `/alarm?at=${at}`)).json, { ok: true });
    await start(w);
    await runJob(w, { stop: (phase) => phase === "delta" && rows().some((o) => o.rest) });
    assert.equal(rows().find((o) => o.name === "main").rest, soon ? 0 : 1);
    const { job } = await runJob(w);
    assert.equal(job.status, "done", job.last_error);
    assert.deepEqual((await w.req("c2", "big", "/getalarm")).json, { at });
  });

await restTest("many objects: too many of them in use at the freeze: it stops, writes work again; at a quieter moment it goes on", async (w, { items, rows }) => {
  const most = MOVE_LIMITS.jobBusyObjects;
  try {
    MOVE_LIMITS.jobBusyObjects = 1;
    await start(w);
    await runJob(w, { stop: (phase) => phase === "delta" && rows().every((o) => o.rest) });
    // Used since they were put at rest: they count
    for (const k of [0, 1, 2]) assert.deepEqual((await w.req("c1", "big", `/item?k=${k}&t=busy`)).json, { ok: true });
    const { job } = await runJob(w);
    assert.equal(job.status, "paused");
    assert.match(job.last_error, /of its Durable Objects are in use; a move takes at most 1 of those/);
    assert.equal(frozenHosts(w.companies.c1), 0);
    assert.deepEqual((await w.req("c1", "big", "/item?k=0&t=more")).json, { ok: true });
    assert.equal((await w.move({ name: "big" })).body.resumed, true);
    const end = await runJob(w);
    assert.equal(end.job.status, "done", end.job.last_error);
    assert.deepEqual(await items(4), [["v0", "busy", "more"], ["v1", "busy"], ["v2", "busy"], ["v3"]]);
  } finally {
    MOVE_LIMITS.jobBusyObjects = most;
  }
});

await restTest("many objects: the freeze renewed while they are checked: those at rest stay read-only by one call each", async (w, { got, items }) => {
  const renewMs = MOVE_JOB_LIMITS.renewMs;
  try {
    await start(w);
    await runJob(w, { stop: (phase) => phase === "final" });
    got.length = 0;
    // (as if most of the freeze had passed)
    const s = () => JSON.parse(([...w.companies.c1.sql.exec("SELECT state FROM app_move_job")][0] as any).state);
    w.companies.c1.sql.exec("UPDATE app_move_job SET state = ?", JSON.stringify({ ...s(), frozenUntil: Date.now() + renewMs - 1000 }));
    w.companies.c1.sql.exec("UPDATE app_move_job_object SET until = ?", Date.now() + renewMs - 1000);
    const { job } = await runJob(w);
    assert.equal(job.status, "done", job.last_error);
    const renewed = got.filter((x) => x.step === "outFreezeSome");
    assert.ok(renewed.some((x) => x.a.rest?.length >= 4), "renewed by their marks");
    assert.ok(renewed.every((x) => x.a.rest || x.a.renew || !x.a.objects.length), "none restarted again");
    assert.deepEqual(await items(4), [["v0"], ["v1"], ["v2"], ["v3"]]);
  } finally {
    MOVE_JOB_LIMITS.renewMs = renewMs;
  }
});

await smallJobTest("a background move: a copy of the move's there that isn't of the old app's file as it is now is copied again before the switch; one changed during the copy too; the old company's files all stay until it moved", async (w) => {
  for (const t of ["a", "b", "c"]) assert.deepEqual((await w.req("c1", "big", `/file?t=${t}`)).json, { ok: true });
  await start(w);
  let harmed = false;
  const { job } = await runJob(w, {
    between: async (phase) => {
      if (!harmed && phase === "objects") {
        harmed = true;
        await w.r2.put("c2/apps/big/production/f/b.txt", "not this file", { customMetadata: { copyof: "another version" } });
        await w.r2.put("c1/apps/big/production/f/c.txt", "file c, changed");
      }
      if (!["after", "unmark"].includes(phase)) for (const t of ["a", "b", "c"]) assert.ok(w.r2.objects.has(`c1/apps/big/production/f/${t}.txt`), `${t} still here in ${phase}`);
    }
  });
  assert.ok(harmed);
  assert.equal(job.status, "done", job.last_error);
  assert.deepEqual((await w.req("c2", "big", "/fget?t=a")).json, { file: "file a" });
  assert.deepEqual((await w.req("c2", "big", "/fget?t=b")).json, { file: "file b" }, "copied again");
  assert.deepEqual((await w.req("c2", "big", "/fget?t=c")).json, { file: "file c, changed" });
});

await smallJobTest("BIG_MOVES: over the proven sizes only for the companies named (from or to) or for all; without it the limits, and a move of many objects, are as before", async (w) => {
  const keep = { ...MOVE_LIMITS };
  try {
    MOVE_JOB_LIMITS.restOver = 2;
    MOVE_LIMITS.jobObjects = 3;
    const dry = async (v?: string) => {
      w.env.BIG_MOVES = v;
      return w.move({ name: "big", dryRun: true });
    };
    for (const v of [undefined, "", " , ", "c3", "true"]) assert.match((await dry(v)).body.error, /at most 3 Durable Objects/, String(v));
    for (const v of ["on", "c1", " c9, c2 "]) assert.equal((await dry(v)).error, false, v);
    // The big sizes have an end too
    MOVE_LIMITS.big = { ...keep.big, jobObjects: 4 };
    assert.match((await dry("on")).body.error, /at most 4 Durable Objects .* files of 250 GB/);
    Object.assign(MOVE_LIMITS, keep, { objects: 2 });
    w.env.BIG_MOVES = "";
    await start(w);
    const { job, phases } = await runJob(w);
    assert.equal(job.status, "done", job.last_error);
    assert.ok(!phases.includes("rest") && !w.steps.includes("c1:outSettleSome"), phases.join(" "));
  } finally {
    Object.assign(MOVE_LIMITS, keep);
  }
});

await test("a background move's estimate goes by its files' bytes too, not only by their number", () => {
  const few = moveJobEstimate({ objects: 0, bytes: 0, files: 25_000 });
  const large = moveJobEstimate({ objects: 0, bytes: 0, files: 25_000, fileBytes: 108e9 });
  assert.ok(few < 5 && large >= 45, `${few} and ${large} minutes`);
});

// (the review of #1033)
const alarmAt = async (w: ReturnType<typeof world>, id: string) => (await w.req(id, "big", "/getalarm")).json.at;
const setAlarmAt = async (w: ReturnType<typeof world>, at: number) => assert.deepEqual((await w.req("c1", "big", `/alarm?at=${at}`)).json, { ok: true });

for (const how of ["deleted", "fired", "deleted, and its object written"])
  await restTest(`an alarm of an object at rest that is ${how} before the freeze doesn't run again in the new company`, async (w, { rows }) => {
    await setAlarmAt(w, ALARM_AT);
    await start(w);
    await runJob(w, { stop: (phase) => phase === "freeze" });
    assert.equal(rows().find((o) => o.name === "main").rest, 1);
    const main = hostOf(w, "App", "main");
    if (how === "fired") {
      await main.storage.deleteAlarm(); // (Cloudflare clears it as it fires)
      await main.host.alarm({});
      await w.companies.c1.hosts.settle();
    } else assert.deepEqual((await w.req("c1", "big", "/delalarm")).json, { ok: true });
    if (how.endsWith("written")) assert.deepEqual((await w.req("c1", "big", "/fill?n=1&t=z")).json, { ok: true });
    const { job } = await runJob(w);
    assert.equal(job.status, "done", job.last_error);
    assert.equal(await alarmAt(w, "c2"), null);
  });

for (const big of [true, false])
  await restTest(`an alarm set in the new company by a try that stopped, then deleted in the old one, is gone there after the next (BIG_MOVES ${big ? "on" : "off"})`, async (w) => {
    if (!big) w.env.BIG_MOVES = "";
    await setAlarmAt(w, ALARM_AT);
    await start(w);
    w.failing.set("inUndoSwitch", 1000);
    assert.equal((await runJob(w)).job.status, "paused");
    w.failing.clear();
    assert.deepEqual((await w.req("c1", "big", "/delalarm")).json, { ok: true });
    assert.equal((await w.move({ name: "big" })).body.resumed, true);
    assert.equal((await runJob(w)).job.status, "done");
    assert.equal(await alarmAt(w, "c2"), null);
  });

await restTest("while objects are put at rest no alarm is set in the new company; in the freeze each is", async (w, { rows }) => {
  await setAlarmAt(w, ALARM_AT);
  const set: string[] = [];
  for (const step of ["inAlarm", "inAlarmOff"]) w.stubs.set(step, async (id, a) => (set.push(`${step} ${a.object.name} ${jobState(w).phase}`), realStep(w, id, step, a)));
  await start(w);
  await runJob(w, { stop: (phase) => phase === "freeze" });
  assert.equal(rows().find((o) => o.name === "main").rest, 1);
  assert.deepEqual(set, []);
  assert.equal((await runJob(w)).job.status, "done");
  assert.deepEqual(set, ["inAlarm main alarms"]);
  assert.equal(await alarmAt(w, "c2"), ALARM_AT);
});

await restTest("an alarm set between an object's check and its rest goes along", async (w) => {
  await setAlarmAt(w, ALARM_AT);
  await start(w);
  const { host } = hostOf(w, "App", "main");
  const rest = host.rest.bind(host);
  let did = false;
  host.rest = async (...a: any[]) => {
    if (!did) await setLate(w, ALARM_AT + 5_000_000);
    did = true;
    // (the mark of a request that began the facet again isn't what this is about)
    return rest(...a);
  };
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.ok(did);
  assert.equal(await alarmAt(w, "c2"), ALARM_AT + 5_000_000);
});

for (const op of ["set", "delete"] as const)
  await restTest(`an object whose alarm is ${op === "set" ? "set" : "deleted"} without a request to it isn't at rest any more; its rest needs the alarm the move read`, async (w, { rows }) => {
    await start(w);
    await runJob(w, { stop: (phase) => phase === "delta" && rows().some((o) => o.rest) });
    const { epoch } = rows().find((o) => o.name === "main");
    const { host } = hostOf(w, "App", "main");
    const port = (w.companies.c1.apps as any).movePort();
    const a = port.app("big");
    const spec = await port.specFor(a, "production", port.version(a.production_version), "App", "main");
    assert.equal(await host.rested(epoch, true), true);
    await host.alarmOp(spec, op, op === "set" ? ALARM_AT : null);
    assert.equal(await host.rested(epoch, true), false);
    const now = op === "set" ? ALARM_AT : null;
    assert.equal("ok" in (await host.freeze(a.created_at, 60_000)), true);
    assert.equal(await host.rest(a.created_at, epoch, now === null ? ALARM_AT : null), false, "another alarm than it has");
    assert.equal(await host.rest(a.created_at, epoch, now), true);
    await host.unfreeze();
  });

for (const how of ["written", "busy"])
  await restTest(`a socket that connects during an object's check still saves its messages when the object isn't put at rest (${how})`, async (w, { rows }) => {
    await start(w);
    await runJob(w, { stop: (phase) => phase === "prune" || phase === "rest" });
    const { host } = hostOf(w, "Item", "i1");
    if (how === "written") assert.deepEqual((await w.req("c1", "big", "/item?k=1&t=use")).json, { ok: true });
    else host.rest = async () => false;
    const unfreeze = host.unfreeze.bind(host);
    let n = 0;
    const connect = async () => (await w.req("c1", "big", "/ws?k=1")).status;
    host.unfreeze = async () => {
      // The client whose socket the check closed connects again: not in this moment (a read works)
      if (!n++) {
        assert.equal((await w.req("c1", "big", "/tables?k=1")).status, 200);
        assert.equal(await connect(), 503);
      }
      return unfreeze();
    };
    await runJob(w, { stop: (phase) => phase === "delta" });
    host.unfreeze = unfreeze;
    assert.ok(n);
    assert.equal(rows().find((o) => o.name === "i1").rest, 0);
    // It tries again: the object starts in the app's own class
    assert.equal(await connect(), 404);
    const c = w.companies.c1 as any;
    const key = [...c.facets.running.keys()].find((k: string) => k.endsWith(":production:Item:i1"));
    const inst = await c.facets.running.get(key).inst;
    await inst.webSocketMessage({}, "chat message");
  });

await restTest("the platform rolled back and forward again while objects are at rest: what was written meanwhile goes along, and the old release's mark is gone for good", async (w, { rows }) => {
  await start(w);
  const release = (id: string) => {
    for (const [, h] of (w.companies.c1.hosts as any).hosts) {
      const host = h.bindings ? h : h.host?.bindings ? h.host : null;
      assert.ok(host, "an AppHost");
      host.bindings = { ...host.bindings, RELEASE: { id } };
    }
  };
  await runJob(w, { stop: (phase) => phase === "scan" });
  release("release-1");
  await runJob(w, { stop: (phase) => phase === "delta" && rows().some((o) => o.rest) });
  const { host, storage } = hostOf(w, "Item", "i0");
  const { epoch } = rows().find((o) => o.name === "i0");
  assert.equal(await host.rested(epoch, true), true);
  // The AppHost before marks: start() knows none
  host.restOver = () => {};
  assert.deepEqual((await w.req("c1", "big", "/item?k=0&t=underold")).json, { ok: true });
  delete host.restOver;
  release("release-2");
  for (const n of rows()) hostOf(w, n.cls, n.name).host.restToken = undefined; // (new instances)
  assert.equal(await host.rested(epoch, true), false);
  assert.equal([...storage.sql.exec("SELECT * FROM host_rest")].length, 0);
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.deepEqual((await w.req("c2", "big", "/all?n=1")).json.items[0], ["v0", "underold"]);
});

for (const where of ["freeze", "final"])
  await restTest(`a release of the platform when at ${where}: over jobBusyObjects without a mark, they are put at rest again while the app runs, not read again read-only`, async (w, { got, rows }) => {
    const most = MOVE_LIMITS.jobBusyObjects;
    try {
      const release = (id: string) => {
        (w.env as any).RELEASE = { id };
        for (const host of (w.companies.c1.hosts as any).hosts.values()) {
          host.bindings = { ...host.bindings, RELEASE: { id } };
          host.restToken = undefined; // (a new instance)
        }
      };
      // (one at a time: the release comes while the last check asks them)
      MOVE_JOB_LIMITS.restBatch = 1;
      await start(w);
      release("release-1");
      await runJob(w, { stop: (phase) => phase === where });
      assert.ok(rows().filter((o) => o.rest === 1).length >= 4, JSON.stringify(rows().map((o) => [o.name, o.rest, o.status])));
      release("release-2");
      MOVE_LIMITS.jobBusyObjects = 3;
      got.length = 0;
      const errors = new Set<string>();
      let thawed = false;
      let reads = 0;
      const { job } = await runJob(w, {
        between: async () => {
          const j = [...w.companies.c1.sql.exec("SELECT state, last_error FROM app_move_job")][0] as any;
          if (j.last_error) errors.add(j.last_error);
          if (JSON.parse(j.state).phase === "thaw" && !thawed) {
            thawed = true;
            reads = got.filter((x) => x.step === "outObject").length;
          }
        }
      });
      assert.equal(job.status, "done", job.last_error);
      assert.ok(thawed, "writes work again");
      assert.equal(reads, 0, "none read again before writes worked again");
      assert.ok([...errors].some((e) => /release of the platform/.test(e)) && ![...errors].some((e) => /are in use/.test(e)), [...errors].join(" | "));
      assert.deepEqual((await w.req("c2", "big", "/all?n=4")).json.items.map((x: string[]) => x[0]), ["v0", "v1", "v2", "v3"]);
    } finally {
      MOVE_LIMITS.jobBusyObjects = most;
    }
  });

await restTest("an object too busy to freeze: those at rest weren't read-only for it; one used since its rest is frozen after them", async (w, { got, rows }) => {
  await start(w);
  await runJob(w, { stop: (phase) => phase === "freeze" });
  // i0 in use now; i1 used in the freeze's last moment (its freeze as one at rest finds that)
  hostOf(w, "Item", "i0").host.restOver();
  w.companies.c1.sql.exec("UPDATE app_move_job_object SET rest = 0, status = 'copied' WHERE name = 'i0'");
  const used = hostOf(w, "Item", "i1").host;
  const atRest = used.freeze.bind(used);
  used.freeze = async (...a: any[]) => (a[2] && used.restOver(), atRest(...a));
  const busy = hostOf(w, "Item", "i0").host;
  const freeze = busy.freeze.bind(busy);
  let tries = 0;
  busy.freeze = async (...a: any[]) => (tries++ ? freeze(...a) : { error: "The object is still busy with 1 request after 15 seconds." });
  got.length = 0;
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.ok(tries >= 2);
  const asked = got.filter((x) => x.step === "outFreezeSome" && x.a.objects.length).map((x) => `${x.a.rest ? "rest" : "use"}:${x.a.objects.map((o: any) => o.name).sort().join(",")}`);
  assert.equal(asked[0], "use:i0", "too busy: nothing else was asked");
  // (writing again, i0 was put at rest too)
  assert.ok(asked[1].startsWith("rest:"), asked.join(" | "));
  assert.equal(asked[asked.length - 1], "use:i1");
  assert.ok(rows().every((o) => o.rest !== 2));
});

await restTest("a freeze that ends in the last check begins again: those at rest are asked again too", async (w, { rows }) => {
  const batch = MOVE_JOB_LIMITS.batch;
  try {
    await setAlarmAt(w, ALARM_AT);
    await start(w);
    await runJob(w, { stop: (phase) => phase === "delta" && rows().some((o) => o.rest) });
    for (const n of ["i0", "i1", "i2"]) hostOf(w, "Item", n).host.restOver();
    MOVE_JOB_LIMITS.batch = 1;
    await runJob(w, { stop: (phase) => phase === "final" && jobState(w).restAt === -1 });
    w.companies.c1.sql.exec("UPDATE app_move_job SET state = ?", JSON.stringify({ ...jobState(w), frozenUntil: Date.now() - 1 }));
    let did = false;
    w.stubs.set("inRestart", async (id, a) => {
      // Its alarm changes after all (a request can't: AppHost.alarmOpOf refuses it)
      if (!did) await setLate(w, ALARM_AT + 7_000_000);
      did = true;
      return realStep(w, id, "inRestart", a);
    });
    const { job } = await runJob(w);
    assert.equal(job.status, "done", job.last_error);
    assert.ok(did);
    assert.equal(await alarmAt(w, "c2"), ALARM_AT + 7_000_000);
  } finally {
    MOVE_JOB_LIMITS.batch = batch;
  }
});

await restTest("without BIG_MOVES an app that grows over jobBusyObjects while it copies moves as before", async (w) => {
  w.env.BIG_MOVES = "";
  const { jobBusyObjects, jobObjects } = MOVE_LIMITS;
  try {
    MOVE_LIMITS.jobObjects = MOVE_LIMITS.jobBusyObjects = 5; // (it has 5)
    await start(w);
    await runJob(w, { stop: (phase) => phase === "objects" });
    assert.deepEqual((await w.req("c1", "big", "/item?k=9&t=new")).json, { ok: true });
    const { job } = await runJob(w);
    assert.equal(job.status, "done", job.last_error);
  } finally {
    Object.assign(MOVE_LIMITS, { jobBusyObjects, jobObjects });
  }
});

await restTest("an error reading the mark is no answer: nothing starts on it, and it is read again; a facet that can't be stopped isn't put at rest", async (w, { rows }) => {
  await start(w);
  await runJob(w, { stop: (phase) => phase === "delta" && rows().some((o) => o.rest) });
  const { host, storage } = hostOf(w, "Item", "i0");
  const { epoch } = rows().find((o) => o.name === "i0");
  host.restToken = undefined;
  const exec = storage.sql.exec;
  storage.sql.exec = function (q: string, ...a: any[]) {
    if (q.includes("FROM host_rest")) throw new Error("disk I/O error (test)");
    return exec.call(this, q, ...a);
  };
  await assert.rejects(host.rested(epoch, true), /disk I\/O/);
  assert.throws(() => host.restOver(), /disk I\/O/);
  storage.sql.exec = exec;
  assert.equal(await host.rested(epoch, true), true, "not remembered as none");
  host.restOver();
  const a = (w.companies.c1.apps as any).movePort().app("big");
  await host.freeze(a.created_at, 60_000);
  const { facets } = host.host;
  const abort = facets.abort;
  facets.abort = () => { throw new Error("no abort (test)"); };
  assert.equal(await host.rest(a.created_at, epoch, null), false);
  facets.abort = abort;
  assert.equal(await host.rest(a.created_at, epoch, null), true);
  await host.unfreeze();
});

part = "";

// ----- The move's object path: the import's sandbox, errors as they were, the last check -----

/** The big app whose App makes an index in its constructor (most apps make
 *  their schema there, "IF NOT EXISTS"), with rows over many pages */
async function indexedApp(w: ReturnType<typeof world>, rows: number, more = "") {
  const c1 = w.companies.c1;
  for (const c of Object.values(w.companies)) (c.apps as any).busyObjectsMax = 10_000;
  const js = BIG_JS.replace(
    `ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS big (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)");`,
    `ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS big (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS big_body ON big(body)");${more}`
  );
  assert.notEqual(js, BIG_JS);
  c1.write("apps/big/index.js", js);
  assert.equal((await c1.apps.deploy({ name: "big", goLive: true }, "acme")).error, undefined);
  assert.deepEqual((await w.req("c1", "big", `/fill?n=${rows}&t=a`)).json, { ok: true });
  for (let k = 0; k < 2; k++) assert.deepEqual((await w.req("c1", "big", `/item?k=${k}&t=v${k}`)).json, { ok: true });
  MOVE_LIMITS.objects = 2;
}
/** App "main" (production) among the company's running facets */
const mainKey = (c: any) => [...c.facets.running.keys()].find((k: string) => k === "big:production");

await test("a background move whose object in the target restarts between pages (its constructor makes an index) and whose finish comes twice: it moves, none of the app's code runs there during the copy, the index there once", async () => {
  const w = world();
  const restore = fastJobs();
  const objects = MOVE_LIMITS.objects;
  try {
    const c2 = w.companies.c2;
    await indexedApp(w, 60);
    let restarts = 0;
    let twice = 0;
    w.stubs.set("inObject", async (id, a) => {
      const out = await realStep(w, id, "inObject", a);
      // A restart of the object there (eviction, a deploy) between two pages
      if (a.object.cls === "App" && a.body.phase === "rows" && mainKey(c2)) {
        restarts++;
        c2.facets.facets.abort(mainKey(c2));
      }
      // The same finish again (a step cut off after it ran)
      if (a.object.cls === "App" && a.body.phase === "finish" && !twice++) return realStep(w, id, "inObject", a);
      return out;
    });
    assert.equal((await w.move({ name: "big" })).body.started, true);
    const { job } = await runJob(w);
    w.stubs.clear();
    assert.equal(job.status, "done", job.last_error);
    assert.ok(restarts > 2 && twice > 0, `${restarts} ${twice}`);
    const there = (await w.req("c2", "big", "/all?n=2")).json;
    assert.equal(there?.big?.n, 60, JSON.stringify(there));
    const st = [...c2.facets.storages.entries()].find(([k]: [string, any]) => k === "big:production")![1] as any;
    assert.deepEqual([...st.sql.exec("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'big_body'")].map((r: any) => r.name), ["big_body"]);
  } finally {
    MOVE_LIMITS.objects = objects;
    restore();
    w.cleanup();
  }
});

// Where the step is cut off: in a page of the index alone, or in one that
// has the table's last rows and the index's first; that page then comes again
// at the size it had, a larger one, or a smaller one (from the mixed page:
// the table's rows alone)
for (const runtime of ["", "r44"])
  for (const at of ["the index alone", "the table's last rows too"])
    for (const [size, bytes] of [["the same size", 14_000], ["a larger size", 40_000], ["a smaller size", 10_000]] as const)
      await test(`a background move cut off after a page of a full-text index (external content) went in (${at}), before the job saved it, asked again at ${size}${runtime ? `, on ${runtime}, which can't tell: that object again from its start` : ""}: every row is indexed there once`, async () => {
        const w = world();
        const restore = fastJobs();
        const objects = MOVE_LIMITS.objects;
        const smallPages = MOVE_JOB_LIMITS.smallPages;
        try {
          const { c1, c2 } = w.companies;
          MOVE_JOB_LIMITS.smallPages = 0; // page by page, as a big object
          MOVE_LIMITS.pageBytes = 14_000;
          await indexedApp(w, 68, `
    ctx.storage.sql.exec("CREATE VIRTUAL TABLE IF NOT EXISTS big_fts USING fts5(body, content = 'big', content_rowid = 'id')");
    ctx.storage.sql.exec("CREATE TRIGGER IF NOT EXISTS big_ai AFTER INSERT ON big BEGIN INSERT INTO big_fts (rowid, body) VALUES (new.id, new.body); END");`);
          if (runtime) {
            c1.sql.exec("UPDATE app_version SET runtime = ? WHERE app = 'big'", runtime);
            c1.apps.changed();
          }
          let first: string[] | null = null;
          let second: string[] | null = null;
          let begins = 0;
          w.stubs.set("inObject", async (id, a) => {
            const out = await realStep(w, id, "inObject", a);
            if (a.object.cls !== "App") return out;
            if (a.body.phase === "begin" && first) begins++;
            if (a.body.phase !== "rows") return out;
            const rows = a.body.rows.flatMap((x: any) => x.rows.map((r: any) => `${x.table} ${r[0]}`));
            if (a.body.again) second ??= rows;
            const tables = a.body.rows.map((x: any) => x.table).join();
            if (!first && tables === (at === "the index alone" ? "big_fts" : "big,big_fts")) {
              first = rows;
              MOVE_LIMITS.pageBytes = bytes;
              throw new Error("the worker restarted (test)");
            }
            return out;
          });
          assert.equal((await w.move({ name: "big" })).body.started, true);
          const { job } = await runJob(w);
          w.stubs.clear();
          const [x, y] = [first!, second!];
          assert.ok(x && y, "it was cut off, and that page came again");
          const [short, long] = x.length < y.length ? [x, y] : [y, x];
          assert.deepEqual(long.slice(0, short.length), short);
          assert.equal(Math.sign(y.length - x.length), Math.sign(bytes - 14_000), `${x.length} rows, then ${y.length}`);
          if (at !== "the index alone" && bytes < 14_000) assert.ok(y.every((r) => r.startsWith("big ")), "the table's rows alone");
          const st = [...c2.facets.storages.entries()].find(([k]: [string, any]) => k === "big:production")![1] as any;
          const n = (q: string) => [...st.sql.exec(q)][0].n;
          assert.deepEqual([job.status, n("SELECT COUNT(*) AS n FROM big"), n("SELECT COUNT(*) AS n FROM big_fts_docsize")], ["done", 68, 68], String(job.last_error));
          st.sql.exec("INSERT INTO big_fts (big_fts, rank) VALUES ('integrity-check', 1)");
          assert.equal(begins, runtime ? 1 : 0);
        } finally {
          MOVE_JOB_LIMITS.smallPages = smallPages;
          MOVE_LIMITS.objects = objects;
          restore();
          w.cleanup();
        }
      });

await test("a background move of an app's own class: whole numbers over 2^53 that its older runtime rounds stop it, before the switch; a page that ends where it began too", async () => {
  const w = world();
  const restore = fastJobs();
  const objects = MOVE_LIMITS.objects;
  try {
    const c1 = w.companies.c1;
    await indexedApp(w, 20);
    let change = (page: any, _cursor: unknown) => page;
    const patch = async () => {
      if (!mainKey(c1)) await w.req("c1", "big", "/all?n=0");
      const inst = await c1.facets.running.get(mainKey(c1)).inst;
      if (inst.__changes) return;
      const own = inst.fetch.bind(inst);
      inst.__changes = true;
      inst.fetch = async (r: Request) => {
        const b = r.headers.get(OP_HEADER) === MOVE_EXPORT_OP ? await r.clone().json() : null;
        const res = await own(r);
        return b?.cursor ? new Response(JSON.stringify(change(await res.json(), b.cursor)), { headers: res.headers }) : res;
      };
    };
    const stopped = async () => {
      await patch();
      const { job } = await runJob(w, { between: patch });
      assert.equal(job.status, "paused", job.last_error);
      assert.ok(c1.apps.app("big"), "still here");
      return String(job.last_error);
    };
    change = (page, cursor) => ({ ...page, cursor });
    assert.equal((await w.move({ name: "big" })).body.started, true);
    assert.match(await stopped(), /App "main" \(production\): the copy doesn't get further/);
    // As r44 gives 9007199254740993 (a text of as many digits is no number)
    c1.sql.exec("UPDATE app_version SET runtime = 'r44' WHERE app = 'big'");
    c1.apps.changed();
    await w.req("c1", "big", "/all?n=0");
    let cell: unknown = 9007199254740992;
    change = (page) => {
      const t = page.rows.find((x: any) => x.table === "big");
      if (t) t.rows[0][2] = cell;
      return page;
    };
    assert.equal((await w.move({ name: "big" })).body.resumed, true);
    assert.match(await stopped(), /^Cancel this move, deploy big again and put it live, then move it: App "main" \(production\) has whole numbers over 2\^53/);
    cell = "9007199254740992";
    assert.equal((await w.move({ name: "big" })).body.resumed, true);
    assert.doesNotMatch(await stopped(), /2\^53/, "(another text than the original's: the counts say so)");
    // r45 gives a whole number that large as a text: a real one is no reason to stop
    c1.sql.exec("UPDATE app_version SET runtime = 'r45' WHERE app = 'big'");
    c1.apps.changed();
    await w.req("c1", "big", "/all?n=0");
    cell = 9007199254740992;
    assert.equal((await w.move({ name: "big" })).body.resumed, true);
    assert.doesNotMatch(await stopped(), /2\^53/);
  } finally {
    MOVE_LIMITS.objects = objects;
    restore();
    w.cleanup();
  }
});

await test("countsDiffer: rows, bytes and whole numbers (only when both sides say them)", () => {
  const c = (ints?: number) => ({ tables: { t: { rows: 1, bytes: 20, ...(ints === undefined ? {} : { ints }) } }, kv: 0 });
  assert.equal(countsDiffer(c(5), c(5)), null);
  assert.equal(countsDiffer(c(5), c()), null);
  assert.equal(countsDiffer(c(5), c(4)), "table t: whole numbers changed");
});

await test("a background move whose old object stops on an export page (its CPU limit): the job says so (not only \"This app ran into an error.\"); a smaller page gets through", async () => {
  const w = world();
  const restore = fastJobs();
  const objects = MOVE_LIMITS.objects;
  const keep = { pageBytes: MOVE_LIMITS.pageBytes, minPageBytes: MOVE_LIMITS.minPageBytes };
  try {
    const c1 = w.companies.c1;
    await indexedApp(w, 200);
    // Pages of 800 KB, asked again at 100 KB and 12.5 KB when one stops
    Object.assign(MOVE_LIMITS, { pageBytes: 800_000, minPageBytes: 10_000 });
    let most = Infinity;
    let limit = "Worker exceeded CPU time limit.";
    let stopCounts = false;
    const asked: number[] = [];
    const patch = async () => {
      if (!mainKey(c1)) await w.req("c1", "big", "/all?n=0");
      const inst = await c1.facets.running.get(mainKey(c1)).inst;
      if (inst.__stops) return;
      const own = inst.fetch.bind(inst);
      inst.__stops = true;
      inst.fetch = async (r: Request) => {
        if (stopCounts && r.headers.get(OP_HEADER) === MOVE_COUNTS_OP) throw new Error(limit);
        if (r.headers.get(OP_HEADER) === MOVE_EXPORT_OP) {
          const b = await r.clone().json();
          if (b.cursor) asked.push(b.maxBytes);
          if (b.cursor && b.maxBytes > most) throw new Error(limit);
        }
        return own(r);
      };
    };
    // Every page stops: the job's error says where and why
    most = 0;
    await patch();
    assert.equal((await w.move({ name: "big" })).body.started, true);
    const stopped = await runJob(w, { between: patch });
    assert.equal(stopped.job.status, "paused", stopped.job.last_error);
    assert.match(stopped.job.last_error, /App "main" \(production\): in the old company, export: .*Stopped by the CPU limit/);
    assert.deepEqual([...new Set(asked)], [800_000, 100_000, 12_500], "asked again smaller");
    assert.doesNotMatch(stopped.job.last_error, /deploy big again/);
    // By its memory, on the runtime that reads 500 rows whatever their size:
    // it says what helps, and that works
    limit = "Worker exceeded memory limit.";
    c1.sql.exec("UPDATE app_version SET runtime = 'r44' WHERE app = 'big'");
    c1.apps.changed();
    await w.req("c1", "big", "/all?n=0");
    await patch();
    assert.equal((await w.move({ name: "big" })).body.resumed, true);
    const old = await runJob(w, { between: patch });
    assert.match(old.job.last_error, /^Cancel this move, deploy big again and put it live, then move it: App "main" \(production\) has large rows, .* memory limit\)\.$/);
    assert.match(String((await c1.apps.deploy({ name: "big", goLive: true }, "acme")).error), /moving/i, "held while the job is there");
    assert.equal((await w.move({ name: "big", cancel: true })).error, false);
    assert.equal((await runJob(w)).job.status, "cancelled");
    // The next dry run says it before the copy, for a large object only
    const first = async () => (await w.move({ name: "big", dryRun: true })).body.first;
    assert.equal(await first(), undefined);
    c1.sql.exec("UPDATE app_object SET bytes = ? WHERE app = 'big' AND cls = 'App'", 70 * 1048576);
    assert.match(String(await first()), /^Deploy big again before the move and put it live: App "main" \(production, 70 MB\) on its older runtime/);
    // r45 copies large rows, but reads every value to count them: when that
    // stops by its CPU, the job says what helps
    c1.sql.exec("UPDATE app_version SET runtime = 'r45' WHERE app = 'big'");
    c1.apps.changed();
    assert.equal(await first(), undefined);
    [most, limit, stopCounts] = [50_000, "Worker exceeded CPU time limit.", true];
    await w.req("c1", "big", "/all?n=0");
    await patch();
    assert.equal((await w.move({ name: "big" })).body.started, true);
    const counting = await runJob(w, { between: patch });
    assert.equal(counting.job.status, "paused", counting.job.last_error);
    assert.match(counting.job.last_error, /^Cancel this move, deploy big again and put it live, then move it: App "main" \(production\) has much data, .* CPU limit\)\.$/);
    assert.equal((await w.move({ name: "big", cancel: true })).error, false);
    assert.equal((await runJob(w)).job.status, "cancelled");
    stopCounts = false;
    const again = (await c1.apps.deploy({ name: "big", goLive: true }, "acme")) as any;
    assert.deepEqual([again.error, again.unchanged], [undefined, undefined], "the same code, on the current runtime");
    assert.equal(await first(), undefined);
    // Only the large pages stop: it moves, in smaller pages
    most = 50_000;
    await w.req("c1", "big", "/all?n=0");
    await patch();
    assert.equal((await w.move({ name: "big" })).body.started, true);
    const { job } = await runJob(w, { between: patch });
    assert.equal(job.status, "done", job.last_error);
    assert.equal((await w.req("c2", "big", "/all?n=2")).json?.big?.n, 200);
  } finally {
    Object.assign(MOVE_LIMITS, keep);
    MOVE_LIMITS.objects = objects;
    restore();
    w.cleanup();
  }
});

await smallJobTest("a background move whose last check keeps finding a write stops with which object and why (writes work again), and copies again, restarts and checks only what it found in between", async (w) => {
  const c1 = w.companies.c1;
  const phase = () => JSON.parse(([...c1.sql.exec("SELECT state FROM app_move_job ORDER BY started_at DESC LIMIT 1")][0] as any).state).phase;
  let finals = 0;
  w.stubs.set("outObject", async (id, a) => {
    const out = await realStep(w, id, "outObject", a);
    // Item "i0" looks written to each last check
    if (a.op === "written" && a.object.name === "i0" && phase() === "final") {
      finals++;
      return JSON.stringify({ ok: true, written: true, why: "rows written" });
    }
    return out;
  });
  const restarted: string[][] = [];
  w.stubs.set("inRestart", async (id, a) => {
    restarted.push(a.objects.map((o: any) => o.name));
    return realStep(w, id, "inRestart", a);
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  const { job } = await runJob(w, { max: 600 });
  assert.equal(job.status, "paused", job.last_error);
  assert.match(job.last_error, /the last check before the switch found objects written while read-only 4 times in a row \(1 now: Item "i0" \(production\): rows written\)/);
  assert.equal(finals, MOVE_JOB_LIMITS.finalPasses);
  // The first restart is all of them; after each last check only "i0"
  assert.ok(restarted.length > 1 && restarted.slice(-(MOVE_JOB_LIMITS.finalPasses - 1)).every((x) => x.join() === "i0"), JSON.stringify(restarted));
  assert.deepEqual((await w.req("c1", "big", "/item?k=1&t=after")).json, { ok: true }, "writes work again");
  // Resumed: the check passes now, and it moves
  w.stubs.clear();
  assert.equal((await w.move({ name: "big" })).body.resumed, true);
  const done = await runJob(w);
  assert.equal(done.job.status, "done", done.job.last_error);
});

await test("the read-only time: freeze windows added up; a freeze while the last still holds goes on in the same window; a job from before the windows counts from its first freeze", async () => {
  const ms = MOVE_JOB_LIMITS.freezeMs;
  const t = Date.UTC(2026, 11, 16, 12);
  const s: any = { frozenAt: t };
  readOnlyOpen(s, t);
  s.frozenUntil = t + ms;
  // Frozen again 2 minutes in (the last one still holds): one window
  readOnlyOpen(s, t + 120_000);
  s.frozenUntil = t + 120_000 + ms;
  assert.equal(readOnlyMsOf(s, t + 180_000), 180_000);
  // Ended by itself; frozen again an hour later for 30 seconds: its limit and those 30 seconds
  readOnlyOpen(s, t + 3_600_000);
  s.frozenUntil = t + 3_600_000 + ms;
  assert.equal(readOnlyMsOf(s, t + 3_630_000), 120_000 + ms + 30_000);
  // Lapsed again, and the next freeze stops half-way (no frozenUntil of its own yet): it counts until now, not 0
  readOnlyOpen(s, t + 7_200_000);
  assert.equal(s.frozenUntil, null);
  assert.equal(readOnlyMsOf(s, t + 7_260_000), 120_000 + 2 * ms + 60_000);
  // A job from before: since its first freeze, as it said then
  assert.equal(readOnlyMsOf({ frozenAt: t, frozenUntil: t + ms }, t + 60_000), 60_000);
  assert.equal(readOnlyMsOf({}, t), 0);
});

await test("the alarm the freeze put off, for an object frozen or renewed minutes after the job's freeze, is the one it had; a new one isn't; and minutesLeft is from the job's real pace", async () => {
  const ms = MOVE_JOB_LIMITS.freezeMs;
  const t = Date.UTC(2026, 11, 16, 12);
  const pre = t - 60_000;
  // Frozen 5 minutes after the first batch: put off to its own freeze's end
  assert.equal(freezeMovedAlarm(t + 5 * 60_000 + ms + 1000, pre, t, t + 6 * 60_000), true);
  // Renewed 12 minutes in
  assert.equal(freezeMovedAlarm(t + 12 * 60_000 + ms + 1000, pre, t, t + 13 * 60_000), true);
  // Set by the app (none before), or earlier than before, or far later: its own
  assert.equal(freezeMovedAlarm(t + ms + 1000, null, t, t + 60_000), false);
  assert.equal(freezeMovedAlarm(pre - 1000, pre, t, t + 60_000), false);
  assert.equal(freezeMovedAlarm(t + 3 * 3600_000, pre, t, t + 60_000), false);
  // 239 small objects done in 40 minutes, 1,712 left: hours, not 13 minutes
  const now = Date.now();
  const left = moveJobMinutesLeft({ objects: 1712, bytes: 90e6, files: 0 }, { at: now - 40 * 60_000, work: 239 * 0.4 }, now);
  assert.ok(left > 200, String(left));
  assert.ok(moveJobMinutesLeft({ objects: 1712, bytes: 90e6, files: 0 }, null, now) < 20, "without a pace: the estimate");
});

await test("a background move started on the code before (one object at a time, its object mid-copy, schema hashes of the first form, no pace) goes on on this code: nothing copied again for its hashes, and it moves", async () => {
  const w = world();
  const restore = fastJobs();
  const objects = MOVE_LIMITS.objects;
  const parallel = MOVE_JOB_LIMITS.parallel;
  try {
    const c1 = w.companies.c1;
    await indexedApp(w, 60);
    // The code before: one object at a time, cut into small steps
    Object.assign(MOVE_JOB_LIMITS, { parallel: 1, stepCalls: 4 });
    assert.equal((await w.move({ name: "big" })).body.started, true);
    const jobRow = () => [...c1.sql.exec("SELECT * FROM app_move_job ORDER BY started_at DESC LIMIT 1")][0] as any;
    await runJob(w, { stop: () => JSON.parse(jobRow().state).cur?.step === "pages" && [...c1.sql.exec("SELECT 1 FROM app_move_job_object WHERE status = 'copied'")].length > 0 });
    // Its rows and state as the code before wrote them
    const hashOf = (x: string) => {
      let h = 0x811c9dc5;
      for (let i = 0; i < x.length; i++) h = Math.imul(h ^ x.charCodeAt(i), 16777619);
      return (h >>> 0).toString(16) + ":" + x.length;
    };
    const OLD_SQL = `SELECT (SELECT group_concat(x, char(10)) FROM (SELECT type || ' ' || name || ' ' || coalesce(sql, '') AS x FROM sqlite_master WHERE substr(name, 1, 12) != '_openpolsia_' AND substr(name, 1, 4) != '_cf_' ORDER BY type, name)) AS s`;
    const storageOf = (o: any) => c1.facets.storages.get(o.cls === "App" ? "big:production" : `big:production:${o.cls}:${o.name}`) as any;
    const rows = [...c1.sql.exec("SELECT rowid AS rid, * FROM app_move_job_object WHERE status = 'copied'")] as any[];
    for (const o of rows) {
      assert.match(String(o.schema), /^v2:/);
      c1.sql.exec("UPDATE app_move_job_object SET schema = ? WHERE rowid = ?", hashOf(String([...storageOf(o).sql.exec(OLD_SQL)][0].s ?? "")), o.rid);
    }
    const j = jobRow();
    const st = JSON.parse(j.state);
    for (const k of ["pace", "alone", "redo", "redoWhy", "finalPasses"]) delete st[k];
    st.cur.schema = hashOf(String([...storageOf(st.cur).sql.exec(OLD_SQL)][0].s ?? ""));
    c1.sql.exec("UPDATE app_move_job SET state = ? WHERE id = ?", JSON.stringify(st), j.id);
    // This code from here
    Object.assign(MOVE_JOB_LIMITS, { parallel, stepCalls: 60 });
    const begun: string[] = [];
    w.stubs.set("inObject", async (id, a) => {
      if (a.body.phase === "begin") begun.push(a.object.name);
      return realStep(w, id, "inObject", a);
    });
    const { job } = await runJob(w);
    assert.equal(job.status, "done", job.last_error);
    assert.deepEqual(begun.filter((n) => rows.some((o) => o.name === n)), [], "an object copied before isn't copied again for its hash's form");
    assert.equal((await w.req("c2", "big", "/all?n=2")).json?.big?.n, 60);
  } finally {
    MOVE_JOB_LIMITS.parallel = parallel;
    MOVE_LIMITS.objects = objects;
    restore();
    w.cleanup();
  }
});

// ---------- Every app in the background; copies a stopped move left (16 and 22 Dec) ----------

/** listApps of a company, as the tool answers it */
async function listedApps(w: ReturnType<typeof world>, id: string): Promise<any[]> {
  const tools = appTools(w.companies[id].apps, () => (id === "c1" ? "acme" : "beta")) as any;
  return (await tools.listApps.execute({}, { toolCallId: "t", messages: [] })).apps;
}

await test("every app moves in the background (selfdrivingrepo, 22 Dec: 3 objects and 1,207 files timed out the call at 230 s): a small one answers at once with its job, nothing copied in the call; the job moves all of it; the same call then gives the result", async () => {
  const w = world();
  const restore = fastJobs();
  MOVE_LIMITS.inOneCall = false;
  try {
    const { c1, c2 } = w.companies;
    const before = await notesApp(w);
    const dry = await w.move({ name: "notes", dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.match(dry.body.next, /starts in the background and answers at once with its job/);
    assert.equal(typeof dry.body.background.minutes, "number");
    const from = w.steps.length;
    const out = await w.move({ name: "notes" });
    assert.equal(out.error, false, out.text);
    assert.equal(out.body.started, true, out.text);
    assert.match(out.body.job, /^mv_/);
    const inCall = w.steps.slice(from);
    assert.ok(!inCall.some((x) => /:(inBegin|inRows|inObject|filesPage|outHold|outFreeze)$/.test(x)), `nothing is copied in the call: ${inCall.join(" ")}`);
    assert.equal(n(c2, "SELECT COUNT(*) AS n FROM app WHERE name = 'notes'"), 0);
    // A step or two in: the target shows it coming in (copying), the source how far
    // (a step copies pages until its time or calls end: it may be past its files)
    const ran = await runJob(w, { stop: (phase) => phase === "files" || phase === "objects" });
    const incoming = (await listedApps(w, "c2")).find((a) => a.name === "notes");
    assert.equal(incoming?.move?.incoming, "copying", JSON.stringify([incoming?.move, ran.phases]));
    assert.equal(incoming.move.job, out.body.job);
    assert.match(incoming.move.note, /Being moved here \(notes from acme\)/);
    assert.equal((await listedApps(w, "c1")).find((a) => a.name === "notes")?.move?.job, out.body.job);
    assert.deepEqual((await w.req("c1", "notes", "/add?t=meanwhile")).json, { ok: true }, "it serves and writes from acme meanwhile");
    const { job } = await runJob(w);
    assert.equal(job.status, "done", String(job.last_error));
    assert.equal(JSON.parse(job.result).moved, true);
    const after = (await w.req("c2", "notes", "/list")).json;
    assert.deepEqual(after.notes.map((x: any) => x.text), [...before.notes.map((x: any) => x.text), "meanwhile"]);
    assert.deepEqual({ ...after, notes: null, keys: null }, { ...before, notes: null, keys: null }, "its KV, files and secret");
    assert.deepEqual(after.keys, [...before.keys, "k:meanwhile"], "its keys");
    assert.equal(n(c2, "SELECT COUNT(*) AS n FROM app_move_copy"), 0, "the copy's record goes once it is the app");
    assert.ok(!c1.apps.list("acme").some((a: any) => a.name === "notes"));
    const again = await w.move({ name: "notes" });
    assert.equal(again.body.moved, true, again.text);
  } finally {
    MOVE_LIMITS.inOneCall = true;
    restore();
    w.cleanup();
  }
});

await test("a move with the phone or withPayments, or one the job refuses (the free plan's objects), still moves in the call", async () => {
  const w = world();
  MOVE_LIMITS.inOneCall = false;
  try {
    await notesApp(w);
    w.stubs.set("jobCheck", () => ({ error: "refused (test)" }));
    const out = await w.move({ name: "notes" });
    assert.equal(out.error, false, out.text);
    assert.equal(out.body.moved, true, out.text);
    assert.equal(jobsIn(w.companies.c1), 0);
  } finally {
    MOVE_LIMITS.inOneCall = true;
    w.cleanup();
  }
});

await test("a copy a stopped move left in the target (legacy's turned-off selfdrivingrepo, 16 and 22 Dec): copying while its move sends steps; once silent 5 minutes listApps says incomplete, and the next move replaces it at once and says so (not an hour later)", async () => {
  const w = world();
  const restore = fastJobs();
  try {
    const { c2 } = w.companies;
    const before = await notesApp(w, "site");
    // The call cut off mid-copy: nothing took the copy away
    w.stubs.set("inAbort", () => ({ ok: true }));
    w.stubs.set("inSecrets", () => { throw new Error("cut off"); });
    assert.ok((await w.move({ name: "site", as: "selfdrivingrepo" })).error);
    w.stubs.clear();
    const row = () => [...c2.sql.exec("SELECT from_company, from_app, job FROM app_move_copy WHERE app = 'selfdrivingrepo'")].map((r: any) => ({ ...r }))[0];
    assert.deepEqual(row(), { from_company: "c1", from_app: "site", job: null });
    let listed = (await listedApps(w, "c2")).find((a) => a.name === "selfdrivingrepo");
    assert.equal(listed?.move?.incoming, "copying", JSON.stringify(listed));
    assert.match((await w.move({ name: "site", as: "selfdrivingrepo", dryRun: true })).body.error, /being moved into the target company already\. If that move stopped, its copy there is replaced from/);
    // Silent for longer than copyBeatMs
    c2.sql.exec("UPDATE app_move_copy SET beat = beat - ?", MOVE_LIMITS.copyBeatMs + 1000);
    listed = (await listedApps(w, "c2")).find((a) => a.name === "selfdrivingrepo");
    assert.equal(listed?.move?.incoming, "incomplete", JSON.stringify(listed));
    assert.match(listed.move.note, /An incomplete copy \(site from acme\), left by a move that stopped: it never served\. The next move of the app replaces it/);
    const dry = await w.move({ name: "site", as: "selfdrivingrepo", dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.match(dry.body.replaces, /An incomplete copy of "selfdrivingrepo" in the target, left by a move that stopped \(it never served\), is replaced by this one\./);
    // The next move (a background one) replaces it and moves
    MOVE_LIMITS.inOneCall = false;
    const out = await w.move({ name: "site", as: "selfdrivingrepo" });
    assert.equal(out.body.started, true, out.text);
    assert.match(out.body.replaces, /is replaced by this one/);
    const { job } = await runJob(w);
    assert.equal(job.status, "done", String(job.last_error));
    assert.deepEqual((await w.req("c2", "selfdrivingrepo", "/list")).json, before);
    assert.equal(n(c2, "SELECT COUNT(*) AS n FROM app WHERE name = 'selfdrivingrepo'"), 1);
  } finally {
    MOVE_LIMITS.inOneCall = true;
    restore();
    w.cleanup();
  }
});

await test("a copy from before its record (an hour, as before), and a background move's copy: kept while the job runs or waits paused, however long it is silent (another move into the name is told the job); a job from before the record gets one at its next step; replaced once the job ended without taking it", async () => {
  const w = world();
  const restore = fastJobs();
  const objects = MOVE_LIMITS.objects;
  try {
    const { c1, c2 } = w.companies;
    await smallApp(w);
    const out = await w.move({ name: "big" });
    assert.equal(out.body.started, true, out.text);
    // Small steps: the copy made, the job still running
    MOVE_JOB_LIMITS.stepCalls = 3;
    for (let i = 0; i < 3; i++) await runJob(w, { max: 1 }).catch(() => {});
    assert.equal(n(c2, "SELECT COUNT(*) AS n FROM app WHERE name = 'big' AND disabled_by = 'move'"), 1);
    // A job from before the record (deployed mid-run): its next step makes it
    c2.sql.exec("DELETE FROM app_move_copy");
    await runJob(w, { max: 1 }).catch(() => {});
    assert.deepEqual([...c2.sql.exec("SELECT from_company, from_app, job FROM app_move_copy WHERE app = 'big'")].map((r: any) => ({ ...r })), [{ from_company: "c1", from_app: "big", job: out.body.job }]);
    // Paused, silent for long: kept (the old company says the job holds it)
    for (const step of ["filesPage", "outObject", "inObject"]) w.failing.set(step, 1000);
    const paused = await runJob(w);
    w.failing.clear();
    assert.equal(paused.job.status, "paused");
    c2.sql.exec("UPDATE app_move_copy SET beat = 0");
    MOVE_LIMITS.objects = objects;
    await notesApp(w, "other");
    const refused = await w.move({ name: "other", as: "big", dryRun: true });
    assert.match(refused.body.error, new RegExp(`being moved into the target company already, in the background \\(job ${out.body.job} of big\\)`), refused.text);
    assert.equal((await listedApps(w, "c2")).find((a) => a.name === "big")?.move?.incoming, "copying");
    // The job ended, its copy left there (a cancel from before that couldn't take it away): replaced
    c1.sql.exec("UPDATE app_move_job SET status = 'cancelled'");
    assert.equal((await listedApps(w, "c2")).find((a) => a.name === "big")?.move?.incoming, "incomplete");
    const dry = await w.move({ name: "other", as: "big", dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.match(dry.body.replaces, /is replaced by this one/);
    // A copy from before the record: an hour from its start, as before
    c2.sql.exec("DELETE FROM app_move_copy");
    assert.match((await w.move({ name: "other", as: "big", dryRun: true })).body.error, /being moved into the target company already\. If that move stopped/);
    c2.sql.exec("UPDATE app SET created_at = ? WHERE name = 'big'", new Date(Date.now() - 2 * 3600_000).toISOString());
    assert.equal((await w.move({ name: "other", as: "big", dryRun: true })).error, false);
  } finally {
    MOVE_LIMITS.objects = objects;
    restore();
    w.cleanup();
  }
});

await test("two moves into the same name replacing one left copy at once: only one begins there, the other is refused (never deletes the copy the first just made)", async () => {
  const w = world();
  try {
    const { c1, c2 } = w.companies;
    await notesApp(w, "again");
    w.stubs.set("inAbort", () => ({ ok: true }));
    w.stubs.set("inSecrets", () => { throw new Error("cut off"); });
    assert.ok((await w.move({ name: "again", as: "half" })).error);
    w.stubs.clear();
    c2.sql.exec("UPDATE app_move_copy SET beat = beat - ?", MOVE_LIMITS.copyBeatMs + 1000);
    const row = { ...([...c1.sql.exec("SELECT * FROM app WHERE name = 'again'")][0] as any), name: "half", folder: "apps/half" };
    const [a, b] = await Promise.all(["2030-01-01T00:00:00.001Z", "2030-01-01T00:00:00.002Z"].map((incarnation) => realStep(w, "c2", "inBegin", { app: row, incarnation, moveFrom: "c1", moveFromApp: "again" })));
    const oks = [a, b].filter((r: any) => r.ok);
    assert.equal(oks.length, 1, JSON.stringify([a, b]));
    assert.match(String(([a, b].find((r: any) => !r.ok) as any).error), /has an app named "half" now/);
    const won = a.ok ? "2030-01-01T00:00:00.001Z" : "2030-01-01T00:00:00.002Z";
    assert.deepEqual([...c2.sql.exec("SELECT created_at FROM app WHERE name = 'half'")].map((r: any) => r.created_at), [won], "the copy that began is the one there");
    assert.equal(n(c2, "SELECT COUNT(*) AS n FROM app_move_copy WHERE app = 'half' AND incarnation = ?", won), 1);
  } finally {
    w.cleanup();
  }
});

await test("a background move cut off right after its copy began (the answer lost), whose clean-up of it then fails: it replaces its own earlier copy and moves, never blocked by it", async () => {
  const w = world();
  const restore = fastJobs();
  const objects = MOVE_LIMITS.objects;
  try {
    const { c2 } = w.companies;
    await smallApp(w);
    const out = await w.move({ name: "big" });
    assert.equal(out.body.started, true, out.text);
    // The copy is made there, but the job never hears it; its abort of it fails
    w.stubs.set("inBegin", async (id, a) => {
      w.stubs.delete("inBegin");
      await w.real(id, "inBegin", a);
      throw new Error("cut off (test)");
    });
    w.failing.set("inAbort", 1);
    const { job } = await runJob(w);
    assert.equal(job.status, "done", String(job.last_error));
    assert.equal(n(c2, "SELECT COUNT(*) AS n FROM app WHERE name = 'big' AND disabled_at IS NULL"), 1);
  } finally {
    MOVE_LIMITS.objects = objects;
    restore();
    w.cleanup();
  }
});

await test("the old company not answering about a background move's copy (a DO that hangs): listApps and a move into the name answer within copyAskMs, the copy kept as alive", async () => {
  const w = world();
  const restore = fastJobs();
  const objects = MOVE_LIMITS.objects;
  const ask = MOVE_LIMITS.copyAskMs;
  try {
    const { c1, c2 } = w.companies;
    await smallApp(w);
    const out = await w.move({ name: "big" });
    assert.equal(out.body.started, true, out.text);
    MOVE_JOB_LIMITS.stepCalls = 3;
    for (let i = 0; i < 3; i++) await runJob(w, { max: 1 }).catch(() => {});
    assert.equal(n(c2, "SELECT COUNT(*) AS n FROM app WHERE name = 'big' AND disabled_by = 'move'"), 1);
    c2.sql.exec("UPDATE app_move_copy SET beat = 0");
    MOVE_LIMITS.copyAskMs = 50;
    w.stubs.set("jobStatus", () => new Promise(() => {}));
    const t = Date.now();
    const listed = (await listedApps(w, "c2")).find((a) => a.name === "big");
    assert.equal(listed?.move?.incoming, "copying", JSON.stringify(listed));
    const row = { ...([...c1.sql.exec("SELECT * FROM app WHERE name = 'big'")][0] as any) };
    const r = (await realStep(w, "c2", "inBegin", { app: row, incarnation: "2030-01-01T00:00:00.000Z", moveFrom: "c1", moveFromApp: "other" })) as any;
    assert.match(String(r.error), /has an app named "big" now/);
    assert.ok(Date.now() - t < 2_000, `answered in ${Date.now() - t} ms`);
  } finally {
    w.stubs.clear();
    MOVE_LIMITS.copyAskMs = ask;
    MOVE_LIMITS.objects = objects;
    restore();
    w.cleanup();
  }
});

await smallJobTest("a background move whose checks lose their connection now and then (an AppHost restarted under the call) asks those again and moves, never paused", async (w) => {
  const c1 = w.companies.c1;
  MOVE_JOB_LIMITS.checkWaitMs = 1;
  // Every other read of each object loses its connection
  const n = new Map<string, number>();
  let lost = 0;
  w.stubs.set("outObject", async (id, a) => {
    const k = `${a.object.name}:${a.op}`;
    n.set(k, (n.get(k) || 0) + 1);
    if (["written", "alarm", "counts", "export"].includes(a.op) && n.get(k)! % 2 === 1) {
      lost++;
      return { error: `Item "${a.object.name}" (production): Network connection lost.` };
    }
    return realStep(w, id, "outObject", a);
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  let paused = 0;
  const { job } = await runJob(w, { between: async () => void ([...c1.sql.exec("SELECT status FROM app_move_job WHERE status = 'paused'")].length && paused++) });
  assert.equal(job.status, "done", job.last_error);
  assert.equal(paused, 0);
  assert.ok(lost > 10, String(lost));
  w.stubs.clear();
});

await smallJobTest("a background move stopped in its background check goes on from the object it was at when resumed (not from the first again)", async (w) => {
  const c1 = w.companies.c1;
  const state = () => JSON.parse(([...c1.sql.exec("SELECT state FROM app_move_job ORDER BY started_at DESC LIMIT 1")][0] as any).state);
  MOVE_JOB_LIMITS.batch = 1;
  const checked: string[] = [];
  let failing = true;
  w.stubs.set("outObject", async (id, a) => {
    if (a.op === "written" && state().phase === "scan") {
      checked.push(a.object.name);
      if (failing && a.object.name === "i2") return { error: `Item "i2" (production): boom (test)` };
    }
    return realStep(w, id, "outObject", a);
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  const stopped = await runJob(w);
  assert.equal(stopped.job.status, "paused", stopped.job.last_error);
  assert.match(stopped.job.last_error, /boom \(test\)/);
  assert.ok(checked.includes("i0") && checked.includes("i1"), checked.join());
  failing = false;
  checked.length = 0;
  assert.equal((await w.move({ name: "big" })).body.resumed, true);
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.equal(checked[0], "i2", "on from where it stopped: " + checked.join());
  MOVE_JOB_LIMITS.batch = 20;
});

await test("minutesLeft counts the checks still ahead (written in the background check; written and alarm read-only and in the last one; the current pass from where it is), and which errors pass", async () => {
  assert.equal(checksAhead("objects", 100, 100), 500);
  assert.equal(checksAhead("scan", 100, 30), 30 + 400);
  assert.equal(checksAhead("freeze", 100, 100), 400);
  assert.equal(checksAhead("verify", 100, 40), 80 + 200);
  assert.equal(checksAhead("alarms", 100, 100), 200);
  assert.equal(checksAhead("final", 100, 10), 20);
  assert.equal(checksAhead("switch", 100, 100), 0);
  // All copied, 1,951 still to check: more than a minute
  assert.ok(moveJobMinutesLeft({ objects: 0, bytes: 0, files: 0, checks: checksAhead("scan", 1951, 1951) }, null) >= 10);
  assert.equal(moveJobMinutesLeft({ objects: 0, bytes: 0, files: 0 }, null), 1);
  // Passing: a lost connection, a reset, a busy object; on the error, not on the object's name
  assert.equal(passingError('TextDO "n-05d0" (production): Network connection lost.'), true);
  assert.equal(passingError('Item "i1" (preview): HTTP 503 <!doctype html><html lang="en"><head><title>This app is busy</title>'), true);
  assert.equal(passingError('SessionTimeout "disconnected-users" (production): no such table: x'), false);
  assert.equal(passingError('Item "a \\"quoted\\" timeout" (production): boom'), false);
  assert.equal(passingError("D1_ERROR: overloaded"), false, "overloaded: the step waits a minute on it");
});

await smallJobTest("a background move whose large object's export page loses its connection asks that page again (copied alone, page by page)", async (w) => {
  MOVE_JOB_LIMITS.checkWaitMs = 1;
  // Every object alone, page by page
  MOVE_JOB_LIMITS.parallel = 1;
  const c1 = w.companies.c1;
  assert.deepEqual((await w.req("c1", "big", "/fill?n=40&t=a")).json, { ok: true });
  const n = new Map<string, number>();
  let lost = 0;
  w.stubs.set("outObject", async (id, a) => {
    if (a.op === "export" && a.cursor) {
      const k = `${a.object.name}:${JSON.stringify(a.cursor)}`;
      n.set(k, (n.get(k) || 0) + 1);
      if (n.get(k) === 1) {
        lost++;
        return { error: `${a.object.cls} "${a.object.name}" (production): Network connection lost.` };
      }
    }
    return realStep(w, id, "outObject", a);
  });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  let errors = 0;
  const { job } = await runJob(w, { between: async () => void (Number(([...c1.sql.exec("SELECT errors_in_row FROM app_move_job ORDER BY started_at DESC LIMIT 1")][0] as any).errors_in_row) && errors++) });
  assert.equal(job.status, "done", job.last_error);
  assert.ok(lost > 3, String(lost));
  assert.equal(errors, 0, "no step failed on it");
  assert.equal((await w.req("c2", "big", "/all?n=0")).json?.big?.n, 40);
  w.stubs.clear();
});

await test("a background move whose calls reach Cloudflare's subrequest depth (reports coming in while a step runs on) rests and goes on, never paused", async () => {
  const w = world();
  const restore = fastJobs();
  const objects = MOVE_LIMITS.objects;
  try {
    const c1 = w.companies.c1;
    await smallApp(w, 40);
    // Too deep after 50 calls to the old company's objects, until the job rests half a minute
    let calls = 0;
    let deep = 0;
    w.stubs.set("outObject", async (id, a) => {
      if (++calls > 50) {
        deep++;
        return { error: `Item "${a.object.name}" (production): Subrequest depth limit exceeded. This request looped back into the Workers runtime too many times.` };
      }
      return realStep(w, id, "outObject", a);
    });
    assert.equal((await w.move({ name: "big" })).body.started, true);
    let paused = 0;
    const { job } = await runJob(w, {
      between: async () => {
        const j = [...c1.sql.exec("SELECT status, next_at FROM app_move_job ORDER BY started_at DESC LIMIT 1")][0] as any;
        if (j.status === "paused") paused++;
        if (Number(j.next_at) - Date.now() >= 25_000) calls = 0;
      }
    });
    w.stubs.clear();
    assert.equal(job.status, "done", job.last_error);
    assert.equal(paused, 0);
    assert.ok(deep > 2, String(deep));
    assert.equal((await w.req("c2", "big", "/all?n=40")).json?.items?.length, 40);
  } finally {
    MOVE_LIMITS.objects = objects;
    restore();
    w.cleanup();
  }
});

await test("a background move of 120 objects whose every step over 40 calls reaches Cloudflare's subrequest depth (a production step's budget): smaller steps after each rest, it moves, never paused", async () => {
  const w = world();
  const restore = fastJobs();
  const objects = MOVE_LIMITS.objects;
  try {
    const c1 = w.companies.c1;
    await smallApp(w, 120);
    MOVE_JOB_LIMITS.stepCalls = 300;
    // A fresh alarm starts a fresh chain: the calls of one step counted
    let calls = 0;
    let deep = 0;
    for (const step of ["outObject", "inObject", "inRestart", "inAlarm", "outFreezeSome"]) {
      w.stubs.set(step, async (id, a) => {
        if (++calls > 40) {
          deep++;
          return { error: `Item "${a.object?.name ?? ""}" (production): Subrequest depth limit exceeded. This request looped back into the Workers runtime too many times.` };
        }
        return realStep(w, id, step, a);
      });
    }
    assert.equal((await w.move({ name: "big" })).body.started, true);
    let paused = 0;
    let resting = 0;
    const { job } = await runJob(w, {
      max: 5000,
      between: async () => {
        calls = 0;
        const j = [...c1.sql.exec("SELECT status FROM app_move_job ORDER BY started_at DESC LIMIT 1")][0] as any;
        if (j.status === "paused") paused++;
        const st = await w.move({ name: "big", dryRun: true });
        if (/resting until/.test(String(st.body?.step))) resting++;
      }
    });
    w.stubs.clear();
    assert.equal(job.status, "done", job.last_error);
    assert.equal(paused, 0);
    assert.ok(deep > 2 && resting > 0, `${deep} ${resting}`);
    assert.equal((await w.req("c2", "big", "/all?n=120")).json?.items?.length, 120);
  } finally {
    MOVE_LIMITS.objects = objects;
    restore();
    w.cleanup();
  }
});

await smallJobTest("a background move calls neither company DO back from an object's AppHost (its registration, size, usage: one hop deeper each, Cloudflare's depth limit): both count and note them from the answers; every object's size there as here", async (w) => {
  const c1 = w.companies.c1;
  const c2 = w.companies.c2;
  const month = new Date().toISOString().slice(0, 7);
  const requests = (c: typeof c1) => c.apps.usage.rows(month).filter((r: any) => r.app === "big" && r.metric === "do_requests").reduce((n: number, r: any) => n + r.amount, 0);
  // Every object in memory as it is now (sizes reported, usage sent), then new instances: what a long job meets
  await c1.hosts.settle();
  const sizes = Object.fromEntries([...c1.sql.exec("SELECT env, cls, name, bytes FROM app_object WHERE app = 'big'")].map((r: any) => [`${r.env}/${r.cls}/${r.name}`, Number(r.bytes)]));
  assert.ok(Object.values(sizes).filter((b) => b > 0).length >= 5, JSON.stringify(sizes));
  (c1.apps as any).writeHeld?.();
  const before = requests(c1);
  // (a new instance: it reported no size yet, and no usage for a while)
  for (const h of c1.hosts.hosts.values()) Object.assign(h, { reportedBytes: -1, lastFlushAt: 0 });
  assert.equal((await w.move({ name: "big" })).body.started, true);
  // Recorded while the job's steps run, not while the test sends what waits (settle: a later report)
  const record = (c: typeof c1) => {
    const settle = c.hosts.settle;
    c.hosts.calls.list.length = 0;
    c.hosts.settle = async () => {
      c.hosts.calls.on = false;
      try {
        await settle();
      } finally {
        c.hosts.calls.on = true;
      }
    };
    return () => {
      c.hosts.settle = settle;
      return c.hosts.calls.list.filter((k: string) => /^app(ObjectSize|EdgeReport|ObjectRegister|HostCode|NearCode|ObjectLease)$/.test(k));
    };
  };
  const [done1, done2] = [record(c1), record(c2)];
  const until = (phase: string) => phase === "after" || phase === "unmark";
  const { job: jobState } = await runJob(w, { stop: (phase) => until(phase) });
  const back1 = done1();
  const back2 = done2();
  assert.deepEqual(back1, [], "the old company's AppHosts called it back");
  assert.deepEqual(back2, [], "the new company's AppHosts called it back");
  assert.ok(until(JSON.parse(jobState.state).phase) || jobState.status === "done", jobState.status + " " + jobState.last_error);
  // Their usage counted all the same, by the company DOs themselves
  (c1.apps as any).writeHeld?.();
  (c2.apps as any).writeHeld?.();
  assert.ok(requests(c1) > before, `the old company: ${before} -> ${requests(c1)}`);
  assert.ok(requests(c2) > 0, `the new company: ${requests(c2)}`);
  // Every object's size there as it was here (the import's answers)
  const there = Object.fromEntries([...c2.sql.exec("SELECT env, cls, name, bytes FROM app_object WHERE app = 'big'")].map((r: any) => [`${r.env}/${r.cls}/${r.name}`, Number(r.bytes)]));
  for (const [k, b] of Object.entries(sizes)) if (b > 0) assert.ok(there[k] > 0, `${k}: ${b} here, ${there[k]} there`);
  const { job: end } = await runJob(w);
  assert.equal(end.status, "done", end.last_error);
});

// ---------- A whole company (kind "company", mcp-move-company.ts) ----------

/** kind "company" as the founder (or another user), with the team's invites recorded */
async function moveCompany(w: ReturnType<typeof world>, a: Record<string, unknown>, userId = "u1") {
  const invites: Record<string, unknown>[] = [];
  const invite = async (x: Record<string, unknown>) => {
    invites.push(x);
    // As the members tool: an open invite in the new company
    w.db.prepare(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, 'u1', ?, ?)`).run(`inv_${invites.length}_${Date.now()}`, `h${Math.random()}`, String(x.company), String(x.email), String(x.role), new Date().toISOString(), Date.now() + 86400_000);
    return { content: [{ type: "text" as const, text: JSON.stringify({ invited: x.email, role: x.role, emailed: true }) }] };
  };
  const r = await runMoveTool(w.env, { grant: { id: "g1", user_id: userId, client_name: "Claude Code", client_id: "c" }, origin: "https://openpolsia.com" } as any, { kind: "company", name: "acme", from: "acme", to: "beta", ...a }, { invite });
  const text = (r as any).content[0].text as string;
  return { error: !!r.isError, body: JSON.parse(text), text, invites };
}
/** What a dry run must leave as it was: D1's rows and both companies' tables */
function snapshot(w: ReturnType<typeof world>) {
  const tables = (w.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as any[]).map((r) => String(r.name));
  const d1 = Object.fromEntries(tables.map((t) => [t, (w.db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get() as any).n]));
  const objects = Object.fromEntries(
    Object.entries(w.companies).map(([id, c]) => [id, [...c.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'")].map((r: any) => `${r.name}:${([...c.sql.exec(`SELECT COUNT(*) AS n FROM "${r.name}"`)][0] as any).n}`).join(",")])
  );
  return JSON.stringify({ d1, objects, r2: [...w.r2.objects.keys()].sort() });
}

await test('kind "company" dryRun: the plan, in order (each app withDomains as needed, the phone with its app, the domains bought here, the repo, then kind "company"), with each step\'s blockers; nothing changes', async () => {
  const w = world();
  try {
    const now = new Date().toISOString();
    await notesApp(w);
    await staticSite(w, "c1", "acme");
    w.db.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, status, token, cf_id, created_at, updated_at) VALUES ('shop.acme-shop.example', 'c1', 'notes', 'production', 'active', 't', 'cf_1', ?, ?)`).run(now, now);
    const reg = w.db.prepare(`INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at) VALUES (?, ?, 'c1', 'u1', 1, 'registered', 1000, 1000, 1300, '{}', ?, ?, ?)`);
    reg.run("dr_1", "acme-shop.example", now, now, now);
    reg.run("dr_2", "acme-mail.example", now, now, now);
    w.db.prepare(`INSERT INTO mail_domain (company_id, domain, status, created_at) VALUES ('c1', 'acme-mail.example', 'verified', ?)`).run(now);
    w.db.prepare(`INSERT INTO company_repo (company_id, name) VALUES ('c1', 'notes-repo')`).run();
    w.stubs.set("repoSource", () => ({ error: "the repo stub" }));
    w.db.prepare(`INSERT INTO phone_account (company_id, user_id, account_sid, status, created_at, updated_at) VALUES ('c1', 'u1', 'AC1', 'active', ?, ?)`).run(now, now);
    w.db.prepare(`INSERT INTO phone_number (sid, company_id, number, country, type, app, monthly_micros, paid_until, created_at, updated_at) VALUES ('PN1', 'c1', '+14155550123', 'US', 'local', 'site', 1, ?, ?, ?)`).run(now, now, now);
    w.companies.c1.write("plans/q1.md", "# Q1");
    // (An app's own dry run sets up the target's bookkeeping once: its usage
    // settings, the files' total. After it, the plan changes nothing at all)
    assert.equal((await w.move({ name: "notes", withDomains: true, dryRun: true })).error, false);
    const before = snapshot(w);
    const dry = await moveCompany(w, { dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.equal(snapshot(w), before, "a dry run changes nothing");
    assert.deepEqual(
      dry.body.steps.map((s: any) => s.args),
      [
        { kind: "app", name: "notes", from: "acme", to: "beta", withDomains: true },
        { kind: "phone", name: "phone", from: "acme", to: "beta" },
        { kind: "domain", name: "acme-mail.example", from: "acme", to: "beta" },
        { kind: "domain", name: "acme-shop.example", from: "acme", to: "beta" },
        { kind: "repo", name: "notes-repo", from: "acme", to: "beta" },
        { kind: "company", name: "acme", from: "acme", to: "beta" }
      ]
    );
    const [app, phone, mail, shop, repo] = dry.body.steps;
    assert.equal(app.blockers, undefined, JSON.stringify(app));
    // Its email goes along with it: what stops it is the domain's own dry run's (here: beta can't have email on its own domain yet)
    assert.doesNotMatch(JSON.stringify(mail), /doesn't take the company's email along/);
    assert.match(mail.note, /email setup on acme-mail\.example goes along.*mail history stays in acme/);
    assert.match(mail.blockers.join(" "), /moves with the domain, but beta can't have email on its own domain yet/);
    assert.match(shop.note, /shop\.acme-shop\.example\) move with their apps first/);
    assert.equal(shop.blockers, undefined);
    assert.match(repo.blockers[0], /the repo stub/);
    assert.match(phone.what, /\+14155550123.*with the app site/);
    assert.equal(dry.body.blocked, true);
    assert.match(dry.body.carries.documents, /outside the apps' folders/);
    assert.match(dry.body.carries.secrets, /API_KEY/);
    assert.ok(dry.body.stays.some((x: string) => /social accounts/.test(x)) && dry.body.stays.some((x: string) => /newsletter/.test(x)));
    assert.match(dry.body.afterwards.join(" "), /deleteCompany \{company: "acme"\}.*updateCompany \{company: "beta", slug: "acme"\}/);
    assert.ok(!dry.text.includes(SECRET_VALUE));
    // Without dryRun: refused while apps, domains, the repo and the phone are there, with the steps
    const run = await moveCompany(w, {});
    assert.equal(run.error, true);
    assert.match(run.body.error, /still has what moves by its own call/);
    assert.deepEqual(run.body.steps.map((s: any) => s.args.kind), ["app", "phone", "domain", "domain", "repo"]);
    assert.equal(snapshot(w), before, "refused: nothing changed");
  } finally {
    w.cleanup();
  }
});

await test('kind "company" dryRun: a catch-all goes with its app (withDomains), "*" with its domain, neither a blocker; "*" in both companies is one', async () => {
  const w = world();
  try {
    await notesApp(w);
    catchallOf(w, "notes");
    const star = w.db.prepare(`INSERT INTO domain_wildcard (zone, company_id, token, verified_at, proof, created_at, updated_at) VALUES ('example.org', ?, ?, '2026-12-01', 'txt', '2026-12-01', '2026-12-01')`);
    star.run("c1", "t1");
    const dry = await moveCompany(w, { dryRun: true });
    assert.equal(dry.error, false, dry.text);
    const [app, domain] = dry.body.steps;
    assert.deepEqual(app.args, { kind: "app", name: "notes", from: "acme", to: "beta", withDomains: true });
    assert.match(app.what, /with \*\.example\.org/);
    assert.equal(app.blockers, undefined, dry.text);
    assert.equal(domain.args.name, "example.org");
    assert.match(domain.note, /"\*\.example\.org" goes along/);
    assert.equal(domain.blockers, undefined, dry.text);
    star.run("c2", "t2");
    const both = await moveCompany(w, { dryRun: true });
    assert.match(both.body.steps[1].blockers.join(), /acme and beta both have "\*\.example\.org": remove it in one of them first/);
  } finally {
    w.cleanup();
  }
});

await test('kind "company" dryRun: a domain registered elsewhere is a step too (its DNS here, or only its email), one for a domain and the mail under it; refused without them moved', async () => {
  const w = world();
  try {
    const now = new Date().toISOString();
    const mail = w.db.prepare(`INSERT INTO mail_domain (company_id, domain, status, created_at) VALUES ('c1', ?, 'verified', ?)`);
    for (const d of ["news.letter.example", "letter.example", "post.example"]) mail.run(d, now);
    w.db.prepare(`INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES ('letter.example', 'c1', 'registrar', 'z1', 'dns-move', ?)`).run(now);
    w.db.prepare(`INSERT INTO wallet (user_id, auto_on, payment_method_id, created_at, updated_at) VALUES ('u1', 1, 'pm_test', ?, ?) ON CONFLICT(user_id) DO UPDATE SET auto_on = 1, payment_method_id = 'pm_test'`).run(now, now);
    const dry = await moveCompany(w, { dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.equal(dry.body.manual, undefined);
    const domains = dry.body.steps.filter((s: any) => s.args.kind === "domain");
    assert.deepEqual(domains.map((s: any) => [s.args.name, s.what]), [
      ["post.example", "the domain post.example (its email; its registrar and DNS stay)"],
      ["letter.example", "the domain letter.example (its DNS here; its registrar stays)"]
    ]);
    assert.match(domains[1].note, /email setup on (letter\.example, news\.letter\.example|news\.letter\.example, letter\.example) goes along/);
    assert.equal((await moveCompany(w, {})).error, true);
    for (const s of domains) assert.equal((await w.move(s.args)).error, false);
    assert.deepEqual(w.q("SELECT DISTINCT company_id FROM mail_domain"), [{ company_id: "c2" }]);
    assert.deepEqual((await moveCompany(w, { dryRun: true })).body.steps.map((s: any) => s.args.kind), ["company"]);
  } finally {
    w.cleanup();
  }
});

await test('kind "company": a domain moved in from another registrar (registered here, with its DNS zone here) moves by its one step, and no zone left by an earlier move holds the last one up; one whose DNS is on its way has a blocker', async () => {
  const w = world();
  try {
    const now = new Date().toISOString();
    const reg = w.db.prepare(`INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at) VALUES (?, ?, ?, 'u1', 1, 'registered', 1000, 1000, 1300, '{}', ?, ?, ?)`);
    const zone = w.db.prepare(`INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES (?, 'c1', 'registrar', ?, 'dns-move', ?)`);
    const dns = w.db.prepare(`INSERT INTO dns_move (zone, company_id, zone_id, name_servers, state, copied, created_at) VALUES (?, 'c1', ?, '[]', ?, '[]', ?)`);
    reg.run("dr_1", "movedin.example", "c1", now, now, now);
    zone.run("movedin.example", "z1", now);
    dns.run("movedin.example", "z1", "active", now);
    // Its registration went before zones went along
    reg.run("dr_2", "earlier.example", "c2", now, now, now);
    zone.run("earlier.example", "z2", now);
    const dry = await moveCompany(w, { dryRun: true });
    assert.deepEqual(dry.body.steps.map((s: any) => [s.args.kind, s.args.name]), [["domain", "movedin.example"], ["company", "acme"]]);
    const r = await w.move(dry.body.steps[0].args);
    assert.equal(r.error, false, r.text);
    assert.deepEqual(w.q("SELECT zone, company_id FROM owned_zone ORDER BY zone"), [{ zone: "earlier.example", company_id: "c1" }, { zone: "movedin.example", company_id: "c2" }]);
    assert.deepEqual(w.q("SELECT company_id FROM dns_move"), [{ company_id: "c2" }]);
    assert.deepEqual((await moveCompany(w, { dryRun: true })).body.steps.map((s: any) => s.args.kind), ["company"]);
    // Email here, its DNS still on its way: the plan says so before anything moves
    w.db.prepare(`INSERT INTO mail_domain (company_id, domain, status, created_at) VALUES ('c1', 'coming.example', 'verified', ?)`).run(now);
    dns.run("coming.example", "z3", "pending", now);
    const wait = await moveCompany(w, { dryRun: true });
    assert.match(wait.body.steps[0].blockers.join(), /DNS of coming\.example is still on its way here/);
  } finally {
    w.cleanup();
  }
});

await test('kind "company" dryRun: an email-only domain whose mail goes to an app that an earlier step moves: its email\'s own check, no "isn\'t there" blocker (review of #909)', async () => {
  const w = world();
  try {
    const now = new Date().toISOString();
    await notesApp(w);
    w.db.prepare(`INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at) VALUES ('dr_2', 'acme-help.example', 'c1', 'u1', 1, 'registered', 1000, 1000, 1300, '{}', ?, ?, ?)`).run(now, now, now);
    w.db.prepare(`INSERT INTO mail_domain (company_id, domain, status, created_at) VALUES ('c1', 'acme-help.example', 'verified', ?)`).run(now);
    w.db.prepare(`INSERT INTO mail_route (company_id, domain, local_part, action, app, created_at) VALUES ('c1', 'acme-help.example', 'support', 'app', 'notes', ?)`).run(now);
    // beta may have email on its own domains (its owner's card, auto top-up on)
    w.db.prepare(`INSERT INTO wallet (user_id, auto_on, payment_method_id, created_at, updated_at) VALUES ('u1', 1, 'pm_test', ?, ?) ON CONFLICT(user_id) DO UPDATE SET auto_on = 1, payment_method_id = 'pm_test'`).run(now, now);
    const dry = await moveCompany(w, { dryRun: true });
    assert.equal(dry.error, false, dry.text);
    const kinds = dry.body.steps.map((s: any) => s.args.kind);
    assert.ok(kinds.indexOf("app") < kinds.indexOf("domain"), kinds.join());
    const mail = dry.body.steps.find((s: any) => s.args.kind === "domain");
    assert.match(mail.note, /email setup on acme-help\.example goes along/);
    assert.doesNotMatch(JSON.stringify(mail.blockers ?? []), /isn't there|deploy it there first|send that mail to the inbox/);
  } finally {
    w.cleanup();
  }
});

await test('kind "company" dryRun: a domain whose addresses move with their apps and that has email: its email\'s own check, the setup said to go along; many steps: their dry runs a few at a time, those not started in time checked: false', async () => {
  const w = world();
  const limits = { ...PLAN_LIMITS };
  try {
    const now = new Date().toISOString();
    await notesApp(w);
    await staticSite(w, "c1", "acme");
    w.db.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, status, token, cf_id, created_at, updated_at) VALUES ('www.acme-mail.example', 'c1', 'notes', 'production', 'active', 't', 'cf_1', ?, ?)`).run(now, now);
    w.db.prepare(`INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at) VALUES ('dr_1', 'acme-mail.example', 'c1', 'u1', 1, 'registered', 1000, 1000, 1300, '{}', ?, ?, ?)`).run(now, now, now);
    w.db.prepare(`INSERT INTO mail_domain (company_id, domain, status, created_at) VALUES ('c1', 'acme-mail.example', 'verified', ?)`).run(now);
    assert.equal((await w.move({ name: "notes", withDomains: true, dryRun: true })).error, false);
    const before = snapshot(w);
    PLAN_LIMITS.parallel = 2;
    const dry = await moveCompany(w, { dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.equal(snapshot(w), before, "a dry run changes nothing");
    const mail = dry.body.steps.find((s: any) => s.args.kind === "domain");
    assert.match(mail.note, /www\.acme-mail\.example\) move with their apps first.*email setup on acme-mail\.example goes along/);
    assert.match(mail.blockers.join(" "), /moves with the domain, but beta can't have email on its own domain yet/);
    assert.ok(dry.body.stays.some((x: string) => /the mail archive.*the email setup on acme-mail\.example goes with its domain/.test(x)), JSON.stringify(dry.body.stays));
    assert.ok(!dry.body.stays.includes("the company's email and its mail archive"));
    assert.ok(dry.body.steps.every((s: any) => s.checked === undefined), "all checked in time");
    assert.equal(dry.body.unchecked, undefined);
    // The time is up before any: each step says so, the plan still answers in full
    PLAN_LIMITS.ms = 0;
    const late = await moveCompany(w, { dryRun: true });
    assert.equal(late.error, false, late.text);
    assert.deepEqual(late.body.steps.map((s: any) => s.checked), [false, false, false, undefined]);
    assert.match(late.body.unchecked, /3 steps \(checked: false\) not dry-run here.*own dryRun right before you run it, after the steps before it/);
    assert.equal(late.body.blocked, undefined);
    assert.match(late.body.next, /checked: false: its own dryRun .* right before you run it, once the steps before it are done/);
    assert.doesNotMatch(late.body.next, /first/);
    assert.equal(snapshot(w), before);
  } finally {
    Object.assign(PLAN_LIMITS, limits);
    w.cleanup();
  }
});

await test('kind "company": the owner of both only, the source by name, no other kind\'s arguments; not at deleteCompany\'s move', async () => {
  const w = world();
  try {
    const now = new Date().toISOString();
    // Bob is an admin of acme and owns other
    w.db.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'admin', ?)`).run(now);
    assert.match((await moveCompany(w, { to: "other", dryRun: true }, "u2")).body.error, /Only between companies the founder owns: they are an admin of Acme/);
    assert.match((await moveCompany(w, { name: "beta", dryRun: true })).body.error, /name: the company that moves, the same as from \("acme"\)/);
    assert.match((await moveCompany(w, { withDomains: true, dryRun: true })).body.error, /withDomains isn't for kind "company"/);
    assert.match((await moveCompany(w, { to: "acme", dryRun: true })).body.error, /same company/);
    const auto = await runMoveTool(w.env, { grant: { id: "g", user_id: "u1", client_name: "x", client_id: "claude-auto-connect" }, origin: "https://openpolsia.com" } as any, { kind: "company", name: "acme", from: "acme", to: "beta", dryRun: true });
    assert.ok(auto.isError);
    const del = await runMoveTool(w.env, { grant: { id: "g", user_id: "u1", client_name: "x" }, origin: "https://openpolsia.com" } as any, { kind: "company", name: "acme", from: "acme", to: "beta" }, { onlyRegistration: true });
    assert.match((del as any).content[0].text, /founder's own call/);
  } finally {
    w.cleanup();
  }
});

await test('kind "company": documents (revisions, source marks, skills) and stored files into an EU company\'s bucket, secrets without their values, settings where the target has none, the team invited again; a cut-off call goes on; again: nothing doubled, the target\'s own kept', async () => {
  const w = world();
  const pages = { ...DOCS_PAGE };
  const limits = { ...COMPANY_MOVE_LIMITS };
  try {
    resetCompanyRegions();
    const now = new Date().toISOString();
    w.db.prepare(`UPDATE "company" SET region = 'eu' WHERE id = 'c2'`).run();
    // Files by region, as regionEnv routes them (region-files.ts)
    const eu = memoryR2();
    const routed = regionEnv({ DB: w.d1, FILES: w.r2, FILES_EU: eu } as any).FILES;
    for (const c of Object.values(w.companies)) c.workerEnv.FILES = routed;
    const { c1, c2 } = w.companies;
    for (const c of [c1, c2]) c.sql.exec(DOC_REV_SQL);
    c1.write("FIRM.md", "# Acme v1");
    c1.sql.exec("UPDATE document SET content = '# Acme v2' WHERE title = 'FIRM.md'");
    c1.sql.exec("UPDATE document SET content = '# Acme v3' WHERE title = 'FIRM.md'");
    c1.write("research/market.md", "from the web");
    const marked = ([...c1.sql.exec("SELECT id FROM document WHERE title = 'research/market.md'")][0] as any).id;
    c1.sql.exec("INSERT INTO document_source (id, host, saved_at) VALUES (?, 'example.org', ?)", marked, now);
    c1.write("skills/pricing/SKILL.md", "---\nname: pricing\ndescription: Our prices\n---\nHow we price.");
    c1.write("notes.md", "acme's notes");
    c1.write("apps/old/readme.md", "a folder without an app");
    c2.write("notes.md", "beta's own notes");
    await w.r2.put("c1/files/img/logo.png", "png bytes");
    await w.r2.put("c1/files/docs/deck.pdf", "pdf bytes");
    assert.ok(!("error" in (await saveSecret(c1.sql, "test-auth-secret", "c1", { name: "API_KEY", value: SECRET_VALUE }))));
    assert.ok(!("error" in (await saveSecret(c1.sql, "test-auth-secret", "c1", { name: "SHARED", value: "same-value-123" }))));
    assert.ok(!("error" in (await saveSecret(c2.sql, "test-auth-secret", "c2", { name: "SHARED", value: "beta-own-value" }))));
    w.db.prepare(`INSERT INTO company_identity (company_id, name, street, city, postal_code, country, updated_by, updated_at) VALUES ('c1', 'Ada', 'Main 1', 'Utrecht', '3511', 'NL', 'page', ?)`).run(now);
    w.db.prepare(`INSERT INTO company_dpa (company_id, legal_name, reg_no, address, dpa_version, accepted_by, accepted_at, via) VALUES ('c1', 'Acme BV', '123', 'Main 1', '2026-12-01', 'u1', '2026-12-02T00:00:00Z', 'page')`).run();
    w.db.prepare(`INSERT INTO wallet_company (company_id, user_id, cap_cents, updated_at) VALUES ('c1', 'u1', 4200, ?)`).run(now);
    w.db.prepare(`UPDATE "company" SET context_stage = 'first customers' WHERE id = 'c1'`).run();
    // The setup plan (setup-plan.ts): the AI's items and a "Not for us"
    w.db.prepare(`UPDATE "company" SET setup_plan = '[{"item":"booking","why":"by phone today"}]', setup_source = 'founder', setup_at = ?, setup_hidden = '{"ads":"2026-12-20T00:00:00.000Z"}' WHERE id = 'c1'`).run(now);
    w.db.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'member', ?)`).run(now);
    // Two more members: one taken out of beta's team before, one whose invite to beta was revoked
    w.db.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u5', 'Cy', 'cy@other.example', 1, ?, ?), ('u6', 'Di', 'di@other.example', 1, ?, ?)`).run(now, now, now, now);
    w.db.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u5', 'member', ?), ('c1', 'u6', 'admin', ?)`).run(now, now);
    w.db.prepare(`INSERT INTO team_block (company_id, person, at) VALUES ('c2', 'cy@other.example', ?)`).run(now);
    w.db.prepare(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at, revoked_at) VALUES ('inv_old', 'h_old', 'c2', 'di@other.example', 'admin', 'u1', ?, ?, ?)`).run(now, Date.now() + 86400_000, now);

    // A call that stops after one page of documents
    DOCS_PAGE.rows = 1;
    COMPANY_MOVE_LIMITS.steps = 2;
    const first = await moveCompany(w, {});
    assert.equal(first.error, false, first.text);
    assert.equal(first.body.done, false);
    assert.equal(first.body.documents.copied, 1);
    assert.equal(first.body.documents.more, true);
    assert.equal(first.invites.length, 0, "the team once the rest is there");
    assert.match(first.body.next, /the same call again goes on/);
    // The same call again goes on, to the end
    COMPANY_MOVE_LIMITS.steps = 300;
    const second = await moveCompany(w, {});
    assert.equal(second.error, false, second.text);
    assert.equal(second.body.done, true, second.text);
    assert.equal(first.body.documents.copied + second.body.documents.copied, 4, "every document but beta's own notes.md");
    assert.deepEqual(second.body.documents.conflicts, ["notes.md"]);
    // Documents: the same id, revision and source mark
    const doc = (c: typeof c1, title: string) => [...c.sql.exec("SELECT d.id, d.content, r.rev, s.host FROM document d LEFT JOIN document_rev r ON r.id = d.id LEFT JOIN document_source s ON s.id = d.id WHERE d.title = ?", title)].map((r: any) => ({ ...r }));
    const strip = (l: any[]) => l.map(({ id: _, ...r }) => r);
    assert.deepEqual(strip(doc(c2, "FIRM.md")), strip(doc(c1, "FIRM.md")));
    // Its id, unless the target's own document has it (here beta's notes.md: d1): a new one
    assert.notEqual(doc(c2, "FIRM.md")[0].id, "d1");
    assert.equal(doc(c2, "research/market.md")[0].id, doc(c1, "research/market.md")[0].id);
    assert.equal(doc(c2, "FIRM.md")[0].rev, 3, "its revision number");
    assert.equal(doc(c2, "research/market.md")[0].host, "example.org", "untrusted stays untrusted");
    assert.equal(doc(c2, "skills/pricing/SKILL.md").length, 1);
    assert.equal(doc(c2, "apps/old/readme.md").length, 1);
    assert.equal(doc(c2, "notes.md")[0].content, "beta's own notes", "the target's own kept");
    // Files: into the EU bucket, none in the default one
    assert.deepEqual([...eu.objects.keys()].filter((k) => k.startsWith("c2/")).sort(), ["c2/files/docs/deck.pdf", "c2/files/img/logo.png"]);
    assert.ok(![...w.r2.objects.keys()].some((k) => k.startsWith("c2/")), [...w.r2.objects.keys()].join(", "));
    assert.equal(second.body.files.copied, 2);
    // Secrets: by name only; the target's own value kept
    assert.deepEqual(first.body.secrets.added, ["API_KEY"], "secrets in the first call");
    assert.deepEqual(second.body.secrets.already, ["API_KEY"]);
    assert.deepEqual(second.body.secrets.kept, ["SHARED"]);
    for (const t of [first.text, second.text]) assert.ok(!t.includes(SECRET_VALUE) && !t.includes("same-value-123"), "no value in an answer");
    const sec = [...c2.sql.exec("SELECT name, value_enc FROM company_secret ORDER BY name")] as any[];
    assert.equal(await openSealed("test-auth-secret", "c2", "API_KEY", sec.find((r) => r.name === "API_KEY").value_enc), SECRET_VALUE, "sealed for beta");
    assert.equal(await openSealed("test-auth-secret", "c2", "SHARED", sec.find((r) => r.name === "SHARED").value_enc), "beta-own-value");
    // Settings
    assert.deepEqual(w.q(`SELECT name, city, country, updated_by FROM company_identity WHERE company_id = 'c2'`), [{ name: "Ada", city: "Utrecht", country: "NL", updated_by: "move" }]);
    assert.deepEqual(w.q(`SELECT legal_name, accepted_by, accepted_at, via FROM company_dpa WHERE company_id = 'c2'`), [{ legal_name: "Acme BV", accepted_by: "u1", accepted_at: "2026-12-02T00:00:00Z", via: "move" }]);
    assert.equal(w.q(`SELECT cap_cents FROM wallet_company WHERE company_id = 'c2'`)[0].cap_cents, 4200);
    assert.equal(w.q(`SELECT context_stage FROM "company" WHERE id = 'c2'`)[0].context_stage, "first customers");
    assert.deepEqual(w.q(`SELECT setup_plan, setup_source, setup_at, setup_hidden FROM "company" WHERE id = 'c2'`), w.q(`SELECT setup_plan, setup_source, setup_at, setup_hidden FROM "company" WHERE id = 'c1'`), "the setup plan, as it was");
    assert.ok(first.body.settings.carried.includes("the DPA accepted"), JSON.stringify(first.body.settings));
    assert.ok(first.body.settings.carried.includes("the setup plan"), JSON.stringify(first.body.settings));
    assert.equal(first.body.settings.carried.length, 5, JSON.stringify(first.body.settings));
    assert.equal(second.body.settings.already.length, 5, "carried before: not the target's own");
    // beta is new (made for this move): the DPA came, said in its activity with where from
    assert.ok(w.q(`SELECT detail FROM company_audit WHERE company_id = 'c2' AND action = 'dpa.accept'`).some((r: any) => /Acme BV \(by move from c1/.test(r.detail)), "a dpa.accept entry in beta");
    // Said: the cap a month in both until the delete
    assert.match(first.body.settings.walletCapNote, /both can spend up to theirs this month/);
    // The team: invited again with their role, not added; not who beta took out or whose invite it revoked
    assert.deepEqual(second.invites.map((x) => [x.company, x.email, x.role]), [["c2", "bob@other.example", "member"]]);
    assert.match(second.body.team.find((x: any) => x.email === "cy@other.example").result, /taken out of beta's team before/);
    assert.match(second.body.team.find((x: any) => x.email === "di@other.example").result, /invited to beta before/);
    assert.equal(w.q(`SELECT COUNT(*) AS n FROM company_member WHERE company_id = 'c2'`)[0].n, 0);
    assert.match(second.body.next, /deleteCompany \{company: "acme"\}/);
    assert.ok(w.q(`SELECT action, detail FROM company_audit WHERE company_id = 'c2'`).some((r: any) => /^company acme: acme -> beta/.test(r.detail)), "in both companies' activity");
    // Again: nothing doubled or overwritten
    DOCS_PAGE.rows = 200;
    const third = await moveCompany(w, {});
    assert.equal(third.body.done, true);
    assert.equal(third.body.documents.copied, 0);
    assert.equal(third.body.files.copied, 0);
    assert.equal(third.body.files.already, 2);
    assert.deepEqual(third.body.secrets.added, []);
    assert.equal(third.invites.length, 0, "invited already");
    assert.equal(third.body.team.find((x: any) => x.email === "bob@other.example").result, "invited already");
    // Bob's invite expired (or beta revoked it): not invited again by a later call
    w.db.prepare(`UPDATE company_invite SET expires_at = ? WHERE company_id = 'c2' AND email = 'bob@other.example'`).run(Date.now() - 1000);
    const later = await moveCompany(w, {});
    assert.equal(later.invites.length, 0, "an expired or revoked invite: the founder's call");
    assert.match(later.body.team.find((x: any) => x.email === "bob@other.example").result, /invited to beta before/);
    assert.equal(([...c2.sql.exec("SELECT COUNT(*) AS n FROM document WHERE title = 'FIRM.md'")][0] as any).n, 1);
    assert.equal(third.body.settings.kept, undefined);
    // The target's own setting (another cap there): kept, and said
    w.db.prepare(`UPDATE wallet_company SET cap_cents = 100 WHERE company_id = 'c2'`).run();
    const own = await moveCompany(w, {});
    assert.deepEqual(own.body.settings.kept, ["the wallet cap: beta's own"]);
    assert.equal(w.q(`SELECT cap_cents FROM wallet_company WHERE company_id = 'c2'`)[0].cap_cents, 100);
    // A document added in the old company since: the next call takes it
    c1.write("plans/later.md", "later");
    const fourth = await moveCompany(w, {});
    assert.equal(fourth.body.documents.copied, 1);
    // One changed in the old company after it was copied: a conflict, never overwritten (nor lost silently)
    c1.sql.exec("UPDATE document SET content = '# Acme v4' WHERE title = 'FIRM.md'");
    const fifth = await moveCompany(w, {});
    assert.ok(fifth.body.documents.conflicts.includes("FIRM.md"), JSON.stringify(fifth.body.documents));
    assert.match(fifth.body.documents.conflictsNote, /changed since an earlier call/);
    assert.equal(doc(c2, "FIRM.md")[0].content, "# Acme v3", "kept as copied");
  } finally {
    Object.assign(DOCS_PAGE, pages);
    Object.assign(COMPANY_MOVE_LIMITS, limits);
    resetCompanyRegions();
    w.cleanup();
  }
});

await test('kind "company": into an older company of the founder\'s, the identity and the DPA stay (confirm there); files a page at a time by bytes, going on where they stopped', async () => {
  const w = world();
  const limits = { ...COMPANY_MOVE_LIMITS };
  const filesPage = { ...COMPANY_FILES_PAGE };
  try {
    const now = new Date().toISOString();
    w.db.prepare(`UPDATE "company" SET created_at = ? WHERE id = 'c2'`).run(new Date(Date.now() - 30 * 86400_000).toISOString());
    w.db.prepare(`INSERT INTO company_identity (company_id, name, street, city, postal_code, country, updated_by, updated_at) VALUES ('c1', 'Ada', 'Main 1', 'Utrecht', '3511', 'NL', 'page', ?)`).run(now);
    w.db.prepare(`INSERT INTO company_dpa (company_id, legal_name, reg_no, address, dpa_version, accepted_by, accepted_at, via) VALUES ('c1', 'Acme BV', '123', 'Main 1', '2026-12-01', 'u1', '2026-12-02T00:00:00Z', 'page')`).run();
    w.db.prepare(`INSERT INTO wallet_company (company_id, user_id, cap_cents, updated_at) VALUES ('c1', 'u1', 4200, ?)`).run(now);
    w.db.prepare(`UPDATE "company" SET setup_plan = '[{"item":"booking"}]' WHERE id = 'c1'`).run();
    await w.r2.put("c1/files/a.txt", "aaaa");
    await w.r2.put("c1/files/b.txt", "bbbb");
    const dry = await moveCompany(w, { dryRun: true });
    assert.ok(dry.body.stays.some((x: string) => /^confirm in the target: the DPA accepted: beta is older than this move/.test(x)), JSON.stringify(dry.body.stays));
    assert.ok(!dry.body.carries.settings.some((x: string) => /identity|DPA/.test(x)), JSON.stringify(dry.body.carries.settings));
    // One file a page (bytes), and a budget for one page: a call stops after a file
    COMPANY_FILES_PAGE.bytes = 1;
    COMPANY_MOVE_LIMITS.steps = 3;
    const one = await moveCompany(w, {});
    assert.equal(one.error, false, one.text);
    assert.equal(one.body.files.copied, 1);
    assert.equal(one.body.files.more, true);
    COMPANY_MOVE_LIMITS.steps = 300;
    const two = await moveCompany(w, {});
    assert.equal(two.body.done, true, two.text);
    assert.equal(two.body.files.copied, 1, "the other one, where the last call stopped");
    assert.deepEqual([...w.r2.objects.keys()].filter((k) => k.startsWith("c2/")).sort(), ["c2/files/a.txt", "c2/files/b.txt"]);
    // Not copied: beta may be another business
    assert.equal(w.q(`SELECT COUNT(*) AS n FROM company_identity WHERE company_id = 'c2'`)[0].n, 0);
    assert.equal(w.q(`SELECT COUNT(*) AS n FROM company_dpa WHERE company_id = 'c2'`)[0].n, 0);
    assert.equal(w.q(`SELECT COUNT(*) AS n FROM company_audit WHERE company_id = 'c2' AND action = 'dpa.accept'`)[0].n, 0);
    assert.ok(two.body.stays.some((x: string) => /^confirm in the target: the saved identity and postal address/.test(x)), JSON.stringify(two.body.stays));
    assert.ok(two.body.stays.some((x: string) => /^confirm in the target: the setup plan: beta is older than this move/.test(x)), JSON.stringify(two.body.stays));
    assert.equal(w.q(`SELECT setup_plan FROM "company" WHERE id = 'c2'`)[0].setup_plan, null, "beta may be another business");
    assert.deepEqual(one.body.settings.carried, ["the wallet cap"], "the rest carries");
  } finally {
    Object.assign(COMPANY_MOVE_LIMITS, limits);
    Object.assign(COMPANY_FILES_PAGE, filesPage);
    w.cleanup();
  }
});

await test('kind "company": the setup plan\'s clicks alone carry; before migration 0208 the plan is nothing, not an error', async () => {
  for (const before of [false, true]) {
    const w = world();
    try {
      if (before) for (const col of ["setup_plan", "setup_source", "setup_at", "setup_hidden"]) w.db.exec(`ALTER TABLE "company" DROP COLUMN ${col}`);
      else w.db.prepare(`UPDATE "company" SET setup_hidden = '{"ads":"2026-12-20T00:00:00.000Z"}' WHERE id = 'c1'`).run();
      const r = await moveCompany(w, {});
      assert.equal(r.error, false, r.text);
      assert.equal(r.body.done, true, r.text);
      assert.deepEqual(r.body.settings.errors ?? [], [], JSON.stringify(r.body.settings));
      if (before) assert.ok(!r.body.settings.carried.includes("the setup plan"), JSON.stringify(r.body.settings));
      else {
        assert.ok(r.body.settings.carried.includes("the setup plan"), JSON.stringify(r.body.settings));
        assert.deepEqual(w.q(`SELECT setup_plan, setup_hidden FROM "company" WHERE id = 'c2'`), [{ setup_plan: null, setup_hidden: '{"ads":"2026-12-20T00:00:00.000Z"}' }]);
      }
    } finally {
      w.cleanup();
    }
  }
});

// ---------- Several apps with the company's own Stripe account (kind "payments", app-move-job.ts groups) ----------

const inTrash = (c: any, app: string) => [...c.sql.exec("SELECT 1 FROM trash WHERE kind = 'app' AND name = ?", app)].length > 0;
type Side = "c1" | "c2";
const groupOf = (w: ReturnType<typeof world>, from: Side = "c1") => moveGroupStatus(w.companies[from].sql) as any;
const groupMove = (w: ReturnType<typeof world>, a: Record<string, unknown> = {}) => w.move({ kind: "payments", name: "acme", ...a });
const SHOPS = ["shop", "shop2"];
/** Where an app's address and the account are: never the one without the other once a step ended */
const sides = (w: ReturnType<typeof world>) => ({
  accounts: [...new Set(accountsOf(w).map((r) => r.company_id))].join(),
  domains: [...new Set([...w.q("SELECT company_id FROM custom_domain"), ...w.q("SELECT company_id FROM domain_catchall")].map((r) => r.company_id))].join(),
  apps: SHOPS.map((n) => (w.companies.c1.apps.list("acme").some((x: any) => x.name === n) ? "c1" : "c2")).join()
});

/** shopWorld with two shops, an own address on the one and a catch-all on
 *  the other, and Stripe's endpoint; the jobs fast. o.start: moving */
async function groupTest(name: string, fn: (w: ReturnType<typeof world>, keys: any) => Promise<void>, o: { start?: boolean; more?: string[] } = { start: true }) {
  await test(name, async () => {
    const { w, keys } = await shopWorld({ otherShop: true, more: o.more });
    const all = [...SHOPS, ...(o.more ?? [])];
    const restore = fastJobs();
    const keep = { groupWaitMs: MOVE_JOB_LIMITS.groupWaitMs };
    MOVE_JOB_LIMITS.groupWaitMs = 0;
    try {
      domain(w, "shop.example.net", "c1", "shop");
      catchallOf(w, "shop2");
      w.db.prepare("INSERT INTO stripe_connect_webhook (mode, endpoint_id, secret_enc, created_at) VALUES ('live', 'we_1', ?, ?)").run(await seal("test-auth-secret", "platform", "stripe:connect-webhook:live", WHSEC), new Date().toISOString());
      w.db.prepare("INSERT INTO stripe_app_rule (id, company_id, app, kind, created_at) VALUES ('r1', 'c1', 'shop', 'POST /v1/refunds', ?1), ('r2', 'c1', 'shop2', 'POST /v1/refunds', ?1)").run(new Date().toISOString());
      // Both shops have data: this event's
      w.companies.c1.workerEnv.STRIPE_TEST_SECRET_KEY = "sk_test_platform";
      for (const app of all) await realStep(w, "c1", "stripeMoved", { modes: ["test", "live"], name: app });
      await stripeEvent(w, "evt_first");
      assert.deepEqual(w.q("SELECT status, last_error FROM stripe_delivery"), all.map(() => ({ status: "delivered", last_error: null })));
      for (const app of all) assert.deepEqual(await seenBy(w, "c1", app), ["evt_first"]);
      if (o.start) {
        const out = await groupMove(w);
        assert.equal(out.error, false, out.text);
        assert.equal(out.body.started, true);
        assert.deepEqual(out.body.apps.map((x: any) => x.app).sort(), [...all].sort());
      }
      await fn(w, keys);
    } finally {
      Object.assign(MOVE_JOB_LIMITS, keep);
      restore();
      w.cleanup();
    }
  });
}

/** One of Stripe's events for the live account, as its webhook */
async function stripeEvent(w: ReturnType<typeof world>, id: string) {
  const payload = JSON.stringify({ id, object: "event", type: "checkout.session.completed", livemode: true, account: "acct_live1", created: Math.floor(Date.now() / 1000), data: { object: { id: "cs_1", object: "checkout.session" } } });
  const waits: Promise<unknown>[] = [];
  const res = await handleConnectWebhook(new Request("https://openpolsia.com/webhooks/stripe-connect/live", { method: "POST", headers: { "stripe-signature": await stripeSignatureHeader(payload, WHSEC) }, body: payload }), w.env, "live", (p) => void waits.push(p));
  assert.equal(res.status, 200);
  await Promise.allSettled(waits);
}
/** The deliveries still due, tried now */
async function dueNow(w: ReturnType<typeof world>) {
  w.db.exec("UPDATE stripe_delivery SET next_at = '2020-01-01T00:00:00.000Z' WHERE status = 'pending'");
  await retryStripeDeliveries(w.env);
}

/** Each running job in turn, whatever it waits for */
function fairTurn(w: ReturnType<typeof world>, i: number, from: Side = "c1") {
  const sql = w.companies[from].sql;
  const ids = [...sql.exec("SELECT id FROM app_move_job WHERE status = 'running' ORDER BY rowid")].map((r: any) => r.id);
  if (ids.length) sql.exec("UPDATE app_move_job SET next_at = CASE id WHEN ? THEN 0 ELSE 9e15 END", ids[i % ids.length]);
}

/** The group's steps, one job's at a time, until it ended or stop */
async function runGroup(w: ReturnType<typeof world>, o: { from?: Side; max?: number; stop?: (g: any) => boolean; each?: () => void | Promise<void> } = {}) {
  const from = o.from ?? "c1";
  const deps = { env: w.env, sql: w.companies[from].sql, companyId: from, src: (step: string, a: any = {}) => w.env.COMPANY_DO.get(from).moveStep(from, step, a) };
  for (let i = 0; i < (o.max ?? 3000); i++) {
    const g = groupOf(w, from);
    if (!g.apps.some((x: any) => x.status === "running") || o.stop?.(g)) return g;
    fairTurn(w, i, from);
    await moveJobTick(deps as any);
    await w.companies.c1.hosts.settle();
    await w.companies.c2.hosts.settle();
    await o.each?.();
  }
  throw new Error(`the group didn't end: ${JSON.stringify(groupOf(w), null, 1)}`);
}
const seenBy = async (w: ReturnType<typeof world>, id: string, app: string) => (await w.req(id, app, "/seen")).json?.seen;
/** Nothing of it moved: both shops run and write in acme, with its account, keys, rules and addresses */
async function allBack(w: ReturnType<typeof world>, keys: any) {
  assert.deepEqual(sides(w), { accounts: "c1", domains: "c1", apps: "c1,c1" });
  assert.equal((await resolveKey(w.d1, keys.live))?.accountId, "acct_live1");
  assert.equal((await resolveKey(w.d1, keys.test))?.accountId, "acct_test1");
  assert.deepEqual(w.q("SELECT company_id, app FROM stripe_app_rule ORDER BY id"), [{ company_id: "c1", app: "shop" }, { company_id: "c1", app: "shop2" }]);
}
async function allThere(w: ReturnType<typeof world>, keys: any) {
  assert.deepEqual(sides(w), { accounts: "c2", domains: "c2", apps: "c2,c2" });
  assert.equal(await resolveKey(w.d1, keys.live), null);
  assert.deepEqual(w.q("SELECT company_id, app FROM stripe_app_rule ORDER BY id"), [{ company_id: "c2", app: "shop" }, { company_id: "c2", app: "shop2" }]);
  assert.deepEqual(w.q("SELECT DISTINCT company_id FROM stripe_event"), [{ company_id: "c2" }]);
  assert.deepEqual(w.q("SELECT company_id FROM stripe_charge"), [{ company_id: "c2" }]);
  assert.deepEqual([...w.companies.c1.sql.exec("SELECT holder FROM stripe_local_key")], []);
  for (const n of SHOPS) assert.ok(inTrash(w.companies.c1, n), `${n}'s old copy in the trash`);
}

await groupTest(
  "payments with several apps: the dry run names them all and changes nothing; they copy one after another, are read-only and switch together: after every step the account, all their addresses and all the apps are on one side; each of Stripe's events reaches each app once",
  async (w, keys) => {
    // (A first look at a company counts its files, file_total: any read does)
    await groupMove(w, { dryRun: true });
    const before = snapshot(w);
    const dry = await groupMove(w, { dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.deepEqual(dry.body.apps.map((x: any) => x.app), SHOPS);
    assert.deepEqual(dry.body.payments, { live: "acct_live1", test: "acct_test1" });
    assert.match(dry.text, /shop\.example\.net/);
    assert.match(dry.text, /\*\.example\.org/);
    assert.ok(!/Payments run on beta's Stripe account/.test(dry.text));
    const [x, y] = [JSON.parse(before as any), JSON.parse(snapshot(w) as any)];
    for (const k of Object.keys(x)) for (const t of Object.keys(x[k])) assert.deepEqual(y[k][t], x[k][t], `${k} ${t}`);
    assert.equal((await groupMove(w)).body.started, true);
    const got = new Set<string>();
    let n = 0;
    const done = await runGroup(w, {
      each: async () => {
        const s = sides(w);
        got.add(JSON.stringify(s));
        await stripeEvent(w, `evt_${++n}`);
      }
    });
    assert.equal(done.status, "done", JSON.stringify(done));
    assert.deepEqual([...got].sort(), [JSON.stringify({ accounts: "c1", domains: "c1", apps: "c1,c1" }), JSON.stringify({ accounts: "c2", domains: "c2", apps: "c2,c2" })]);
    await allThere(w, keys);
    await dueNow(w);
    const all = w.q("SELECT id FROM stripe_event WHERE id != 'evt_old'").map((r) => r.id).sort();
    assert.ok(all.length > 3, `${n} steps, events: ${all}`);
    for (const app of SHOPS) assert.deepEqual((await seenBy(w, "c2", app)).sort(), all, `${app}: every event, once`);
    // The same call says it is done; both companies recorded each app
    const again = await groupMove(w);
    assert.equal(again.body.moved, true, again.text);
    assert.equal(again.body.apps.length, 2);
    assert.equal(w.q("SELECT 1 FROM company_audit WHERE company_id = 'c2'").length, 2);
  },
  { start: false }
);

const BACK = { from: "beta", to: "acme", name: "beta", as: "-back" };
const BACKS = SHOPS.map((n) => `${n}-back`);
await groupTest('payments with several apps, there and back (as: "-back"): refused under their own names (in the trash), then all of it back under the new ones: data with what was written since, the addresses, the account, its rules and keys, each event once; a switch that fails on the way back puts all of it back there first', async (w, keys) => {
  assert.equal((await runGroup(w)).status, "done");
  await allThere(w, keys);
  await stripeEvent(w, "evt_there");
  await dueNow(w);
  for (const app of SHOPS) assert.deepEqual(await seenBy(w, "c2", app), ["evt_first", "evt_there"]);
  const own = await groupMove(w, { ...BACK, as: undefined, dryRun: true });
  assert.match(own.body.error, /shop: An app named "shop" is in the target company's trash.*the same call with as, e\.g\. as: "-back"/);
  const before = accountsOf(w);
  const dry = await groupMove(w, { ...BACK, dryRun: true });
  assert.equal(dry.error, false, dry.text);
  assert.match(dry.body.moves.join("\n"), /the app shop \(as shop-back\), with its data/);
  assert.match(dry.text, /shop\.example\.net/);
  assert.deepEqual(accountsOf(w), before);
  assert.equal(groupOf(w, "c2"), null);
  // The first switch fails after the account went: back in beta, then again
  let failed = false;
  w.stubs.set("outFinishAll", async (id, a) => {
    if (failed) return realStep(w, id, "outFinishAll", a);
    assert.deepEqual([...new Set(accountsOf(w).map((x) => x.company_id))], ["c1"]);
    failed = true;
    await stripeEvent(w, "evt_mid");
    return { error: "busy" };
  });
  const out = await groupMove(w, BACK);
  assert.equal(out.error, false, out.text);
  assert.deepEqual(out.body.apps.map((x: any) => x.app).sort(), BACKS);
  let undone = false;
  const g = await runGroup(w, {
    from: "c2",
    each: () => {
      const s = sides(w);
      assert.equal(s.accounts, s.domains, "the account and the addresses on one side");
      if (failed && s.accounts === "c2") undone = true;
    }
  });
  assert.ok(failed && undone);
  assert.equal(g.status, "done", JSON.stringify(g));
  await stripeEvent(w, "evt_home");
  await dueNow(w);
  for (const app of BACKS) assert.deepEqual((await seenBy(w, "c1", app)).sort(), ["evt_first", "evt_home", "evt_mid", "evt_there"], `${app}: every event, once`);
  assert.deepEqual([...new Set(accountsOf(w).map((x) => x.company_id))], ["c1"]);
  assert.deepEqual(w.q("SELECT company_id, app_name FROM custom_domain"), [{ company_id: "c1", app_name: "shop-back" }]);
  assert.deepEqual(w.q("SELECT company_id, app_name FROM domain_catchall"), [{ company_id: "c1", app_name: "shop2-back" }]);
  assert.deepEqual(w.q("SELECT company_id, app FROM stripe_app_rule ORDER BY id"), BACKS.map((app) => ({ company_id: "c1", app })));
  assert.deepEqual(w.q("SELECT DISTINCT company_id FROM stripe_event"), [{ company_id: "c1" }]);
  assert.deepEqual(w.q("SELECT company_id FROM stripe_charge"), [{ company_id: "c1" }]);
  for (const n of SHOPS) assert.ok(inTrash(w.companies.c2, n), `beta's ${n} in its trash`);
  const again = await groupMove(w, BACK);
  assert.equal(again.body.moved, true, again.text);
  assert.deepEqual(again.body.apps.map((x: any) => x.app).sort(), BACKS);
});

await groupTest(
  "payments with several apps, other names there (as): an ending that isn't one, a name too long or taken refuses it with nothing changed; under way, another ending is refused and cancel takes the copies away",
  async (w, keys) => {
    const no = async (re: RegExp, as: unknown) => {
      for (const dryRun of [true, false]) {
        const r = await groupMove(w, { as, ...(dryRun ? { dryRun } : {}) });
        assert.ok(r.error, r.text);
        assert.match(r.body.error, re);
      }
      assert.equal(jobsIn(w.companies.c1), 0);
    };
    for (const as of ["back", "-", "-Ba ck", "--back", "-back-", ""]) await no(/^as: for kind "payments" an ending for every app's name there/, as);
    await no(/^as is for kinds/, 3);
    // (shop2 with it is 21 characters, shop 20)
    await no(/^as: with "-0123456789abcde" shop2-0123456789abcde isn't a name an app can have \(at most 20 characters, and its preview address must fit in a host name\): a shorter ending\.$/, "-0123456789abcde");
    w.companies.c2.write("apps/shop2-eu/index.html", "hi");
    assert.equal((await w.companies.c2.apps.deploy({ name: "shop2-eu", goLive: true }, "beta")).error, undefined);
    await no(/shop2: The target company already has an app named "shop2-eu".* Or give another ending \(as\)\./, "-eu");
    await allBack(w, keys);
    const out = await groupMove(w, { as: "-new" });
    assert.equal(out.body.started, true, out.text);
    assert.match((await groupMove(w, { as: "-other" })).body.error, /^This move began with other names there \(shop-new, shop2-new\)/);
    assert.equal((await groupMove(w, { as: "-new" })).body.status, "running");
    assert.equal((await groupMove(w, { cancel: true, as: "back" })).body.status, "cancelling");
    assert.equal((await runGroup(w)).status, "cancelled");
    await allBack(w, keys);
    assert.deepEqual(w.companies.c2.apps.list("beta").map((x: any) => x.name), ["shop2-eu"]);
  },
  { start: false }
);

await groupTest('payments with several apps, an ending that makes one the name of another that moves (shop, shop-back) is refused; another ending moves them, an event still due reaches each', async (w) => {
  for (const dryRun of [true, false]) {
    const r = await groupMove(w, { as: "-back", ...(dryRun ? { dryRun } : {}) });
    assert.match(r.body.error, /^as: with "-back" shop would get the name of another app that moves \(shop-back\): another ending\.$/);
  }
  assert.equal(jobsIn(w.companies.c1), 0);
  assert.equal((await groupMove(w, { as: "-eu" })).body.started, true);
  w.db.prepare("INSERT INTO stripe_event (id, company_id, mode, type, payload, fanned_out, received_at) SELECT 'evt_wait', company_id, mode, type, replace(payload, 'evt_first', 'evt_wait'), 1, received_at FROM stripe_event WHERE id = 'evt_first'").run();
  for (const app of [...SHOPS, "shop-back"]) w.db.prepare("INSERT INTO stripe_delivery (id, event_id, company_id, app, env, type, status, attempts, next_at, created_at, updated_at) VALUES (?1, 'evt_wait', 'c1', ?2, 'production', 'checkout.session.completed', 'pending', 1, ?3, ?4, ?4)").run(`d_${app}`, app, LATER(), new Date().toISOString());
  assert.equal((await runGroup(w)).status, "done");
  await dueNow(w);
  for (const app of [...SHOPS, "shop-back"]) assert.deepEqual((await seenBy(w, "c2", `${app}-eu`)).sort(), ["evt_first", "evt_wait"], app);
}, { start: false, more: ["shop-back"] });

// Where the switch can go wrong. once: what fails, the first time only. undone: it had switched, so all is copied again
const cuts: { at: string; undone: boolean; set: (w: ReturnType<typeof world>, once: () => boolean) => void }[] = [
  {
    at: "an address that changes at the switch",
    undone: true,
    set: (w, once) => {
      const { batch } = w.env.DB;
      w.env.DB.batch = async (l: any) => {
        if (accountsOf(w)[0].company_id === "c2" && once()) {
          w.db.exec("UPDATE domain_catchall SET app_name = 'other'");
          const r = await batch.call(w.env.DB, l);
          const r2 = r;
          setImmediate(() => w.db.exec("UPDATE domain_catchall SET app_name = 'shop2' WHERE app_name = 'other'"));
          return r2;
        }
        return batch.call(w.env.DB, l);
      };
    }
  },
  { at: "the old apps can't be put away", undone: true, set: (w, once) => void w.stubs.set("outFinishAll", async (id, a) => (once() ? { error: "busy" } : realStep(w, id, "outFinishAll", a))) },
  { at: "a refusal known before", undone: false, set: (w, once) => void w.stubs.set("outReady", async (id, a) => (once() ? { error: "changed" } : realStep(w, id, "outReady", a))) },
  { at: "one app's copy that doesn't turn on", undone: false, set: (w, once) => void w.stubs.set("inEnable", async (id, a) => (a.name === "shop2" && once() ? { error: "no" } : realStep(w, id, "inEnable", a))) },
  {
    at: "the account's switch happened, its answer lost: it goes on",
    undone: false,
    set: (w, once) => {
      const { batch } = w.env.DB;
      w.env.DB.batch = async (l: any) => {
        const was = accountsOf(w)[0].company_id;
        const r = await batch.call(w.env.DB, l);
        if (was === "c1" && accountsOf(w)[0].company_id === "c2" && once()) throw new Error("D1_ERROR: Network connection lost.");
        return r;
      };
    }
  },
  {
    at: "the account's switch that never happened",
    undone: false,
    set: (w, once) => {
      const { batch } = w.env.DB;
      w.env.DB.batch = async (l: any) => {
        w.db.exec("SAVEPOINT t");
        const was = accountsOf(w)[0].company_id;
        const r = l.map((s: any) => s.runNow());
        const lost = was === "c1" && accountsOf(w)[0].company_id === "c2" && once();
        w.db.exec(lost ? "ROLLBACK TO t; RELEASE t" : "RELEASE t");
        if (lost) throw new Error("D1_ERROR: Network connection lost.");
        return r;
      };
    }
  }
];
for (const cut of cuts) {
  await groupTest(`payments with several apps, the switch fails (${cut.at}): all of it back or on, never half; then it moves, and an event that went to a copy there meanwhile reaches the app that stays, once`, async (w, keys) => {
    let hit = false;
    cut.set(w, () => (hit ? false : (hit = true)));
    // An event in the moment the account is in beta
    let sent = false;
    const enter = w.env.COMPANY_DO.get;
    w.env.COMPANY_DO.get = (id: string) => {
      const st = enter(id);
      return {
        ...st,
        moveStep: async (co: string, step: string, a: any) => {
          const r = await st.moveStep(co, step, a);
          // (Both copies have their keys and secrets: it is handled there)
          if (step === "stripeMoved" && !a.gone && a.name === "shop2" && !sent) {
            sent = true;
            await stripeEvent(w, "evt_meanwhile");
            for (const app of SHOPS) assert.ok((await seenBy(w, "c2", app)).includes("evt_meanwhile"), `${app} got it there`);
          }
          return r;
        }
      };
    };
    let undone = false;
    const done = await runGroup(w, {
      each: async () => {
        const s = JSON.stringify(sides(w));
        assert.ok([JSON.stringify({ accounts: "c1", domains: "c1", apps: "c1,c1" }), JSON.stringify({ accounts: "c2", domains: "c2", apps: "c2,c2" })].includes(s), s);
        if (hit && !undone && s.includes('"accounts":"c1"')) {
          undone = true;
          await allBack(w, keys);
          if (cut.undone) assert.equal(w.q("SELECT COUNT(*) AS n FROM stripe_delivery WHERE event_id = 'evt_meanwhile' AND company_id = 'c1' AND status = 'pending'")[0].n, 2, "sent again to the apps here");
        }
      }
    });
    assert.ok(hit && sent);
    assert.equal(done.status, "done", JSON.stringify(done));
    await allThere(w, keys);
    await dueNow(w);
    for (const app of SHOPS) assert.deepEqual(await seenBy(w, "c2", app), ["evt_first", "evt_meanwhile"], `${app}: once`);
  });
}

for (const at of ["stripeMoved", "outFinishAll", "outFinishAll after"]) {
  await groupTest(`payments with several apps, a step cut off at its switch (${at}): the next step settles it first, for all of them`, async (w, keys) => {
    let hung = false;
    const step = at.split(" ")[0];
    w.stubs.set(step, async (id, a) => {
      if (!hung && !a.gone) {
        hung = true;
        if (at.endsWith("after")) await realStep(w, id, step, a);
        return new Promise(() => {});
      }
      return realStep(w, id, step, a);
    });
    const c1 = w.companies.c1;
    const deps = { env: w.env, sql: c1.sql, companyId: "c1", src: (s: string, a: any = {}) => w.env.COMPANY_DO.get("c1").moveStep("c1", s, a) };
    for (let i = 0; i < 1000 && !hung; i++) {
      fairTurn(w, i);
      const t = moveJobTick(deps as any);
      let ended = false;
      void t.finally(() => (ended = true));
      for (let k = 0; k < 60_000 && !hung && !ended; k++) await new Promise((r) => setTimeout(r, 1));
    }
    assert.ok(hung);
    assert.equal(sides(w).accounts, "c2", "cut off with the account there");
    // The one that doesn't lead touches nothing until its lead settled it
    const [lead, other] = groupOf(w).apps.map((x: any) => x.job);
    const state = () => ([...c1.sql.exec("SELECT state FROM app_move_job WHERE id = ?", other)][0] as any).state;
    const was = state();
    c1.sql.exec("UPDATE app_move_job SET next_at = CASE id WHEN ? THEN 9e15 ELSE 0 END", lead);
    await moveJobTick(deps as any);
    assert.equal(state(), was);
    c1.sql.exec("UPDATE app_move_job SET next_at = 0");
    const done = await runGroup(w, { each: () => assert.equal(new Set(Object.values(sides(w)).join().split(",")).size, 1, JSON.stringify(sides(w))) });
    assert.equal(done.status, "done", JSON.stringify(done));
    await allThere(w, keys);
  });
}

await groupTest("payments with several apps, one that stops on an error: all stop, their writes work, nothing moved; the same call goes on with all; cancel takes every copy away", async (w, keys) => {
  let broken = true;
  w.stubs.set("inRestart", async (id, a) => (broken && a.name === "shop2" ? { error: "no" } : realStep(w, id, "inRestart", a)));
  const paused = await runGroup(w, { stop: (g) => g.apps.every((x: any) => x.status === "paused") });
  assert.deepEqual(paused.apps.map((x: any) => x.status), ["paused", "paused"]);
  await allBack(w, keys);
  await stripeEvent(w, "evt_paused");
  for (const app of SHOPS) assert.deepEqual(await seenBy(w, "c1", app), ["evt_first", "evt_paused"], "it writes again");
  assert.equal((await groupMove(w, { dryRun: true })).body.status, "paused", "a dry run only says it");
  // One app's own call goes on with, or stops, all of them
  broken = false;
  const on = await groupMove(w);
  assert.equal(on.body.resumed, true, on.text);
  assert.match(on.body.stoppedOn, /^no$|shop2|no/);
  assert.deepEqual(groupOf(w).apps.map((x: any) => x.status), ["running", "running"]);
  // (Stopped while both are read-only, right before the switch, by the call of the one that doesn't lead)
  let stop: any = null;
  w.stubs.set("inRestart", async (id, a) => {
    if (!stop) {
      stop = await w.move({ name: "shop2", cancel: true });
      assert.equal(stop.error, false, stop.text);
    }
    return realStep(w, id, "inRestart", a);
  });
  await runGroup(w, { stop: (g) => g.apps.every((x: any) => x.status === "cancelled") });
  assert.ok(stop);
  await allBack(w, keys);
  assert.equal(w.companies.c2.apps.list("beta").filter((x: any) => SHOPS.includes(x.name)).length, 0);
  await stripeEvent(w, "evt_cancelled");
  assert.deepEqual(await seenBy(w, "c1", "shop"), ["evt_first", "evt_paused", "evt_cancelled"]);
  // Again from the start, to the end
  assert.equal((await groupMove(w)).body.started, true);
  assert.equal((await runGroup(w)).status, "done");
  await allThere(w, keys);
  for (const app of SHOPS) assert.deepEqual(await seenBy(w, "c2", app), ["evt_first", "evt_paused", "evt_cancelled"]);
});

await groupTest("payments with several apps, one too busy to be read-only: the ones that are write again, all gather again, then move", async (w, keys) => {
  let busy = 1;
  w.stubs.set("outFreezeSome", async (id, a) => (a.name === "shop2" && a.objects?.length && busy-- > 0 ? { error: "shop2 is busy", busy: true } : realStep(w, id, "outFreezeSome", a)));
  const wait = MOVE_JOB_LIMITS.freezeWaitMs;
  MOVE_JOB_LIMITS.freezeWaitMs = 0;
  let thawed = 0;
  w.stubs.set("outThawSome", async (id, a) => (thawed++, realStep(w, id, "outThawSome", a)));
  try {
    const done = await runGroup(w);
    assert.equal(done.status, "done", JSON.stringify(done));
    assert.ok(busy < 0 && thawed > 0);
    await allThere(w, keys);
  } finally {
    MOVE_JOB_LIMITS.freezeWaitMs = wait;
  }
});

await groupTest("payments with several apps, a switch that can't be put back: all of it stays there (the account with every app), the old ones are turned off, and the answer says so", async (w) => {
  w.stubs.set("outFinishAll", async () => {
    // From here on nothing goes back to acme: its owner changed (each undo asks for it)
    w.db.exec("CREATE TRIGGER no_back BEFORE UPDATE OF company_id ON stripe_account WHEN NEW.company_id = 'c1' BEGIN SELECT RAISE(ABORT, 'locked'); END");
    return { error: "busy" };
  });
  const done = await runGroup(w, { stop: (g) => g.apps.every((x: any) => x.status === "half") });
  assert.deepEqual(done.apps.map((x: any) => x.status), ["half", "half"]);
  for (const x of done.apps) assert.match(x.lastError, /^Half moved: shop2? runs in beta and the company's Stripe account and the domains point there/);
  assert.deepEqual(sides(w), { accounts: "c2", domains: "c2", apps: "c1,c1" });
  assert.deepEqual([...w.companies.c1.sql.exec("SELECT disabled_by FROM app ORDER BY name")].map((r: any) => r.disabled_by), ["founder", "founder"]);
  assert.deepEqual([...w.companies.c2.sql.exec("SELECT disabled_by FROM app ORDER BY name")].map((r: any) => r.disabled_by), [null, null]);
  assert.match((await groupMove(w, { cancel: true })).body.error, /is half done/);
  await stripeEvent(w, "evt_half");
  assert.deepEqual(await seenBy(w, "c2", "shop"), ["evt_first", "evt_half"]);
});

await groupTest("payments with several apps, what changes while they copy: another app that uses the account, another account, a target with its own: stopped before anything switches, writes work", async (w, keys) => {
  const c1 = w.companies.c1;
  w.companies.c1.write("apps/late/openpolsia.json", JSON.stringify({ stripe: SHOP_STRIPE }));
  w.companies.c1.write("apps/late/index.js", SHOP_JS);
  assert.equal((await c1.apps.deploy({ name: "late", goLive: true }, "acme")).error, undefined);
  const why = async (re: RegExp) => {
    const g = await runGroup(w, { stop: (x) => x.apps.every((y: any) => y.status === "paused") });
    assert.match(JSON.stringify(g.apps.map((x: any) => x.lastError)), re);
    await allBack(w, keys);
  };
  await why(/its payments can't go along now: late in acme uses its Stripe account too/);
  assert.equal(((await c1.apps.deleteApp("late", "founder")) as any).error, undefined);
  w.db.prepare("INSERT INTO stripe_account (company_id, mode, account_id, created_at, updated_at) VALUES ('c2', 'live', 'acct_live9', ?1, ?1)").run(new Date().toISOString());
  assert.equal((await groupMove(w)).body.resumed, true);
  const g = await runGroup(w, { stop: (x) => x.apps.every((y: any) => y.status === "paused") });
  assert.match(JSON.stringify(g.apps.map((x: any) => x.lastError)), /beta has its own live Stripe account already/);
  w.db.exec("DELETE FROM stripe_account WHERE account_id = 'acct_live9'");
  assert.equal((await groupMove(w)).body.resumed, true);
  assert.equal((await runGroup(w)).status, "done");
  await allThere(w, keys);
});

await groupTest(
  "payments with several apps, refused beforehand with nothing changed: a name taken there, the phone on one of them, no app that uses it, another company's name, the founder of one only",
  async (w) => {
    const no = async (re: RegExp, a: Record<string, unknown> = {}) => {
      const before = snapshot(w);
      for (const dryRun of [true, false]) {
        const r = await groupMove(w, { ...a, ...(dryRun ? { dryRun } : {}) });
        assert.ok(r.error, r.text);
        assert.match(r.body.error, re);
      }
      assert.equal(jobsIn(w.companies.c1), 0);
      assert.deepEqual(accountsOf(w).map((r) => r.company_id), ["c1", "c1"]);
      void before;
    };
    await no(/^name: the company whose Stripe account moves/, { name: "beta" });
    await no(/./, { to: "other" });
    w.companies.c2.write("apps/shop2/index.html", "hi");
    assert.equal((await w.companies.c2.apps.deploy({ name: "shop2", goLive: true }, "beta")).error, undefined);
    await no(/shop2: The target company already has an app named "shop2".*Give it another name first, here: moveToCompany \{kind: "app", name: "shop2", from: "acme", to: "acme", as: "acme-shop2"\} with withDomains: true/);
  },
  { start: false }
);

await smallJobTest("withPayments with an app that moves in the background: the company's own account switches with it (a group of one); the switch undone, both are back", async (w) => {
  MOVE_LIMITS.objects = 1;
  const now = new Date().toISOString();
  w.db.prepare("INSERT INTO stripe_account (company_id, mode, account_id, created_at, updated_at) VALUES ('c1', 'live', 'acct_live1', ?1, ?1)").run(now);
  const out = await w.move({ name: "big", as: "large", withPayments: true });
  assert.equal(out.error, false, out.text);
  assert.deepEqual([out.body.started, out.body.payments], [true, { live: "acct_live1" }]);
  let failed = false;
  w.stubs.set("outFinish", async (id, a) => {
    assert.equal(accountsOf(w)[0].company_id, "c2");
    if (failed) return realStep(w, id, "outFinish", a);
    failed = true;
    return { error: "busy" };
  });
  await runJob(w, { stop: () => failed });
  assert.equal(accountsOf(w)[0].company_id, "c1");
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  assert.equal(accountsOf(w)[0].company_id, "c2");
  const said = await w.move({ name: "big", as: "large", job: job.id });
  assert.deepEqual(said.body.payments, { live: "acct_live1" }, said.text);
});

await test('kind "company" dryRun: one app that uses the old company\'s Stripe account takes it along (withPayments); several move with it as one step, kind "payments"', async () => {
  for (const otherShop of [false, true]) {
    const { w } = await shopWorld({ otherShop });
    try {
      const plan = await moveCompany(w, { dryRun: true });
      assert.equal(plan.error, false, plan.text);
      const steps = plan.body.steps.filter((s: any) => /Stripe/.test(s.what));
      assert.equal(steps.length, 1, plan.text);
      assert.deepEqual(steps[0].args, otherShop ? { kind: "payments", name: "acme", from: "acme", to: "beta" } : { kind: "app", name: "shop", from: "acme", to: "beta", withPayments: true });
      assert.equal(steps[0].blockers, undefined);
      assert.ok(!plan.body.steps.some((s: any) => s.args.kind === "app" && otherShop), "none of them on its own");
      const run = await w.move({ ...steps[0].args, dryRun: true });
      assert.equal(run.error, false, run.text);
    } finally {
      w.cleanup();
    }
  }
});

// ---------- Sales on the founder's own Stripe account go along (stripe-move.ts founders) ----------

/** groupTest's world, but acme sells through the founder's own account, not one of its own */
async function foundersWorld(w: ReturnType<typeof world>) {
  const now = new Date().toISOString();
  w.db.exec("DELETE FROM stripe_account; DELETE FROM stripe_event; DELETE FROM stripe_delivery; DELETE FROM stripe_charge; DELETE FROM stripe_key WHERE mode = 'test'");
  w.db.prepare("INSERT INTO stripe_owner_account (account_id, user_id, seller, first_company_id, charges_enabled, payouts_enabled, details_submitted, created_at, updated_at) VALUES ('acct_owner', 'u1', 'Ada BV', 'c0', 1, 1, 1, ?1, ?1)").run(now);
  w.db.prepare("INSERT INTO stripe_shared_company (company_id, account_id, user_id, confirmed_at, confirmed_text) VALUES ('c1', 'acct_owner', 'u1', ?, 'test')").run(now);
  w.db.prepare("INSERT INTO stripe_shared_charge (charge_id, account_id, company_id, ref, created_at) VALUES ('ch_sold', 'acct_owner', 'c1', '', ?)").run(now);
  w.db.prepare("INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, created_at, updated_at) VALUES ('ch_sold', 'c1', 'live', 'eur', 499, ?1, ?1)").run(now);
  w.companies.c1.workerEnv.STRIPE_TEST_SECRET_KEY = "sk_test_platform";
  const get = w.env.COMPANY_DO.get;
  w.env.COMPANY_DO.get = (id: string) => Object.assign(get(id), { onlyItsOwner: async () => true });
  if (!w.q("SELECT 1 FROM stripe_connect_webhook WHERE mode = 'live'").length)
    w.db.prepare("INSERT INTO stripe_connect_webhook (mode, endpoint_id, secret_enc, created_at) VALUES ('live', 'we_1', ?, ?)").run(await seal("test-auth-secret", "platform", "stripe:connect-webhook:live", WHSEC), now);
  stripeFake.calls.length = 0;
}
const statusOf = (w: ReturnType<typeof world>, id: string) => w.q("SELECT company_id, app, status FROM stripe_delivery WHERE event_id = ? ORDER BY app", id);
const salesAt = (w: ReturnType<typeof world>) => w.q("SELECT company_id, moved_to, ended_at IS NOT NULL AS ended FROM stripe_shared_company ORDER BY company_id");
/** Paid through a link c1 made (its id on it) */
async function soldEvent(w: ReturnType<typeof world>, id: string) {
  const payload = JSON.stringify({ id, object: "event", type: "checkout.session.completed", livemode: true, account: "acct_owner", created: Math.floor(Date.now() / 1000), data: { object: { id: "cs_" + id, object: "checkout.session", metadata: { openpolsia_company: "c1" } } } });
  const waits: Promise<unknown>[] = [];
  const res = await handleConnectWebhook(new Request("https://openpolsia.com/webhooks/stripe-connect/live", { method: "POST", headers: { "stripe-signature": await stripeSignatureHeader(payload, WHSEC) }, body: payload }), w.env, "live", (p) => void waits.push(p));
  assert.equal(res.status, 200);
  await Promise.allSettled(waits);
}
const NO_WRITES = () => assert.deepEqual(stripeFake.calls.filter((c) => / (POST|DELETE) /.test(c)), [], "nothing written at Stripe");

await test("withPayments, the live sales on the founder's own account: the plan says so, without it the answer warns; they go along with the app; a sale through the old link reaches it in beta; back again too", async () => {
  const { w } = await shopWorld();
  try {
    await foundersWorld(w);
    const plain = await w.move({ name: "shop", dryRun: true });
    assert.match(plain.body.after.join("\n"), /What acme sold on the founder's own Stripe account .* stays acme's: Stripe's events for it don't reach beta\. With withPayments: true they do/);
    const dry = await w.move({ name: "shop", withPayments: true, dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.match(dry.body.after.join("\n"), /nothing changes there, and what acme sold .* reaches beta from the switch/);
    assert.match(dry.body.moves.join("\n"), /its payments: what acme sold on the founder's own Stripe account \(acct_owner\), nothing changed there: its events and revenue go along, and Stripe's events for it reach beta from the switch/);
    assert.deepEqual(salesAt(w), [{ company_id: "c1", moved_to: null, ended: 0 }]);
    const out = await w.move({ name: "shop", withPayments: true });
    assert.equal(out.error, false, out.text);
    assert.deepEqual(salesAt(w), [{ company_id: "c1", moved_to: "c2", ended: 1 }, { company_id: "c2", moved_to: null, ended: 0 }]);
    await soldEvent(w, "evt_after");
    assert.deepEqual(statusOf(w, "evt_after"), [{ company_id: "c2", app: "shop", status: "delivered" }]);
    assert.deepEqual(await seenBy(w, "c2", "shop"), ["evt_after"]);
    assert.deepEqual(w.q("SELECT company_id FROM stripe_charge WHERE charge_id = 'ch_sold'"), [{ company_id: "c2" }]);
    NO_WRITES();
    const home = await w.move({ name: "shop", as: "store", from: "beta", to: "acme", withPayments: true });
    assert.equal(home.error, false, home.text);
    await soldEvent(w, "evt_home");
    assert.deepEqual(statusOf(w, "evt_home"), [{ company_id: "c1", app: "store", status: "delivered" }]);
  } finally {
    w.cleanup();
  }
});

await groupTest("payments with several apps, sold on the founder's own account: they and the sales switch together; put back together when it fails, an event meanwhile not lost nor twice", async (w) => {
  await foundersWorld(w);
  const out = await groupMove(w);
  assert.equal(out.error, false, out.text);
  let failed = false;
  w.stubs.set("outFinishAll", async (id, a) => {
    if (failed) return realStep(w, id, "outFinishAll", a);
    assert.equal(salesAt(w)[0].moved_to, "c2");
    await soldEvent(w, "evt_mid");
    failed = true;
    return { error: "busy" };
  });
  const g = await runGroup(w);
  assert.ok(failed);
  assert.equal(g.status, "done", JSON.stringify(g));
  await dueNow(w);
  for (const app of SHOPS) assert.equal((await seenBy(w, "c2", app)).filter((x: string) => x === "evt_mid").length, 1, app);
  assert.equal(salesAt(w)[0].moved_to, "c2");
  NO_WRITES();
}, { start: false });

await groupTest("payments with several apps, sold on the founder's own account, there, back and there again: the third is a move of its own, never the first one's answer", async (w) => {
  await foundersWorld(w);
  assert.equal((await groupMove(w)).body.started, true);
  assert.equal((await runGroup(w)).status, "done");
  assert.equal((await groupMove(w)).body.moved, true, "the same call again: done");
  const back = await groupMove(w, BACK);
  assert.equal(back.body.started, true, back.text);
  assert.equal((await runGroup(w, { from: "c2" })).status, "done");
  await soldEvent(w, "evt_back");
  await dueNow(w);
  for (const app of BACKS) assert.deepEqual(statusOf(w, "evt_back").filter((x) => x.app === app), [{ company_id: "c1", app, status: "delivered" }]);
  assert.deepEqual(salesAt(w).filter((x) => !x.ended).map((x) => x.company_id), ["c1"]);
  const dry = await groupMove(w, { as: "-2", dryRun: true });
  assert.equal(dry.body.dryRun, true, dry.text);
  assert.equal((await groupMove(w, { as: "-2" })).body.started, true);
  assert.equal((await runGroup(w)).status, "done");
  for (const app of BACKS) assert.ok(w.companies.c2.apps.list("beta").some((x: any) => x.name === `${app}-2`), app);
  assert.deepEqual(salesAt(w).filter((x) => !x.ended).map((x) => x.company_id), ["c2"]);
  NO_WRITES();
}, { start: false });

await test('a company whose apps moved before: kind "payments" brings its sales after them at once (the whole-company plan names it), only the founder\'s own', async () => {
  const { w } = await shopWorld();
  try {
    await foundersWorld(w);
    assert.equal((await w.move({ name: "shop" })).error, false, "moved without them");
    await soldEvent(w, "evt_lost");
    assert.deepEqual(statusOf(w, "evt_lost"), [], "no app in acme gets it");
    const plan = await moveCompany(w, { dryRun: true });
    const step = plan.body.steps.find((s: any) => s.args.kind === "payments");
    assert.deepEqual(step?.args, { kind: "payments", name: "acme", from: "acme", to: "beta" }, plan.text);
    assert.equal(step.blockers, undefined, plan.text);
    const dry = await w.move({ kind: "payments", name: "acme", dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.equal(salesAt(w)[0].moved_to, null);
    assert.equal((await w.move({ kind: "payments", name: "acme" }, "u2")).error, true, "not Bob's");
    const out = await w.move({ kind: "payments", name: "acme" });
    assert.equal(out.error, false, out.text);
    assert.equal(out.body.moved, true);
    await dueNow(w);
    await soldEvent(w, "evt_now");
    await retryStripeDeliveries(w.env, Date.now() + 10 * 60_000);
    await dueNow(w);
    assert.deepEqual((await seenBy(w, "c2", "shop")).sort(), ["evt_lost", "evt_now"], "the one of before too");
    assert.equal((await w.move({ kind: "payments", name: "acme" })).error, true, "once");
    NO_WRITES();
  } finally {
    w.cleanup();
  }
});

// ---------- What two reviews of the group moves found (money, security) ----------

/** The step's stub that says it couldn't, once */
const onceBusy = (w: ReturnType<typeof world>, step: string) => {
  let n = 0;
  w.stubs.set(step, async (id, a) => (n++ ? realStep(w, id, step, a) : { error: "busy" }));
};
/** An event to the copies there, once they have their keys */
const eventThere = (w: ReturnType<typeof world>, id: string, last = "shop2") => {
  let sent = false;
  w.stubs.set("stripeMoved", async (co, a) => {
    const r = await realStep(w, co, "stripeMoved", a);
    if (!a.gone && a.name === last && !sent) {
      sent = true;
      await stripeEvent(w, id);
    }
    return r;
  });
};
/** The group's steps until one hangs (a worker cut off in it) */
async function untilHung(w: ReturnType<typeof world>, hung: () => boolean) {
  const c1 = w.companies.c1;
  const deps = { env: w.env, sql: c1.sql, companyId: "c1", src: (s: string, a: any = {}) => w.env.COMPANY_DO.get("c1").moveStep("c1", s, a) };
  for (let i = 0; i < 1000 && !hung(); i++) {
    fairTurn(w, i);
    let ended = false;
    void moveJobTick(deps as any).finally(() => (ended = true));
    while (!hung() && !ended) await new Promise((r) => setTimeout(r, 1));
  }
  assert.ok(hung(), "it was cut off");
}

for (const how of ["an error", "a worker cut off"]) {
  await groupTest(`payments with several apps, their undo itself interrupted (${how}): what the copies there got is still copied over, each event once`, async (w, keys) => {
    eventThere(w, "evt_meanwhile");
    onceBusy(w, "outFinishAll");
    let armed = false;
    let hit = false;
    const batch = w.env.DB.batch;
    w.env.DB.batch = async (l: any) => {
      const was = accountsOf(w)[0].company_id;
      const r = await batch.call(w.env.DB, l);
      if (was === "c2" && accountsOf(w)[0].company_id === "c1") armed = true;
      return r;
    };
    w.stubs.set("inUndoSwitch", async (id, a) => {
      if (armed && !hit) {
        hit = true;
        if (how === "an error") return { error: "Network connection lost." };
        return new Promise(() => {});
      }
      return realStep(w, id, "inUndoSwitch", a);
    });
    if (how !== "an error") await untilHung(w, () => hit);
    const done = await runGroup(w);
    assert.ok(hit, "the undo was interrupted");
    assert.equal(done.status, "done", JSON.stringify(done));
    await dueNow(w);
    for (const app of SHOPS) assert.deepEqual(await seenBy(w, "c2", app), ["evt_first", "evt_meanwhile"], app);
    await allThere(w, keys);
  });
}

await groupTest("payments with several apps, cut off while it is written down as half moved: it stays half, nothing is put back, no old event sent again", async (w) => {
  w.stubs.set("outFinishAll", async () => {
    w.db.exec("CREATE TRIGGER IF NOT EXISTS no_back BEFORE UPDATE OF company_id ON stripe_account WHEN NEW.company_id = 'c1' BEGIN SELECT RAISE(ABORT, 'locked'); END");
    return { error: "busy" };
  });
  let hung = false;
  w.stubs.set("outOff", async (id, a) => {
    if (hung) return realStep(w, id, "outOff", a);
    hung = true;
    w.db.exec("DROP TRIGGER no_back");
    return new Promise(() => {});
  });
  await untilHung(w, () => hung);
  const g = await runGroup(w, { stop: (x) => x.apps.every((y: any) => y.status === "half") });
  assert.deepEqual(g.apps.map((x: any) => x.status), ["half", "half"]);
  assert.deepEqual(sides(w), { accounts: "c2", domains: "c2", apps: "c1,c1" });
  assert.deepEqual(statusOf(w, "evt_first").map((x: any) => x.status), ["delivered", "delivered"]);
  assert.equal(w.q("SELECT company_id FROM stripe_charge")[0].company_id, "c2");
});

await groupTest("payments with several apps, an event asked for its apps while the account goes back: it reaches the apps that have the account, each once", async (w) => {
  onceBusy(w, "outFinishAll");
  // The company there is asked for its apps; its answer comes once the account is back
  let race: Promise<void> | null = null;
  let asked = false;
  const enter = w.env.COMPANY_DO.get;
  w.env.COMPANY_DO.get = (id: string) => {
    const st = enter.call(w.env.COMPANY_DO, id);
    return {
      ...st,
      moveStep: (...x: any[]) => st.moveStep(...x),
      fetch: async (rq: Request) => {
        const late = id === "c2" && new URL(rq.url).pathname === "/stripe/targets" && !asked;
        const r = await st.fetch(rq);
        if (late) {
          asked = true;
          for (let i = 0; i < 60_000 && accountsOf(w)[0].company_id === "c2"; i++) await new Promise((x) => setTimeout(x, 1));
        }
        return r;
      }
    };
  };
  w.stubs.set("stripeMoved", async (id, a) => {
    const r = await realStep(w, id, "stripeMoved", a);
    if (!a.gone && a.name === "shop2" && !race) {
      race = stripeEvent(w, "evt_race");
      for (let i = 0; i < 5000 && !asked; i++) await new Promise((x) => setTimeout(x, 1));
    }
    return r;
  });
  await runGroup(w, { stop: () => !!race && accountsOf(w)[0].company_id === "c1" });
  await race;
  assert.ok(asked, "the company there was asked");
  assert.deepEqual(statusOf(w, "evt_race").map((x: any) => x.company_id), ["c1", "c1"]);
  const done = await runGroup(w);
  assert.equal(done.status, "done", JSON.stringify(done));
  await dueNow(w);
  for (const app of SHOPS) assert.deepEqual(await seenBy(w, "c2", app), ["evt_first", "evt_race"], app);
});

await groupTest("payments with several apps, another one deployed that takes payments while they get ready: it stops before the account switches", async (w, keys) => {
  const c1 = w.companies.c1;
  let late = false;
  // (The last thing asked of each app before the switch is written down)
  w.stubs.set("outReady", async (id, a) => {
    if (!late) {
      late = true;
      c1.write("apps/late/openpolsia.json", JSON.stringify({ stripe: SHOP_STRIPE }));
      c1.write("apps/late/index.js", SHOP_JS);
      assert.equal((await c1.apps.deploy({ name: "late", goLive: true }, "acme")).error, undefined);
    }
    return realStep(w, id, "outReady", a);
  });
  const g = await runGroup(w, { stop: (x) => x.apps.every((y: any) => y.status === "paused") });
  assert.ok(late);
  assert.match(JSON.stringify(g.apps.map((x: any) => x.lastError)), /late in acme uses its Stripe account too/);
  await allBack(w, keys);
});

/** One app with the account, under another name there (beta has a shop of its own) */
async function renamedTest(name: string, fn: (w: ReturnType<typeof world>) => Promise<void>) {
  await test(name, async () => {
    const { w } = await shopWorld();
    const restore = fastJobs();
    const inOneCall = MOVE_LIMITS.inOneCall;
    MOVE_LIMITS.inOneCall = false;
    try {
      w.companies.c1.workerEnv.STRIPE_TEST_SECRET_KEY = "sk_test_platform";
      await realStep(w, "c1", "stripeMoved", { modes: ["test", "live"], name: "shop" });
      w.db.prepare("INSERT INTO stripe_connect_webhook (mode, endpoint_id, secret_enc, created_at) VALUES ('live', 'we_1', ?, ?)").run(await seal("test-auth-secret", "platform", "stripe:connect-webhook:live", WHSEC), new Date().toISOString());
      w.companies.c2.write("apps/shop/openpolsia.json", JSON.stringify({ stripe: SHOP_STRIPE }));
      w.companies.c2.write("apps/shop/index.js", SHOP_JS);
      assert.equal((await w.companies.c2.apps.deploy({ name: "shop", goLive: true }, "beta")).error, undefined);
      await stripeEvent(w, "evt_first");
      const out = await w.move({ name: "shop", as: "shop-acme", withPayments: true });
      assert.equal(out.body.started, true, out.text);
      await fn(w);
    } finally {
      MOVE_LIMITS.inOneCall = inOneCall;
      restore();
      w.cleanup();
    }
  });
}
await renamedTest("withPayments under another name, the target has an app of the old one: an undone switch puts the account and its events back all the same, then it moves", async (w) => {
  eventThere(w, "evt_meanwhile", "shop-acme");
  onceBusy(w, "outFinish");
  await runJob(w, { stop: () => accountsOf(w)[0].company_id === "c1" && statusOf(w, "evt_meanwhile").length > 0 });
  assert.deepEqual(statusOf(w, "evt_meanwhile"), [{ company_id: "c1", app: "shop", status: "pending" }]);
  const { job } = await runJob(w);
  assert.equal(job.status, "done", job.last_error);
  await dueNow(w);
  assert.deepEqual(await seenBy(w, "c2", "shop-acme"), ["evt_first", "evt_meanwhile"]);
});
await renamedTest("withPayments under another name an app that is gone had: its rows for the same events don't stop the history's move", async (w) => {
  w.db.prepare("INSERT INTO stripe_delivery (id, event_id, company_id, app, env, type, status, attempts, created_at, updated_at) VALUES ('d_gone', 'evt_first', 'c1', 'shop-acme', 'production', 'checkout.session.completed', 'failed', 5, ?1, ?1)").run(new Date().toISOString());
  const { job } = await runJob(w, { max: 300 });
  assert.equal(job.status, "done", job.last_error);
  assert.deepEqual(statusOf(w, "evt_first"), [{ company_id: "c2", app: "shop-acme", status: "delivered" }]);
});

await groupTest("payments with several apps, the old company can't be handed over while the account is away; taken over all the same, the account stays with the founder", async (w) => {
  w.db.prepare("INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES ('c1', 'u2', 'member', 'u1', '')").run();
  w.db.prepare("INSERT INTO company_transfer (company_id, token_hash, from_user, to_user, created_at, expires_at) VALUES ('c1', 'th', 'u1', 'u2', ?1, 9e15)").run(new Date().toISOString());
  let tried = false;
  w.stubs.set("outFinishAll", async () => {
    assert.equal(accountsOf(w)[0].company_id, "c2");
    if (!tried) assert.equal(await completeTransfer(w.env.DB, "c1", "th", "u2"), null);
    tried = true;
    // (as if no lock had held it)
    w.db.exec("UPDATE company SET user_id = 'u2' WHERE id = 'c1'");
    return { error: "busy" };
  });
  const g = await runGroup(w, { stop: (x) => x.apps.every((y: any) => y.status === "half") });
  assert.ok(tried);
  assert.deepEqual(g.apps.map((x: any) => x.status), ["half", "half"]);
  assert.equal(sides(w).accounts, "c2", "never someone else's");
  // Its new owner sees nothing of it
  for (const a of [{}, { dryRun: true }, { job: groupOf(w).job }]) {
    const r = await w.move({ kind: "payments", name: "acme", to: "other", ...a }, "u2");
    assert.ok(r.error, r.text);
    assert.ok(!/acct_|beta|"c2"|shop\.example/.test(r.text), r.text);
  }
});

// ---------- What the re-reviews of #1029 found ----------

const noWayBack = (w: ReturnType<typeof world>, table: string) =>
  w.db.exec(`CREATE TRIGGER IF NOT EXISTS no_back_${table} BEFORE UPDATE OF company_id ON ${table} WHEN NEW.company_id = 'c1' BEGIN SELECT RAISE(ABORT, 'locked'); END`);
const isHalf = (g: any) => g.apps.every((x: any) => x.status === "half");
const appsOff = (w: ReturnType<typeof world>, c: "c1" | "c2") => [...w.companies[c].sql.exec("SELECT disabled_by FROM app ORDER BY name")].map((r: any) => !!r.disabled_by);

for (const [n, when] of [[1, "before"], [1, "after"], [2, "before"], [2, "after"]] as const)
  await groupTest(`payments with several apps, half moved, cut off ${when} old app ${n} is turned off: every app ends half, every old one off`, async (w) => {
    w.stubs.set("outFinishAll", async () => (noWayBack(w, "stripe_account"), { error: "busy" }));
    let calls = 0;
    let hung = false;
    w.stubs.set("outOff", async (id, a) => {
      if (hung || ++calls < n) return realStep(w, id, "outOff", a);
      if (when === "after") await realStep(w, id, "outOff", a);
      hung = true;
      return new Promise(() => {});
    });
    await untilHung(w, () => hung);
    const g = await runGroup(w, { stop: isHalf });
    assert.deepEqual(g.apps.map((x: any) => x.status), ["half", "half"]);
    assert.deepEqual(appsOff(w, "c1"), [true, true]);
    assert.deepEqual(appsOff(w, "c2"), [false, false]);
    for (const x of g.apps) assert.doesNotMatch(x.lastError, /began to use its Stripe account/, "its own old copies aren't left behind");
  });

await groupTest("payments with several apps, the account can go back but the domains can't: half moved with all of it there, an event the new copies had isn't sent again", async (w) => {
  eventThere(w, "evt_meanwhile");
  w.stubs.set("outFinishAll", async () => (noWayBack(w, "custom_domain"), { error: "busy" }));
  const g = await runGroup(w, { stop: isHalf });
  assert.deepEqual(g.apps.map((x: any) => x.status), ["half", "half"]);
  assert.deepEqual(sides(w), { accounts: "c2", domains: "c2", apps: "c1,c1" });
  await dueNow(w);
  for (const app of SHOPS) assert.deepEqual(await seenBy(w, "c2", app), ["evt_first", "evt_meanwhile"], app);
});

await groupTest("payments with several apps, put back while the answers about its events get lost: they are back all the same, each handled once", async (w, keys) => {
  eventThere(w, "evt_meanwhile");
  onceBusy(w, "outFinishAll");
  const batch = w.env.DB.batch;
  let lost = 0;
  w.env.DB.batch = async (list: any[]) => {
    const there = () => w.q("SELECT 1 FROM stripe_event WHERE company_id = 'c2'").length;
    const before = there();
    const r = await batch.call(w.env.DB, list);
    if (before && !there()) throw (lost++, new Error("D1_ERROR: Network connection lost."));
    return r;
  };
  const done = await runGroup(w);
  assert.ok(lost);
  assert.equal(done.status, "done", JSON.stringify(done));
  await dueNow(w);
  for (const app of SHOPS) assert.deepEqual(await seenBy(w, "c2", app), ["evt_first", "evt_meanwhile"], app);
  await allThere(w, keys);
});

await groupTest("payments with several apps, a lost dispute of an older payment around the switch counts in the new company", async (w) => {
  const o = { id: "du_1", object: "dispute", charge: "ch_old", currency: "eur", status: "lost", amount: 499 };
  w.db.prepare("INSERT INTO stripe_event (id, mode, type, company_id, payload, received_at, fanned_out) VALUES ('evt_du', 'live', 'charge.dispute.closed', 'c1', ?, ?, 1)").run(JSON.stringify({ id: "evt_du", type: "charge.dispute.closed", account: "acct_live1", data: { object: o } }), new Date().toISOString());
  assert.equal((await runGroup(w)).status, "done");
  assert.deepEqual(w.q("SELECT company_id, disputed_lost FROM stripe_charge WHERE charge_id = 'ch_old'"), [{ company_id: "c2", disputed_lost: 499 }]);
});

await groupTest("payments with several apps, half moved while the database fails for a moment: asked again, the account is never pulled back to apps that are off", async (w) => {
  let cut = false;
  w.stubs.set("outFinishAll", async () => (noWayBack(w, "custom_domain"), { error: "busy" }));
  const go = w.env.DB.batch;
  w.env.DB.batch = async (list: any[]) => {
    // The account is back, the domains can't be: its way there again fails once
    const job = [...w.companies.c1.sql.exec("SELECT state FROM app_move_job WHERE state LIKE '%\"half\":%'")][0];
    if (job && !cut) {
      cut = true;
      throw new Error("D1_ERROR: Network connection lost.");
    }
    return go.call(w.env.DB, list);
  };
  const g = await runGroup(w, { stop: isHalf });
  assert.ok(cut);
  assert.deepEqual(g.apps.map((x: any) => x.status), ["half", "half"]);
  assert.deepEqual(sides(w), { accounts: "c2", domains: "c2", apps: "c1,c1" });
  for (const x of g.apps) assert.doesNotMatch(x.lastError, /Not there/);
});

await groupTest("payments with several apps, half moved, the account couldn't follow and the step is cut off as that is written down: it stays there, an event handled once more at most by its own apps", async (w) => {
  eventThere(w, "evt_meanwhile");
  w.stubs.set("outFinishAll", async () => {
    noWayBack(w, "custom_domain");
    w.db.exec("CREATE TRIGGER IF NOT EXISTS no_go BEFORE UPDATE OF company_id ON stripe_account WHEN OLD.company_id = 'c1' BEGIN SELECT RAISE(ABORT, 'locked'); END");
    return { error: "busy" };
  });
  let hung = false;
  w.stubs.set("outOff", async (id, a) => {
    if (hung) return realStep(w, id, "outOff", a);
    hung = true;
    w.db.exec("DROP TRIGGER no_go");
    return new Promise(() => {});
  });
  await untilHung(w, () => hung);
  const g = await runGroup(w, { stop: isHalf });
  assert.deepEqual(g.apps.map((x: any) => x.status), ["half", "half"]);
  assert.equal(sides(w).accounts, "c1");
  assert.deepEqual([...new Set(statusOf(w, "evt_meanwhile").map((x: any) => x.company_id))], ["c1"]);
  await dueNow(w);
  for (const app of SHOPS) assert.deepEqual(await seenBy(w, "c2", app), ["evt_first", "evt_meanwhile"], app);
});

for (const shared of [false, true])
  await groupTest(`payments with several apps, half moved with the ${shared ? "sales on the founder's account" : "account"} left behind: the same call, also with an ending, says half and starts nothing (the new apps are live there)`, async (w) => {
    if (shared) await foundersWorld(w);
    assert.equal((await groupMove(w)).body.started, true);
    w.stubs.set("outFinishAll", async () => {
      noWayBack(w, "custom_domain");
      w.db.exec(
        shared
          ? "CREATE TRIGGER no_go BEFORE UPDATE OF moved_to ON stripe_shared_company WHEN NEW.moved_to = 'c2' BEGIN SELECT RAISE(ABORT, 'locked'); END"
          : "CREATE TRIGGER no_go BEFORE UPDATE OF company_id ON stripe_account WHEN OLD.company_id = 'c1' BEGIN SELECT RAISE(ABORT, 'locked'); END"
      );
      return { error: "busy" };
    });
    await runGroup(w, { stop: isHalf });
    w.stubs.delete("outFinishAll");
    w.db.exec("DROP TRIGGER IF EXISTS no_go");
    for (const n of SHOPS) w.companies.c1.apps.moveOut.release(n);
    if (shared) assert.equal(salesAt(w)[0].ended, 0, "still acme's");
    else assert.equal(accountsOf(w)[0].company_id, "c1");
    const jobs = jobsIn(w.companies.c1);
    for (const a of [{ dryRun: true }, {}, { as: "-x", dryRun: true }, { as: "-x" }]) {
      const r = await groupMove(w, a);
      assert.equal(r.body.status, "half", `${JSON.stringify(a)}: ${r.text}`);
      assert.match(r.body.next, /^Half moved/);
    }
    assert.equal(jobsIn(w.companies.c1), jobs);
    assert.deepEqual(w.companies.c2.apps.list("beta").map((x: any) => x.name).sort(), SHOPS);
  }, { start: false });

await groupTest("payments with several apps, half moved and the account can't follow at all: tried a few times, then the answer says it is still the old company's", async (w) => {
  w.stubs.set("outFinishAll", async () => {
    noWayBack(w, "custom_domain");
    w.db.exec("CREATE TRIGGER IF NOT EXISTS no_go BEFORE UPDATE OF company_id ON stripe_account WHEN OLD.company_id = 'c1' BEGIN SELECT RAISE(ABORT, 'locked'); END");
    return { error: "busy" };
  });
  eventThere(w, "evt_meanwhile");
  // The way back of its events fails the first time after that is decided
  const batch = w.env.DB.batch;
  let failed = 0;
  w.env.DB.batch = async (list: any[]) => {
    const there = () => w.q("SELECT 1 FROM stripe_event WHERE id = 'evt_meanwhile' AND company_id = 'c2'").length;
    if (failed || !there() || accountsOf(w)[0].company_id !== "c1" || !/stays/.test(JSON.stringify([...w.companies.c1.sql.exec("SELECT * FROM app_move_job")]))) return batch.call(w.env.DB, list);
    failed++;
    throw new Error("D1_ERROR: Network connection lost.");
  };
  const g = await runGroup(w, { stop: isHalf });
  assert.equal(sides(w).accounts, "c1");
  assert.equal(failed, 1);
  assert.deepEqual([...new Set(statusOf(w, "evt_meanwhile").map((x: any) => x.company_id))], ["c1"], "its events stay with it");
  for (const x of g.apps) {
    assert.match(x.lastError, /runs in beta and its domains point there/);
    assert.match(x.lastError, /Not there: the Stripe account \(still acme's\)/);
    assert.match(x.lastError, /new events from Stripe are handled again once one of them is on/);
    assert.match(x.lastError, /don't delete it while the account is there/);
  }
});

await groupTest("payments with several apps, half moved and where the account is can't be read for a while after it went: asked until it can, all in the new company", async (w) => {
  let blind = -1;
  const prepare = w.env.DB.prepare;
  // ... and once it can be read, the history's batch fails once: asked again too
  const batch = w.env.DB.batch;
  let failed = false;
  w.env.DB.batch = async (list: any[]) => {
    if (blind < 60 || failed || w.q("SELECT company_id FROM stripe_charge WHERE charge_id = 'ch_old'")[0].company_id !== "c1" || accountsOf(w)[0].company_id !== "c2") return batch.call(w.env.DB, list);
    failed = true;
    throw new Error("D1_ERROR: Network connection lost.");
  };
  w.env.DB.prepare = (sql: string) => {
    if (blind >= 0 && blind < 60 && /^\s*SELECT[^]*FROM stripe_account\b/i.test(sql)) throw (blind++, new Error("D1_ERROR: Network connection lost."));
    return prepare.call(w.env.DB, sql);
  };
  w.stubs.set("outFinishAll", async () => {
    noWayBack(w, "custom_domain");
    w.db.exec("CREATE TRIGGER IF NOT EXISTS no_back BEFORE UPDATE OF company_id ON stripe_account WHEN OLD.company_id = 'c2' BEGIN SELECT RAISE(ABORT, 'locked'); END");
    if (blind < 0) blind = 0;
    return { error: "busy" };
  });
  const g = await runGroup(w, { stop: isHalf });
  assert.equal(blind, 60);
  assert.ok(failed, "the history failed once after it");
  assert.deepEqual(g.apps.map((x: any) => x.status), ["half", "half"]);
  assert.equal(sides(w).accounts, "c2");
  for (const x of g.apps) assert.doesNotMatch(x.lastError, /the Stripe account \(/);
  assert.deepEqual(w.q("SELECT DISTINCT company_id FROM stripe_charge"), [{ company_id: "c2" }], "its history too");
});

const NINE = Array.from({ length: 9 }, (_, i) => `more${i + 3}`);
const placesOf = (w: ReturnType<typeof world>) => [...new Set([...SHOPS, ...NINE].map((n) => (w.companies.c1.apps.list("acme").some((x: any) => x.name === n) ? "c1" : "c2")))];
await groupTest("payments with 11 apps, refused once at the switch: all of it goes back, then all switch together; each app handles each of Stripe's events once", async (w) => {
  eventThere(w, "evt_meanwhile");
  let once = false;
  w.stubs.set("outFinishAll", async (id, a) => (once ? realStep(w, id, "outFinishAll", a) : ((once = true), { error: "busy" })));
  await runGroup(w, { stop: () => once && accountsOf(w).every((r) => r.company_id === "c1") });
  assert.deepEqual(placesOf(w), ["c1"]);
  const done = await runGroup(w);
  assert.equal(done.status, "done", JSON.stringify(done).slice(0, 600));
  assert.deepEqual(placesOf(w), ["c2"]);
  assert.equal(sides(w).accounts, "c2");
  await dueNow(w);
  for (const app of [...SHOPS, ...NINE]) assert.deepEqual(await seenBy(w, "c2", app), ["evt_first", "evt_meanwhile"], app);
}, { start: true, more: NINE });

/** A charge.* event, as Stripe's webhook stores and counts it */
const chargeEvent = (w: ReturnType<typeof world>, id: string, refunded: number, at = new Date().toISOString(), charge = "ch_old") => {
  const o = { id: charge, object: "charge", currency: "eur", status: "succeeded", paid: true, captured: true, amount: 499, amount_captured: 499, amount_refunded: refunded, created: 1_700_000_000 };
  const who = accountsOf(w)[0].company_id;
  w.db.prepare("INSERT INTO stripe_event (id, mode, type, company_id, payload, received_at, fanned_out) VALUES (?, 'live', 'charge.refunded', ?, ?, ?, 1)").run(id, who, JSON.stringify({ id, type: "charge.refunded", account: "acct_live1", data: { object: o } }), at);
};
const oldCharge = (w: ReturnType<typeof world>) =>
  w.db.exec("UPDATE stripe_charge SET refunded = 0, updated_at = '2026-01-01' WHERE charge_id = 'ch_old'");
const refundedOf = (w: ReturnType<typeof world>) => ({ ...(w.db.prepare("SELECT company_id, refunded FROM stripe_charge WHERE charge_id = 'ch_old'").get() as any) });

await groupTest("payments with several apps, a refund of an older payment while the account is there, then put back and cancelled: it counts in the old company", async (w) => {
  oldCharge(w);
  w.stubs.set("outFinishAll", async () => (w.q("SELECT 1 FROM stripe_event WHERE id = 'evt_refund'").length || chargeEvent(w, "evt_refund", 499), { error: "busy" }));
  await runGroup(w, { stop: () => accountsOf(w)[0].company_id === "c1" && w.q("SELECT company_id FROM stripe_event WHERE id = 'evt_refund'")[0]?.company_id === "c1" });
  assert.deepEqual(refundedOf(w), { company_id: "c1", refunded: 499 });
});

await groupTest("payments with several apps, refunds around the switch: counted also after many other events", async (w) => {
  oldCharge(w);
  for (let i = 0; i < 520; i++) chargeEvent(w, `evt_a${String(i).padStart(4, "0")}`, 0, undefined, `ch_n${i}`);
  chargeEvent(w, "evt_z", 499);
  const done = await runGroup(w);
  assert.equal(done.status, "done", JSON.stringify(done));
  assert.deepEqual(refundedOf(w), { company_id: "c2", refunded: 499 });
});

await groupTest("payments with several apps, a refund that failed since and Stripe doesn't answer about: the move ends all the same", async (w) => {
  oldCharge(w);
  chargeEvent(w, "evt_z", 499);
  w.db.prepare("INSERT INTO stripe_event (id, mode, type, company_id, payload, received_at, fanned_out) VALUES ('evt_failed', 'live', 'refund.failed', 'c1', ?, ?, 1)").run(JSON.stringify({ id: "evt_failed", type: "refund.failed", account: "acct_live1", data: { object: { object: "refund", charge: "ch_old" } } }), new Date().toISOString());
  const real = globalThis.fetch;
  let asked = 0;
  globalThis.fetch = (async (u: any, i: any) => (/\/v1\/charges\/ch_old/.test(String(u?.url ?? u)) ? (asked++, new Response(JSON.stringify({ error: { message: "No such charge" } }), { status: 404 })) : real(u, i))) as typeof fetch;
  try {
    const done = await runGroup(w);
    assert.equal(done.status, "done", JSON.stringify(done));
    assert.ok(asked > 0 && asked < 5, String(asked));
    assert.deepEqual(refundedOf(w), { company_id: "c2", refunded: 0 }, "not counted: that refund failed");
  } finally {
    globalThis.fetch = real;
  }
});

await groupTest("payments with several apps, a stopped move an earlier owner began: the new owner's cancel names none of its companies or accounts", async (w) => {
  w.stubs.set("inRestart", async () => ({ error: "no" }));
  await runGroup(w, { stop: (g) => g.apps.every((x: any) => x.status === "paused") });
  const job = groupOf(w).job;
  // Its progress by the job id, once the target can't be looked up by the founder any more
  w.db.exec("UPDATE company SET user_id = 'u2' WHERE id = 'c2'");
  const st = await w.move({ kind: "payments", name: "acme", to: "beta", job });
  assert.doesNotMatch(st.text, /to another company already/);
  w.db.exec("UPDATE company SET user_id = 'u2' WHERE id = 'c1'");
  for (const a of [{ cancel: true, dryRun: true }, { cancel: true }]) {
    const r = await w.move({ kind: "payments", name: "acme", to: "other", ...a }, "u2");
    assert.equal(r.error, false, r.text);
    assert.ok(!/acct_|"c2"|beta|"job"|"group"/.test(r.text), r.text);
  }
});

await groupTest("payments with several apps, the target being deleted at the switch: nothing switches", async (w, keys) => {
  let locked = false;
  w.stubs.set("outReady", async (id, a) => {
    if (!locked) {
      locked = true;
      w.db.exec("DELETE FROM daily_cap WHERE day = 'lock:c2'");
      w.db.prepare("INSERT INTO daily_cap (day, kind, n) VALUES ('lock:c2', 'delete x', ?)").run(Date.now());
    }
    return realStep(w, id, "outReady", a);
  });
  await runGroup(w, { stop: () => locked, each: () => { if (locked) assert.equal(sides(w).accounts, "c1"); } });
  assert.ok(locked);
  await allBack(w, keys);
});

await groupTest("payments with several apps: a stopped move goes on only by a call to the same company that takes the account along", async (w, keys) => {
  w.db.exec("UPDATE company SET user_id = 'u1' WHERE id = 'c3'");
  w.stubs.set("inRestart", async () => ({ error: "no" }));
  await runGroup(w, { stop: (g) => g.apps.every((x: any) => x.status === "paused") });
  w.stubs.delete("inRestart");
  const no = async (a: Record<string, unknown>, re: RegExp) => {
    const r = await w.move(a);
    assert.ok(r.error, r.text);
    assert.match(r.body.error, re);
    assert.deepEqual(groupOf(w).apps.map((x: any) => x.status), ["paused", "paused"]);
  };
  await no({ kind: "payments", name: "acme", to: "other" }, /is being moved to another company already, not to other/);
  await no({ name: "shop", to: "other", withDomains: true, withPayments: true }, /is being moved to another company already, not to other/);
  await no({ name: "shop", withDomains: true }, /takes acme's own Stripe account to beta with it: call again with withPayments: true/);
  await allBack(w, keys);
  assert.equal((await w.move({ name: "shop", withDomains: true, withPayments: true })).body.resumed, true);
  assert.equal((await runGroup(w)).status, "done");
  await allThere(w, keys);
});

await groupTest(
  "payments with several apps, refused while their callers' orders aren't settled; the target's admins are named",
  async (w) => {
    w.db.prepare("INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES ('c2', 'u2', 'admin', 'u1', '')").run();
    const dry = await groupMove(w, { dryRun: true });
    assert.equal(dry.error, false, dry.text);
    assert.match(dry.text, /beta has 1 admin besides the founder: they work with this live account from the switch/);
    w.env.APP_OPEN = {};
    w.db.prepare("INSERT INTO open_autopay_charge (id, payer_company_id, seller_company_id, app, caller_id, cents, currency, eur_cents, status, created_at) VALUES ('fkor_1', 'c3', 'c1', 'shop', 'o_x', 500, 'eur', 500, 'pending', ?)").run(new Date().toISOString());
    const r = await groupMove(w);
    assert.ok(r.error, r.text);
    assert.match(r.body.error, /^acme's payments can't move while its apps owe their callers: an order isn't settled yet/);
    assert.equal(jobsIn(w.companies.c1), 0);
  },
  { start: false }
);

await groupTest("payments with several apps, a refund of an older payment between the switch and the history's move counts in the new company", async (w) => {
  let sent = false;
  w.stubs.set("stripeMoved", async (id, a) => {
    const r = await realStep(w, id, "stripeMoved", a);
    if (!a.gone && !sent) {
      sent = true;
      const o = { id: "ch_old", object: "charge", status: "succeeded", currency: "eur", captured: true, amount: 499, amount_captured: 499, amount_refunded: 200, created: Math.floor(Date.now() / 1000) };
      const payload = JSON.stringify({ id: "evt_refund", object: "event", type: "charge.refunded", livemode: true, account: "acct_live1", created: o.created, data: { object: o } });
      const waits: Promise<unknown>[] = [];
      assert.equal((await handleConnectWebhook(new Request("https://openpolsia.com/webhooks/stripe-connect/live", { method: "POST", headers: { "stripe-signature": await stripeSignatureHeader(payload, WHSEC) }, body: payload }), w.env, "live", (p) => void waits.push(p))).status, 200);
      await Promise.allSettled(waits);
    }
    return r;
  });
  assert.equal((await runGroup(w)).status, "done");
  assert.ok(sent);
  assert.deepEqual(w.q("SELECT company_id, captured, refunded FROM stripe_charge WHERE charge_id = 'ch_old'"), [{ company_id: "c2", captured: 499, refunded: 200 }]);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
