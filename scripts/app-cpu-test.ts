// An app's own CPU limit (wrangler's limits.cpu_ms, app-serve.ts appLimits):
// who gets it (more than the default only a company that has paid, at most
// 10 s), that every way an app runs hands the same number to Cloudflare in
// both places (the sandbox's code and getEntrypoint: the lower one counts):
// a visit at the edge, testApp, a cron, a Durable Object, a class App, a
// queue; and that an app stopped at a limit says so in its log.
// Node enforces no CPU limit: these tests see what is asked for, and play
// Cloudflare's error. Run: node scripts/check.mjs app-wrangler
import assert from "node:assert/strict";
import { fakeCompany, edgeControlOf } from "./app-fakes";
import { AppEdge, appEdge, EDGE_LIMITS } from "../src/capabilities/hosting/app-edge";
import { appConfigOf, parseLimits } from "../src/capabilities/hosting/app-config";
import { APP_CPU_MAX_MS, APP_LIMITS, appLimits, plainStop } from "../src/capabilities/hosting/app-serve";
import { AppTail, cutOffs } from "../src/capabilities/hosting/app-tail";
import { forgetPaidAccounts } from "../src/platform/paid-limits";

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

const WORKER = `import { DurableObject } from "cloudflare:workers";
export class Room extends DurableObject {
  async fetch() { return new Response("room"); }
  async hello() { return "hi"; }
  async alarm() {}
  async later() { await this.ctx.storage.setAlarm(Date.now() + 60000); }
}
export default {
  async fetch(request, env) {
    const p = new URL(request.url).pathname;
    if (p === "/room") return env.ROOM.get(env.ROOM.idFromName("a")).fetch(request);
    if (p === "/rpc") return new Response(await env.ROOM.get(env.ROOM.idFromName("a")).hello());
    if (p === "/later") { await env.ROOM.get(env.ROOM.idFromName("a")).later(); return new Response("set"); }
    if (p === "/send") await env.JOBS.send({ a: 1 });
    return new Response("ok");
  },
  async scheduled() {},
  async queue() {}
};`;
const wrangler = (limits: unknown) =>
  JSON.stringify({
    main: "index.js",
    ...(limits === undefined ? {} : { limits }),
    durable_objects: { bindings: [{ name: "ROOM", class_name: "Room" }] },
    queues: { producers: [{ binding: "JOBS", queue: "jobs" }], consumers: [{ queue: "jobs", max_batch_timeout: 0 }] },
    triggers: { crons: ["0 3 * * *"] }
  });
const CLASS_APP = `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject { async fetch() { return new Response("class app"); } }`;
const STOPPED = "Worker exceeded CPU time limit.";

/** A company whose owner has paid or not (D1's answer), an edge, and the
 *  limits each run asked for. `stop(id)`: that sandbox's runs end with
 *  Cloudflare's error. */
function setup(o: { paid: boolean; stop?: (id: string) => boolean }) {
  forgetPaidAccounts();
  const c = fakeCompany();
  const inner = c.workerEnv.DB;
  c.workerEnv.DB = {
    prepare: (q: string) =>
      /SELECT user_id FROM "company"/.test(q)
        ? { bind: () => ({ first: async () => ({ user_id: "u1" }) }) }
        : /wallet_ledger p WHERE/.test(q)
          ? { bind: () => ({ first: async () => (o.paid ? { 1: 1 } : null) }) }
          : inner.prepare(q)
  };
  const runs: { id: string; cpuMs?: number }[] = [];
  const get = c.loader.get.bind(c.loader);
  c.loader.get = (id: string, code: () => any) => {
    const w = get(id, code);
    return {
      ...w,
      getEntrypoint: (_n: unknown, opts: any) => {
        runs.push({ id, cpuMs: opts?.limits?.cpuMs });
        if (o.stop?.(id)) return { fetch: async () => Promise.reject(new Error(STOPPED)) };
        return w.getEntrypoint();
      }
    };
  };
  let now = Date.now();
  const edge = new AppEdge({ now: () => now, control: () => edgeControlOf(c.apps), limits: { flushMs: 5 } });
  const pending: Promise<unknown>[] = [];
  const ctx: any = { waitUntil: (p: Promise<unknown>) => void pending.push(p), exports: { ...c.hosts.exports, AppGateway: () => ({}), AppTail: (x: any) => ({ tail: x.props }), AppFront: (x: any) => ({ fetch: (r: Request) => edge.front(r, c.workerEnv, ctx, x.props) }) } };
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
    await c.hosts.settle();
    await c.crons.settle();
    c.apps.flushLogs();
  };
  const visit = async (app: string, path = "/") => {
    const r = await edge.serve(new Request(`https://${app}--acme.openpolsia.app${path}`), c.workerEnv, ctx, { companyId: "c1", slug: "acme", app, env: "production", via: "app-host" });
    return { status: r.status, text: await r.text() };
  };
  const deploy = async (app: string, files: Record<string, string>) => {
    for (const [p, content] of Object.entries(files)) c.write(`apps/${app}/${p}`, content);
    const out = (await c.apps.deploy({ name: app, goLive: true }, "acme")) as any;
    assert.equal(out.error, undefined, String(out.error));
    return out;
  };
  const logs = (app: string) => JSON.stringify(c.apps.logs({ app, env: "production" }));
  return { c, runs, settle, visit, deploy, logs, edge, fresh: () => void (now += EDGE_LIMITS.staleMs + 1) };
}

