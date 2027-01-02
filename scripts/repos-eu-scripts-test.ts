// The scripts of the Git transfer to the EU, run for real against a made-up
// platform on this machine: `opadmin.sh repos-eu` (check, transfer) ends and
// says what is left, and prove-eu-repos.sh never says "Proven." for what it
// didn't see. They go with transferToEu.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = mkdtempSync(join(tmpdir(), "op-eu-scripts-"));
let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n  ${(e as Error).stack}`);
  }
}

const COMPANY = "co-proof";
type Out = Record<string, unknown>;
/** What the platform answers: the report, each check, each transfer; `calls`: of a company's object */
let world: { asked: number; repos: string[]; check: (repo: string) => Out | string; transfer: () => Out | string; link: () => boolean; after?: (what: string, from: number) => Promise<void> };
let calls = 0;
let requests = 0;
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", async () => {
    const from = Date.now();
    const url = new URL(req.url!, "http://x");
    if (url.pathname.startsWith("/git/")) {
      if (!world.link()) return void res.writeHead(401, { "WWW-Authenticate": "Basic" }).end();
      const adv = spawnSync("git", ["upload-pack", "--stateless-rpc", "--advertise-refs", join(ROOT, "source")]).stdout;
      return void res.writeHead(200, { "Content-Type": "application/x-git-upload-pack-advertisement" }).end(Buffer.concat([Buffer.from("001e# service=git-upload-pack\n0000"), adv]));
    }
    assert.equal(url.pathname, "/admin/api/repos-eu");
    requests++;
    let out: Out | string;
    let what = "";
    if (req.method === "GET" && url.searchParams.get("company")) out = { name: "Proof", region: "eu", domains: 0, payments: 0, people: 0 };
    else if (req.method === "GET") {
      what = "report";
      calls += world.asked;
      out = { ready: !world.repos.length, repos: world.repos.map((repo) => ({ company: COMPANY, repo, trash: false, storage: `${COMPANY}--${repo}` })), old: [], unknown: [], noCompany: [], strayInEu: [], failed: [], asked: world.asked };
    } else {
      calls++;
      const b = JSON.parse(body);
      what = b.do;
      out = b.do === "check" ? world.check(b.storage.slice(COMPANY.length + 2)) : world.transfer();
    }
    if (what) await world.after?.(what, from);
    res.end(typeof out === "string" ? out : JSON.stringify(out));
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// A home with an admin token that opens nothing, and Cloudflare's tool replaced
mkdirSync(join(ROOT, "home/.openpolsia"), { recursive: true });
writeFileSync(join(ROOT, "home/.openpolsia/admin-token"), "made-up\n2999-01-01T00:00:00\n");
mkdirSync(join(ROOT, "bin"));
writeFileSync(
  join(ROOT, "bin/npx"),
  `#!/usr/bin/env bash
case "$*" in
  *"artifacts namespaces get"*) echo '{"jurisdiction":"eu"}' ;;
  *"artifacts repos get"*) r=$5; ns=$7; if [ -e "$FAKE/$ns/$r" ]; then echo '{}'; else echo "Repository not found"; exit 1; fi ;;
  *"wrangler tail"*) exec tail -n +1 -f "$FAKE/tail" ;;
  *) echo "unexpected: $*" >&2; exit 9 ;;
