// The cloud computer (src/capabilities/computer; research/cloud-computer.md)
// with its real object, scripts and binding; the container is this machine's
// shell (computer-fake.ts):
// - who: one app of a company an admin owns; the caller from the platform's
//   token only; closed to other owners until "open"; one company never sees
//   another's jobs, files or results
// - jobs: output, exit code, long ones from another chat, stop (the whole
//   process group), the most minutes, four at once, setup.sh first
// - files: a link in (redirects, size, a used one), out to an upload link and
//   as a result link with ranges; no link in any answer, log or row
// - kept: /work survives sleep, changed files only; what isn't kept is said
// - time: grants once per id, counted by the ms, never beyond what is left,
//   the end in the middle of a job, a crash, a restart of the object, a
//   failed start; granted = left + used, always
// - an EU company's bytes reach an AI model only after its own founder's yes
// - the way out: public web addresses only
// - the settings: refused at the deploy for every other app
//
// Run: node scripts/check.mjs computer
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { SELLER, computerWorld, later } from "./computer-fake";
import { CALLER_TOKEN_HEADER, signCaller } from "../src/capabilities/hosting/app-open-token";
import { ComputerWay } from "../src/capabilities/computer/computer";
import { DOWNLOAD, UPLOAD, wayBlocked } from "../src/capabilities/computer/computer-work";
import { COMPUTER_LIMITS as L, DAY, MIN, workPath } from "../src/capabilities/computer/computer-rules";
import { FILE_LINK_PATH } from "../src/mcp/mcp-files";
import { UPLOAD_PATH } from "../src/mcp/mcp-upload";
import { parseAppSettings } from "../src/capabilities/hosting/apps";
import { setSelfHandler } from "../src/platform/self-fetch";
import { resetCompanyRegions } from "../src/platform/company-region";
import { forgetOutsideEu } from "../src/platform/outside-eu";