/** Every sandbox loaded and every run so far: the limits asked for. */
const asked = (t: ReturnType<typeof setup>) => ({
  code: [...new Set(t.c.calls.map((x) => x.code.limits.cpuMs))],
  runs: [...new Set(t.runs.map((x) => x.cpuMs))],
  ids: [...new Set(t.c.calls.map((x) => / ?:cpu(\d+)/.exec(x.id)?.[1] || "default"))]
});

async function everyPath(t: ReturnType<typeof setup>) {
  const n = () => t.c.calls.length + t.runs.length;
  assert.equal((await t.visit("demo")).text, "ok");
  assert.equal((await t.visit("demo", "/room")).text, "room");
  assert.equal((await t.visit("demo", "/rpc")).text, "hi");
  assert.equal((await t.visit("demo", "/send")).text, "ok");
  await t.settle();
  let before = n();
  assert.equal(await (await t.c.apps.serve("demo", "preview", new Request("https://x.openpolsia.app/"))).response.text(), "ok");
  assert.ok(n() > before, "testApp's own sandbox");
  before = n();
  const cron = (await t.c.apps.runCronNow({ app: "demo", name: (t.c.apps.list("acme") as any[]).find((a) => a.name === "demo").crons[0].name, env: "production" })) as any;
  assert.equal(cron.ok, true, JSON.stringify(cron));
  assert.ok(n() > before, "the cron's run");
  // The queue's object, by its alarm
  const queue = [...t.c.hosts.hosts.keys()].find((k) => k.endsWith(":jobs"))!;
  await t.c.hosts.hosts.get(queue).alarm({ retryCount: 0 });
  assert.equal((await t.visit("klass")).text, "class app");
  await t.settle();
}

await test("limits.cpu_ms: read from wrangler.toml and wrangler.json, openpolsia.json wins, over 10,000 is 10,000 and said, anything else refused", () => {
  const of = (files: Record<string, string>, settings: any = null) => appConfigOf(new Map(Object.entries({ "index.js": "", ...files })), settings, { worker: true }) as any;
  assert.equal(of({ "wrangler.toml": "[limits]\ncpu_ms = 5000\n" }).config.cpuMs, 5000);
  assert.equal(of({ "wrangler.json": '{"limits":{"cpu_ms":200,"subrequests":50}}' }).config.cpuMs, 200);
  assert.equal(of({ "wrangler.json": '{"limits":{"cpu_ms":200}}' }, { limits: { cpu_ms: 3000 } }).config.cpuMs, 3000);
  assert.equal(of({ "wrangler.json": '{"limits":{"subrequests":50}}' }).config.cpuMs, undefined);
  const high = of({ "wrangler.json": '{"limits":{"cpu_ms":300000}}' });
  assert.equal(high.config.cpuMs, APP_CPU_MAX_MS);
  assert.match(high.notes.join(" "), /10000 is the most/);
  for (const bad of ["5000", 0, -1, 1.5, null]) assert.match((parseLimits({ cpu_ms: bad }, "wrangler.json") as any).error, /"limits" in wrangler.json is a table like/, String(bad));
  assert.match((parseLimits([], "wrangler.json") as any).error, /table like/);
  assert.equal(appLimits({ cpuMs: 60_000 }).cpuMs, APP_CPU_MAX_MS, "never past the most, whatever a record says");
});

