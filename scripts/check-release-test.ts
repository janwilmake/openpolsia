// The check around a deploy (scripts/check-release.mjs) against a pretended
// Cloudflare: a wrangler that only writes down what it is asked, and a site
// that answers from one release or the other. Run: node scripts/check.mjs
// check-release
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.env.OP_ROOT!;
const OLD = "00000000-0000-4000-8000-000000000001", NEW = "00000000-0000-4000-8000-000000000002", OTHER = "00000000-0000-4000-8000-000000000003";
const dir = mkdtempSync(join(tmpdir(), "op-check-release-"));
const asked = join(dir, "asked.txt"), live = join(dir, "live.json");
writeFileSync(
  join(dir, "wrangler.cjs"),
  `const fs = require("fs"), a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(asked)}, a.join(" ") + "\\n");
// The build asks for nothing but files. What is live is in a file, as the
// last deploy left it
const live = ${JSON.stringify(live)};
if (a[0] === "deployments") console.log(fs.readFileSync(live, "utf8"));
if (a[0] === "versions" && a[1] === "deploy") fs.writeFileSync(live, JSON.stringify({ versions: a.filter((x) => /@\\d+%$/.test(x)).map((x) => ({ version_id: x.split("@")[0], percentage: parseInt(x.split("@")[1]) })) }));
if (a[0] === "versions" && a[1] === "upload" && process.env.OTHER_IN_BUILD) fs.writeFileSync(live, JSON.stringify({ versions: [{ version_id: "${OTHER}", percentage: 100 }] }));
if (a[0] === "versions" && a[1] === "upload") { if (process.env.MIGRATION) { console.error("This Worker has a pending Durable Object migration"); process.exit(1); } console.log("Worker Version ID: ${NEW}"); }
`
);
type Kind = "page" | "dashboard" | "mcp" | "site" | "app";
/** What the pretended site does: who answers the nth request, and with what */
let answers: (kind: Kind, n: number, override: boolean) => { release?: string; object?: string | null; status?: number };
let n = 0;
const server = http.createServer((req, res) => {
  const url = new URL(req.url!, "http://x");
  const kind: Kind = url.pathname === "/dashboard" ? "dashboard" : url.pathname === "/mcp" ? "mcp" : url.pathname === "/site" ? "site" : url.pathname === "/app" ? "app" : "page";
  const a = answers(kind, ++n, req.headers["cloudflare-workers-version-overrides"] === `openpolsia-prod="${NEW}"`);
  const status = a.status ?? { page: 200, dashboard: 302, mcp: 401, site: 200, app: 200 }[kind];
  // Only the release that is asked for says so (src/platform/release-check.ts)
  const says = !!a.release && req.headers["x-release-check"] === a.release;
  res.writeHead(status, { ...(says && { "x-release": a.release }), ...(says && a.object !== null && (kind === "site" || kind === "app") && { "x-release-object": a.object || "another" }), ...(status === 302 && { location: "/sign-in?next=/dashboard" }) });
  res.end("x");
});
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
const our = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