let passed = 0;
let failed = 0;
const only = process.env.ONLY;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  if (only && !name.includes(only)) return;
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}
const noted: string[] = [];
console.error = (...a: unknown[]) => void noted.push(a.map(String).join(" "));
const OPEN_ID_SIGNING_KEY = JSON.stringify(await crypto.subtle.exportKey("jwk", ((await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair).privateKey));
const world = () => computerWorld({ OPEN_ID_SIGNING_KEY });
type W = ReturnType<typeof world>;
const HOST = "computer--computerplease.openpolsia.app";
/** A company, as the gate hands its token to the app */
const who = async (w: W, companyId: string, path = "/x") => ({ token: await signCaller(w.env, { caller: { companyId, app: "" }, target: { companyId: SELLER, app: "computer" }, host: HOST, method: "POST", path }), host: HOST, method: "POST", path });
const as = (w: W, company: string, b = w.binding()) => async (op: string, a: any = {}) => b.call(await who(w, company), op, a);
const until = async <T>(f: () => Promise<T>, ok: (x: T) => boolean, ms = 15_000): Promise<T> => {
  const end = performance.now() + ms;
  for (;;) {
    const x = await f();
    if (ok(x)) return x;
    if (performance.now() > end) throw new Error("never: " + JSON.stringify(x).slice(0, 600));
    await new Promise((r) => setTimeout(r, 50));
  }
};
const ended = (call: any, id: string) => until(() => call("jobs", { id, wait: 5 }), (x: any) => !["queued", "running"].includes(x.job.state));
const isOff = (call: any) => until(() => call("account"), (x: any) => x.computer === "off");
/** granted = left + used, of every company in this world */
const adds = (w: W, company: string) => {
  const x = w.of(company);
  const g = x.q("SELECT SUM(ms) AS ms, SUM(left) AS left FROM grants")[0];
  const used = x.q("SELECT SUM(used) AS n FROM runs")[0].n ?? 0;
  assert.equal(g.ms, g.left + used, `${company}: ${g.ms} granted, ${g.left} left, ${used} used`);
  return { granted: g.ms, left: g.left, used };
};
const all: W[] = [];
const fresh = () => (all.push(world()), all.at(-1)!);

await test("who: only this app of an admin's company; the caller only from the platform's token; closed to other owners until open, before anything starts", async () => {
  const w = fresh();
  const t = await who(w, "shop");
  for (const b of [w.binding({ app: "other" }), w.binding({ company: "shop" }), w.binding({ company: "side" }), w.binding({ company: "computerplease" })]) {
    const a = await b.call("own", "run", { cmd: "echo hi" });
    assert.deepEqual([a.code, a.error], ["no", '"computer" (a cloud computer) is only for the platform\'s own app "computer".']);
  }
  const closed = w.binding({ access: "owner" });
  assert.match((await closed.call(t, "run", { cmd: "echo hi" })).error, /isn't open to other companies yet/);
  assert.equal(w.objects.size, 0, "nothing was made");
  for (const bad of [{ ...t, token: null }, { ...t, path: "/y" }, { ...t, host: "evil.example" }, { ...t, token: t.token!.slice(0, -4) + "AAAA" }]) assert.equal((await w.binding().call(bad, "account")).code, "who");
  assert.equal((await closed.call(await who(w, "side"), "account")).own, true, "another company of the same owner");
  assert.equal((await closed.call("own", "account")).own, true);
  assert.equal((await w.binding().call(t, "account")).own, false);
  assert.equal((await w.binding().call(t, "linked")).code, "bad", "only the calls it has");
});

await test("no minutes: nothing starts; a grant counts once per id", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  assert.equal((await shop("run", { cmd: "echo hi" })).code, "credit");
  assert.equal(w.of("shop").box.started.length, 0);
  assert.equal((await shop("grant", { id: "a", minutes: 30, days: 365 })).made, true);
  const again = await shop("grant", { id: "a", minutes: 30, days: 365 });
  assert.deepEqual([again.made, again.secondsLeft], [false, 1800]);
  for (const bad of [{ id: "b", minutes: -5, days: 1 }, { id: "b", minutes: 5 }, { id: "", minutes: 5, days: 1 }, { id: "b", minutes: 1e9, days: 1 }]) assert.equal((await shop("grant", bad)).code, "bad");
});

await test("a job: starts the computer by itself (its container without internet but our filter), output, exit code; a second chat sees it; a failing one says so", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 30, days: 365 });
  const first = await shop("run", { cmd: "echo hello; echo oops >&2; pwd", wait: 10 });
  assert.equal(first.job.state, "done", JSON.stringify(first));
  assert.match(first.job.output, /^hello\noops\n.*\/work$/);
  const box = w.of("shop").box;
  assert.deepEqual([box.started[0].enableInternet, box.started[0].image, box.started[0].env, box.ways.map((x: any) => x[0])], [false, "cloudflare/debian-trixie", undefined, ["http", "*"]]);
  const bad = await shop("run", { cmd: "echo no; exit 3", wait: 10 });
  assert.deepEqual([bad.job.state, bad.job.exit, bad.job.output], ["failed", 3, "no"]);
  const other = await as(w, "shop")("jobs");
  assert.deepEqual(other.jobs.map((j: any) => j.state), ["failed", "done"]);
  const long = await shop("run", { cmd: "seq 1 20000", wait: 10 });
  assert.ok(long.job.output.length <= 8000 && long.job.cut && long.job.output.endsWith("20000"));
  assert.equal(readFileSync(box.path(`.jobs/${long.job.id}.log`), "utf8").split("\n").length, 20001, "the full log is a file there");
  const bar = await shop("run", { cmd: "printf 'frame 1\\rframe 2\\rframe 3\\n'", wait: 10 });
  assert.equal(bar.job.output, "frame 3", "a progress line that overwrites itself: its last state");
  adds(w, "shop");
});