await test("a company that has paid: 5,000 ms on every path, in the sandbox's code and its entrypoint: the edge (also behind the cache in front), testApp, a cron, objects (fetch, RPC), a queue, a class App", async () => {
  const t = setup({ paid: true });
  try {
    const out = await t.deploy("demo", { "index.js": WORKER, "wrangler.json": wrangler({ cpu_ms: 5000 }) });
    assert.match(out.config.cpu, /^Up to 5,000 ms of CPU time per request \(limits\.cpu_ms\)\.$/);
    await t.deploy("klass", { "index.js": CLASS_APP, "openpolsia.json": '{"limits":{"cpu_ms":5000}}' });
    await everyPath(t);
    // Behind the cache in front (a miss runs the app)
    await t.deploy("cached", { "index.js": WORKER, "wrangler.json": JSON.stringify({ main: "index.js", limits: { cpu_ms: 5000 }, cache: { enabled: true } }) });
    const before = t.runs.length;
    assert.equal((await t.visit("cached")).text, "ok");
    assert.equal(t.runs.length, before + 1);
    assert.deepEqual(asked(t), { code: [5000], runs: [5000], ids: ["5000"] });
  } finally {
    t.c.cleanup();
  }
});

await test("one that hasn't paid keeps 1,000 on every path, and deployApp says so; once it pays, a new sandbox has the 5,000 without a deploy", async () => {
  const o = { paid: false };
  const t = setup(o);
  try {
    const out = await t.deploy("demo", { "index.js": WORKER, "wrangler.json": wrangler({ cpu_ms: 5000 }) });
    assert.match(out.config.cpu, /but 1,000 for now: .*Paying \(a wallet top-up or the plan\) lifts this limit\./);
    await t.deploy("klass", { "index.js": CLASS_APP, "openpolsia.json": '{"limits":{"cpu_ms":5000}}' });
    await everyPath(t);
    assert.deepEqual(asked(t), { code: [1000], runs: [1000], ids: ["default"] });
    o.paid = true;
    forgetPaidAccounts();
    t.fresh();
    t.runs.length = 0;
    await t.visit("demo");
    assert.deepEqual(t.runs.map((r) => r.cpuMs), [5000]);
    // And back (a refund)
    o.paid = false;
    forgetPaidAccounts();
    t.fresh();
    t.runs.length = 0;
    await t.visit("demo");
    assert.deepEqual(t.runs.map((r) => r.cpuMs), [1000]);
  } finally {
    t.c.cleanup();
  }
});

await test("no limits.cpu_ms: 1,000 and the same sandbox id as before, paid or not, without asking whether it paid; a lower one counts for anyone", async () => {
  for (const paid of [true, false]) {
    const t = setup({ paid });
    let reads = 0;
    const prepare = t.c.workerEnv.DB.prepare;
    t.c.workerEnv.DB.prepare = (q: string) => (/wallet_ledger p WHERE/.test(q) && reads++, prepare(q));
    try {
      await t.deploy("demo", { "index.js": WORKER, "wrangler.json": wrangler(undefined) });
      await t.deploy("klass", { "index.js": CLASS_APP });
      await everyPath(t);
      assert.deepEqual(asked(t), { code: [APP_LIMITS.cpuMs], runs: [APP_LIMITS.cpuMs], ids: ["default"] });
      assert.equal(reads, 0);
      await t.deploy("low", { "index.js": WORKER, "wrangler.json": wrangler({ cpu_ms: 50 }) });
      t.runs.length = 0;
      await t.visit("low");
      assert.deepEqual(t.runs.map((r) => r.cpuMs), [50]);
    } finally {
      t.c.cleanup();
    }
  }
});

await test("a visit, testApp and a cron stopped at the CPU limit: the app's log says it in plain words, with the setting that raises it and Cloudflare's own line below", async () => {
  const t = setup({ paid: true, stop: () => true });
  try {
    await t.deploy("demo", { "index.js": WORKER, "wrangler.json": wrangler(undefined) });
    assert.equal((await t.visit("demo")).status, 500);
    await t.settle();
    const text = t.logs("demo");
    assert.match(text, /Stopped by the CPU limit: this run used more than 1,000 ms of CPU time\. \\\\?"limits\\\\?": \{\\\\?"cpu_ms\\\\?": 5000\} in wrangler\.json raises it \(up to 10000\) with the next deploy\./);
    assert.match(text, /Worker exceeded CPU time limit/);
    const own = await t.c.apps.serve("demo", "preview", new Request("https://x.openpolsia.app/"));
    assert.match(String(own.error), /Stopped by the CPU limit/);
    const cron = (await t.c.apps.runCronNow({ app: "demo", name: (t.c.apps.list("acme") as any[])[0].crons[0].name, env: "production" })) as any;
    assert.match(String(cron.error), /Stopped by the CPU limit/);
  } finally {
    t.c.cleanup();
  }
});

