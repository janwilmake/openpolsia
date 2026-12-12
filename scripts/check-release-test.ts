// The check around a deploy (scripts/check-release.mjs) against a pretended
// Cloudflare: a wrangler that only writes down what it is asked, and a site
// that answers from one release or the other. Run: node scripts/check.mjs
// check-release
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.env.OP_ROOT!;
const OLD = "00000000-0000-4000-8000-000000000001", NEW = "00000000-0000-4000-8000-000000000002";
const dir = mkdtempSync(join(tmpdir(), "op-check-release-"));
const asked = join(dir, "asked.txt");
writeFileSync(
  join(dir, "wrangler.cjs"),
  `const fs = require("fs"), a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(asked)}, a.join(" ") + "\\n");
// The build asks for nothing but files
if (a[0] === "deployments") console.log(JSON.stringify({ versions: process.env.SPLIT ? [{ version_id: "${OLD}", percentage: 50 }, { version_id: "${NEW}", percentage: 50 }] : [{ version_id: process.env.LIVE || "${OLD}", percentage: 100 }] }));
if (a[0] === "versions" && a[1] === "upload") { if (process.env.MIGRATION) { console.error("This Worker has a pending Durable Object migration"); process.exit(1); } console.log("Worker Version ID: ${NEW}"); }
`
);
type Kind = "page" | "dashboard" | "mcp" | "site" | "app";
/** What the pretended site does: who answers the nth request, and with what */
let answers: (kind: Kind, n: number, override: boolean) => { release?: string; object?: string; status?: number };
let n = 0;
const server = http.createServer((req, res) => {
  const url = new URL(req.url!, "http://x");
  const kind: Kind = url.pathname === "/dashboard" ? "dashboard" : url.pathname === "/mcp" ? "mcp" : url.pathname === "/site" ? "site" : url.pathname === "/app" ? "app" : "page";
  const a = answers(kind, ++n, req.headers["cloudflare-workers-version-overrides"] === `openpolsia-prod="${NEW}"`);
  const status = a.status ?? { page: 200, dashboard: 302, mcp: 401, site: 200, app: 200 }[kind];
  res.writeHead(status, { ...(a.release && { "x-release": a.release }), ...(a.object && (kind === "site" || kind === "app") && { "x-release-object": a.object }), ...(status === 302 && { location: "/sign-in?next=/dashboard" }) });
  res.end("x");
});
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
const our = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

async function run(when: string, env: Record<string, string> = {}) {
  n = 0;
  writeFileSync(asked, "");
  const p = spawn(process.execPath, [join(ROOT, "scripts/check-release.mjs"), when, "--our", our, "--site", our + "/site", "--app", our + "/app"], {
    env: { ...process.env, OP_WRANGLER: join(dir, "wrangler.cjs"), OP_RELEASE_WAIT_MS: "3000", CLOUDFLARE_API_TOKEN: "none", ...env },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  const code = await new Promise<number | null>((ok) => p.once("exit", ok));
  return { code, out, asked: readFileSync(asked, "utf8").trim().split("\n") };
}
/** As it was: the running version alone */
const restored = (r: { asked: string[] }) => assert.match(r.asked.at(-1)!, new RegExp(`^versions deploy ${OLD}@100% --name openpolsia-prod --yes`));

let passed = 0, failed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log("ok   " + name); }
  catch (e) { failed++; console.log("FAIL " + name + "\n" + String((e as Error)?.stack || e).slice(0, 1500)); }
}

await test("a good release: 0% of the traffic, asked by name, and the old one alone again after", async () => {
  answers = (_k, _n, override) => ({ release: override ? NEW : OLD, object: OLD });
  const r = await run("before");
  assert.equal(r.code, 0, r.out);
  assert.equal(r.asked.filter((a) => a.startsWith("versions deploy")).length, 2);
  assert.ok(r.asked.some((a) => a.startsWith(`versions deploy ${OLD}@100% ${NEW}@0% `)), r.asked.join("\n"));
  assert.ok(!r.asked.some((a) => a.startsWith("deploy ")), "it deploys nothing");
  restored(r);
});
await test("answers from the old release don't count, also when they look right", async () => {
  answers = (_k, i) => ({ release: i % 2 ? OLD : NEW });
  const r = await run("before", { OP_RELEASE_WAIT_MS: "30000" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /from another don't count/);
  answers = () => ({ release: OLD });
  const old = await run("before");
  assert.equal(old.code, 2, old.out);
  assert.match(old.out, /still not from the new release/);
  restored(old);
  // The release before this one doesn't say who it is
  answers = () => ({});
  assert.equal((await run("before")).code, 2);
});
await test("a release whose second part is broken: the dashboard or /mcp fails it, and it says so", async () => {
  for (const bad of ["page", "dashboard", "mcp", "app"] as Kind[]) {
    // Code that throws can't say which release it is; or it can, with a wrong answer
    for (const a of [{ status: 500 }, { release: NEW, status: 503 }, { release: NEW, status: bad === "mcp" ? 405 : 404 }]) {
      answers = (k) => (k === bad ? a : { release: NEW });
      const r = await run("before");
      assert.equal(r.code, 1, `${bad} ${JSON.stringify(a)}: ${r.out}`);
      assert.match(r.out, /BROKEN/);
      restored(r);
    }
  }
});
await test("can't tell: a pending migration of objects, or traffic that is split already", async () => {
  answers = () => ({ release: NEW });
  const m = await run("before", { MIGRATION: "1" });
  assert.equal(m.code, 2, m.out);
  assert.match(m.out, /pending Durable Object migration/);
  assert.ok(!m.asked.some((a) => a.startsWith("versions deploy")));
  const s = await run("before", { SPLIT: "1" });
  assert.equal(s.code, 2, s.out);
  assert.equal(s.asked.length, 1);
});
await test("after the deploy: the company's object must run the new release too", async () => {
  answers = (_k, i, override) => (assert.equal(override, false), { release: NEW, object: i < 14 ? OLD : NEW });
  const r = await run("after", { LIVE: NEW, OP_RELEASE_WAIT_MS: "30000" });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.asked, ["deployments status --name openpolsia-prod --json"]);
  answers = () => ({ release: NEW, object: OLD });
  const awake = await run("after", { LIVE: NEW });
  assert.equal(awake.code, 2, awake.out);
  assert.match(awake.out, /was the company asleep/);
});
server.close();
rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