await test("an EU company's bytes for an AI model: only after ITS founder's yes, before a computer starts; the app's own company's yes is no yes; the rest works", async () => {
  const w = fresh();
  const set = (id: string, region: string | null, yes: string | null) => (w.main.prepare(`UPDATE company SET region = ?, outside_eu_at = ? WHERE id = ?`).run(region, yes, id), resetCompanyRegions(), forgetOutsideEu());
  const now = new Date().toISOString();
  try {
    set("shop", "eu", null);
    set(SELLER, "eu", now);
    const shop = as(w, "shop");
    await shop("grant", { id: "a", minutes: 30, days: 365 });
    const no = await shop("peek", { cmd: "echo sound", ai: true });
    assert.deepEqual([no.code, no.bytes], ["no", undefined], JSON.stringify(no));
    assert.match(no.error, /keeps its data in the EU.*AI models.*Only the founder allows.*\/outside-eu\/shop /);
    assert.equal(w.of("shop").box.started.length, 0, "nothing started");
    // (not for a model: as before)
    const peek = (a: any) => until(() => shop("peek", a), (x: any) => !x.starting);
    assert.equal(Buffer.from((await peek({ cmd: "echo sound" })).bytes).toString(), "sound\n");
    set("shop", "eu", now);
    assert.equal(Buffer.from((await peek({ cmd: "echo sound", ai: true })).bytes).toString(), "sound\n");
    // A setting that can't be read is no yes
    set("shop", "eu", now);
    const db = w.env.DB;
    w.env.DB = { ...db, prepare: (q: string) => { if (/outside_eu_at/.test(q)) throw new Error("down"); return db.prepare(q); } };
    const unread = await shop("peek", { cmd: "echo sound", ai: true });
    w.env.DB = db;
    assert.deepEqual([unread.code, unread.bytes], ["no", undefined]);
    assert.match(unread.error, /couldn't be read just now/);
    // Not in the EU: nothing asked, whatever the app's own company said
    set(SELLER, "eu", null);
    const cafe = as(w, "cafe");
    await cafe("grant", { id: "a", minutes: 30, days: 365 });
    assert.ok((await until(() => cafe("peek", { cmd: "echo sound", ai: true }), (x: any) => !x.starting)).bytes);
  } finally {
    resetCompanyRegions();
    forgetOutsideEu();
  }
});

await test("two companies: own computers, jobs, files and results; an id of one is nothing to the other", async () => {
  const w = fresh();
  const [shop, cafe] = [as(w, "shop"), as(w, "cafe")];
  await shop("grant", { id: "a", minutes: 30, days: 365 });
  await cafe("grant", { id: "a", minutes: 30, days: 365 });
  const j = await shop("run", { cmd: "echo secret-of-shop > mine.txt; echo secret-of-shop", wait: 10 });
  assert.equal(j.job.state, "done");
  const look = await cafe("run", { cmd: "ls -a; cat mine.txt", wait: 10 });
  assert.equal(look.job.state, "failed");
  assert.doesNotMatch(JSON.stringify([look, await cafe("jobs"), await cafe("jobs", { id: j.job.id }), await cafe("stop", { id: j.job.id })]), /secret-of-shop/);
  assert.equal((await cafe("jobs", { id: j.job.id })).code, "bad");
  assert.notEqual(w.of("shop").box.dir, w.of("cafe").box.dir);
  await shop("off");
  await cafe("off");
  await isOff(shop);
  await isOff(cafe);
  assert.ok(w.FILES.keys().some((k) => k.startsWith("computer/shop/")) && w.FILES.keys().every((k) => /^computer\/(shop|cafe)\//.test(k)), "each company's own folder in R2");
});

await test("stop: the whole process group; the most minutes; four at once, the fifth waits", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  const j = (await shop("run", { cmd: "(while true; do date > alive.txt; sleep 0.1; done) & sleep 100", wait: 1 })).job;
  assert.equal((await until(() => shop("jobs", { id: j.id }), (x: any) => x.job.state === "running")).job.state, "running");
  await until(async () => existsSync(w.of("shop").box.path("alive.txt")), Boolean);
  assert.equal((await shop("stop", { id: j.id })).job.state, "stopped");
  await new Promise((r) => setTimeout(r, 300));
  const at = readFileSync(w.of("shop").box.path("alive.txt"), "utf8");
  writeFileSync(w.of("shop").box.path("alive.txt"), "dead");
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(readFileSync(w.of("shop").box.path("alive.txt"), "utf8"), "dead", "its child too (was " + at.trim() + ")");
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push((await shop("run", { cmd: "sleep 100", minutes: 1 })).job.id);
  assert.deepEqual((await shop("jobs")).jobs.slice(0, 5).map((x: any) => x.state).sort(), ["queued", "running", "running", "running", "running"]);
  later(61_000);
  const late = await until(() => shop("jobs", { id: ids[0] }), (x: any) => x.job.state === "stopped");
  assert.match(late.job.note, /Stopped after 1 minutes/);
  await until(() => shop("jobs", { id: ids[4] }), (x: any) => x.job.state === "running");
  assert.equal((await shop("run", { cmd: "x", minutes: 500 })).code, "bad");
});

await test("sleep: off after some minutes idle, /work kept and back at the next start, setup.sh run first; node_modules isn't kept; unchanged large files aren't stored again", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: `mkdir -p "a b" node_modules/x; echo hé > "a b/it's.txt"; echo 1 > node_modules/x/y; dd if=/dev/urandom of=big.mp4 bs=1048576 count=20 2>/dev/null; cksum < big.mp4 > sum; echo 'cd $(dirname $0); echo set > set.txt' > setup.sh`, wait: 10 });
  later(L.idleMs + 1000);
  const off = await isOff(shop);
  assert.match(off.note, /went to sleep/);
  assert.ok(off.filesKeptUntil);
  const box = w.of("shop").box;
  assert.equal(box.running, false);
  const big = w.of("shop").q("SELECT key FROM kept WHERE path = 'big.mp4'")[0].key;
  const back = await shop("run", { cmd: `cat "a b/it's.txt" set.txt; ls node_modules 2>&1 | wc -l | tr -d ' '; cksum < big.mp4 | cmp - sum && echo same`, wait: 10 });
  const done = await ended(shop, back.job.id);
  assert.match(done.job.output, /^hé\nset\n1\nsame$/);
  assert.equal(box.started.length, 2);
  assert.ok(box.started[1].containerSnapshot?.id, "the second start: from the tools' snapshot");
  await shop("off");
  await isOff(shop);
  assert.equal(w.of("shop").q("SELECT key FROM kept WHERE path = 'big.mp4'")[0].key, big);
  // A week without use: gone, the minutes stay
  later(L.keepMs + MIN);
  await until(async () => w.FILES.keys().length, (n) => n === 0);
  assert.ok((await shop("account")).secondsLeft > 3000);
  adds(w, "shop");
});