await test("the same words elsewhere: asked for but not paid, at the most, memory; the app's own errors stay as they are", () => {
  const say = (text: string, c = {}) => String((plainStop(new Error(text), c) as Error).message);
  assert.match(say(STOPPED, { cpuWaits: true }), /1,000 ms.*asks for more, which isn't on for this company yet\. Paying .* lifts this limit\.$/);
  assert.match(say(STOPPED, { cpuMs: 10_000 }), /10,000 ms.*the most an app can have/);
  assert.match(say(STOPPED, { cpuMs: 4000 }), /"cpu_ms": 8000/);
  assert.match(say("Durable Object exceeded its CPU time limit and was reset."), /Stopped by the CPU limit/);
  assert.match(say("Worker exceeded memory limit."), /128 MB\. This limit can't be raised/);
  assert.match(say("Durable Object's isolate exceeded its memory limit and was reset."), /128 MB/);
  const own = new Error("no such table: x");
  assert.equal(plainStop(own), own);
});

await test("an object's alarm (a queue's too) stopped at the limit: its log says so, and Cloudflare still retries it", async () => {
  const t = setup({ paid: true });
  try {
    await t.deploy("demo", { "index.js": WORKER, "wrangler.json": wrangler({ cpu_ms: 4000 }) });
    await t.visit("demo", "/later");
    await t.settle();
    const name = [...t.c.hosts.hosts.keys()].find((k) => k.endsWith(":Room:a"))!;
    const host = t.c.hosts.hosts.get(name);
    const start = host.start.bind(host);
    host.start = async (...a: any[]) => {
      await start(...a);
      return { __openpolsiaAlarm: async () => Promise.reject(new Error("Durable Object exceeded its CPU time limit and was reset.")) };
    };
    await assert.rejects(host.alarm({ retryCount: 0 }), /Stopped by the CPU limit/);
    await t.settle();
    assert.match(t.logs("demo"), /Room a: alarm: Stopped by the CPU limit: this run used more than 4,000 ms/);
    assert.match(JSON.stringify((t.c.apps.list("acme") as any[])[0]), /alarm: Stopped by the CPU limit: this run used more than 4,000 ms/);
  } finally {
    t.c.cleanup();
  }
});

await test("an answer cut off halfway: the visitor's request looked fine here, so the trace's outcome writes the line; a run stopped before its answer isn't said twice; its CPU is charged in full", async () => {
  const cut = { outcome: "exceededCpu", cpuTime: 3100, event: { request: {}, response: { status: 200 } } };
  assert.deepEqual(cutOffs([cut, { ...cut, event: { request: {} } }, { ...cut, outcome: "ok" }, { ...cut, outcome: "exceededMemory" }, { ...cut, durableObjectId: "x" }, null]), ["cpu", "memory"]);
  const reports: any[] = [];
  const tail = new (AppTail as any)();
  const pending: Promise<unknown>[] = [];
  tail.ctx = { props: { companyId: "c-tail", app: "demo", env: "production", cpuMs: 3000 }, waitUntil: (p: Promise<unknown>) => void pending.push(p) };
  tail.env = { COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ appEdgeReport: async (r: any) => (reports.push(JSON.parse(JSON.stringify(r))), {}) }) } };
  await tail.tail([cut]);
  await Promise.all(pending);
  const line = reports.flatMap((r) => r.logs)[0];
  assert.equal(line.app, "demo");
  assert.match(line.lines[0].text, /^Stopped by the CPU limit: this run used more than 3,000 ms/);
  assert.equal(reports.flatMap((r) => r.errors).length, 1);
  assert.equal(reports.flatMap((r) => r.usage).reduce((n, u) => n + (u.m.cpu_ms || 0), 0), 3100);
  void appEdge;
});

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
