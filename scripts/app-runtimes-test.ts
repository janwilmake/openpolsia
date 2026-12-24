// Tests for app runtimes (runtimes/index.ts; the rules at the top of
// app-runtime.ts): the frozen files are unchanged and RUNTIME_VERSION is
// frozen as app-runtime.ts builds it now; each frozen runtime's sandbox
// (with what the platform adds) is as recorded in runtimes/sandboxes.json,
// and the loader id follows it; a version keeps the runtime it was
// deployed with when the platform's current runtime moves on, a new deploy
// gets the current one, upgradeRuntime moves an app after its check (and
// keeps it when the check fails), an insecure runtime's versions move by
// themselves; and the basic app suite (fetch, scheduled, a queue, KV, a
// Durable Object class, alarms) runs on every kept runtime, the oldest
// first, against the current platform. The worker code really runs (Node
// imports the generated modules); the Worker Loader is a fake
// (scripts/app-fakes.ts).
// Run: npm run check:app-runtimes (scripts/check.mjs bundles this).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { fakeCompany } from "./app-fakes";
// @ts-ignore (plain JavaScript)
import { FILE_CASES, OPTION_CASES, notFrozen } from "./runtime-frozen.mjs";
import { RUNTIME_VERSION, WRAPPER_MODULE, RUNTIME_MODULE, KV_CLASS, QUEUE_CLASS, wrapperSource, runtimeModuleSource, cachesModuleSource, type WrapperOptions } from "../src/capabilities/hosting/app-runtime";
import { BASELINE_RUNTIME, FROZEN, FROZEN_SHA256, RUNTIMES, runtimeFor, runtimeOrder, type RuntimeBuild, type RuntimeRegistry } from "../src/capabilities/hosting/runtimes/index";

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

const DIR = join(process.cwd(), "src/capabilities/hosting/runtimes");
const SANDBOXES = join(DIR, "sandboxes.json");

// ---------- The registry ----------

await test("every frozen runtime is its file as frozen (SHA-256), names itself, and is in the registry; no other rNN.js lies around", () => {
  const files = readdirSync(DIR).filter((f) => /^r\d+\.js$/.test(f)).map((f) => f.slice(0, -3));
  assert.deepEqual(runtimeOrder(files), runtimeOrder(Object.keys(FROZEN_SHA256)), "runtimes/*.js and FROZEN_SHA256 list the same runtimes");
  assert.deepEqual(runtimeOrder(Object.keys(FROZEN)), runtimeOrder(Object.keys(FROZEN_SHA256)));
  for (const id of files) {
    const text = readFileSync(join(DIR, `${id}.js`), "utf8");
    assert.equal(createHash("sha256").update(text).digest("hex"), FROZEN_SHA256[id], `runtimes/${id}.js was edited: a released runtime never changes (cut a new one: bump RUNTIME_VERSION, npm run runtime:freeze)`);
    assert.equal(FROZEN[id].RUNTIME_VERSION, id);
  }
  assert.equal(BASELINE_RUNTIME, runtimeOrder(files)[0], "the baseline (versions without a runtime) is the oldest kept one");
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(SANDBOXES, "utf8"))).filter((id) => !files.includes(id)), [], "sandboxes.json has no retired runtime");
  assert.ok(!RUNTIMES.insecure[RUNTIMES.current], "the current runtime isn't insecure");
});