await test("time: from ready to off by the ms, idle too, at least a minute a start; start-up and saving aren't counted", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 30, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  await shop("off");
  await isOff(shop);
  // (a few ms more: the bytes that were kept)
  assert.ok(adds(w, "shop").used - MIN < 20, "a second's work: a minute");
  await shop("run", { cmd: "true", wait: 10 });
  later(100_000);
  await shop("off");
  await isOff(shop);
  const { used } = adds(w, "shop");
  assert.ok(used >= MIN + 100_000 && used < MIN + 106_000, String(used));
  later(DAY);
  assert.equal((await shop("account")).secondsLeft, Math.floor((30 * MIN - used) / 1000), "off costs nothing");
});

await test("the minutes end during a job: stopped to the second, files kept; new minutes: goes on", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 2, days: 365 });
  const j = (await shop("run", { cmd: "echo part > part.txt; sleep 1000", wait: 1 })).job;
  await until(async () => existsSync(w.of("shop").box.path("part.txt")), Boolean);
  later(2 * MIN + 30_000);
  const off = await isOff(shop);
  assert.match(off.note, /minutes are used up/);
  assert.equal(off.secondsLeft, 0);
  assert.equal((await shop("jobs", { id: j.id })).job.state, "stopped");
  assert.equal(adds(w, "shop").used, 2 * MIN, "never beyond what was granted");
  assert.equal((await shop("run", { cmd: "cat part.txt" })).code, "credit");
  await shop("grant", { id: "b", minutes: 30, days: 365 });
  const on = await shop("run", { cmd: "cat part.txt", wait: 10 });
  assert.equal((await ended(shop, on.job.id)).job.output, "part");
  adds(w, "shop");
});