esac
`
);
chmodSync(join(ROOT, "bin/npx"), 0o755);
const run = (script: string, args: string[], opts: { input?: string; env?: Record<string, string> } = {}) =>
  new Promise<{ code: number | null; out: string }>((done) => {
    const p = spawn("bash", [join("scripts", script), ...args], {
      env: { PATH: `${join(ROOT, "bin")}:${process.env.PATH}`, HOME: join(ROOT, "home"), OPENPOLSIA_URL: BASE, FAKE: join(ROOT, "fake"), GIT_CONFIG_NOSYSTEM: "1", TAIL_ROUNDS: "2", TAIL_WAIT: "0", ...opts.env } as any
    });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => done({ code, out }));
    p.stdin.end(opts.input ?? "");
  });
const start = (w: Partial<typeof world>) => {
  calls = requests = 0;
  world = { asked: 1, repos: [], check: () => ({}), transfer: () => ({ done: [], left: 0 }), link: () => true, ...w };
};
const lastLine = (out: string) => out.trim().split("\n").pop()!;

await test("opadmin.sh repos-eu transfer: two repos that fail each time end it at a second failure, and it counts its calls", async () => {
  /** The lines of EU_CALLS */
  const read = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { what: string; calls: number; from: number; seconds: number; ok: boolean });
  let n = 0;
  const cycle = [
    { done: [{ goesOn: "ant", far: "read 1 of 3" }], left: 2 },
    { done: [{ failed: "ant", why: "no" }, { goesOn: "zoo", far: "read 1 of 3" }], left: 2 },
    { done: [{ failed: "zoo", why: "no" }, { goesOn: "ant", far: "read 1 of 3" }], left: 2 }
  ];
  start({ asked: 3, repos: ["ant", "zoo"], transfer: () => cycle[n++ % 3] });
  const file = join(ROOT, "calls-1");
  const r = await run("opadmin.sh", ["repos-eu", "transfer", COMPANY], { env: { EU_CALLS: file } });
  assert.equal(r.code, 0, r.out);
  assert.equal(n, 5, r.out);
  assert.match(r.out, /STOPPED co-proof: ant failed twice/);
  assert.match(r.out, /to move: co-proof zoo/);
  assert.equal(read(file).reduce((a, b) => a + b.calls, 0), calls);
  assert.ok(read(file).every((c) => c.ok && c.seconds > 0 && c.from > 1.7e9), JSON.stringify(read(file)));
  // A too large one (it fails in each call) next to one that needs several, after its first failure: that one goes on to its end
  n = 0;
  const steps: Out[] = [
    { done: [{ failed: "big", why: "too large" }, { goesOn: "zoo", far: "read 1 of 3" }], left: 2 },
    { done: [{ failed: "big", why: "too large" }, { goesOn: "zoo", far: "read 2 of 3" }], left: 2 },
    { done: [{ failed: "big", why: "too large" }, { goesOn: "zoo", far: "copied" }], left: 2 },
    { done: [{ failed: "big", why: "too large" }, { moved: "zoo", branches: 1, tags: 0, objects: 3, pushes: 3, linksUntil: null }], left: 1 },
    { done: [{ failed: "big", why: "too large" }], left: 1 }
  ];
  start({ repos: ["big", "zoo"], transfer: () => steps[n++] });
  const both = await run("opadmin.sh", ["repos-eu", "transfer", COMPANY]);
  assert.match(both.out, /moved zoo/);
  assert.match(both.out, /STOPPED co-proof: big failed twice/);
  assert.equal(n, 5, both.out);
  // A call that stopped: said so, and nothing more is asked
  start({ repos: ["ant"], transfer: () => "error code: 1101" });
  const file2 = join(ROOT, "calls-2");
  const cut = await run("opadmin.sh", ["repos-eu", "transfer", COMPANY], { env: { EU_CALLS: file2 } });
  assert.deepEqual(read(file2).map((c) => [c.what, c.ok]), [["report", true], ["transfer", false], ["report", true]]);
  assert.match(cut.out, /CALL FAILED co-proof: error code: 1101\. Its repo stays/);
  assert.equal(requests, 3);
});

await test("opadmin.sh repos-eu check: a repo still going on after 200 calls is said to be not checked, and the next one is", async () => {
  start({ repos: ["ant", "zoo"], check: (repo) => (repo === "ant" ? { goesOn: "ant", far: "read 1 of 9" } : { repo, branches: 1, tags: 0, objects: 3, pushes: 1, bytes: 10, waits: null }) });
  const r = await run("opadmin.sh", ["repos-eu", "check", COMPANY]);
  assert.match(r.out, /NOT CHECKED co-proof--ant: still going on after 200 calls \(read 1 of 9\)/);
  assert.match(r.out, /co-proof--zoo: 1 branches/);
  assert.equal(calls, 1 + 200 + 1);
});

// ---------- The proof ----------

const git = (cwd: string, ...args: string[]) => {
  const p = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(p.status, 0, p.stderr);
  return p.stdout.trim();
};
mkdirSync(join(ROOT, "source"));
git(join(ROOT, "source"), "init", "-q", "-b", "main");
writeFileSync(join(ROOT, "source/a.txt"), "a\n");
git(join(ROOT, "source"), "add", "-A");
git(join(ROOT, "source"), "commit", "-qm", "One");

const ALL = ["a-delete", "b-purge", "parts", "large", "small"];
const LIMIT = 1.5;
/** The move step with a platform that moves these. `slow`: which call takes longer than a call may
 *  (`LIMIT` here); `shown`: what the tail says of it, nothing if not given; `pair`: the first transfer is
 *  too slow and not shown, the next one takes 1.3 s and is shown */
async function move(opts: { moves: string[]; slow?: string; shown?: { outcome: string; cpuTime: number }; fails?: string; pair?: boolean }) {
  const work = mkdtempSync(join(ROOT, "work-"));
  const links = join(work, "links");
  writeFileSync(links, `small ${BASE}/git/openpolsia-companies/${COMPANY}--small.git\n`);
  const old = join(ROOT, "fake/openpolsia-companies");
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, `${COMPANY}--small`), "");
  writeFileSync(join(ROOT, "fake/tail"), "");
  const left = [...opts.moves];
  let slowed = false;
  let pairs = 0;
  const show = (from: number, e: { outcome: string; cpuTime: number }) =>
    appendFileSync(join(ROOT, "fake/tail"), JSON.stringify({ ...e, wallTime: Date.now() - from, eventTimestamp: from, event: { rpcMethod: "reposToEu" }, exceptions: e.outcome === "ok" ? [] : [{ message: "Durable Object exceeded its CPU time limit and was reset." }] }) + "\n");
  start({
    repos: [...ALL],
    check: (repo) => ({ repo, branches: 1, tags: 0, objects: 3, pushes: repo === "parts" ? 3 : 1, bytes: 10, waits: null }),
    transfer: () => {
      if (opts.fails) return opts.fails;
      const repo = left.shift();
      world.repos = left.length ? [...left] : [];
      return repo ? { done: [{ moved: repo, branches: 1, tags: 0, objects: 3, pushes: 1, linksUntil: null }], left: left.length } : { done: [], left: 0 };
    },
    link: () => world.repos.length > 0,
    after: async (what, from) => {
      if (opts.pair && what === "transfer" && ++pairs <= 2) {
        await new Promise((r) => setTimeout(r, pairs === 1 ? 2200 : 1300));
        if (pairs === 2) show(from, { outcome: "ok", cpuTime: 300 });
        return;
      }
      if (what !== opts.slow || slowed) return;
      slowed = true;
      await new Promise((r) => setTimeout(r, LIMIT * 1000 + 400));
      if (opts.shown) show(from, opts.shown);
    }
  });
  const r = await run("prove-eu-repos.sh", ["move", work, COMPANY, links], { input: "Proof\n\n", env: { TAIL_START: "0", TAIL_WAIT: "0.3", MAX_CALL: String(LIMIT) } });
  const read = (f: string) => (existsSync(join(work, f)) ? readFileSync(join(work, f), "utf8").trim() : "");
  return { ...r, work, notLive: read("not-live"), moved: read("moved") };
}

await test("prove-eu-repos.sh move: each repo's outcome; a call done in time is proven without the tail, a longer one only with its CPU time; an error or a stopped call never", async () => {
  const all = await move({ moves: ALL });
  assert.equal(all.code, 0, all.out);
  for (const r of ALL) assert.match(all.out, new RegExp(`^done +${r}$`, "m"));
  assert.equal(all.out.match(/^ok +transfer, 1 call: /gm)?.length, ALL.length, all.out);
  assert.equal(all.notLive, "", all.out);
  assert.ok(all.moved);

  const early = await move({ moves: ALL.slice(1) });
  assert.equal(early.code, 0, early.out);
  assert.match(early.out, /The delete of a-delete came before its copy, not during it/);
  assert.equal(early.notLive, "a delete during a copy");

  for (const slow of ["transfer", "report"]) {
    const unknown = await move({ moves: ALL, slow });
    assert.notEqual(unknown.code, 0, unknown.out);
    assert.match(unknown.out, /CPU NOT KNOWN/);
    assert.match(unknown.out, /NOT PROVEN: a call took 1.5 s or more and the tail didn't show its CPU time/);
    assert.equal(unknown.moved, "");
    const known = await move({ moves: ALL, slow, shown: { outcome: "ok", cpuTime: 900 } });
    assert.equal(known.code, 0, known.out);
    assert.match(known.out, /CPU seen: 900 ms/);
  }
  // The next call starts within a second of the slow one's end: its time isn't the slow one's
  const pair = await move({ moves: ALL, pair: true });
  assert.notEqual(pair.code, 0, pair.out);
  assert.match(pair.out, /^ok +transfer, 1 call: 2\.\d+ s  CPU NOT KNOWN$/m);
  assert.equal(pair.moved, "");
  const near = await move({ moves: ALL, slow: "transfer", shown: { outcome: "ok", cpuTime: 1600 } });
  assert.notEqual(near.code, 0);
  assert.match(near.out, /NOT PROVEN: a call stopped, or came near/);
  const stopped = await move({ moves: ALL, slow: "transfer", shown: { outcome: "exceededCpu", cpuTime: 900 } });
  assert.notEqual(stopped.code, 0);
  assert.match(stopped.out, /^exceededCpu 900 Durable Object exceeded its CPU/m);

  const error = await move({ moves: ALL, fails: "error code: 1101" });
  assert.notEqual(error.code, 0);
  assert.match(error.out, /^ERROR +transfer/m);
  assert.match(error.out, /NOT PROVEN: a call ended in an error/);
  assert.equal(error.moved, "");
});

await test("prove-eu-repos.sh after: \"Proven.\" only when nothing is missing, else the last line names it; another or a lost object fails", async () => {
  const COPIES = ["small", "empty", "gone", "parts", "large"];
  const setUp = (kept: string[]) => {
    const work = mkdtempSync(join(ROOT, "after-"));
    const eu = join(ROOT, "fake/openpolsia-companies-eu");
    rmSync(eu, { recursive: true, force: true });
    mkdirSync(eu, { recursive: true });
    for (const r of kept) writeFileSync(join(eu, `${COMPANY}--${r}`), "");
    for (const r of COPIES) {
      git(ROOT, "clone", "-q", "--mirror", join(ROOT, "source"), join(work, `before-${r}`));
      cpSync(join(work, `before-${r}`), join(eu, `${COMPANY}--${r}.git`), { recursive: true });
    }
    writeFileSync(join(work, "moved"), "2026-12-30T00:00:00Z\n");
    writeFileSync(join(work, "links"), COPIES.map((r) => `${r} file://${eu}/${COMPANY}--${r}.git\n`).join(""));
    return { work, eu };
  };
  const after = (work: string) => run("prove-eu-repos.sh", ["after", work, COMPANY, join(work, "links")]);

  const good = await after(setUp([]).work);
  assert.equal(good.code, 0, good.out);
  assert.equal(lastLine(good.out), "Proven.");
  // The same, but move failed or never ran
  for (const how of ["failed", "never ran"]) {
    const { work } = setUp([]);
    if (how === "failed") writeFileSync(join(work, "moved"), "");
    else rmSync(join(work, "moved"));
    const no = await after(work);
    assert.notEqual(no.code, 0, how);
    assert.match(lastLine(no.out), /NOT PROVEN: move didn't run here, or didn't end well/);
  }

  const w = setUp(["a-delete", "b-purge"]).work;
  writeFileSync(join(w, "not-live"), "something else\n");
  const kept = await after(w);
  assert.equal(kept.code, 0, kept.out);
  assert.equal(lastLine(kept.out), "The copies are the same. NOT PROVEN LIVE: something else; a delete during a copy; a purge after the transfer");
  assert.ok(!/Proven\./.test(kept.out));

  // One more object on one side, with the same refs
  const more = setUp([]);
  const before = join(more.work, "before-parts");
  writeFileSync(join(ROOT, "source/b.txt"), "b\n");
  git(join(ROOT, "source"), "add", "-A");
  git(join(ROOT, "source"), "commit", "-qm", "Two");
  git(before, "fetch", "-q", "origin", "main:refs/heads/main");
  const other = await after(more.work);
  assert.notEqual(other.code, 0);
  assert.match(lastLine(other.out), /NOT PROVEN: parts: other refs/);

  // The same refs, and a file of it gone from the copy
  const less = setUp([]);
  const copy = join(less.eu, `${COMPANY}--parts.git`);
  const blob = git(copy, "rev-parse", "main:a.txt");
  const rest = git(copy, "rev-list", "--all", "--objects", "--no-object-names").split("\n").filter((h) => h !== blob);
  const pack = spawnSync("git", ["pack-objects", "--stdout", "-q"], { cwd: copy, input: rest.join("\n") + "\n" }).stdout;
  rmSync(join(copy, "objects"), { recursive: true, force: true });
  mkdirSync(join(copy, "objects/pack"), { recursive: true });
  assert.equal(spawnSync("git", ["unpack-objects", "-q"], { cwd: copy, input: pack }).status, 0);
  const lost = await after(less.work);
  assert.notEqual(lost.code, 0, lost.out);
  assert.ok(!/Proven\./.test(lost.out), lost.out);
});

server.close();
rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
