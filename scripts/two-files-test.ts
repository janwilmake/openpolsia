// The Worker in two parts as it is deployed (scripts/build-two-files.mjs), in
// workerd itself with local D1, R2, KV and Durable Objects. Nothing leaves
// this machine: the Worker's fetch is refused.
//  1. both parts: an agent makes a company, a website and an app with D1, KV,
//     a queue, a cron and an object with an alarm
//  2. a new server on the same data, whose later part throws at its top: the
//     company was asleep, and its website, app, cron, queue and alarm go on;
//     only the dashboard and /mcp fail
//  3. back to one file on the same data (the way back): all works
//
// Run: node scripts/check.mjs two-files (about 4 minutes: crons are awaited)
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import sharp from "sharp";
import { questions } from "./check-release.mjs";

const ROOT = process.env.OP_ROOT!;
// In the repo's tree: wrangler looks for its things from here
mkdirSync(join(ROOT, "node_modules/.cache"), { recursive: true });
const DIR = mkdtempSync(join(ROOT, "node_modules/.cache/op-two-files-"));
const WRANGLER = join(ROOT, "node_modules/wrangler/wrangler-dist/cli.js");
const ENV = { ...process.env, CLOUDFLARE_API_TOKEN: "none", CLOUDFLARE_ACCOUNT_ID: "none", WRANGLER_SEND_METRICS: "false", CI: "1" };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The static assets (static/: Mermaid for the repo pages, the ASSETS binding) */
const MERMAID_FILE = readdirSync(join(ROOT, "static/mermaid")).find((f) => /^mermaid-[\d.]+\.min\.js$/.test(f))!;
async function assetsServed(label: string) {
  const js = await req(OURS, "/repo/-/" + MERMAID_FILE);
  assert.equal(js.status, 200, label + ": Mermaid from the assets");
  assert.match(String(js.headers["content-type"]), /^text\/javascript/);
  assert.equal(js.text, readFileSync(join(ROOT, "static/mermaid", MERMAID_FILE), "utf8"));
  // The Worker answers first: no file of static/ is served by itself
  for (const path of ["/mermaid/LICENSE", "/mermaid/" + MERMAID_FILE]) {
    const t = (await req(OURS, path)).text;
    assert.ok(!t.includes("Permission is hereby granted") && !t.startsWith(js.text.slice(0, 80)), label + ": " + path);
  }
}

// ---------- The builds ----------

const FETCH_REFUSED = `import { env as theTestsEnv } from "cloudflare:workers";
console.log("release " + theTestsEnv.RELEASE.id);
globalThis.fetch = async () => { throw new Error("no outgoing requests in this test"); };\n`;
/** A build's wrangler.json for this machine: local bindings only */
function localConfig(dir: string) {
  const { env, ai, artifacts, browser, send_email, images, vars, d1_databases, r2_buckets, ...rest } = JSON.parse(readFileSync(join(dir, "wrangler.json"), "utf8"));
  const db = { binding: "DB", database_name: "test", database_id: "00000000-0000-0000-0000-000000000001", migrations_dir: join(ROOT, "migrations") };
  const config = { ...rest, name: "two-files-test", upload_source_maps: false, vars: { APP_NEAR: "", MCP_FILES: "on", BETTER_AUTH_SECRET: "test-only-not-a-secret-0123456789abcdef" }, d1_databases: [db], version_metadata: { binding: "RELEASE" }, r2_buckets: [{ binding: "FILES", bucket_name: "test" }], images: { binding: "IMAGES" } };
  writeFileSync(join(dir, "wrangler.json"), JSON.stringify(config));
  writeFileSync(join(dir, config.main), FETCH_REFUSED + readFileSync(join(dir, config.main), "utf8"));
}
const build = (name: string) => {
  execFileSync(process.execPath, [join(ROOT, "scripts/build-two-files.mjs"), join(DIR, name)], { cwd: ROOT, env: ENV, stdio: ["ignore", "ignore", "pipe"] });
  localConfig(join(DIR, name));
};
build("two");
build("broken");
const late = readdirSync(join(DIR, "broken")).filter((f) => /^late-part-\w+\.js$/.test(f));
assert.equal(late.length, 1);
writeFileSync(join(DIR, "broken", late[0]), `console.log("the second part was asked for");\nthrow new Error("broken at its top");\n`);
execFileSync(process.execPath, [WRANGLER, "deploy", "--env", "prod", "--dry-run", "--outdir", join(DIR, "one")], { cwd: ROOT, env: ENV, stdio: "ignore" });
{
  // As npm run deploy:one-file uploads it
  const c = JSON.parse(readFileSync(join(ROOT, "wrangler.json"), "utf8"));
  writeFileSync(join(DIR, "one/wrangler.json"), JSON.stringify({ ...c, main: "entry.js", minify: undefined, no_bundle: true, find_additional_modules: true, base_dir: ".", rules: [{ type: "Text", globs: ["**/*.html"], fallthrough: true }, ...c.rules], assets: { ...c.assets, directory: join(ROOT, c.assets.directory) } }));
  localConfig(join(DIR, "one"));
}
// Both builds have the frozen runtimes, and not the source of the current one
const frozen = readdirSync(join(ROOT, "src/capabilities/hosting/runtimes")).filter((f) => /^r\d+\.js$/.test(f)).length;
for (const dir of ["two", "one"]) {
  const code = readdirSync(join(DIR, dir)).filter((f) => f.endsWith(".js")).map((f) => readFileSync(join(DIR, dir, f), "utf8")).join("\n");
  assert.equal(code.split("let __pendingChars = 0").length - 1, frozen, `${dir}: the app runtimes in the build`);
}