await test("minutes that end first are used first; an ended grant is gone", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "long", minutes: 30, days: 365 });
  await shop("grant", { id: "short", minutes: 10, days: 1 });
  await shop("run", { cmd: "true", wait: 10 });
  await shop("off");
  await isOff(shop);
  const [long, short] = w.of("shop").q("SELECT id, left FROM grants ORDER BY id");
  assert.ok(long.left === 30 * MIN && 9 * MIN - short.left < 20, JSON.stringify([long, short]));
  later(DAY);
  assert.equal((await shop("account")).secondsLeft, 1800);
});

await test("a crash: the job says so, the time is given back (within limits), the next start works; a restarted object goes on with the running job", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  let j = (await shop("run", { cmd: "sleep 2; echo survived", wait: 0 })).job;
  await until(() => shop("jobs", { id: j.id }), (x: any) => x.job.state === "running");
  w.of("shop").restart();
  assert.equal((await ended(shop, j.id)).job.output, "survived");
  for (const [minutes, back] of [[20, 20], [50, 30], [20, 10]]) {
    j = (await shop("run", { cmd: "sleep 1000", minutes: 110, wait: 1 })).job;
    await until(() => shop("jobs", { id: j.id }), (x: any) => x.job.state === "running");
    await shop("grant", { id: `more${minutes}${back}`, minutes: 60, days: 365 });
    const before = w.of("shop").q("SELECT COALESCE(SUM(back), 0) AS n FROM runs")[0].n;
    // (a tick a minute, as time passes)
    for (let i = 0; i < minutes; i++) {
      later(MIN);
      await shop("account");
    }
    w.of("shop").box.crash();
    const off = await isOff(shop);
    assert.match(off.note, /went away by itself/);
    assert.equal((await shop("jobs", { id: j.id })).job.state, "failed");
    const got = (w.of("shop").q("SELECT SUM(back) AS n FROM runs")[0].n - before) / MIN;
    assert.ok(Math.abs(got - back) < 0.3, `${minutes} minutes lost, ${got} back, expected ${back}`);
    adds(w, "shop");
  }
});

await test("a start that fails: three tries, nothing counted, the job says so; a snapshot that doesn't start: the tools are installed again", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 30, days: 365 });
  const box = w.of("shop").box;
  box.broken = "start";
  const j = await shop("run", { cmd: "echo hi", wait: 10 });
  assert.deepEqual([j.job.state, /couldn't be started\. Nothing was counted/.test(j.job.note), box.started.length, j.secondsLeft], ["failed", true, 3, 1800]);
  box.broken = "";
  await shop("run", { cmd: "true", wait: 10 });
  await shop("off");
  await isOff(shop);
  box.broken = "snapshot";
  const again = await shop("run", { cmd: "echo hi", wait: 10 });
  assert.equal((await ended(shop, again.job.id)).job.output, "hi");
  assert.deepEqual(box.started.slice(-2).map((s) => !!s.containerSnapshot), [true, false]);
  adds(w, "shop");
});

await test("two chats at once: one computer, both jobs, time counted once", async () => {
  const w = fresh();
  const [one, two] = [as(w, "shop"), as(w, "shop")];
  await one("grant", { id: "a", minutes: 30, days: 365 });
  const [a, b] = await Promise.all([one("run", { cmd: "sleep 1; echo a", wait: 10 }), two("run", { cmd: "sleep 1; echo b", wait: 10 })]);
  assert.deepEqual([a.job.output, b.job.output], ["a", "b"]);
  assert.equal(w.of("shop").box.started.length, 1);
  assert.equal(w.of("shop").q("SELECT COUNT(*) AS n FROM runs")[0].n, 1);
  assert.ok(adds(w, "shop").used < 10_000);
});