await test("RUNTIME_VERSION is frozen, and app-runtime.ts builds exactly its frozen file (else: bump RUNTIME_VERSION and npm run runtime:freeze)", () => {
  const source = { RUNTIME_VERSION, wrapperSource, runtimeModuleSource, cachesModuleSource };
  assert.equal(notFrozen(source, FROZEN), null);
  // And it says so when not (a production build stops on it)
  assert.match(notFrozen({ ...source, RUNTIME_VERSION: "r999" }, FROZEN), /r999 isn't frozen yet/);
  assert.match(notFrozen(source, { ...FROZEN, r999: FROZEN[RUNTIME_VERSION] }), /the newest frozen runtime is r999/);
  for (const part of ["wrapperSource", "runtimeModuleSource", "cachesModuleSource"] as const) assert.match(notFrozen({ ...source, [part]: (x: any) => (source[part] as any)(x) + " " }, FROZEN), /Bump RUNTIME_VERSION/);
});

await test("the cases it is compared on have every piece of the sandbox's code (the *_JS strings of app-runtime.ts)", async () => {
  const hosting = join(process.cwd(), "src/capabilities/hosting");
  const names: string[] = [];
  const contents = readFileSync(join(hosting, "app-runtime.ts"), "utf8").replace(/^((?:export )?const (\w+_JS) = (?:String\.raw)?`)/gm, (_, start, name) => (names.push(name), `${start}/*piece ${name}*/`));
  assert.ok(names.length >= 15, String(names));
  const out = await build({ stdin: { contents, resolveDir: hosting, loader: "ts" }, bundle: true, format: "esm", platform: "node", write: false });
  const m = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].contents).toString("base64"));
  const all = [...OPTION_CASES.map((o: WrapperOptions) => m.wrapperSource(o)), ...FILE_CASES.map((f) => m.runtimeModuleSource(f))].join("\n");
  assert.deepEqual(names.filter((n) => !all.includes(`/*piece ${n}*/`)), []);
});

await test("the production build: the same runtimes, built byte for byte the same, without app-runtime.ts", async () => {
  const out = await build({ entryPoints: ["src/capabilities/hosting/runtimes/index.ts"], define: JSON.parse(readFileSync("wrangler.json", "utf8")).env.prod.define, bundle: true, format: "esm", platform: "node", minify: true, write: false, metafile: true });
  assert.deepEqual(Object.keys(out.metafile.inputs).filter((f) => f.endsWith("/app-runtime.ts") && Object.values(out.metafile.outputs)[0].inputs[f]), []);
  const prod = (await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].contents).toString("base64"))).RUNTIMES as RuntimeRegistry;
  assert.deepEqual([prod.current, prod.baseline, Object.keys(prod.builds), prod.insecure], [RUNTIMES.current, RUNTIMES.baseline, Object.keys(RUNTIMES.builds), RUNTIMES.insecure]);
  for (const [id, b] of Object.entries(prod.builds)) {
    const file = await import("data:text/javascript;base64," + readFileSync(join(DIR, `${id}.js`)).toString("base64"));
    assert.equal(createHash("sha256").update(readFileSync(join(DIR, `${id}.js`))).digest("hex"), FROZEN_SHA256[id]);
    for (const o of OPTION_CASES) assert.equal(b.wrapperSource(o), file.wrapperSource(o), id);
    for (const f of FILE_CASES) assert.equal(b.runtimeModuleSource(f), file.runtimeModuleSource(f), id);
    assert.equal(b.cachesModuleSource(), file.cachesModuleSource(), id);
  }
});

await test("runtimeFor: its own runtime; NULL is the baseline; an insecure, retired or unknown one runs on the current, saying why", () => {
  const b = FROZEN[RUNTIME_VERSION];
  const reg: RuntimeRegistry = { current: "r3", baseline: "r1", builds: { r1: b, r2: b, r3: b }, insecure: { r2: "hole" } };
  assert.deepEqual(pick(runtimeFor(reg, "r1")), { id: "r1" });
  assert.deepEqual(pick(runtimeFor(reg, null)), { id: "r1" });
  assert.deepEqual(pick(runtimeFor(reg, "r2")), { id: "r3", moved: "insecure", from: "r2" });
  assert.deepEqual(pick(runtimeFor(reg, "r0")), { id: "r3", moved: "retired", from: "r0" });
  assert.deepEqual(pick(runtimeFor(reg, "r10")), { id: "r3", moved: "unknown", from: "r10" }, "newer than the current: a platform rollback");
  assert.deepEqual(pick(runtimeFor(reg, "x")), { id: "r3", moved: "unknown", from: "x" });
  assert.deepEqual(pick(runtimeFor(RUNTIMES, "r18")), { id: RUNTIMES.current, moved: "retired", from: "r18" });
  assert.deepEqual(runtimeOrder(["r18", "r9", "r100"]), ["r9", "r18", "r100"]);
});
function pick(r: { id: string; moved?: string; from?: string }) {
  return { id: r.id, ...(r.moved ? { moved: r.moved, from: r.from } : {}) };
}

// ---------- Pinning, deploys, upgrades, insecure ----------

/** A runtime: the current one's code with a mark in both modules (so a
 *  test sees which ran); `broken`: every request answers 500. */
function marked(mark: string, broken = false): RuntimeBuild {
  const base = FROZEN[RUNTIME_VERSION];
  return {
    RUNTIME_VERSION: mark,
    wrapperSource: (o) =>
      broken
        ? `export default { async fetch() { return new Response("broken", { status: 500 }); } };\n// runtime ${mark}\n`
        : base.wrapperSource(o) + `\n// runtime ${mark}\n`,
    runtimeModuleSource: (f) => base.runtimeModuleSource(f) + `\n// runtime ${mark}\n`,
    cachesModuleSource: base.cachesModuleSource
  };
}

const SITE = `export default { async fetch(request) { return new Response("v1 " + new URL(request.url).pathname); } };`;

async function company(reg: RuntimeRegistry) {
  const c = fakeCompany({ runtimes: reg });
  const apps = c.apps as any;
  const deploy = async (index: string, goLive = false) => {
    c.write("apps/demo/index.js", index);
    const out = (await c.apps.deploy({ name: "demo", goLive }, "acme")) as any;
    assert.equal(out.error, undefined, String(out.error));
    return out;
  };
  const get = async (env: "preview" | "production", path = "/") => {
    const r = await c.apps.serve("demo", env, new Request(`https://demo--acme.openpolsia.app${path}`));
    return { status: r.response.status, text: await r.response.text() };
  };
  /** The runtime stored with the app environment's version */
  const stored = (env: "preview" | "production") => {
    const a = apps.app("demo");
    return apps.version(env === "preview" ? a.preview_version : a.production_version)?.runtime ?? null;
  };
  /** The wrapper the environment's version loads now */
  const wrapper = async (env: "preview" | "production") => {
    const a = apps.app("demo");
    const code = await c.apps.edgeCode("demo", env, env === "preview" ? a.preview_version : a.production_version);
    return String(code.modules[WRAPPER_MODULE].js);
  };
  const loaderId = async (env: "preview" | "production") => (await c.apps.record("demo", env)).version!.loaderId!;
  return { c, apps, deploy, get, stored, wrapper, loaderId };
}

await test("a version deployed on runtime A keeps running on A after the platform's current runtime becomes B; a new deploy gets B, promote carries it live, rollback goes back to A", async () => {
  const reg: RuntimeRegistry = { current: "rA", baseline: "rA", builds: { rA: marked("A") }, insecure: {} };
  const t = await company(reg);
  try {
    const first = await t.deploy(SITE, true);
    assert.equal(first.version.runtime, "rA");
    assert.deepEqual([t.stored("preview"), t.stored("production")], ["rA", "rA"]);
    assert.match(await t.wrapper("production"), /\/\/ runtime A\n$/);
    assert.match(await t.loaderId("production"), /:rA(:|$)/);
    // A platform deploy: B is current
    reg.builds.rB = marked("B");
    reg.current = "rB";
    t.c.apps.recordsChanged();
    assert.equal((await t.get("production")).text, "v1 /");
    assert.match(await t.wrapper("production"), /\/\/ runtime A\n$/, "live still loads A");
    assert.match(await t.loaderId("production"), /:rA(:|$)/);
    assert.match(await t.wrapper("preview"), /\/\/ runtime A\n$/, "the preview too");
    // The same files again: not "unchanged", a new preview on B
    const again = await t.deploy(SITE);
    assert.notEqual(again.unchanged, true);
    assert.equal(again.version.runtime, "rB");
    assert.match(await t.wrapper("preview"), /\/\/ runtime B\n$/);
    assert.match(await t.wrapper("production"), /\/\/ runtime A\n$/, "live waits for promote");
    // A changed app: B as well; promote puts B live
    await t.deploy(SITE.replace("v1", "v2"));
    assert.equal(t.stored("preview"), "rB");
    assert.equal((t.c.apps.promote("demo", "acme") as any).live, true);
    assert.equal(t.stored("production"), "rB");
    assert.equal((await t.get("production")).text, "v2 /");
    assert.match(await t.loaderId("production"), /:rB(:|$)/);
    // Rollback: the earlier live version, on its own runtime
    assert.equal((t.c.apps.rollback("demo", "acme") as any).error, undefined);
    assert.equal(t.stored("production"), "rA");
    assert.equal((await t.get("production")).text, "v1 /");
  } finally {
    t.c.cleanup();
  }
});

await test("versions from before runtimes were recorded (NULL) run on the baseline", async () => {
  const reg: RuntimeRegistry = { current: "rA", baseline: "rA", builds: { rA: marked("A") }, insecure: {} };
  const t = await company(reg);
  try {
    await t.deploy(SITE, true);
    t.c.sql.exec("UPDATE app_version SET runtime = NULL");
    reg.builds.rB = marked("B");
    reg.current = "rB";
    t.c.apps.recordsChanged();
    assert.match(await t.wrapper("production"), /\/\/ runtime A\n$/);
    assert.match(await t.loaderId("production"), /:rA(:|$)/);
    assert.equal((await t.get("production")).text, "v1 /");
    const n = await t.c.apps.settleRuntimes();
    assert.deepEqual(n, { runtimes: { rA: 2 }, moved: {} }, "counted as the baseline, left as they are");
  } finally {
    t.c.cleanup();
  }
});

await test("upgradeRuntime: the preview is checked on A and on B, then moves; live (that preview's) goes live again on B; rollback goes back to A; up to date after", async () => {
  const reg: RuntimeRegistry = { current: "rA", baseline: "rA", builds: { rA: marked("A") }, insecure: {} };
  const t = await company(reg);
  try {
    await t.deploy(SITE, true);
    reg.builds.rB = marked("B");
    reg.current = "rB";
    const out = (await t.c.apps.upgradeRuntime("demo", { paths: ["/", "/x"] })) as any;
    assert.equal(out.error, undefined, JSON.stringify(out));
    assert.deepEqual(out.check, [{ path: "/", status: 200 }, { path: "/x", status: 200 }]);
    assert.deepEqual([out.preview, out.live], [{ from: "rA", to: "rB" }, { from: "rA", to: "rB" }]);
    assert.deepEqual([t.stored("preview"), t.stored("production")], ["rB", "rB"]);
    assert.match(await t.wrapper("production"), /\/\/ runtime B\n$/);
    assert.equal((await t.get("production")).text, "v1 /");
    assert.equal((await t.c.apps.upgradeRuntime("demo")).upToDate, true);
    t.c.apps.rollback("demo", "acme");
    assert.equal(t.stored("production"), "rA", "rollbackApp undoes an upgrade");
  } finally {
    t.c.cleanup();
  }
});

await test("upgradeRuntime after a rollback: a preview already on the current runtime is checked again from live's runtime before live moves; a turned-off app isn't moved", async () => {
  const reg: RuntimeRegistry = { current: "rA", baseline: "rA", builds: { rA: marked("A") }, insecure: {} };
  const t = await company(reg);
  try {
    await t.deploy(SITE, true);
    reg.builds.rB = marked("B");
    reg.current = "rB";
    assert.equal((await t.c.apps.upgradeRuntime("demo")).error, undefined);
    t.c.apps.rollback("demo", "acme");
    assert.deepEqual([t.stored("preview"), t.stored("production")], ["rB", "rA"]);
    // The current runtime C breaks this app, and the preview is already on
    // it (as after the upgrade and rollback above): the check catches it
    reg.builds.rC = marked("C", true);
    reg.current = "rC";
    t.c.sql.exec("UPDATE app_version SET runtime = 'rC' WHERE env = 'preview'");
    const bad = (await t.c.apps.upgradeRuntime("demo")) as any;
    assert.match(bad.error, /On rC the preview answers differently than on rA, so demo stays as it was\. Live stays on rA\./);
    assert.deepEqual([bad.before[0].status, bad.after[0].status], [200, 500]);
    assert.deepEqual([t.stored("preview"), t.stored("production")], ["rC", "rA"]);
    // With a current runtime that works: checked again (A, then D), then live moves
    reg.builds.rD = marked("D");
    reg.current = "rD";
    t.c.sql.exec("UPDATE app_version SET runtime = 'rD' WHERE env = 'preview'");
    const ok = (await t.c.apps.upgradeRuntime("demo")) as any;
    assert.equal(ok.error, undefined, JSON.stringify(ok));
    assert.deepEqual(ok.check, [{ path: "/", status: 200 }]);
    assert.equal(ok.preview, undefined);
    assert.deepEqual(ok.live, { from: "rA", to: "rD" });
    assert.equal(t.stored("production"), "rD");
    // Turned off: refused, as promote refuses
    t.c.apps.rollback("demo", "acme");
    assert.equal(t.stored("production"), "rB", "the live version before (the first upgrade's)");
    t.c.apps.setDisabled("demo", true);
    assert.match((await t.c.apps.upgradeRuntime("demo")).error as string, /demo was turned off by OpenPolsia, so its runtime isn't moved/);
    assert.equal(t.stored("production"), "rB");
  } finally {
    t.c.cleanup();
  }
});

await test("upgradeRuntime: a check that answers differently on B keeps the app on A; live other than the preview moves only with force", async () => {
  const reg: RuntimeRegistry = { current: "rA", baseline: "rA", builds: { rA: marked("A"), rBad: marked("Bad", true) }, insecure: {} };
  const t = await company(reg);
  try {
    await t.deploy(SITE, true);
    t.c.sql.exec("UPDATE app_version SET runtime = NULL WHERE env = 'preview'");
    reg.current = "rBad";
    const bad = (await t.c.apps.upgradeRuntime("demo")) as any;
    assert.match(bad.error, /On rBad the preview answers differently than on rA, so demo stays as it was/);
    assert.deepEqual([bad.before[0].status, bad.after[0].status], [200, 500]);
    assert.deepEqual([t.stored("preview"), t.stored("production")], [null, "rA"], "the preview's own value is back");
    assert.equal((await t.get("preview")).text, "v1 /");
    // Live with other files than the preview
    reg.current = "rA";
    reg.builds.rB = marked("B");
    await t.deploy(SITE.replace("v1", "v2"));
    reg.current = "rB";
    const partly = (await t.c.apps.upgradeRuntime("demo")) as any;
    assert.deepEqual(partly.preview, { from: "rA", to: "rB" });
    assert.match(partly.error, /Live isn't the current preview, so it wasn't checked and stays on rA/);
    assert.equal(t.stored("production"), "rA");
    const forced = (await t.c.apps.upgradeRuntime("demo", { force: true })) as any;
    assert.deepEqual(forced.live, { from: "rA", to: "rB" });
    assert.equal(t.stored("production"), "rB");
    assert.equal((await t.get("production")).text, "v1 /", "live keeps its own files");
  } finally {
    t.c.cleanup();
  }
});

await test("an insecure runtime: its versions run on the current one at once, and are moved in the table with a log line", async () => {
  const reg: RuntimeRegistry = { current: "rA", baseline: "rA", builds: { rA: marked("A") }, insecure: {} };
  const t = await company(reg);
  const warned: string[] = [];
  const realWarn = console.warn;
  try {
    await t.deploy(SITE, true);
    reg.builds.rB = marked("B");
    reg.current = "rB";
    reg.insecure.rA = "the query rollback can be skipped";
    t.c.apps.recordsChanged();
    (t.c.apps as any).runtimesSettled = false; // a new DO instance after the platform deploy
    console.warn = (...a: unknown[]) => void warned.push(a.join(" "));
    assert.match(await t.wrapper("production"), /\/\/ runtime B\n$/, "B before anything was written");
    assert.equal(t.stored("production"), "rA");
    // The first record moves the rows
    assert.match(await t.loaderId("production"), /:rB(:|$)/);
    assert.deepEqual([t.stored("preview"), t.stored("production")], ["rB", "rB"]);
    assert.ok(warned.some((l) => /runtime rA is insecure \(the query rollback can be skipped\): 2 versions of company c1 moved to rB/.test(l)), warned.join("\n"));
    assert.equal((await t.get("production")).text, "v1 /");
    assert.deepEqual(await t.c.apps.settleRuntimes(), { runtimes: { rB: 2 }, moved: {} });
    // A runtime never released here (a platform rollback): the same, louder
    t.c.sql.exec("UPDATE app_version SET runtime = 'r99' WHERE env = 'preview'");
    const errors: string[] = [];
    const realError = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(" "));
    try {
      assert.deepEqual((await t.c.apps.settleRuntimes()).moved, { r99: 1 });
    } finally {
      console.error = realError;
    }
    assert.ok(errors.some((l) => /runtime r99 isn't known here: 1 versions of company c1 moved to rB/.test(l)));
  } finally {
    console.warn = realWarn;
    t.c.cleanup();
  }
});

await test("retired runtimes: before a company's rows are moved every way in runs on the current one, in the same sandbox as after; moved once, with one quiet line for all of them", async () => {
  const reg: RuntimeRegistry = { current: "r3", baseline: "r3", builds: { r3: marked("three") }, insecure: {} };
  const t = await company(reg);
  const logs: string[] = [];
  const loud: string[] = [];
  const real = { log: console.log, warn: console.warn, error: console.error };
  try {
    const app = `export default { async fetch(request) { return new Response("v1 " + new URL(request.url).pathname); }, async scheduled() {} };`;
    t.c.write("apps/demo/openpolsia.json", JSON.stringify({ crons: [{ name: "tick", schedule: "0 9 * * 1" }] }));
    for (const n of [1, 2, 3]) {
      await t.deploy(app.replace("v1", `v${n}`), true);
      // Seconds apart (rollback goes by created_at)
      t.c.sql.exec("UPDATE app_version SET created_at = ? WHERE created_at > '2026-01-02'", `2026-01-01T00:00:0${n}.000Z`);
    }
    const fresh = await t.loaderId("production");
    // As left by the platform before: live on r2, the preview on r1, older ones on r1 and r2, one from before runtimes
    const ids = (env: string) => ([...t.c.sql.exec("SELECT id FROM app_version WHERE env = ? ORDER BY created_at", env)] as { id: string }[]).map((r) => r.id);
    t.c.sql.exec("UPDATE app_version SET runtime = 'r1' WHERE env = 'preview'");
    t.c.sql.exec("UPDATE app_version SET runtime = 'r2' WHERE env = 'production'");
    t.c.sql.exec("UPDATE app_version SET runtime = NULL WHERE id = ?", ids("production")[0]);
    const moves = `${ids("preview").length} on r1, 2 on r2`;
    const redeploy = (settled: boolean) => {
      t.apps.runtimesSettled = settled;
      t.apps.shapes.clear();
      t.c.apps.recordsChanged();
    };
    // (settled held back: nothing moves the rows yet)
    redeploy(true);
    console.log = (...a: unknown[]) => void logs.push(a.join(" "));
    console.warn = console.error = (...a: unknown[]) => void loud.push(a.join(" "));
    // The code, visits, a cron, a deploy of the same files, an upgrade
    assert.match(await t.wrapper("production"), /\/\/ runtime three\n$/);
    assert.equal(((await t.c.apps.runCronNow({ app: "demo", name: "tick", env: "production" })) as any).ok, true);
    assert.equal((await t.deploy(app.replace("v1", "v3"))).unchanged, true, "no new preview");
    assert.equal((await t.c.apps.upgradeRuntime("demo")).upToDate, true);
    assert.equal(await t.loaderId("production"), fresh);
    assert.equal((await t.get("production")).text, "v3 /");
    assert.deepEqual([t.stored("preview"), t.stored("production")], ["r1", "r2"], "not moved yet");
    assert.deepEqual(logs.filter((l) => /retired/.test(l)), []);
    const rows = () => [...t.c.sql.exec("SELECT COALESCE(runtime, 'none') AS r, COUNT(*) AS n FROM app_version GROUP BY runtime ORDER BY r")].map((r: any) => `${r.n} ${r.r}`);
    redeploy(false);
    // The first record moves them; live and the preview answer, in the sandbox a new deploy has
    assert.equal(await t.loaderId("production"), fresh);
    assert.equal((await t.get("production")).text, "v3 /");
    assert.equal((await t.get("preview")).text, "v3 /");
    assert.ok(!rows().some((r) => / r[12]$/.test(r)), rows().join());
    const lines = () => logs.filter((l) => /retired/.test(l));
    assert.equal(lines().length, 1, lines().join("\n"));
    assert.equal(lines()[0], `apps: company c1: versions on retired runtimes moved to r3: ${moves}`);
    // The next instance: nothing left to move or say
    redeploy(false);
    assert.equal(await t.loaderId("production"), fresh);
    assert.equal(lines().length, 1);
    // Back to the live versions before, the one without a runtime too
    t.c.apps.rollback("demo", "acme");
    assert.equal((await t.get("production")).text, "v2 /");
    t.c.apps.rollback("demo", "acme");
    assert.equal(t.stored("production"), null);
    assert.equal((await t.get("production")).text, "v1 /");
    assert.deepEqual(loud, []);
  } finally {
    Object.assign(console, real);
    t.c.cleanup();
  }
});

// ---------- What the platform builds into a pinned version's sandbox ----------
// The wrapper's options (exportedClasses), the helper module's files
// (servableFiles, isServerModule, isPrivateFile) and APP_COMPAT_DATE come
// from the platform, outside rNN.js: hashed into the loader id
// (sandboxShape), and recorded per frozen runtime in runtimes/sandboxes.json.

await test("an app stored on r34 (live) or r43 (preview), retired in one go, runs on the current runtime (r44 and on): the same code and loader id as a new deploy; its rows move with one quiet line", async () => {
  assert.ok(runtimeOrder(["r44", RUNTIMES.current])[0] === "r44" && !("r43" in RUNTIMES.builds) && !("r34" in RUNTIMES.builds));
  for (const id of ["r34", "r43", "r1"]) assert.deepEqual(pick(runtimeFor(RUNTIMES, id)), { id: RUNTIMES.current, moved: "retired", from: id });
  assert.equal(runtimeFor(RUNTIMES, null).id, BASELINE_RUNTIME);
  const t = await company(RUNTIMES);
  const logs: string[] = [];
  const loud: string[] = [];
  const real = { log: console.log, warn: console.warn, error: console.error };
  try {
    await t.deploy(SITE, true);
    const fresh = await t.loaderId("production");
    const wrapper = await t.wrapper("production");
    t.c.sql.exec("UPDATE app_version SET runtime = 'r34' WHERE env = 'production'");
    t.c.sql.exec("UPDATE app_version SET runtime = 'r43' WHERE env = 'preview'");
    t.apps.runtimesSettled = false; // a new DO instance after the platform deploy
    t.apps.shapes.clear();
    t.c.apps.recordsChanged();
    console.log = (...a: unknown[]) => void logs.push(a.join(" "));
    console.warn = console.error = (...a: unknown[]) => void loud.push(a.join(" "));
    assert.equal(await t.loaderId("production"), fresh);
    assert.equal(await t.wrapper("production"), wrapper);
    assert.equal((await t.get("production")).text, "v1 /");
    assert.equal((await t.get("preview")).text, "v1 /");
    assert.deepEqual([t.stored("preview"), t.stored("production")], [RUNTIMES.current, RUNTIMES.current]);
    assert.deepEqual(logs.filter((l) => /runtime/.test(l)), [`apps: company c1: versions on retired runtimes moved to ${RUNTIMES.current}: 1 on r34, 1 on r43`]);
    assert.deepEqual(loud, [], "no warning or error");
  } finally {
    Object.assign(console, real);
    t.c.cleanup();
  }
});

await test("the loader id hashes what the platform builds into the sandbox: the same build keeps the id, another build under the same runtime gets another", async () => {
  const reg: RuntimeRegistry = { current: "rA", baseline: "rA", builds: { rA: marked("A") }, insecure: {} };
  const t = await company(reg);
  // A platform deploy: a new isolate, nothing memoized
  const redeploy = () => {
    t.apps.shapes.clear();
    t.c.apps.recordsChanged();
  };
  try {
    await t.deploy(`import { serveFiles } from "./__openpolsia.js";\n${SITE}`, true);
    const first = await t.loaderId("production");
    assert.match(first, /:rA:k[0-9a-f]{16}(:|$)/);
    redeploy();
    assert.equal(await t.loaderId("production"), first, "nothing changed: no cold start");
    // The same runtime id, another wrapper (as a platform change to exportedClasses would make)
    reg.builds.rA = { ...marked("A"), wrapperSource: (o) => marked("A").wrapperSource(o) + "//x\n" };
    redeploy();
    const wrapperMoved = await t.loaderId("production");
    assert.notEqual(wrapperMoved, first);
    assert.equal(wrapperMoved.replace(/:k[0-9a-f]+/, ""), first.replace(/:k[0-9a-f]+/, ""), "only the shape differs");
    // Another helper module (as a change to servableFiles would make)
    reg.builds.rA = { ...marked("A"), runtimeModuleSource: (f) => marked("A").runtimeModuleSource({ ...f, "extra.txt": "x" }) };
    redeploy();
    const helperMoved = await t.loaderId("production");
    assert.ok(![first, wrapperMoved].includes(helperMoved));
    assert.equal((await t.get("production")).text, "v1 /");
  } finally {
    t.c.cleanup();
  }
});

/** The basic suite's bindings (below), also a fixture's */
const SUITE_TOML_BINDINGS = `[[kv_namespaces]]
binding = "KV"
[[durable_objects.bindings]]
name = "COUNTER"
class_name = "Counter"
[[queues.producers]]
binding = "JOBS"
queue = "jobs"
[[queues.consumers]]
queue = "jobs"
max_batch_timeout = 0
[triggers]
crons = ["0 9 * * *"]
`;

/** Versions that reach what the platform decides: classes (export class,
 *  export { X as Y }, App), the helper module's files (pages, a browser
 *  script, a module, images, private files), an assets folder with its
 *  server modules, Durable Object, KV, D1 and queue bindings. */
const SHAPE_FIXTURES: Record<string, Record<string, string>> = {
  helper: {
    "index.js": `import { DurableObject } from "cloudflare:workers";
import { serveFiles } from "./__openpolsia.js";
import { x } from "./lib.mjs";
export class Room extends DurableObject { async hi() { return "hi" + x; } }
class Hall extends DurableObject {}
export { Hall as Lobby };
export default { async fetch(request) { return serveFiles(request); } };`,
    "lib.mjs": "export const x = 1;\n",
    "util.js": "export function y() { return 2; }\n",
    "app.js": 'document.title = "x";\n',
    "index.html": "<h1>hi</h1>",
    "about/index.html": "<h1>about</h1>",
    "style.css": "a{}",
    "data.json": '{"a":1}',
    "notes.md": "# notes",
    "logo.svg": "<svg></svg>",
    "photo.png": "png",
    "openpolsia.json": "{}",
    "tsconfig.json": "{ // comment\n}"
  },
  app: {
    "index.js": `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject { async fetch() { return new Response("app"); } }
export class Counter extends DurableObject {}`,
    "page.html": "<p>x</p>"
  },
  wrangler: {
    "wrangler.toml": `name = "w"
main = "src/index.js"
[assets]
directory = "./public"
binding = "ASSETS"
${SUITE_TOML_BINDINGS}
[[d1_databases]]
binding = "DB"
database_name = "w-db"
database_id = "11111111-2222-3333-4444-555555555555"
`,
    "src/index.js": `import { DurableObject } from "cloudflare:workers";
import { two } from "./util.js";
export class Counter extends DurableObject {}
export default { async fetch(request, env) { return env.ASSETS.fetch(request); }, async queue() {}, async scheduled() {} };`,
    "src/util.js": "export const two = 2;\n",
    "public/index.html": "<h1>w</h1>",
    "public/app.js": 'import { z } from "./z.js";\nconsole.log(z);\n',
    "public/z.js": "export const z = 1;\n"
  }
};

/** What of a sandbox a frozen runtime's versions must keep: no version ids */
function shapeOf(code: { compatibilityDate: string; mainModule: string; modules: Record<string, any>; assets?: Record<string, unknown> }) {
  const sha = (t: string) => createHash("sha256").update(t).digest("hex");
  const js = (p: string) => (code.modules[p] ? sha(String(code.modules[p].js)) : null);
  const { filesId: _, ...assets } = code.assets || {};
  return {
    compatibilityDate: code.compatibilityDate,
    mainModule: code.mainModule,
    modules: Object.entries(code.modules).map(([p, m]) => `${p} ${typeof m === "string" ? "js" : Object.keys(m).join(",")}`),
    assets: code.assets ? assets : null,
    wrapper: js(WRAPPER_MODULE),
    helper: js(RUNTIME_MODULE)
  };
}

await test("every frozen runtime builds the sandbox it was recorded with (runtimes/sandboxes.json): a platform change can't alter a pinned version's sandbox", async () => {
  // (an insecure one too: its versions run on the current one, but its own build stays as it was)
  const c = fakeCompany({ runtimes: { ...RUNTIMES, insecure: {} } });
  const apps = c.apps as any;
  try {
    for (const [name, files] of Object.entries(SHAPE_FIXTURES)) {
      for (const [path, content] of Object.entries(files)) c.write(`apps/${name}/${path}`, content);
      const out = (await c.apps.deploy({ name }, "acme")) as any;
      assert.equal(out.error, undefined, `${name}: ${out.error}`);
    }
    const tier = await apps.tier();
    const now: Record<string, Record<string, ReturnType<typeof shapeOf>>> = {};
    for (const id of runtimeOrder(Object.keys(FROZEN))) {
      c.sql.exec("UPDATE app_version SET runtime = ?", id);
      now[id] = {};
      for (const name of Object.keys(SHAPE_FIXTURES)) now[id][name] = shapeOf(apps.sandboxModules(apps.version(apps.app(name).preview_version), tier));
    }
    const recorded: typeof now = JSON.parse(readFileSync(SANDBOXES, "utf8"));
    if (process.env.OP_RECORD_SANDBOXES) {
      // Only runtimes not recorded yet
      for (const id of Object.keys(now)) recorded[id] ??= now[id];
      const kept = Object.fromEntries(runtimeOrder(Object.keys(recorded)).filter((id) => id in FROZEN).map((id) => [id, recorded[id]]));
      writeFileSync(SANDBOXES, JSON.stringify(kept, null, 2) + "\n");
    }
    for (const id of Object.keys(now)) {
      assert.ok(recorded[id], `${id} isn't in runtimes/sandboxes.json: record it with OP_RECORD_SANDBOXES=1 npm run check:app-runtimes`);
      for (const name of Object.keys(SHAPE_FIXTURES)) {
        assert.deepEqual(
          now[id][name],
          recorded[id][name],
          `The platform changed what versions pinned to ${id} load (fixture "${name}"): exportedClasses, servableFiles, isServerModule, isPrivateFile, APP_COMPAT_DATE or sandboxModules in apps.ts. Keep it as it was for that runtime (compare with runtimeOrder). Only a deliberate change (a security fix, said in the PR) deletes ${id} from runtimes/sandboxes.json and records it again (OP_RECORD_SANDBOXES=1).`
        );
      }
    }
  } finally {
    c.cleanup();
  }
});

// ---------- Every kept runtime against the current platform ----------

const SUITE_TOML = `main = "index.js"
${SUITE_TOML_BINDINGS}`;
const SUITE_APP = `import { DurableObject } from "cloudflare:workers";
export class Counter extends DurableObject {
  async add() { const n = ((await this.ctx.storage.get("n")) || 0) + 1; await this.ctx.storage.put("n", n); this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS t (n INTEGER)"); this.ctx.storage.sql.exec("INSERT INTO t VALUES (?)", n); return n; }
  async arm() { await this.ctx.storage.setAlarm(Date.now() + 60000); return await this.ctx.storage.getAlarm(); }
  async fired() { return (await this.ctx.storage.get("fired")) || 0; }
  async alarm() { await this.ctx.storage.put("fired", ((await this.ctx.storage.get("fired")) || 0) + 1); }
}
export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    const c = env.COUNTER.getByName("x");
    if (u.pathname === "/kv") { if (u.searchParams.has("set")) await env.KV.put("k", u.searchParams.get("set")); return new Response(String(await env.KV.get("k"))); }
    if (u.pathname === "/count") return Response.json(await c.add());
    if (u.pathname === "/arm") return Response.json(await c.arm());
    if (u.pathname === "/fired") return Response.json(await c.fired());
    if (u.pathname === "/send") { await env.JOBS.send({ n: Number(u.searchParams.get("n")) }); return new Response("sent"); }
    if (u.pathname === "/got") return new Response(String(await env.KV.get("queue")));
    if (u.pathname === "/cron") return new Response(String(await env.KV.get("cron")));
    return new Response("hello");
  },
  async scheduled(event, env) { await env.KV.put("cron", event.cron); },
  async queue(batch, env) { await env.KV.put("queue", batch.messages.map((m) => m.body.n).join(",")); }
};`;

for (const id of runtimeOrder(Object.keys(RUNTIMES.builds))) {
  await test(`runtime ${id}${id === runtimeOrder(Object.keys(RUNTIMES.builds))[0] ? " (the oldest kept)" : ""} on the current platform: fetch, KV, a Durable Object class, alarms, scheduled, a queue`, async () => {
    const c = fakeCompany({ runtimes: { ...RUNTIMES, current: id } });
    try {
      c.write("apps/demo/wrangler.toml", SUITE_TOML);
      c.write("apps/demo/index.js", SUITE_APP);
      const out = (await c.apps.deploy({ name: "demo" }, "acme")) as any;
      assert.equal(out.error, undefined, String(out.error));
      assert.equal(out.version.runtime, id);
      const get = async (path: string) => {
        const r = await c.apps.serve("demo", "preview", new Request(`https://demo--acme.openpolsia.app${path}`));
        return { status: r.response.status, text: await r.response.text(), error: r.error };
      };
      assert.match((await c.apps.record("demo", "preview")).version!.loaderId!, new RegExp(`:${id}(:|$)`));
      const code = await c.apps.edgeCode("demo", "preview", (c.apps as any).app("demo").preview_version);
      assert.match(String(code.modules[WRAPPER_MODULE].js), /__wrapObject/, "the runtime's wrapper");
      // fetch
      assert.deepEqual(await get("/"), { status: 200, text: "hello", error: undefined });
      // KV
      assert.equal((await get("/kv?set=v1")).text, "v1");
      assert.equal((await get("/kv")).text, "v1");
      // A Durable Object class (env.COUNTER, its storage and SQL)
      assert.equal((await get("/count")).text, "1");
      assert.equal((await get("/count")).text, "2");
      // Alarms: set in the object, kept by its AppHost, fired there
      assert.ok(Number((await get("/arm")).text) > Date.now());
      const key = [...c.hosts.hosts.keys()].find((k) => /:demo:preview:Counter:/.test(k));
      assert.ok(key, [...c.hosts.hosts.keys()].join(", "));
      await c.hosts.hosts.get(key!).alarm({ retryCount: 0, isRetry: false });
      assert.equal((await get("/fired")).text, "1");
      // scheduled (the cron, run now)
      const run = (await c.apps.runCronNow({ app: "demo", name: "cron-1", env: "preview" })) as any;
      assert.equal(run.ok, true, JSON.stringify(run));
      assert.equal((await get("/cron")).text, "0 9 * * *");
      // A queue: sent, delivered on the queue object's alarm
      assert.equal((await get("/send?n=7")).text, "sent");
      const q = c.hosts.hosts.get(`c1:demo:preview:${QUEUE_CLASS}:jobs`);
      assert.ok(q, "the queue's object");
      await q.alarm({ retryCount: 0, isRetry: false });
      await c.hosts.settle();
      assert.equal((await get("/got")).text, "7");
    } finally {
      c.cleanup();
    }
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