// ---------- A server ----------

const freePort = () => new Promise<number>((ok) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => ok(port)); }); });
let port = 0, server: ChildProcess | null = null, log = "";
interface Answer { status: number; text: string; headers: http.IncomingHttpHeaders }
const req = (host: string, path: string, o: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array } = {}) =>
  new Promise<Answer>((ok, no) => {
    const r = http.request({ host: "127.0.0.1", port, path, method: o.method || "GET", headers: { host, ...o.headers } }, (res) => {
      const b: Buffer[] = [];
      res.on("data", (d) => b.push(d));
      res.on("end", () => ok({ status: res.statusCode!, text: Buffer.concat(b).toString(), headers: res.headers }));
    });
    r.on("error", no);
    if (o.body) r.write(o.body);
    r.end();
  });
const STATE = join(DIR, "state");
const wrangler = (which: string, args: string[]) => execFileSync(process.execPath, [WRANGLER, ...args, "--local", "--persist-to", STATE, "--config", "wrangler.json"], { cwd: join(DIR, which), env: ENV, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 50e6 }).toString();
async function start(which: string) {
  port = await freePort();
  log = "";
  server = spawn(process.execPath, [WRANGLER, "dev", "--local", "--persist-to", STATE, "--config", "wrangler.json", "--port", String(port), "--inspector-port", String(await freePort()), "--test-scheduled"], { cwd: join(DIR, which), env: ENV, stdio: ["ignore", "pipe", "pipe"], detached: true });
  for (const s of [server.stdout!, server.stderr!]) s.on("data", (d) => (log += d));
  const until = Date.now() + 60_000;
  // Ready without asking the Worker anything: the first request is a test's own
  while (!/Ready on/.test(log)) {
    if (Date.now() > until || server.exitCode !== null) throw new Error("wrangler dev didn't start:\n" + log.slice(-1500));
    await wait(100);
  }
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  const gone = new Promise((r) => server!.once("exit", r));
  try { process.kill(-server.pid!, "SIGTERM"); } catch { /* gone */ }
  await Promise.race([gone, wait(8000)]);
  try { process.kill(-server.pid!, "SIGKILL"); } catch { /* gone */ }
  server = null;
}

let passed = 0, failed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log("ok   " + name); }
  catch (e) { failed++; console.log("FAIL " + name + "\n" + String((e as Error)?.stack || e).slice(0, 900) + "\n" + log.split("\n").filter((l) => !/cdn-cgi\/|OpenAPI/.test(l)).join("\n").slice(-900)); }
}

// ---------- The company and its app ----------