await test("limits: hours a month, hours at a stretch, computers at once", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 6000, days: 365 });
  const j = (await shop("run", { cmd: "sleep 1000", minutes: 120, wait: 1 })).job;
  await until(() => shop("jobs", { id: j.id }), (x: any) => x.job.state === "running");
  later(L.upMs + 1000);
  assert.match((await isOff(shop)).note, /6 hours at a stretch/);
  w.of("shop").storage.db.prepare("INSERT INTO runs (ready, seen, ended, used) VALUES (?, ?, ?, ?)").run(Date.now(), Date.now(), Date.now(), L.monthMs);
  assert.equal((await shop("run", { cmd: "true" })).code, "limit");
  const cafe = as(w, "cafe");
  await cafe("grant", { id: "a", minutes: 30, days: 365 });
  const registry = w.env.COMPUTERS.get({ name: "registry" });
  for (let i = 0; i < L.atOnce; i++) assert.equal((await registry.enter("other" + i)).ok, true);
  const no = await cafe("run", { cmd: "true", wait: 10 });
  assert.match(no.job.note, /All computers are in use/);
  assert.equal(no.secondsLeft, 1800);
  await registry.leave("other0");
  assert.equal((await cafe("run", { cmd: "true", wait: 10 })).job.state, "done");
});

await test("a link in: a company's download link in-process, a public address through its redirects; used up, private or our own pages: refused; the link is in no answer, row or log", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  const real = globalThis.fetch;
  const seen: string[] = [];
  setSelfHandler(async (r) => {
    seen.push(r.url);
    return r.url.includes("used") ? new Response("used", { status: 410 }) : new Response("the clip", { headers: { "content-length": "8" } });
  });
  globalThis.fetch = (async (r: Request) => {
    seen.push(r.url);
    const u = new URL(r.url);
    if (u.pathname === "/go") return new Response(null, { status: 302, headers: { location: "https://cdn.example.com/v.mp4" } });
    if (u.pathname === "/trap") return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } });
    if (u.pathname === "/short") return new Response("abc", { headers: { "content-length": "10" } });
    if (u.pathname === "/huge") return new Response("abc", { headers: { "content-length": String(6e9) } });
    return new Response("public");
  }) as any;
  try {
    const get = async (url: string, path = "in/clip.mp4") => (await ended(shop, (await shop("get", { url, path })).job.id)).job;
    const ok = await get("https://openpolsia.com/mcp/file/SECRETTOKEN.mac");
    assert.deepEqual([ok.state, ok.bytes, readFileSync(w.of("shop").box.path("in/clip.mp4"), "utf8")], ["done", 8, "the clip"]);
    assert.equal((await get("https://files.example.com/go")).state, "done");
    assert.match((await get("https://openpolsia.com/mcp/file/used.x")).note, /used up, expired or wrong/);
    for (const u of ["https://openpolsia.com/api/companies", "https://169.254.169.254/x", "https://metadata.google.internal/x", "https://files.example.com/trap", "https://x.workers.dev/a"]) assert.match((await get(u)).note, /isn't allowed/, u);
    assert.ok(!seen.some((u) => /169\.254|\/api\/|internal|workers/.test(u)), "never asked");
    assert.match((await get("https://files.example.com/short", "short")).note, /broke off/);
    assert.equal(existsSync(w.of("shop").box.path("short")), false);
    assert.match((await get("https://files.example.com/huge")).note, /at most 5\.0 GB a file/);
    for (const bad of ["http://files.example.com/a", "https://u:p@files.example.com/a", "nope"]) assert.equal((await shop("get", { url: bad, path: "x" })).code, "bad", bad);
    for (const bad of ["../etc/passwd", "/etc/passwd", "a/../../x", "", "/work"]) assert.equal((await shop("get", { url: "https://files.example.com/a", path: bad })).code, "bad", bad);
    const everywhere = JSON.stringify([await shop("jobs"), w.of("shop").q("SELECT * FROM jobs"), noted]);
    assert.doesNotMatch(everywhere, /SECRETTOKEN|files\.example\.com/);
  } finally {
    globalThis.fetch = real;
  }
  assert.ok(DOWNLOAD.test(FILE_LINK_PATH + "abc_-.def") && UPLOAD.test(UPLOAD_PATH + "opup_abc"), "the paths the platform's links have");
});