async function run(when: string, env: Record<string, string> = {}) {
  n = 0;
  writeFileSync(asked, "");
  const { LIVE = OLD, SPLIT } = env;
  writeFileSync(live, JSON.stringify({ versions: SPLIT ? [{ version_id: OLD, percentage: 50 }, { version_id: NEW, percentage: 50 }] : [{ version_id: LIVE, percentage: 100 }] }));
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

await test("deploy-guard: a version that knows Twilio's Ireland region goes on without a look at the database; an older one only when no number is there, never on no answer", async () => {
  const guard = (env: Record<string, string>, ref?: string) => {
    writeFileSync(asked, "");
    const r = spawnSync(process.execPath, [join(ROOT, "scripts/deploy-guard.mjs"), ...(ref ? [ref] : [])], { encoding: "utf8", env: { ...process.env, OP_WRANGLER: join(dir, "d1.cjs"), ...env } });
    return { code: r.status, out: r.stdout + r.stderr, asked: readFileSync(asked, "utf8") };
  };
  writeFileSync(join(dir, "d1.cjs"), `const a = process.argv.slice(2); require("fs").appendFileSync(${JSON.stringify(asked)}, a.join(" "));
if (process.env.D1 === "down") { console.error("fetch failed"); process.exit(1); }
if (process.env.D1 === "old") { console.error("no such column: voice_region"); process.exit(1); }
console.log(JSON.stringify([{ results: [{ n: Number(process.env.D1) }], success: true }]));`);
  const old = join(dir, "old");
  mkdirSync(old);
  writeFileSync(join(old, "wrangler.json"), readFileSync(join(ROOT, "wrangler.json")));
  assert.deepEqual([guard({ D1: "3" }).code, guard({ D1: "3" }).asked], [0, ""]);
  const no = guard({ D1: "3", OP_GUARD_ROOT: old });
  assert.equal(no.code, 1);
  assert.match(no.out, /3 phone number\(s\).*Bring them back first/);
  assert.match(no.asked, /^d1 execute openpolsia-db-eu --env prod --remote --json --command SELECT COUNT/);
  assert.equal(guard({ D1: "0", OP_GUARD_ROOT: old }).code, 0);
  assert.equal(guard({ D1: "old", OP_GUARD_ROOT: old }).code, 0);
  assert.equal(guard({ D1: "down", OP_GUARD_ROOT: old }).code, 1);
  assert.equal(guard({ D1: "0" }, "no-such-commit").code, 1);
  // A repo with a commit from before and one after
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: old, encoding: "utf8" }).trim();
  git("init", "-q"), git("add", "."), git("commit", "-qm", "before");
  const before = git("rev-parse", "HEAD");
  mkdirSync(join(old, "src/capabilities/phone"), { recursive: true });
  writeFileSync(join(old, "src/capabilities/phone/phone-region.ts"), "x");
  git("add", "."), git("commit", "-qm", "after");
  assert.equal(guard({ D1: "1", OP_GUARD_ROOT: old }, before).code, 1);
  assert.equal(guard({ D1: "1", OP_GUARD_ROOT: old }, "HEAD").code, 0);
  // Every way this repo deploys asks it first
  const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  for (const k of ["deploy", "deploy:one-file"]) assert.match(scripts[k], /node scripts\/deploy-guard\.mjs && .*wrangler deploy/);
  assert.match(readFileSync(join(ROOT, "scripts/check-release.mjs"), "utf8"), /scripts\/deploy-guard\.mjs"\)\]/);
});

await test("a good release: 0% of the traffic, asked by name, and the old one alone again after", async () => {
  answers = (_k, _n, override) => ({ release: override ? NEW : OLD });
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
await test("a website or an app must answer 200 itself: not a redirect, not a page of ours", async () => {
  for (const kind of ["site", "app"] as Kind[]) {
    answers = (k) => (k === kind ? { release: NEW, status: 302 } : { release: NEW });
    const away = await run("before");
    assert.equal(away.code, 2, away.out);
    assert.match(away.out, /sends visitors on to/);
    restored(away);
    answers = (k) => (k === kind ? { release: NEW, object: null } : { release: NEW });
    const ours = await run("before");
    assert.equal(ours.code, 1, ours.out);
    assert.match(ours.out, /not from a company/);
  }
});
await test("another release that goes live meanwhile stays: during the build, and during the check", async () => {
  const other = JSON.stringify({ versions: [{ version_id: OTHER, percentage: 100 }] });
  answers = () => ({ release: NEW });
  const b = await run("before", { OTHER_IN_BUILD: "1" });
  assert.equal(b.code, 2, b.out);
  assert.match(b.out, /during the build/);
  assert.ok(!b.asked.some((a) => a.startsWith("versions deploy")), b.asked.join("\n"));
  assert.equal(readFileSync(live, "utf8"), other);
  // Good answers and bad ones: either way they say nothing about what is live
  for (const status of [200, 404]) {
    answers = (_k, i) => {
      if (i === 2) writeFileSync(live, other);
      return _k === "app" ? { release: NEW, status } : { release: NEW };
    };
    const c = await run("before");
    assert.equal(c.code, 2, c.out);
    assert.match(c.out, /someone else deployed during the check/);
    assert.equal(c.asked.filter((a) => a.startsWith("versions deploy")).length, 1);
    assert.equal(readFileSync(live, "utf8"), other);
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
  answers = (_k, i, override) => (assert.equal(override, false), { release: NEW, object: i < 14 ? "another" : "good" });
  const r = await run("after", { LIVE: NEW, OP_RELEASE_WAIT_MS: "30000" });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.asked, ["deployments status --name openpolsia-prod --json"]);
  answers = () => ({ release: NEW, object: "another" });
  const awake = await run("after", { LIVE: NEW });
  assert.equal(awake.code, 2, awake.out);
  assert.match(awake.out, /was the company asleep/);
  // It runs it, but the second part doesn't load in it
  answers = () => ({ release: NEW, object: "broken" });
  const broken = await run("after", { LIVE: NEW });
  assert.equal(broken.code, 1, broken.out);
  assert.match(broken.out, /second part doesn't load/);
});
server.close();
rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