const APP = `import { DurableObject } from "cloudflare:workers";
export class Room extends DurableObject {
  async set() { await this.ctx.storage.setAlarm(Date.now() + 1500); return "set"; }
  async alarm() { await this.ctx.storage.put("rang", ((await this.ctx.storage.get("rang")) || 0) + 1); }
  async rang() { return (await this.ctx.storage.get("rang")) || 0; }
}
const more = async (env, k, n = 1) => env.STORE.put(k, String(Number((await env.STORE.get(k)) || 0) + n));
export default {
  async fetch(request, env) {
    const u = new URL(request.url), room = env.ROOMS.get(env.ROOMS.idFromName("a"));
    if (u.pathname === "/alarm") return new Response(await room.set());
    if (u.pathname === "/send") { await env.JOBS.send({ n: 1 }); return new Response("sent"); }
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS v (id INTEGER PRIMARY KEY, at TEXT)").run();
    await env.DB.prepare("INSERT INTO v (at) VALUES ('x')").run();
    return Response.json({ visits: await env.DB.prepare("SELECT count(*) AS n FROM v").first("n"), queue: Number(await env.STORE.get("queue")), cron: Number(await env.STORE.get("cron")), alarms: await room.rang() });
  },
  async queue(batch, env) { await more(env, "queue", batch.messages.length); },
  async scheduled(c, env) { await more(env, "cron"); }
};`;
const TOML = `name = "shop"
main = "index.js"
compatibility_date = "2026-01-01"
[triggers]
crons = ["* * * * *"]
[[durable_objects.bindings]]
name = "ROOMS"
class_name = "Room"
[[migrations]]
tag = "v1"
new_sqlite_classes = ["Room"]
[[kv_namespaces]]
binding = "STORE"
id = "x"
[[d1_databases]]
binding = "DB"
database_name = "db"
database_id = "x"
[[queues.producers]]
queue = "jobs"
binding = "JOBS"
[[queues.consumers]]
queue = "jobs"
max_batch_timeout = 1
`;
const OURS = "openpolsia.com";
const JSON_HEADERS = { "content-type": "application/json", accept: "application/json" };
let token = "", site = "", shop = "";
async function rpc(method: string, params: unknown) {
  const r = await req(OURS, "/mcp", { method: "POST", headers: { ...JSON_HEADERS, authorization: "Bearer " + token }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  return JSON.parse(r.text).result;
}
async function tool(name: string, args: unknown) {
  const text = (await rpc("tools/call", { name, arguments: args }))?.content?.[0]?.text;
  try { return JSON.parse(text); } catch { return text; }
}
interface State { visits: number; queue: number; cron: number; alarms: number }
async function state(): Promise<State> {
  const r = await req(shop, "/");
  assert.equal(r.status, 200, r.text.slice(0, 300));
  return JSON.parse(r.text);
}
/** Visits until it is so, at most this long */
async function until(what: (s: State) => boolean, ms: number): Promise<State> {
  const end = Date.now() + ms;
  for (;;) {
    const s = await state();
    if (what(s)) return s;
    if (Date.now() > end) throw new Error("still not so: " + JSON.stringify(s));
    await wait(1000);
  }
}
/** The website, the app with its D1, KV, queue, alarm and cron: all still work */
async function companyWorks(label: string) {
  let before: State;
  await test(`${label}: the website`, async () => {
    const r = await req(site, "/");
    assert.equal(r.status, 200);
    assert.match(r.text, /<h1>Dogs<\/h1>/);
  });
  await test(`${label}: an app's visit, with its D1 and KV`, async () => {
    before = await state();
    assert.ok(before.visits >= 1);
    assert.equal((await state()).visits, before.visits + 1);
  });
  await test(`${label}: an app object's alarm and its queue`, async () => {
    assert.equal((await req(shop, "/alarm")).text, "set");
    assert.equal((await req(shop, "/send")).text, "sent");
    await until((s) => s.alarms > before.alarms && s.queue > before.queue, 20_000);
  });
  await test(`${label}: an app's cron, on its own minute`, async () => {
    await until((s) => s.cron > before.cron, 80_000);
  });
}

try {
  wrangler("two", ["d1", "migrations", "apply", "test"]);
  await start("two");
  await test("two parts: /mcp and the dashboard answer, the second part loads by itself", async () => {
    const made = JSON.parse((await req(OURS, "/trial", { method: "POST", headers: { ...JSON_HEADERS, "cf-connecting-ip": "203.0.113.7" }, body: '{"idea":"Dog walking","client":"test"}' })).text);
    token = made.token;
    const slug = made.company.slug;
    site = `${slug}.openpolsia.app`;
    shop = `shop--${slug}.openpolsia.app`;
    const sql = (q: string) => JSON.parse(wrangler("two", ["d1", "execute", "test", "--json", "--command", q]))[0].results;
    const id = sql(`SELECT id FROM company WHERE slug='${slug}'`)[0].id;
    // As after sign-up, with a card: apps with code may go live
    const cols = sql("PRAGMA table_info(v3_grandfather)").map((c: { name: string }) => c.name);
    const at = "2026-12-01T00:00:00Z";
    sql(`INSERT INTO v3_grandfather (${cols.join(",")}) VALUES (${cols.map((c: string) => (c === "company_id" ? `'${id}'` : `'${at}'`)).join(",")}); UPDATE agent_trial SET claimed_at='${at}', claimed_by='x', grant_id='x' WHERE company_id='${id}'; UPDATE mcp_token SET client_id='test' WHERE grant_id IN (SELECT id FROM mcp_grant WHERE company_id='${id}'); UPDATE mcp_grant SET client_id='test', client_name='Test' WHERE company_id='${id}'`);
    assert.ok((await rpc("tools/list", {})).tools.length > 50);
    for (const path of ["/", "/pricing", "/sign-in", "/blog"]) assert.equal((await req(OURS, path)).status, 200, path);
    await assetsServed("two parts");
    assert.ok([302, 303].includes((await req(OURS, "/dashboard")).status));
    assert.equal((await req(OURS, "/mcp", { method: "POST", headers: JSON_HEADERS, body: "{}" })).status, 401);
  });
  await test("two parts: an agent uploads and deploys a website and an app", async () => {
    for (const [path, content] of [["apps/site/index.html", "<!doctype html><title>Dogs</title><h1>Dogs</h1>"], ["apps/shop/index.js", APP], ["apps/shop/wrangler.toml", TOML]]) await tool("writeFile", { path, content });
    for (const app of ["site", "shop"]) {
      const d = await tool("deployApp", { app, goLive: true });
      assert.ok(d && !d.error, JSON.stringify(d).slice(0, 400));
    }
  });
  // (its rules: file-transfer-test.ts; here the stream, its length and R2 as they are)
  await test("two parts: a file sent to saveFile's URL (mcp-file-transfer.ts), streamed to R2 and saved; one cut off isn't", async () => {
    const bytes = new Uint8Array(5_000_000).map((_, i) => (i * 31) % 251);
    const mine = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "Test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/files": { upload: {} } } } };
    const clip = { folder: "video", files: [{ id: "f", name: "clip.bin", mimeType: "application/octet-stream", size: bytes.length }] };
    const save = async (requestState?: string, args: object = clip) => {
      const r = await req(OURS, "/mcp", {
        method: "POST",
        headers: { ...JSON_HEADERS, authorization: "Bearer " + token, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "saveFile" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "saveFile", arguments: args, requestState, _meta: mine } })
      });
      assert.equal(r.status, 200, r.text.slice(0, 300));
      return JSON.parse(r.text).result;
    };
    const put = (url: string, length: number, body: Uint8Array) => req(OURS, new URL(url).pathname, { method: "PUT", headers: { "content-type": "application/octet-stream", "content-length": String(length) }, body });
    const first = await save();
    assert.equal(first.resultType, "upload_required", JSON.stringify(first).slice(0, 300));
    const sent = await put(first.uploads[0].url, bytes.length, bytes);
    assert.equal(sent.status, 204, sent.text);
    assert.equal((await put(first.uploads[0].url, 3, bytes.subarray(0, 3))).status, 410);
    const done = await save(first.requestState);
    assert.ok(!done.isError && done.resultType === "complete", JSON.stringify(done).slice(0, 400));
    assert.match(done.content[0].text, /clip\.bin/);
    // The connection gone after half of it: nothing stored, nothing saved
    const cut = await save();
    await new Promise<void>((ok) => {
      const r = http.request({ host: "127.0.0.1", port, path: new URL(cut.uploads[0].url).pathname, method: "PUT", headers: { host: OURS, "content-length": String(bytes.length) } }, () => ok());
      r.on("error", () => ok());
      r.write(bytes.subarray(0, 2_000_000), () => setTimeout(() => (r.destroy(), ok()), 500));
    });
    await wait(1000);
    const no = await save(cut.requestState);
    assert.ok(no.isError, JSON.stringify(no).slice(0, 300));
    assert.match(no.content[0].text, /didn't arrive/);
    // A phone's photo for the website, made smaller by the Images binding
    // (wrangler's own, on sharp: it doesn't know flip or quality)
    const photo = new Uint8Array(await sharp({ create: { width: 4000, height: 3000, channels: 3, background: "#39c" } }).jpeg().withExif({ IFD0: { Make: "SECRETCAM" } }).withMetadata({ orientation: 6 }).toBuffer());
    const args = { folder: "apps/photos/img", files: [{ id: "p", name: "IMG 1.jpg", mimeType: "image/jpeg", size: photo.length }] };
    const one = await save(undefined, args);
    assert.equal((await put(one.uploads[0].url, photo.length, photo)).status, 204);
    const there = await save(one.requestState, args);
    assert.match(there.content[0].text, /made ready for the web \(1732 x 2309 pixels\); location and other camera details removed/);
    const doc = JSON.parse(there.content[0].text).saved[0];
    // A company file at its path in R2, never a base64 document (doc-files.ts)
    assert.ok(doc.bytes < photo.length && doc.kind === "file" && doc.title === "apps/photos/img/IMG 1.jpg", JSON.stringify(doc));
  });
  await companyWorks("two parts");
  const release = () => /release ([0-9a-f-]{36})/.exec(log)![1];
  await test("two parts: what the check around a deploy asks (check-release.mjs) is answered as it expects, by a named release", async () => {
    for (const q of questions({ our: "https://" + OURS, site: "https://" + site, app: "https://" + shop })) {
      const u = new URL(q.url);
      const o = { method: q.post ? "POST" : "GET", headers: q.post ? JSON_HEADERS : {}, body: q.post };
      const r = await req(u.host, u.pathname, { ...o, headers: { ...o.headers, "x-release-check": release() } });
      const seen = `${q.name} ${r.status} ${JSON.stringify(r.headers)}`;
      assert.ok(q.ok({ status: r.status, location: r.headers.location || "", object: r.headers["x-release-object"] }), seen);
      assert.equal(r.headers["x-release"], release(), seen);
      assert.equal(r.headers["x-release-object"], q.object ? "good" : undefined, seen);
      // Only to who knows the release's id
      for (const guess of [{}, { "x-release-check": "1" }, { "x-release-check": "00000000-0000-4000-8000-000000000001" }]) {
        const { headers } = await req(u.host, u.pathname, { ...o, headers: { ...o.headers, ...guess } });
        assert.deepEqual([headers["x-release"], headers["x-release-object"]], [undefined, undefined]);
      }
    }
  });
  await test("two parts: our own crons", async () => {
    for (const c of ["0 7 * * *", "15 * * * *", "*/15 * * * *", "40 5 * * *"]) assert.equal((await req("localhost:" + port, "/cdn-cgi/handler/scheduled?cron=" + encodeURIComponent(c))).status, 200, c);
  });
  await stop();

  await start("broken");
  // The first request of this server: nothing was loaded, the company slept
  await companyWorks("second part broken");
  await test("second part broken: none of that even asked for it", async () => assert.doesNotMatch(log, /the second part was asked for/));
  await test("second part broken: the dashboard, our site and /mcp fail, each time", async () => {
    for (const path of ["/", "/dashboard", "/mcp", "/mcp"]) {
      const r = await req(OURS, path);
      assert.ok(r.status >= 500, path);
      assert.match(r.text, /broken at its top/);
    }
    assert.match(log, /the second part was asked for/);
    const said = () => log.match(/the second part of the Worker doesn't load on this server/g)?.length || 0;
    for (let i = 0; i < 50 && !said(); i++) await wait(100);
    assert.equal(said(), 1, "in the log, once");
  });
  await test("second part broken: the check around a deploy hears it from the company's object", async () => {
    const r = await req(site, "/", { headers: { "x-release-check": release() } });
    assert.deepEqual([r.status, r.headers["x-release-object"]], [200, "broken"]);
  });
  await test("second part broken: the website and the app still answer after that", async () => {
    assert.equal((await req(site, "/")).status, 200);
    await state();
  });
  await stop();

  await start("one");
  await companyWorks("back to one file");
  await test("back to one file: /mcp and our site", async () => {
    assert.ok((await rpc("tools/list", {})).tools.length > 50);
    assert.equal((await req(OURS, "/")).status, 200);
    await assetsServed("one file");
  });
} finally {
  await stop();
  rmSync(DIR, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