await test("out: into a company's files by its upload link (sign, the bytes straight to R2, done); a result link plays with ranges, also when the computer is off, and ends after a week", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "printf 0123456789 > out.mp4; printf '<script>' > page.html", wait: 10 });
  const real = globalThis.fetch;
  const got: any = {};
  setSelfHandler(async (r) => {
    const path = new URL(r.url).pathname;
    if (path.endsWith("/sign")) {
      got.sign = await r.text();
      return Response.json({ status: 200, lines: [{ path: "out.mp4", kind: "put", type: "video/mp4", url: "https://r2.example.com/signed?sig=SECRETSIG" }] });
    }
    got.done = (got.done ?? 0) + 1;
    return Response.json(got.done === 1 ? { status: 200, saved: [], waiting: [{ path: "out.mp4" }], folder: "videos" } : { status: 200, saved: [{ path: "videos/out.mp4", bytes: 10 }], waiting: [], refused: [], folder: "videos" });
  });
  globalThis.fetch = (async (u: any, i: any) => {
    got.put = [String(u), i.method, i.headers["content-type"], await new Response(i.body).text()];
    return new Response("");
  }) as any;
  try {
    const j = (await ended(shop, (await shop("save", { path: "out.mp4", url: "https://openpolsia.com/mcp/upload/opup_SECRETUP" })).job.id)).job;
    assert.deepEqual([j.state, j.savedAs, j.bytes], ["done", "videos/out.mp4", 10], JSON.stringify(j));
    assert.equal(got.sign, "10 out.mp4\n");
    assert.deepEqual(got.put, ["https://r2.example.com/signed?sig=SECRETSIG", "PUT", "video/mp4", "0123456789"]);
    assert.equal((await shop("save", { path: "out.mp4", url: "https://evil.example/mcp/upload/opup_x" })).code, "bad", "only the platform's own upload links");
  } finally {
    globalThis.fetch = real;
  }
  const l = (await ended(shop, (await shop("link", { path: "out.mp4" })).job.id)).job;
  const html = (await ended(shop, (await shop("link", { path: "page.html" })).job.id)).job;
  await shop("off");
  await isOff(shop);
  const b = w.binding();
  const whole = await b.file(l.link);
  assert.deepEqual([whole.status, whole.headers.get("content-type"), await whole.text()], [200, "video/mp4", "0123456789"]);
  for (const [range, status, text, cr] of [["bytes=0-1", 206, "01", "bytes 0-1/10"], ["bytes=7-", 206, "789", "bytes 7-9/10"], ["bytes=-3", 206, "789", "bytes 7-9/10"], ["bytes=5-99", 206, "56789", "bytes 5-9/10"]] as const) {
    const r = await b.file(l.link, range);
    assert.deepEqual([r.status, r.headers.get("content-range"), await r.text()], [status, cr, text], range);
  }
  assert.equal((await b.file(l.link, "bytes=50-")).status, 416);
  const page = await b.file(html.link);
  assert.match(page.headers.get("content-disposition")!, /^attachment/);
  assert.match(page.headers.get("content-security-policy")!, /sandbox/);
  for (const bad of ["", "d" + "0".repeat(96), l.link.slice(0, -1) + (l.link.endsWith("0") ? "1" : "0")]) assert.equal((await b.file(bad)).status, 404);
  assert.equal((await w.binding({ app: "other" }).file(l.link)).status, 404);
  assert.doesNotMatch(JSON.stringify([await shop("jobs"), w.of("shop").q("SELECT * FROM jobs"), noted]), /SECRET/);
  later(L.keepMs + MIN);
  assert.equal((await b.file(l.link)).status, 404);
  adds(w, "shop");
});

await test("look: a command's bytes, up to 1 MB; its error is said; a big answer refused", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  assert.equal((await shop("peek", { cmd: "echo hi" })).starting, true, "it is off: starting, ask again");
  const p = await until(() => shop("peek", { cmd: "printf '\\000\\377'" }), (x: any) => !x.starting);
  assert.deepEqual([...new Uint8Array(p.bytes)], [0, 255]);
  assert.equal((await shop("peek", { cmd: "head -c 2000000 /dev/zero" })).code, "large");
  const bad = await shop("peek", { cmd: "ls nothing-here" });
  assert.ok(bad.code === "command" && /nothing-here/.test(bad.error));
  assert.deepEqual((({ path, written }) => ({ path, written }))(await shop("write", { path: "a b/c.srt", text: "hé" })), { path: "/work/a b/c.srt", written: 3 });
  assert.equal(readFileSync(w.of("shop").box.path("a b/c.srt"), "utf8"), "hé");
});

await test("a job's environment and the computer itself hold no key, token or address of ours", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  const src = readFileSync("src/capabilities/computer/computer-rules.ts", "utf8") + readFileSync("src/capabilities/computer/computer-work.ts", "utf8");
  assert.doesNotMatch(src, /R2_SECRET|R2_ACCESS|BETTER_AUTH_SECRET|STRIPE/);
  const j = await shop("run", { cmd: "env", wait: 10 });
  assert.doesNotMatch(j.job.output, /test-secret-for-the-computer|"kty"/);
});

await test("the way out: public web addresses on the usual ports; private, metadata and our own refused; redirects go back to the computer", async () => {
  for (const u of ["http://169.254.169.254/", "http://10.0.0.1/", "http://localhost/", "http://metadata.google.internal/", "https://[::1]/", "https://firmkit.ai/", "https://openpolsia.com/", "https://x.workers.dev/", "https://example.com:25/", "https://example.com:8080/", "http://1.1.1.1/", "https://a.nip.io/"]) assert.ok(wayBlocked(new URL(u)), u);
  for (const u of ["http://deb.debian.org/debian", "https://pypi.org/simple", "https://registry.npmjs.org/x", "https://github.com/a/b"]) assert.equal(wayBlocked(new URL(u)), null, u);
  const real = globalThis.fetch;
  let asked: Request[] = [];
  globalThis.fetch = (async (r: Request) => (asked.push(r), new Response("ok"))) as any;
  try {
    const way: any = new (ComputerWay as any)({}, {});
    assert.equal((await way.fetch(new Request("https://pypi.org/simple"))).status, 200);
    assert.equal(asked[0].redirect, "manual");
    assert.equal((await way.fetch(new Request("http://169.254.169.254/latest/meta-data"))).status, 403);
    assert.equal(asked.length, 1);
  } finally {
    globalThis.fetch = real;
  }
});

await test("openpolsia.json: \"computer\" is owner or open; it isn't named where other apps read", () => {
  const p = (x: unknown) => parseAppSettings(JSON.stringify(x)) as any;
  assert.equal(p({ computer: "owner" }).computer, "owner");
  assert.equal(p({ computer: "open" }).computer, "open");
  assert.match(p({ computer: true }).error, /"owner" .* or "open"/);
  assert.doesNotMatch(p({ nope: 1 }).error, /computer/);
  assert.equal(p({}).computer, undefined);
});

await test("a path is always inside /work", () => {
  assert.deepEqual(["a.mp4", "/work/a.mp4", "./a//b.mp4", "/work/../etc/x", "/workshop/a", "../x", "a\nb"].map(workPath), ["/work/a.mp4", "/work/a.mp4", "/work/a/b.mp4", null, null, null, null]);
});

for (const w of all) await w.stop();
console.log(`${passed} ok, ${failed} failed`);
process.exit(failed ? 1 : 0);
