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
// - the way out: public web addresses only, its bytes counted by host
// - closed again by the platform's switch; a company in the trash or deleted
// - the settings: refused at the deploy for every other app
//
// Run: node scripts/check.mjs computer
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lookCommand, type LookAt } from "../src/capabilities/computer/computer-look";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import toolFiles from "../src/capabilities/computer/tools/files.txt";
import { ROOT, SELLER, computerWorld, later } from "./computer-fake";
import { CALLER_TOKEN_HEADER, signCaller } from "../src/capabilities/hosting/app-open-token";
import { ComputerWay } from "../src/capabilities/computer/computer";
import { DOWNLOAD, UPLOAD, setComputerMayOpen, wayBlocked } from "../src/capabilities/computer/computer-work";
import { COMPUTER_LIMITS as L, TOOLS, WAIT, DAY, MIN, workPath } from "../src/capabilities/computer/computer-rules";
import { BOX_PART } from "../src/platform/container-files";
import { FILE_LINK_PATH } from "../src/mcp/mcp-files";
import { UPLOAD_PATH } from "../src/mcp/mcp-upload";
import { parseAppSettings } from "../src/capabilities/hosting/apps";
import { setSelfHandler } from "../src/platform/self-fetch";
import { resetCompanyRegions } from "../src/platform/company-region";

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

await test("a grant of the app can't take a name the platform books under: time given back always arrives", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  for (const id of ["back-1", "hold-x"]) assert.equal((await shop("grant", { id, minutes: 1, days: 1 })).code, "bad", id);
  assert.equal(w.of("shop").q("SELECT * FROM grants").length, 0);
  assert.equal((await shop("grant", { id: "buy-back-1", minutes: 1, days: 1 })).made, true);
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

await test("an EU company's computer is in the EU, and works while its owner blocks AI and phone outside it", async () => {
  const w = fresh();
  const ns = w.env.COMPUTERS as any;
  const asked: string[] = [];
  const real = ns.jurisdiction;
  ns.jurisdiction = (where: string) => (asked.push(where), real(where));
  try {
    w.main.prepare(`UPDATE company SET region = 'eu', outside_eu_blocked_at = '2026-12-29' WHERE id = 'shop'`).run();
    resetCompanyRegions();
    const [shop, cafe] = [as(w, "shop"), as(w, "cafe")];
    for (const c of [shop, cafe]) await c("grant", { id: "a", minutes: 30, days: 365 });
    assert.ok(asked.length > 0 && asked.every((x) => x === "eu"));
    asked.length = 0;
    assert.equal((await shop("run", { cmd: "echo sound", wait: 10 })).job.output, "sound");
    assert.ok(asked.length > 0);
    asked.length = 0;
    await cafe("account");
    assert.deepEqual(asked, [], "a company outside the EU");
  } finally {
    resetCompanyRegions();
  }
});

await test("closed again: the platform's switch alone refuses every call of another owner's company, whatever the app says, and stops its computer; own companies go on", async () => {
  const w = fresh();
  const [shop, side] = [as(w, "shop"), as(w, "side")];
  for (const c of [shop, side]) await c("grant", { id: "a", minutes: 60, days: 365 });
  const j = (await shop("run", { cmd: "echo x > x.txt; sleep 100", wait: 1 })).job.id;
  await until(async () => w.of("shop").box.running, Boolean);
  try {
    setComputerMayOpen(false);
    for (const op of ["account", "run", "jobs", "peek", "grant", "link", "unlink", "off"]) assert.match((await shop(op, { id: "b", cmd: "true", minutes: 5, days: 1 })).error, /isn't open to other companies/, op);
    assert.ok(!(await side("run", { cmd: "true" })).error);
    later(2 * MIN);
    await until(async () => w.of("shop").box.running, (x) => !x);
    setComputerMayOpen(true);
    const off: any = await until(() => shop("account"), (x: any) => x.computer === "off");
    assert.match(off.note, /isn't open to other companies/);
    assert.ok(off.filesKeptUntil);
    assert.equal((await shop("jobs", { id: j })).job.state, "stopped");
  } finally {
    setComputerMayOpen(true);
  }
});

const drop = (w: W, id: string) => w.main.prepare("DELETE FROM company WHERE id = ?").run(id);
const empty = (w: W, id: string) => ["kept", "links", "jobs", "grants", "runs", "way"].every((t) => !w.of(id).q(`SELECT 1 FROM ${t}`).length);
await test("a company deleted for good: its computer stops without saving, while on, going off or off; all it kept goes, its links stop", async () => {
  for (const when of ["on", "going off", "off"]) {
    const w = fresh();
    const shop = as(w, "shop");
    await shop("grant", { id: "a", minutes: 60, days: 365 });
    await shop("run", { cmd: "echo private > p.txt", wait: 10 });
    const l = await ended(shop, (await shop("link", { path: "p.txt" })).job.id);
    const b = w.binding();
    assert.equal((await b.file(l.job.link)).status, 200, when);
    if (when === "off") {
      await shop("off");
      await isOff(shop);
      assert.equal(w.FILES.keys().length, 2);
    }
    let puts = 0;
    const put = w.FILES.put;
    (w.FILES as any).put = (...a: any[]) => (puts++, (put as any)(...a));
    drop(w, "shop");
    assert.equal((await b.file(l.job.link)).status, 404, "its link stops at once");
    if (when === "on") later(2 * MIN);
    if (when === "going off") await w.of("shop").now().op("shop", "off", {});
    if (when === "off") later(L.keepMs + MIN);
    await until(async () => empty(w, "shop") && !w.FILES.keys().length, Boolean);
    assert.deepEqual([w.of("shop").box.running, puts, await w.of("shop").storage.get("s")], [false, 0, undefined], when);
  }
});

await test("a company in the trash: its computer stops, files are kept, links stop; restored: all back. A database that can't be read saves nothing and deletes nothing", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "echo mine > p.txt", wait: 10 });
  const l = await ended(shop, (await shop("link", { path: "p.txt" })).job.id);
  const db = w.env.DB;
  w.env.DB = { ...db, prepare: (q: string) => { if (/company_trash/.test(q)) throw new Error("down"); return db.prepare(q); } };
  later(2 * MIN);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(w.of("shop").box.running, true, "not known: it goes on");
  assert.equal((await w.binding().file(l.job.link)).status, 404);
  w.env.DB = db;
  w.main.prepare("INSERT INTO company_trash (company_id, user_id, name, company, deleted_at, purge_at) VALUES ('shop', 'u_sam', 'shop', '{}', 'x', 'x')").run();
  drop(w, "shop");
  later(2 * MIN);
  await until(async () => (await w.of("shop").storage.get("s")).phase === "off", Boolean);
  assert.equal((await w.binding().file(l.job.link)).status, 404);
  w.main.prepare("DELETE FROM company_trash").run();
  w.main.prepare("INSERT INTO company (id, user_id, name, slug, method, created_at) VALUES ('shop', 'u_sam', 'shop', 'shop', 'x', 'x')").run();
  assert.match((await shop("account")).note, /in the trash/);
  assert.equal((await w.binding().file(l.job.link)).status, 200);
  const back = await ended(shop, (await shop("run", { cmd: "cat p.txt" })).job.id);
  assert.equal(back.job.output, "mine");
});

await test("unlink: the link stops and its file goes, also by its whole address; not another company's", async () => {
  const w = fresh();
  const [shop, cafe] = [as(w, "shop"), as(w, "cafe")];
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "echo a > a.txt", wait: 10 });
  const link = async () => (await ended(shop, (await shop("link", { path: "a.txt" })).job.id)).job.link as string;
  const [one, two] = [await link(), await link()];
  assert.match((await cafe("unlink", { link: one })).error, /no such link/);
  assert.equal((await w.binding().file(one)).status, 200);
  assert.deepEqual((await shop("unlink", { link: `https://${HOST}/f/${one}/a.txt` })).removed, true);
  assert.deepEqual([(await w.binding().file(one)).status, (await w.binding().file(two)).status, w.FILES.keys().length], [404, 200, 1]);
  for (const bad of [one, "", undefined, "x"]) assert.equal((await shop("unlink", { link: bad })).code, "bad");
});

await test("what is kept is checked by us, not by the script on the computer: count, whole sizes, the total, names, and how much it prints", async () => {
  const lies: [string, string, (kept: any[], note: string) => void][] = [
    ["sizes and names", `for x in [("ok.bin", 3), ("ok.bin", 3), ("neg.bin", -5), ("neg2.bin", -1e13), ("half.bin", 1.5), ("text.bin", "9"), ("big.bin", ${L.fileBytes + 1}), ("../ctl/pack.py", 3), ("/etc/passwd", 3)]: print(json.dumps({"path": x[0], "size": x[1], "mtime": 1}))`, (k, note) => (assert.deepEqual(k.map((x) => x.path), ["ok.bin"]), assert.match(note, /Not kept: .*neg\.bin/))],
    ["the total", `print(json.dumps({"path": "neg.bin", "size": -10**14, "mtime": 1}))\nfor i in range(4): print(json.dumps({"path": "f%d" % i, "size": ${L.fileBytes}, "mtime": 1}))`, (k) => assert.equal(k.length, 0)],
    ["too many", `for i in range(1500): print(json.dumps({"path": "f%d" % i, "size": 0, "mtime": 1}))`, (k, note) => (assert.equal(k.length, 0), assert.match(note, /couldn't be kept/))],
    ["endless", `\nwhile True: print("x" * 100000)`, (k, note) => (assert.equal(k.length, 0), assert.match(note, /couldn't be kept/))]
  ];
  for (const [name, lie, check] of lies) {
    const w = fresh();
    const shop = as(w, "shop");
    await shop("grant", { id: "a", minutes: 60, days: 365 });
    await shop("run", { cmd: "printf abc > ok.bin", wait: 10 });
    const box = w.of("shop").box;
    const sizes: number[] = [];
    const put = w.FILES.put;
    (w.FILES as any).put = (k: string, ...a: any[]) => (sizes.push(1), (put as any)(k, ...a));
    writeFileSync(box.path("../ctl/pack.py"), `import json\n${lie}\nprint(json.dumps({"small": "", "count": 0, "out": [], "outCount": 0}))\n`);
    await shop("off");
    const off: any = await isOff(shop);
    check(w.of("shop").q("SELECT path, size FROM kept"), off.note);
    if (name === "endless") assert.ok(noted.some((x) => /printed too much/.test(x)), "cut off, not read to its end");
    if (name === "the total") assert.ok(sizes.length <= 2, "no more is read than may be kept: " + sizes.length);
    adds(w, "shop");
  }
});

const all6 = async (shop: any, cmd: string) => {
  for (let i = 0; i < 6; i++) await shop("run", { cmd });
};
const starts = (w: W, id: string) => w.of(id).box.started.length;
const quiet = (ms: number) => new Promise((r) => setTimeout(r, ms));
await test("off with jobs waiting: all of them end and it stays off; what is asked after that starts it again", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await all6(shop, "sleep 300");
  await until(() => shop("account"), (a: any) => a.computer === "on");
  await shop("off");
  await isOff(shop);
  await quiet(700);
  const a: any = await shop("jobs");
  assert.deepEqual([a.computer, starts(w, "shop"), a.jobs.map((j: any) => j.state)], ["off", 1, Array(6).fill("stopped")]);
  adds(w, "shop");
  // Off and at once a new job, while the first ones are still being started
  // (slowly, so off always lands in between): that one runs
  const box = w.of("shop").box;
  const exec = box.exec;
  box.exec = async (cmd: string[], o: any) => (await quiet(cmd.join(" ").includes("setsid") ? 200 : 0), exec.call(box, cmd, o));
  await all6(shop, "sleep 300");
  await until(() => shop("account"), (x: any) => x.computer === "on");
  await shop("off");
  const after = (await shop("run", { cmd: "echo after" })).job.id;
  const j = await ended(shop, after);
  box.exec = exec;
  assert.deepEqual([j.job.state, j.job.output, starts(w, "shop")], ["done", "after", 3]);
  // Turned off while it starts, and asked for again
  await shop("off");
  await isOff(shop);
  const old = (await shop("run", { cmd: "echo old" })).job.id;
  await shop("off");
  const again = await ended(shop, (await shop("run", { cmd: "echo new" })).job.id);
  assert.equal(again.job.output, "new");
  assert.equal((await shop("jobs", { id: old })).job.state, "stopped");
});

await test("the minutes end with a setup.sh and a job waiting: off once, never on again by itself", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "echo 'sleep 100' > setup.sh", wait: 10 });
  await shop("off");
  await isOff(shop);
  const id = (await shop("run", { cmd: "echo mywork" })).job.id;
  await until(() => shop("account"), (a: any) => a.computer === "on");
  const n = starts(w, "shop");
  later(61 * MIN);
  await isOff(shop);
  await quiet(700);
  const a: any = await shop("jobs");
  assert.deepEqual([a.computer, starts(w, "shop"), a.secondsLeft], ["off", n, 0]);
  const j = a.jobs.find((x: any) => x.id === id);
  assert.equal(j.state, "stopped");
  assert.match(j.note, /minutes are used up/);
  adds(w, "shop");
});

await test("a transfer that stalls: stop ends it at once, the most it may take ends it by itself; no half file, no link, no minutes lost", async () => {
  const real = globalThis.fetch;
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 600, days: 365 });
  await shop("run", { cmd: "head -c 3000000 /dev/zero > big.bin", wait: 10 });
  let cut = 0;
  const stalls = () => new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(10)), cancel: () => void cut++ }));
  globalThis.fetch = (async () => stalls()) as any;
  const put = w.FILES.put;
  try {
    const get = async () => (await shop("get", { url: "https://files.example.com/a.mp4", path: "a.mp4", minutes: 1 })).job.id;
    const one = await get();
    await until(() => shop("jobs", { id: one }), (x: any) => x.job.state === "running");
    await quiet(200);
    assert.equal((await shop("stop", { id: one })).job.state, "stopped");
    await until(async () => cut, (n) => n === 1);
    const two = await get();
    await until(() => shop("jobs", { id: two }), (x: any) => x.job.state === "running");
    later(2 * MIN);
    const late: any = await ended(shop, two);
    assert.equal(late.job.state, "stopped");
    assert.match(late.job.note, /after 1 minutes, the most/);
    await until(async () => cut, (n) => n === 2);
    // A link whose storing never ends
    (w.FILES as any).put = (_k: string, body: any) => (void body.getReader().read().catch(() => {}), new Promise(() => {}));
    const out = Number(w.of("shop").q("SELECT SUM(out) AS n FROM runs")[0].n);
    const l = (await shop("link", { path: "big.bin" })).job.id;
    await quiet(300);
    assert.equal((await shop("stop", { id: l })).job.state, "stopped");
    await quiet(100);
    assert.equal(Number(w.of("shop").q("SELECT SUM(out) AS n FROM runs")[0].n) - out, 3_000_000, "stopped halfway it counts whole");
    assert.equal(w.of("shop").q("SELECT * FROM links").length, 0);
    assert.doesNotMatch((await shop("run", { cmd: "ls", wait: 10 })).job.output, /a\.mp4/);
    // Nothing keeps it on now
    later(4 * MIN);
    (w.FILES as any).put = put;
    await isOff(shop);
  } finally {
    (w.FILES as any).put = put;
    globalThis.fetch = real;
  }
});

await test("a computer that never answers: given up within a minute, also after \"off\"; a call doesn't wait for it; its time is given back", async () => {
  const was = { ...WAIT };
  Object.assign(WAIT, { short: 400, call: 200, list: 400 });
  try {
    for (const how of ["by itself", "off"]) {
      const w = fresh();
      const shop = as(w, "shop");
      await shop("grant", { id: "a", minutes: 600, days: 365 });
      await shop("run", { cmd: "true", wait: 10 });
      const { box } = w.of("shop");
      const exec = box.exec;
      box.exec = () => new Promise(() => {});
      if (how === "off") await shop("off");
      const began = performance.now();
      // (after "off" a new job would start a new computer, as broken here)
      const j: any = how === "off" ? await shop("account") : await shop("run", { cmd: "echo x", wait: 1 });
      assert.ok(performance.now() - began < 3000, "the call comes back");
      await until(async () => box.running, (on) => !on, 30_000);
      box.exec = exec;
      if (how === "off") continue;
      await isOff(shop).catch(() => {});
      assert.match((await shop("jobs", { id: j.job.id })).job.note, /went away by itself/);
      assert.equal(w.of("shop").q("SELECT why FROM runs")[0].why, "gone");
      adds(w, "shop");
    }
  } finally {
    Object.assign(WAIT, was);
  }
});

await test("a lost alarm: the next call sets it again, and the time ends as it should", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 5, days: 365 });
  await shop("run", { cmd: "sleep 500", wait: 1 });
  const st = w.of("shop").storage;
  const set = st.setAlarm;
  st.setAlarm = async () => {};
  await until(async () => (await st.deleteAlarm(), await quiet(60), await st.getAlarm()), (a) => a === null);
  await quiet(5200);
  await st.deleteAlarm();
  st.setAlarm = set;
  later(10 * MIN);
  await quiet(200);
  assert.equal(w.of("shop").box.running, true, "nothing looks after it");
  await shop("account");
  assert.match((await isOff(shop) as any).note, /minutes are used up/);
  adds(w, "shop");
});

await test("COMPUTERS_STOP: every call and every link is refused, no computer starts, the running one saves and stops; switched back, the files are there", async () => {
  const w = fresh();
  const [shop, side] = [as(w, "shop"), as(w, "side")];
  for (const c of [shop, side]) await c("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "echo kept > k.txt", wait: 10 });
  const l = await ended(shop, (await shop("link", { path: "k.txt" })).job.id);
  await all6(shop, "sleep 300");
  // (it comes with a new version of the server: its objects start again)
  await side("run", { cmd: "true" });
  w.env.COMPUTERS_STOP = "1";
  for (const op of ["account", "run", "jobs", "grant", "link", "off"]) assert.match((await shop(op, { cmd: "true", id: "x", minutes: 1, days: 1 })).error, /All computers are stopped/, op);
  assert.equal((await w.binding().file(l.job.link)).status, 404);
  later(MIN);
  await until(async () => w.of("shop").box.running || w.of("side").box.running, (on) => !on);
  await until(async () => (await w.of("shop").storage.get("s")).phase === "off" && (await w.of("side").storage.get("s")).phase === "off", Boolean);
  const n = [starts(w, "shop"), starts(w, "side")];
  await quiet(500);
  assert.deepEqual([starts(w, "shop"), starts(w, "side")], n);
  assert.deepEqual(await w.of("shop").now().enter("x").then((r: any) => r.ok), false);
  delete w.env.COMPUTERS_STOP;
  assert.equal((await ended(shop, (await shop("run", { cmd: "cat k.txt" })).job.id)).job.output, "kept");
});

await test("save takes an upload link that ends in ?path=; storing /work costs no minutes, only the day's bytes", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "echo x > out.mp4; head -c 60000000 /dev/zero > big.bin", wait: 10 });
  const seen: string[] = [];
  setSelfHandler(async (r) => (seen.push(new URL(r.url).pathname + new URL(r.url).search), Response.json({ error: "x" })));
  await ended(shop, (await shop("save", { path: "out.mp4", url: "https://openpolsia.com/mcp/upload/opup_abc?path=out.mp4" })).job.id);
  assert.deepEqual(seen, ["/mcp/upload/opup_abc/sign"]);
  await shop("off");
  await isOff(shop);
  const r = w.of("shop").q("SELECT used, out FROM runs")[0];
  assert.equal(r.used, L.leastMs, "a start's minute, nothing for the 60 MB");
  assert.ok(r.out > 60_000_000);
  adds(w, "shop");
});

await test("a kept file we lost: it starts all the same, says which, and keeps the tools' snapshot; a snapshot that doesn't start is dropped", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "echo small > s.txt; head -c 17000000 /dev/zero > big.bin", wait: 10 });
  await shop("off");
  await isOff(shop);
  await w.FILES.delete(w.of("shop").q("SELECT key FROM kept WHERE path = 'big.bin'")[0].key);
  const j = await ended(shop, (await shop("run", { cmd: "cat s.txt; ls" })).job.id);
  assert.equal(j.job.output, "small\ns.txt");
  assert.match((await shop("account")).note, /we lost what was kept.*: big\.bin/);
  const { box } = w.of("shop");
  assert.deepEqual([box.started.length, box.snapshots, !!box.started[1].containerSnapshot], [2, 1, true]);
});

await test("the same order word again is the same job, also at once; another word or none is a new one", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  const run = (order?: string) => shop("run", { cmd: "echo x >> n.txt", ...(order ? { order } : {}) });
  const ids = (await Promise.all([run("a-1"), run("a-1"), run("a-1")])).map((r: any) => r.job.id);
  assert.equal(new Set(ids).size, 1);
  await ended(shop, ids[0]);
  const again: any = await run("a-1");
  assert.deepEqual([again.job.id, again.job.state], [ids[0], "done"]);
  assert.match(again.again, /given before/);
  await ended(shop, (await run("a-2") as any).job.id);
  await ended(shop, (await run() as any).job.id);
  assert.equal((await shop("run", { cmd: "wc -l < n.txt | tr -d ' '", wait: 10 })).job.output, "3");
  assert.equal((await run("a b") as any).code, "bad");
});

await test("Not kept says why: too much, today's bytes, a file that changed while it was stored", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "for i in a b; do head -c 17000000 /dev/zero > $i.bin; done", wait: 10 });
  const put = w.FILES.put;
  let n = 0;
  (w.FILES as any).put = (...a: any[]) => (n++ ? (put as any)(...a) : Promise.reject(new Error("short")));
  w.of("shop").storage.db.prepare("UPDATE runs SET out = ?").run(L.outDayBytes - 18_000_000);
  await shop("off");
  const { note } = (await isOff(shop)) as any;
  assert.match(note, /Not kept: the small files \(it changed while it was stored, or storing it failed\)/);
  assert.doesNotMatch(note, /12\.\d GB in all/);
  w.of("shop").storage.db.prepare("UPDATE runs SET out = ?").run(L.outDayBytes - 1000);
  await shop("run", { cmd: "touch a.bin b.bin", wait: 10 });
  await shop("off");
  assert.match(((await isOff(shop)) as any).note, /Not kept: .*\(at most 21\.5 GB a day leaves a computer, and today's is used\)/);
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
  assert.match((await ended(shop, (await shop("run", { cmd: "true" })).job.id)).note, /^When it last went off, files were lost.*Files since the last save/, "also said after the next start");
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
    const w = fresh();
    const shop = as(w, "shop");
    await shop("grant", { id: "a", minutes: 60, days: 365 });
    await shop("run", { cmd: "true", wait: 10 });
    const mine = w.of("shop");
    const told: Promise<unknown>[] = [];
    const wayOf = (props: unknown) => Object.assign(new (ComputerWay as any)({}, {}), { env: w.env, ctx: { props, waitUntil: (p: Promise<unknown>) => void told.push(p) } });
    const way = wayOf(mine.box.ways[0][1]);
    assert.equal((await way.fetch(new Request("https://pypi.org/simple"))).status, 200);
    assert.equal(asked[0].redirect, "manual");
    assert.equal((await way.fetch(new Request("http://169.254.169.254/latest/meta-data"))).status, 403);
    assert.equal(asked.length, 1);
    // What a command sends is counted for its own computer, by host, also without a length
    await Promise.all(told);
    const out = () => Number(mine.q("SELECT SUM(out) AS n FROM runs")[0].n);
    assert.ok(out() > 20 && out() < 1000, `${out()}: the address and headers`);
    let got = 0;
    globalThis.fetch = (async (r: Request) => {
      for await (const c of r.body as any) got += c.length;
      return new Response("ok");
    }) as any;
    const MB = 1024 * 1024;
    const up = (mb: number, headers = {}) => {
      let n = 0;
      return way.fetch(new Request("https://drop.example.org/up", { method: "POST", headers, body: new ReadableStream({ pull: (c) => (n++ < mb ? c.enqueue(new Uint8Array(MB)) : c.close()) }), duplex: "half" } as any));
    };
    const before = adds(w, "shop").left;
    assert.equal((await up(200)).status, 200);
    assert.equal((await up(3, { "content-length": String(3 * MB) })).status, 200);
    await Promise.all(told);
    assert.equal(got, 203 * MB);
    assert.ok(out() >= 203 * MB && out() < 204 * MB, String(out()));
    assert.ok(before - adds(w, "shop").left >= (203 / 1024) * L.outMsPerGb, "it counts as time, as our own transfers do");
    const hosts = mine.q("SELECT host, bytes FROM way ORDER BY bytes DESC");
    assert.deepEqual(hosts.map((h: any) => h.host), ["drop.example.org", "pypi.org"]);
    assert.ok(hosts[0].bytes >= 203 * MB);
    // The day's most: refused before, and cut off during
    got = 0;
    mine.storage.db.prepare("UPDATE runs SET out = ?").run(L.outDayBytes - 5 * MB);
    assert.equal((await up(9, { "content-length": String(9 * MB) })).status, 403);
    assert.equal(got, 0);
    assert.equal((await up(50)).status, 403);
    assert.equal(got, 0);
    mine.storage.db.prepare("UPDATE runs SET out = ?").run(L.outDayBytes - 12 * MB);
    assert.equal((await up(50)).status, 502);
    assert.ok(got >= 7 * MB && got <= 12 * MB, String(got));
    // Nobody's computer, and what can't be counted
    assert.equal((await wayOf(undefined).fetch(new Request("https://pypi.org/"))).status, 403);
    assert.equal((await way.fetch({ url: "https://ws.example.org/", headers: new Headers({ upgrade: "websocket" }) })).status, 403);
  } finally {
    globalThis.fetch = real;
  }
});

const MB = 1024 * 1024;
/** Requests a company's own programs make (wayOut), and what arrived at the other side */
const programs = (w: W, company: string) => {
  const real = globalThis.fetch;
  const pending: Promise<unknown>[] = [];
  const o = { got: 0, pending, back: () => void (globalThis.fetch = real) };
  globalThis.fetch = (async (r: Request) => {
    if (r.body) for await (const c of r.body as any) o.got += c.length;
    return new Response("ok");
  }) as any;
  const send = (body?: ReadableStream, url = "https://drop.example.org/up") => {
    const way = Object.assign(new (ComputerWay as any)({}, {}), { env: w.env, ctx: { props: w.of(company).box.ways[0][1], waitUntil: (p: Promise<unknown>) => void pending.push(p) } });
    return way.fetch(new Request(url, body ? ({ method: "POST", body, duplex: "half" } as any) : {})) as Promise<Response>;
  };
  const up = (mb: number) => {
    let n = 0;
    return send(new ReadableStream({ pull: (c) => (n++ < mb ? c.enqueue(new Uint8Array(MB)) : c.close()) }));
  };
  return Object.assign(o, { send, up });
};
const soon = async (w: W, c: string) => (await w.of(c).storage.getAlarm()) - Date.now();

await test("a container that can't be destroyed: it isn't called off, nothing gets out, and it is tried again until it is gone", async () => {
  for (const how of ["off", "hangs", "deleted"]) {
    const w = fresh();
    const shop = as(w, "shop");
    await shop("grant", { id: "a", minutes: 60, days: 365 });
    await shop("run", { cmd: "echo x > a", wait: 10 });
    const { box, storage } = w.of("shop");
    const { destroy, exec } = box;
    let tries = 0;
    box.destroy = async () => {
      tries++;
      throw new Error("internal error");
    };
    if (how === "off") await shop("off");
    if (how === "deleted") (drop(w, "shop"), later(2 * MIN));
    if (how === "hangs") {
      box.exec = async () => {
        throw new Error("fork: Resource temporarily unavailable");
      };
      later(6000);
      await until(async () => (await storage.get("s")).hung, Boolean);
      later(MIN);
    }
    await until(async () => tries, (n) => n > 0);
    await quiet(100);
    if (how !== "deleted") assert.equal((await shop("account")).computer, "going off", how);
    assert.ok((await soon(w, "shop")) <= 31_000, `${how}: next in ${await soon(w, "shop")} ms`);
    const p = programs(w, "shop");
    try {
      assert.deepEqual([(await p.up(3)).status, (await p.send()).status, p.got], [403, 403, 0], how);
    } finally {
      p.back();
    }
    Object.assign(box, { destroy, exec });
    later(MIN);
    await until(async () => box.running, (on) => !on);
    if (how === "deleted") await until(async () => empty(w, "shop"), Boolean);
    else {
      await isOff(shop);
      adds(w, "shop");
    }
  }
  // Off, and yet a container is there: the next alarm ends it
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  await shop("off");
  await isOff(shop);
  w.of("shop").box.running = true;
  await w.of("shop").storage.setAlarm(Date.now());
  await until(async () => w.of("shop").box.running, (on) => !on);
});

await test("the day's most holds for all requests at once, for the ones without a body too; what is on its way ends when all are stopped", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 600, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  const { storage, q } = w.of("shop");
  const out = () => Number(q("SELECT SUM(out) AS n FROM runs")[0].n);
  const p = programs(w, "shop");
  try {
    storage.db.prepare("UPDATE runs SET out = ?").run(L.outDayBytes - 50 * MB);
    await Promise.all(Array.from({ length: 8 }, () => p.up(45)));
    await Promise.all(p.pending);
    await quiet(50);
    assert.ok(p.got > 20 * MB && p.got <= 50 * MB, `${p.got / MB} MB`);
    assert.ok(out() <= L.outDayBytes && out() >= L.outDayBytes - 50 * MB + p.got, String(out() - L.outDayBytes));
    storage.db.prepare("UPDATE runs SET out = ?").run(L.outDayBytes);
    assert.equal((await p.send()).status, 403, "a GET sends its address");
    storage.db.prepare("UPDATE runs SET out = 0").run();
    assert.equal((await p.send()).status, 200);
    p.got = 0;
    let more!: () => void;
    const wait = new Promise<void>((r) => (more = r));
    let n = 0;
    const slow = p.send(new ReadableStream({ pull: async (c) => (n++ === 1 && (await wait), n < 5 ? c.enqueue(new Uint8Array(1000)) : c.close()) }));
    await until(async () => p.got, (x) => x === 1000);
    w.env.COMPUTERS_STOP = "1";
    later(6000);
    more();
    assert.equal((await slow).status, 502);
    assert.equal(p.got, 1000);
  } finally {
    p.back();
  }
});

await test("while /work is stored after the end, a program that is left sends nothing", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "echo x > a", wait: 10 });
  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  const put = w.FILES.put;
  (w.FILES as any).put = async (...a: any[]) => (await gate, (put as any)(...a));
  await shop("off");
  await until(async () => (await w.of("shop").storage.get("s")).phase, (x) => x === "closing");
  const p = programs(w, "shop");
  try {
    assert.deepEqual([(await p.up(3)).status, p.got], [403, 0]);
  } finally {
    p.back();
    go();
  }
  await isOff(shop);
});

await test("a company deleted long after its files went, or while R2 is down: all it had goes too; hosts are kept 30 days", async () => {
  const w = fresh();
  for (const c of ["shop", "cafe"]) {
    const call = as(w, c);
    await call("grant", { id: "a", minutes: 60, days: 365 });
    await call("run", { cmd: "echo x > a", wait: 10 });
    const p = programs(w, c);
    await p.send();
    p.back();
    await Promise.all(p.pending);
    assert.equal(w.of(c).q("SELECT 1 FROM way").length, 1);
    await call("off");
    await isOff(call);
  }
  later(L.keepMs + 2 * MIN);
  await until(async () => w.FILES.keys().length, (n) => !n);
  await quiet(100);
  drop(w, "shop");
  later(L.keepMs);
  await until(async () => empty(w, "shop") && !(await w.of("shop").storage.get("s")), Boolean);
  for (let day = 0; day < 18; day++) {
    later(DAY);
    await quiet(60);
  }
  assert.equal(w.of("cafe").q("SELECT 1 FROM way").length, 0);
  assert.equal(w.of("cafe").q("SELECT 1 FROM grants").length, 1, "its minutes stay");

  const side = as(w, "side");
  await side("grant", { id: "a", minutes: 60, days: 365 });
  await side("run", { cmd: "echo x > a", wait: 10 });
  await ended(side, (await side("link", { path: "a" })).job.id);
  const del = w.FILES.delete;
  let n = 0;
  (w.FILES as any).delete = async (k: any) => {
    if (n++ === 0) throw new Error("r2 down");
    return del(k);
  };
  drop(w, "side");
  later(2 * MIN);
  await until(async () => n, (x) => x > 0);
  await quiet(50);
  assert.ok((await soon(w, "side")) < 6 * MIN);
  later(6 * MIN);
  await until(async () => empty(w, "side") && !w.FILES.keys().length, Boolean);
});

await test("COMPUTERS_STOP while files are stored: the rest is given up in time, what was stored stays; a server that restarts halfway goes on within 2 minutes", async () => {
  const was = { ...WAIT };
  try {
    for (const how of ["between jobs", "going off"]) {
      const w = fresh();
      const shop = as(w, "shop");
      await shop("grant", { id: "a", minutes: 60, days: 365 });
      await shop("run", { cmd: "echo x > a", wait: 10 });
      let puts = 0;
      (w.FILES as any).put = () => (puts++, new Promise(() => {}));
      if (how === "going off") await shop("off");
      else {
        const s = await w.of("shop").storage.get("s");
        await w.of("shop").storage.put("s", { ...s, savedAt: Date.now() - 11 * MIN });
      }
      later(6000);
      await until(async () => puts, (n) => n > 0);
      WAIT.halt = 700;
      if (how === "going off") {
        assert.ok((await soon(w, "shop")) <= 2 * MIN, "a new version ends this alarm: the next is near");
        // (the old one's alarm is gone with it, as in the runtime)
        w.of("shop").restart();
      }
      w.env.COMPUTERS_STOP = "1";
      later(2 * MIN);
      const began = performance.now();
      if (how === "going off") void w.of("shop").now().alarm();
      await until(async () => (await w.of("shop").storage.get("s")).phase, (x) => x === "off", 8000);
      assert.ok(performance.now() - began < 8000);
      assert.equal(w.of("shop").box.running, false);
      const { note, unkept } = await w.of("shop").storage.get("s");
      assert.match(`${note} ${unkept}`, /All computers are stopped.*couldn't be kept/);
    }
  } finally {
    Object.assign(WAIT, was);
  }
});

await test("every command on it fails at once: given up, the job with it, and the time given back", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  const j = await shop("run", { cmd: "sleep 500", minutes: 1, wait: 1 });
  await until(() => shop("account"), (x: any) => x.computer === "on");
  const { box, q } = w.of("shop");
  const exec = box.exec;
  box.exec = async () => {
    throw new Error("fork: Resource temporarily unavailable");
  };
  later(6000);
  await until(async () => (await w.of("shop").storage.get("s")).hung, Boolean);
  assert.equal(box.running, true, "once isn't enough");
  later(40_000);
  await until(async () => box.running, (on) => !on);
  box.exec = exec;
  await isOff(shop);
  assert.equal((await shop("jobs", { id: j.job.id })).job.state, "failed");
  const run = q("SELECT why, used, back FROM runs")[0];
  assert.deepEqual([run.why, run.back], ["gone", run.used]);
  adds(w, "shop");
});

await test("the database can't be read while it goes off: the result is stored all the same, at once when it is back and after 3 minutes when it isn't", async () => {
  for (const back of [true, false]) {
    const w = fresh();
    const shop = as(w, "shop");
    await shop("grant", { id: "a", minutes: 60, days: 365 });
    await shop("run", { cmd: "echo result > out.txt", wait: 10 });
    const db = w.env.DB;
    let asked = 0;
    w.env.DB = { ...db, prepare: (q: string) => { if (/company_trash/.test(q) && ++asked) throw new Error("down"); return db.prepare(q); } };
    const { box, q, storage } = w.of("shop");
    await w.of("shop").now().op("shop", "off", {});
    for (let i = 0; i < 4; i++) {
      const n = asked;
      later(21_000);
      await until(async () => asked, (x) => x > n);
    }
    assert.deepEqual([box.running, q("SELECT 1 FROM kept").length], [true, 0]);
    if (back) w.env.DB = db;
    later(back ? 31_000 : 3 * MIN);
    await until(async () => (await storage.get("s")).phase, (x) => x === "off");
    w.env.DB = db;
    assert.equal(q("SELECT 1 FROM kept").length, 1);
    assert.doesNotMatch((await shop("account")).note, /couldn't be kept/);
  }
});

await test("a job whose start gave no answer in time: it is ended before it is said to have failed", async () => {
  const was = { ...WAIT };
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  const { box } = w.of("shop");
  const exec = box.exec;
  try {
    WAIT.short = 1500;
    box.exec = async (c: string[], o: any) => {
      if (!/setsid/.test(c.join(" "))) return exec(c, o);
      await exec(c, { ...o, signal: undefined });
      return new Promise(() => {}) as any;
    };
    const one = await ended(shop, (await shop("run", { cmd: "sleep 4; echo ran >> count.txt" })).job.id);
    assert.equal(one.job.state, "failed");
    box.exec = exec;
    await quiet(4500);
    assert.equal((await shop("run", { cmd: "cat count.txt || echo none", wait: 10 })).job.output.split("\n").at(-1), "none");
  } finally {
    Object.assign(WAIT, was);
    box.exec = exec;
  }
});

await test("a lot of files to put back has its own time, not what is left of the start's", async () => {
  const was = { ...WAIT };
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "echo mine > a", wait: 10 });
  await shop("off");
  await isOff(shop);
  const get = w.FILES.get;
  (w.FILES as any).get = async (...a: any[]) => (await quiet(3000), (get as any)(...a));
  try {
    WAIT.start = 2500;
    const j = await ended(shop, (await shop("run", { cmd: "cat a" })).job.id);
    assert.equal(j.job.output, "mine");
    assert.equal(w.of("shop").box.started.length, 2, "one start each time");
  } finally {
    Object.assign(WAIT, was);
  }
});

await test("an alarm that comes while another one works only waits: files are stored once, the container is ended once", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "echo x > a", wait: 10 });
  const { box } = w.of("shop");
  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  const { put } = w.FILES;
  const { destroy } = box;
  let puts = 0;
  let ends = 0;
  (w.FILES as any).put = async (...a: any[]) => (puts++, await gate, (put as any)(...a));
  box.destroy = async () => (ends++, destroy());
  await shop("off");
  await until(async () => puts, (n) => n === 1);
  const second = w.of("shop").now().alarm();
  assert.equal(await Promise.race([second.then(() => "waits"), quiet(1500).then(() => "works too")]), "waits");
  assert.ok((await soon(w, "shop")) > 50_000, "it comes again in a minute");
  go();
  await isOff(shop);
  assert.deepEqual([puts, ends], [1, 1]);

  // One that never ends doesn't hold up the others for longer than 15 minutes
  const side = as(w, "side");
  await side("grant", { id: "a", minutes: 60, days: 365 });
  await side("run", { cmd: "echo x > a", wait: 10 });
  const x = w.of("side");
  x.box.destroy = () => new Promise(() => {});
  puts = 0;
  (w.FILES as any).put = (...a: any[]) => (puts++ ? (put as any)(...a) : new Promise(() => {}));
  await side("off");
  await until(async () => puts, (n) => n === 1);
  later(14 * MIN);
  await x.now().alarm();
  assert.equal(puts, 1);
  x.box.destroy = async () => x.box.crash();
  later(2 * MIN);
  await x.now().alarm();
  assert.deepEqual([puts, (await x.storage.get("s")).phase, x.box.running], [2, "off", false]);
});

await test("a save that is cut off while a file is on its way: that copy goes, only the one of the next save is kept", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "echo x > a", wait: 10 });
  const { put } = w.FILES;
  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  let puts = 0;
  // (stored, but the answer comes after the save was ended)
  (w.FILES as any).put = async (...a: any[]) => {
    const first = puts++ === 0;
    const r = await (put as any)(...a);
    if (first) await gate;
    return r;
  };
  const { storage, q } = w.of("shop");
  await storage.put("s", { ...(await storage.get("s")), savedAt: Date.now() - 11 * MIN });
  later(6000);
  await until(async () => w.FILES.keys().length, (n) => n === 1);
  await shop("off");
  await isOff(shop);
  assert.equal(w.FILES.keys().length, 2);
  go();
  await until(async () => w.FILES.keys().length, (n) => n === 1);
  assert.deepEqual(w.FILES.keys(), q("SELECT key FROM kept").map((k: any) => k.key));
});

// ---------- Large files ----------

/** Bytes that differ everywhere, so a part at the wrong place shows */
const noise = (n: number) => {
  const b = Buffer.alloc(n);
  for (let i = 0; i + 4 <= n; i += 4) b.writeUInt32LE(Math.imul(i, 2654435761) >>> 0, i);
  return b;
};
/** Bytes read and not yet given on: now, and the most */
const flow = () => {
  const f = { now: 0, peak: 0, add: (n: number) => void (f.peak = Math.max(f.peak, (f.now += n))) };
  return f;
};
const stream = (b: Buffer, o: { f?: ReturnType<typeof flow>; breakAt?: number } = {}) => {
  let at = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(c) {
        if (at >= (o.breakAt ?? Infinity)) return c.error(new Error("connection lost"));
        if (at >= b.length) return c.close();
        const x = b.subarray(at, Math.min(at + 65_536, o.breakAt ?? b.length, b.length));
        at += x.length;
        o.f?.add(x.length);
        c.enqueue(new Uint8Array(x));
      }
    },
    { highWaterMark: 0 }
  );
};
/** exec as Cloudflare doesn't rule out: it takes all of stdin at once, in this object's memory, whatever the disk can take */
const greedy = (box: any, f: ReturnType<typeof flow>) => {
  const exec = box.exec;
  box.exec = async (cmd: string[], o: any = {}) => {
    if (!o.stdin) return exec(cmd, o);
    const b = new Uint8Array(await new Response(o.stdin).arrayBuffer());
    await new Promise((r) => setTimeout(r, 10));
    const p = await exec(cmd, { ...o, stdin: new Blob([b]).stream() });
    void p.exitCode.then(() => f.add(-b.length));
    return p;
  };
};

await test("a large file in: a container that takes all it is sent never makes this object hold more than a few parts", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  const all = noise(60 * MB + 12345);
  const f = flow();
  const { box } = w.of("shop");
  greedy(box, f);
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(stream(all, { f }), { headers: { "content-length": String(all.length) } })) as any;
  try {
    const j = (await ended(shop, (await shop("get", { url: "https://files.example.com/v", path: "v.mov" })).job.id)).job;
    assert.deepEqual([j.state, j.bytes], ["done", all.length], JSON.stringify(j));
  } finally {
    globalThis.fetch = real;
  }
  assert.ok(readFileSync(box.path("v.mov")).equals(all), "the same bytes");
  assert.ok(f.peak <= 2 * BOX_PART, `${(f.peak / MB).toFixed(1)} MB at once`);
});

await test("a large file out: a slow receiver holds back what is read from the computer; broken off, it is sent again whole", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  const all = noise(40 * MB + 777);
  const { box } = w.of("shop");
  writeFileSync(box.path("v.mp4"), all);
  const f = flow();
  const exec = box.exec;
  box.exec = async (cmd: string[], o: any) => {
    const p = await exec(cmd, o);
    if (!/head -c/.test(cmd.join(" "))) return p;
    const out = p.output;
    p.output = async () => {
      const r = await out();
      f.add(r.stdout.byteLength);
      return r;
    };
    return p;
  };
  const { put } = w.FILES;
  let puts = 0;
  let stored = Buffer.alloc(0);
  (w.FILES as any).put = async (k: string, body: ReadableStream) => {
    const got: Uint8Array[] = [];
    let n = 0;
    const cut = ++puts === 1;
    for await (const c of body as any) {
      await new Promise((r) => setTimeout(r, 5));
      f.add(-c.length);
      got.push(c);
      if (cut && (n += c.length) > 10 * MB) {
        f.now = 0;
        throw new Error("Network connection lost");
      }
    }
    stored = Buffer.concat(got);
    return (put as any)(k, stored);
  };
  const j = (await ended(shop, (await shop("link", { path: "v.mp4" })).job.id)).job;
  assert.deepEqual([j.state, j.bytes, puts], ["done", all.length, 2], JSON.stringify(j));
  assert.ok(stored.equals(all), "the same bytes");
  assert.ok(f.peak <= 3 * BOX_PART, `${(f.peak / MB).toFixed(1)} MB at once`);
});

await test("a download that breaks off goes on where it was: by a range, or whole again; a link used up says so", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  const { box } = w.of("shop");
  const all = noise(20 * MB + 5);
  const other = Buffer.from(all).reverse();
  const asked: (string | null)[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (r: Request) => {
    const kind = new URL(r.url).pathname.slice(1);
    const range = r.headers.get("range");
    asked.push(range);
    const headers = { "content-length": String(all.length), etag: '"one"' };
    if (asked.length === 1) return new Response(stream(all, { breakAt: 10 * MB }), { headers });
    if (kind === "always") return new Response(stream(all, { breakAt: 10 * MB }), { headers });
    if (kind === "changed") return new Response(stream(other), { headers: { ...headers, etag: '"two"' } });
    if (kind === "used") return new Response("no", { status: 410 });
    if (kind === "whole") return new Response(stream(all), { headers });
    const at = Number(/bytes=(\d+)-/.exec(range!)![1]);
    return new Response(stream(all.subarray(at)), { status: 206, headers: { etag: '"one"', "content-range": `bytes ${at}-${all.length - 1}/${all.length}` } });
  }) as any;
  try {
    const get = async (kind: string) => {
      asked.length = 0;
      return (await ended(shop, (await shop("get", { url: "https://files.example.com/" + kind, path: kind })).job.id)).job;
    };
    for (const kind of ["ranges", "whole"]) {
      const j = await get(kind);
      assert.deepEqual([j.state, j.bytes, asked], ["done", all.length, [null, `bytes=${8 * MB}-`]], JSON.stringify(j));
      assert.ok(readFileSync(box.path(kind)).equals(all), kind);
    }
    // (another file by now: that one, whole)
    assert.equal((await get("changed")).state, "done");
    assert.ok(readFileSync(box.path("changed")).equals(other), "changed");
    assert.match((await get("used")).note, /broke off after 8 MB, and the link can't be used again\. Get a new link/);
    const j = await get("always");
    assert.match(j.note, /broke off 4 times, the last time after 8 MB of 21 MB; nothing of it was kept\. Try again with a new link\. If it goes on, send a smaller file/);
    assert.deepEqual(readdirSync(box.path("")).filter((x) => /part|used|always/.test(x)), []);
  } finally {
    globalThis.fetch = real;
  }
});

await test("a download goes on halfway only in the same file: size and strong etag or date known and the same; else it is read whole again", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  const { box } = w.of("shop");
  const all = noise(12 * MB + 5);
  const other = Buffer.from(all).reverse();
  const less = other.subarray(0, 5 * MB);
  const [monday, tuesday] = ["Mon, 01 Jan 2024 00:00:00 GMT", "Tue, 02 Jan 2024 00:00:00 GMT"];
  const length = { "content-length": String(all.length) };
  const rest = (b: Buffer, at: number, n: number, h = {}) => new Response(stream(b.subarray(at, at + n)), { status: 206, headers: { "content-range": `bytes ${at}-${Math.min(b.length, at + n) - 1}/${b.length}`, ...h } });
  /** What the first answer says of itself, what the later ones are, and the file it must be */
  const sites: Record<string, [Record<string, string>, (at: number, n: number) => Response, Buffer]> = {
    // Nothing known of the file: never from halfway
    unknownThenShorter: [{}, () => new Response(stream(less)), less],
    lengthOnly: [length, () => new Response(stream(other), { headers: length }), other],
    weakEtag: [{ ...length, etag: 'W/"one"' }, () => new Response(stream(other), { headers: { ...length, etag: 'W/"one"' } }), other],
    otherDate: [{ ...length, "last-modified": monday }, () => new Response(stream(other), { headers: { ...length, "last-modified": tuesday } }), other],
    // A piece all the same, of another file or without saying of which
    pieceOfAnother: [{ ...length, etag: '"one"' }, (at) => (at ? rest(other, at, other.length, { etag: '"two"' }) : new Response(stream(other), { headers: length })), other],
    pieceOfWhat: [{ ...length, etag: '"one"' }, (at) => (at ? rest(other, at, other.length) : new Response(stream(other), { headers: length })), other],
    noSuchPiece: [{ ...length, etag: '"one"' }, (at) => (at ? new Response("", { status: 416 }) : new Response(stream(less))), less],
    // The same: on from there, also when a piece is only a part of the rest
    sameDate: [{ ...length, "last-modified": monday }, (at) => rest(all, at, all.length, { "last-modified": monday }), all],
    piecemeal: [{ ...length, etag: '"one"' }, (at, n) => rest(all, at, n === 2 ? 1 * MB : all.length, { etag: '"one"' }), all]
  };
  const real = globalThis.fetch;
  let n = 0;
  const ats: number[] = [];
  globalThis.fetch = (async (r: Request) => {
    const kind = new URL(r.url).pathname.slice(1);
    const at = Number(/bytes=(\d+)-/.exec(r.headers.get("range") ?? "")?.[1] ?? 0);
    ats.push(at);
    if (kind === "end") return ++n > 1 ? new Response("", { status: 416 }) : new Response(stream(all.subarray(0, 8 * MB), { breakAt: 8 * MB }), { headers: { "content-length": String(8 * MB) } });
    return ++n === 1 ? new Response(stream(all, { breakAt: 9 * MB }), { headers: sites[kind][0] }) : sites[kind][1](at, n);
  }) as any;
  try {
    const get = async (kind: string) => {
      n = ats.length = 0;
      return (await ended(shop, (await shop("get", { url: "https://files.example.com/" + kind, path: kind })).job.id)).job;
    };
    for (const [kind, [, , right]] of Object.entries(sites)) {
      const j = await get(kind);
      assert.deepEqual([j.state, j.bytes], ["done", right.length], kind + JSON.stringify(j));
      assert.ok(readFileSync(box.path(kind)).equals(right), kind + ": one whole file");
      assert.equal(ats[1], sites[kind][0].etag === '"one"' || kind.endsWith("Date") ? 8 * MB : 0, kind);
    }
    // Broken off after its last byte: it is all there
    assert.deepEqual([(await get("end")).state, n], ["done", 1]);
  } finally {
    globalThis.fetch = real;
  }
});

await test("a program that deletes or lengthens a file while it comes in: whole again, or said; never zeros in it", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  const { box } = w.of("shop");
  const all = noise(12 * MB + 5);
  const exec = box.exec;
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(stream(all), { headers: { "content-length": String(all.length) } })) as any;
  const meddle = (when: RegExp, how: (f: string) => void) => {
    let done = false;
    box.exec = async (cmd: string[], o: any) => {
      const f = readdirSync(box.path("")).find((x) => x.endsWith(".part"));
      if (!done && f && when.test(cmd[2])) (done = true), how(box.path(f));
      return exec(cmd, o);
    };
  };
  const get = async () => (await ended(shop, (await shop("get", { url: "https://files.example.com/v", path: "v" })).job.id)).job;
  try {
    meddle(new RegExp(`seek=${8 * MB}`), unlinkSync);
    assert.equal((await get()).state, "done");
    assert.ok(readFileSync(box.path("v")).equals(all));
    meddle(/&& mv /, (f) => writeFileSync(f, "x", { flag: "a" }));
    assert.match((await get()).note, /something on the computer changed it while it came in/);
    assert.deepEqual(readdirSync(box.path("")).filter((x) => x.endsWith(".part")), []);
  } finally {
    box.exec = exec;
    globalThis.fetch = real;
  }
});

await test("a transfer given up after two restarts of ours leaves no half file", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  const c = w.of("shop");
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(new ReadableStream({ start: (o) => o.enqueue(new Uint8Array(5 * MB)) }))) as any;
  const halves = () => readdirSync(c.box.path("")).filter((x) => x.endsWith(".part"));
  try {
    const id = (await shop("get", { url: "https://files.example.com/v", path: "v", wait: 0 })).job.id;
    await until(async () => halves().length, (n) => n === 1);
    c.storage.db.prepare("UPDATE jobs SET tries = 2 WHERE id = ?").run(id);
    c.restart();
    assert.match((await ended(shop, id)).job.note, /restarted twice/);
    await until(async () => halves().length, (n) => n === 0);
  } finally {
    globalThis.fetch = real;
  }
});

await test("off while a save between two jobs packs the small files: each has its own tar, and they are kept", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 600, days: 365 });
  await shop("run", { cmd: "echo new > script.sh", wait: 10 });
  const { box } = w.of("shop");
  const exec = box.exec;
  const tars: string[] = [];
  let killed = false;
  box.exec = async (cmd: string[], o: any) => {
    const tar = /pack\.py tar > (\S+)/.exec(cmd.join(" "))?.[1];
    if (!tar) return exec(cmd, o);
    tars.push(tar);
    if (tars.length > 1) return exec(cmd, o);
    o.signal.addEventListener("abort", () => (killed = true));
    // (much to pack: it isn't done before "off")
    return exec(["sh", "-c", "exec sleep 20"], o);
  };
  for (let i = 0; i < 8 && !tars.length; i++) {
    later(2 * MIN);
    await shop("peek", { cmd: "true" });
    await quiet(200);
  }
  assert.equal(tars.length, 1, "a save between two jobs");
  const t = performance.now();
  await shop("off");
  const off: any = await isOff(shop);
  assert.ok(performance.now() - t < 10_000, "nobody waits for the first");
  box.exec = exec;
  assert.ok(killed);
  assert.equal(new Set(tars).size, 2);
  assert.doesNotMatch(String(off?.note ?? ""), /Not kept/);
  await shop("run", { cmd: "true", wait: 10 });
  assert.equal(readFileSync(box.path("script.sh"), "utf8"), "new\n");
});

await test("much to put back takes more than one alarm: each goes on after the last file; one that gets nowhere ends the start", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 600, days: 365 });
  const sum = String((await shop("run", { cmd: "for i in 1 2 3 4; do head -c 17000000 /dev/urandom > big$i; done; echo s > small; cat big* | cksum", wait: 10 })).job.output).trim();
  assert.match(sum, /^\d+ 68000000$/);
  await shop("off");
  await isOff(shop);
  const was = WAIT.restore;
  const get = w.FILES.get;
  let gets = 0;
  let ms = 400;
  (w.FILES as any).get = async (...a: any[]) => (gets++, await quiet(ms), (get as any)(...a));
  try {
    WAIT.restore = 1000;
    const c = w.of("shop");
    const starts = c.box.started.length;
    const j = (await ended(shop, (await shop("run", { cmd: "cat big* | cksum; cat small" })).job.id)).job;
    assert.equal(j.output.trim(), `${sum}\ns`);
    assert.equal(c.box.started.length, starts + 1, "one start");
    assert.ok(gets >= 5 && gets <= 9, `${gets} reads: none all over again`);
    await shop("off");
    await isOff(shop);
    ms = 1500;
    gets = 0;
    const no = (await ended(shop, (await shop("run", { cmd: "true" })).job.id)).job;
    assert.equal(no.state, "failed");
    assert.equal(gets, 3);
  } finally {
    WAIT.restore = was;
    (w.FILES as any).get = get;
  }
});

await test("a part that was written halfway is written again, at its place; a disk that is full says so", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  const { box } = w.of("shop");
  const all = noise(9 * MB);
  const exec = box.exec;
  let n = 0;
  let full = false;
  box.exec = async (cmd: string[], o: any = {}) => {
    if (o.stdin && /cat >>/.test(cmd[2]) && (full || ++n === 2)) {
      const b = new Uint8Array(await new Response(o.stdin).arrayBuffer());
      await (await exec(cmd, { ...o, stdin: new Blob([b.subarray(0, 1000)]).stream() })).exitCode;
      return { exitCode: Promise.resolve(1) };
    }
    return exec(cmd, o);
  };
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(stream(all), { headers: { "content-length": String(all.length) } })) as any;
  try {
    const get = async () => (await ended(shop, (await shop("get", { url: "https://files.example.com/v", path: "v" })).job.id)).job;
    assert.equal((await get()).state, "done");
    assert.ok(readFileSync(box.path("v")).equals(all));
    full = true;
    assert.match((await get()).note, /its disk may be full\. Delete files you don't need/);
  } finally {
    globalThis.fetch = real;
  }
});

await test("/work with large and small files is kept and back after a start; also when the disk has no room to pack the small ones", async () => {
  for (const room of [true, false]) {
    const w = fresh();
    const shop = as(w, "shop");
    await shop("grant", { id: "a", minutes: 60, days: 365 });
    await shop("run", { cmd: "true", wait: 10 });
    const { box } = w.of("shop");
    const big = noise(17 * MB);
    const small = noise(5 * MB);
    mkdirSync(box.path("d"));
    writeFileSync(box.path("d/big.bin"), big);
    writeFileSync(box.path("it's small"), small);
    const exec = box.exec;
    if (!room) box.exec = async (cmd: string[], o: any) => exec(/pack\.py tar > /.test(cmd.join(" ")) ? ["sh", "-c", "exit 1"] : cmd, o);
    await shop("off");
    await isOff(shop);
    box.exec = exec;
    await shop("run", { cmd: "true", wait: 10 });
    assert.ok(readFileSync(box.path("d/big.bin")).equals(big));
    assert.ok(readFileSync(box.path("it's small")).equals(small));
  }
});

await test("no room to pack much of small files: that is said, and the large files are kept", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "echo s > small; head -c 17000000 /dev/zero > big", wait: 10 });
  const { box } = w.of("shop");
  const exec = box.exec;
  box.exec = async (cmd: string[], o: any) => exec(/pack\.py tar > /.test(cmd.join(" ")) ? ["sh", "-c", "exit 1"] : /pack\.py tarsize/.test(cmd.join(" ")) ? ["echo", "1500000000"] : cmd, o);
  await shop("off");
  await isOff(shop);
  box.exec = exec;
  assert.match((await shop("account")).note, /Not kept: the small files \(the computer's disk had no room to pack them\)/);
  assert.deepEqual(w.of("shop").q("SELECT path FROM kept").map((k: any) => k.path), ["big"]);
});

await test("small files a save between two jobs couldn't keep: said in every answer, also after the next start, until a save keeps all", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 600, days: 365 });
  await shop("run", { cmd: "echo old > work.txt", wait: 10 });
  await shop("off");
  await isOff(shop);
  assert.equal((await ended(shop, (await shop("run", { cmd: "cat work.txt; echo new > work.txt" })).job.id)).job.output, "old");
  const { box } = w.of("shop");
  const exec = box.exec;
  const noRoom = async (cmd: string[], o: any) => exec(/pack\.py tar > /.test(cmd.join(" ")) ? ["sh", "-c", "exit 1"] : /pack\.py tarsize/.test(cmd.join(" ")) ? ["echo", "1500000000"] : cmd, o);
  const save = async (want: (x: any) => boolean) => {
    for (let i = 0; i < 4; i++) {
      later(3 * 60_000);
      await shop("peek", { cmd: "true" });
      await quiet(300);
    }
    return until(() => shop("account"), want);
  };
  box.exec = noRoom;
  const why = /Not kept: the small files \(the computer's disk had no room to pack them\)/;
  assert.match((await save((x) => !!x.note)).note, why);
  assert.match((await shop("run", { cmd: "true", wait: 10 })).note, why, "in a job's answer");
  assert.match((await shop("off")).note, why, "in the answer to off");
  await isOff(shop);
  assert.match((await shop("account")).note, new RegExp(`turned off.*${why.source}`));
  box.exec = exec;
  const back = await ended(shop, (await shop("run", { cmd: "cat work.txt" })).job.id);
  assert.equal(back.job.output, "old");
  assert.match(back.note, new RegExp(`^When it last went off, files were lost, and what is in /work can be older\\. ${why.source}`));
  assert.match((await save(() => true)).note, why, "a save of what came back doesn't mend it");
  await shop("off");
  await isOff(shop);
  assert.doesNotMatch((await shop("account")).note, /Not kept|older/, "a save kept all");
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

// ---------- The tools on it: words, hyperframes, our own image ----------

await test("words and hyperframes are commands in every job, and no tool may tell its maker what is done", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  const { job } = await shop("run", { cmd: "command -v words hyperframes; words nothing.mp4; echo $DO_NOT_TRACK $HYPERFRAMES_NO_TELEMETRY", wait: 10 });
  assert.match(job.output, /\/bin\/words\n.*\/bin\/hyperframes\n/);
  assert.match(job.output, /nothing\.mp4[^]*1 1$/);
  const bin = join(w.of("shop").box.dir, "ctl", "bin");
  for (const f of ["install.sh", "files.txt", "package.json", "package-lock.json"]) assert.ok(existsSync(join(bin, f)), f);
});

await test("words: each word with its time as .json, and captions of whole lines; again from a corrected .json; no speech and no model are said", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  const { box } = w.of("shop");
  if (!canHear("words")) return;
  const run = async (cmd: string) => (await ended(shop, (await shop("run", { cmd })).job.id)).job;
  await run("ffmpeg -v error -f lavfi -i 'sine=d=2' -f lavfi -i 'anullsrc=r=44100:d=1' -f lavfi -i 'sine=d=4' -filter_complex '[0][1][2]concat=n=3:v=0:a=1' a.wav");
  box.lines = ["Hello there.", "This is the second line, and it is too long for one."];
  const j = await run("words a.wav --chars 30 --language en");
  assert.deepEqual([j.state, /14 words.*captions/.test(j.output)], ["done", true], JSON.stringify(j));
  const heard = JSON.parse(readFileSync(box.path("a.wav.json"), "utf8"));
  assert.equal(heard.language, "en");
  assert.deepEqual(heard.words[0].word, "Hello");
  assert.ok(Math.abs(heard.words[2].start - 3) < 0.1, `the second line starts at ${heard.words[2].start}`);
  const cues = () => [...readFileSync(box.path("a.wav.srt"), "utf8").matchAll(/ --> .*\n(.*)/g)].map((m) => m[1]);
  assert.deepEqual(cues(), ["Hello there.", "This is the second line,", "and it is too long for one."]);
  heard.words[0].word = "Goodbye";
  writeFileSync(box.path("a.wav.json"), JSON.stringify(heard));
  await run("words a.wav --captions");
  assert.equal(cues()[0], "Goodbye there.");
  box.lines = [];
  assert.match((await run("words a.wav")).output, /No speech was heard/);
  assert.equal(cues()[0], "Goodbye there.", "what was there stays");
  box.lines = null;
  const no = await run("words a.wav");
  assert.deepEqual([no.exit !== 0, /no network/.test(no.output)], [true, true]);
});

/** ffmpeg, numpy and Pillow: CI has them (checks.yml) */
function canHear(what: string): boolean {
  const ready = spawnSync("sh", ["-c", "command -v ffmpeg && python3 -c 'import numpy, PIL'"]).status === 0;
  if (!ready) console.log(`SKIPPED ${what}: no ffmpeg, numpy or Pillow here`);
  return ready;
}
/** Tones as words (HEARS in computer-fake.ts): 0.3 s each, at these seconds */
function tones(at: number[], length: number): Buffer {
  const pcm = Buffer.alloc(44 + Math.ceil(length * 16000) * 2);
  pcm.write("RIFF", 0), pcm.writeUInt32LE(pcm.length - 8, 4), pcm.write("WAVEfmt ", 8), pcm.writeUInt32LE(16, 16), pcm.writeUInt16LE(1, 20), pcm.writeUInt16LE(1, 22);
  pcm.writeUInt32LE(16000, 24), pcm.writeUInt32LE(32000, 28), pcm.writeUInt16LE(2, 32), pcm.writeUInt16LE(16, 34), pcm.write("data", 36), pcm.writeUInt32LE(pcm.length - 44, 40);
  at.forEach((t, k) => {
    for (let i = 0; i < 4800; i++) pcm.writeInt16LE(Math.round(9000 * Math.sin((2 * Math.PI * (200 + 10 * k) * i) / 16000)), 44 + (Math.round(t * 16000) + i) * 2);
  });
  return pcm;
}

await test("words: the times are the picture's: sound that starts later or earlier than it, a gap in the sound, a phone's uneven frames; look too", async () => {
  if (!canHear("the times of words")) return;
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  const { box } = w.of("shop");
  const run = async (cmd: string) => (await ended(shop, (await shop("run", { cmd })).job.id)).job;
  box.lines = ["pitch"];
  const said = [0.2, 0.8, 1.4, 2.4, 3];
  writeFileSync(box.path("a.wav"), tones(said, 3.5));
  const picture = "-f lavfi -i testsrc=s=320x180:r=25:d=7";
  for (const make of [
    `${picture} -itsoffset 3 -i a.wav -map 0:v -map 1:a -pix_fmt yuv420p late.mp4`,
    `-itsoffset 1 ${picture} -i a.wav -map 0:v -map 1:a -pix_fmt yuv420p early.mp4`,
    `${picture} -i a.wav -map 0:v -map 1:a -af "asetpts='PTS+gte(T,2)*2/TB'" -c:a pcm_s16le -pix_fmt yuv420p gap.mkv`,
    `-f lavfi -i "color=black:s=320x180:r=30:d=2[a];color=white:s=320x180:r=30:d=5[b];[a][b]concat,select='not(mod(n,4))+lt(random(1),0.3)'" -i a.wav -map 0:v -map 1:a -fps_mode vfr -pix_fmt yuv420p phone.mp4`
  ]) {
    const j = await run(`set -e; ffmpeg -v error -y ${make}; words ${make.split(" ").at(-1)}`);
    assert.equal(j.state, "done", j.output);
  }
  const starts = (f: string) => JSON.parse(readFileSync(box.path(`${f}.json`), "utf8")).words.map((x: any) => x.start);
  const near = (f: string, want: number[]) => {
    const got = starts(f);
    assert.ok(got.length === want.length && want.every((t, i) => Math.abs(t - got[i]) < 0.12), `${f}: ${got} for ${want}`);
  };
  near("late.mp4", said.map((t) => t + 3));
  near("early.mp4", said);
  near("gap.mkv", said.map((t) => (t > 2 ? t + 2 : t)));
  near("phone.mp4", said);
  // look: the wave of a strip has its place too (its color, counted), and a moment is that moment
  const count = async (file: string, what: LookAt, py: string) => {
    const { bytes, error } = (await shop("peek", { cmd: lookCommand(file, what) })) as any;
    assert.ok(bytes, error);
    writeFileSync(box.path("look.jpg"), new Uint8Array(bytes));
    return JSON.parse((await run(`python3 -c 'import json, numpy as np; from PIL import Image; p = np.asarray(Image.open("look.jpg").convert("RGB")).astype(int); print(json.dumps(${py}))'`)).output);
  };
  // (four rows of frames: until 3 seconds there is no sound, so its wave is in the last two)
  const [upper, lower] = await count("late.mp4", { from: 2, to: 4 }, "[int((abs(q - [90, 200, 250]).max(axis=2) < 40).sum()) for q in (p[:len(p) // 2], p[len(p) // 2:])]");
  assert.ok(lower > upper * 1.5, `the wave starts with the sound: ${upper}, ${lower}`);
  const [dark, light] = await count("phone.mp4", { at: [1.7, 2.2] }, "[int(p[int(p.shape[0] * y), int(p.shape[1] * x)].mean()) for y, x in ((0.3, 0.25), (0.8, 0.75))]");
  assert.ok(dark < 30 && light > 220, `${dark}, ${light}`);
});

/** Python that writes down each text Pillow draws */
const DRAWN = `import os
from PIL import ImageDraw
draw, busy = ImageDraw.ImageDraw.text, []
def text(self, xy, text, *a, **k):
    # (Pillow draws several lines by calling this again for each)
    if not busy:
        with open(os.environ["DRAWN"], "a") as f: f.write(text.replace("\\n", " ") + "\\n")
    busy.append(1)
    try: return draw(self, xy, text, *a, **k)
    finally: busy.pop()
ImageDraw.ImageDraw.text = text
`;
const spoken = (to: string) => `rm -f ${to}; DRAWN=${to} PYTHONPATH=.`;

await test("look: any ordinary picture is shown, a jpg as well as a png: tall, wide, very large, 4:4:4, progressive", async () => {
  if (!canHear("look at pictures")) return;
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  const { box } = w.of("shop");
  const make = `from PIL import Image
def p(name, w, h, **k): Image.radial_gradient("L").resize((w, h)).convert("RGB").save(name, **k)
p("a.jpg", 900, 700); p("b.jpg", 901, 701, subsampling=0); p("c.jpg", 1200, 9000, progressive=True); p("d.jpg", 9000, 1200); p("e.jpg", 12000, 9000); p("f.png", 900, 700)`;
  assert.equal((await ended(shop, (await shop("run", { cmd: `python3 -c '${make}'` })).job.id)).job.state, "done");
  const sizes: string[] = [];
  for (const f of ["a.jpg", "b.jpg", "c.jpg", "d.jpg", "e.jpg", "f.png"]) {
    const r = (await shop("peek", { cmd: lookCommand(f) })) as any;
    if (!r.bytes) sizes.push(`${f}: ${r.error}`);
    else {
      writeFileSync(box.path("seen.jpg"), new Uint8Array(r.bytes));
      sizes.push((await ended(shop, (await shop("run", { cmd: `python3 -c 'from PIL import Image; print(*Image.open("seen.jpg").size)'` })).job.id)).job.output.trim());
    }
  }
  assert.deepEqual(sizes, ["900 700", "900 700", "186 1400", "1200 161", "1200 900", "900 700"]);
});

await test("look: nine frames of a long video are the nearest whole ones, each with its own time; every frame is read when there are too few of those; many slow moments end in time", async () => {
  if (!canHear("look at a long video")) return;
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  const { box } = w.of("shop");
  const run = async (cmd: string) => (await ended(shop, (await shop("run", { cmd })).job.id)).job;
  // An ffmpeg that writes down what it is asked; slow when it must read up to the exact frame
  const slow = `#!/bin/sh\necho "$*" >> /work/asked\ncase "$*" in *nokey*) ;; *) sleep "\${SLOW:-0}" ;; esac\nexec "$(cat /work/real)" "$@"\n`.replaceAll("/work", box.path(""));
  mkdirSync(box.path("slow"));
  writeFileSync(box.path("slow/ffmpeg"), slow, { mode: 0o755 });
  const made = await run(`command -v ffmpeg > real; for g in 20 9999; do ffmpeg -v error -f lavfi -i testsrc=s=160x90:r=1:d=700 -g $g -keyint_min $g -sc_threshold 0 -pix_fmt yuv420p g$g.mp4; done`);
  assert.equal(made.state, "done", JSON.stringify(made));
  let drawn: string[] = [];
  writeFileSync(box.path("sitecustomize.py"), DRAWN);
  const look = async (file: string, what: LookAt, env = "") => {
    writeFileSync(box.path("asked"), "");
    // (as a job: this machine may be busy, and a peek ends at 12 seconds)
    const r = await run(`${spoken("drawn")} PATH=/work/slow:$PATH ${env} ${lookCommand(file, what)} > look.jpg`);
    assert.equal(r.state, "done", JSON.stringify(r));
    const asked = readFileSync(box.path("asked"), "utf8").split("\n").filter((l) => l.includes("-frames:v"));
    drawn = readFileSync(box.path("drawn"), "utf8").trim().split("\n");
    return { near: asked.filter((l) => /nokey/.test(l)).length, exact: asked.filter((l) => !/nokey/.test(l)).length };
  };
  assert.deepEqual(await look("g20.mp4", {}), { near: 9, exact: 0 });
  assert.deepEqual(await look("g9999.mp4", {}), { near: 9, exact: 9 });
  const many = await look("g20.mp4", { at: Array.from({ length: 24 }, (_, i) => i * 25 + 3) }, "SLOW=2");
  assert.ok(many.near > 0 && many.exact > 0 && many.near + many.exact === 24, JSON.stringify(many));
  // A picture says when it isn't the moment that was asked, and which one was
  const off = drawn.filter((l) => /^\d+:\d\d\.\d\d nearest whole frame, asked \d+:\d\d\.\d\d$/.test(l));
  assert.deepEqual([drawn.length, off.length], [24, many.near], drawn.join("\n"));
  await look("g20.mp4", { at: [33, 900] });
  assert.equal(drawn[0], "0:33.00");
  assert.match(drawn[1], /^11:38\.45 nearest whole frame, asked 15:00\.00$/);
});

await test("words: one that the model begins early, after a silence, is moved to its sound: with room noise and a soft first letter; not when the background is loud; a pause between two words, a voice over low music", async () => {
  if (!canHear("words after a silence")) return;
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  const { box } = w.of("shop");
  const run = async (cmd: string) => (await ended(shop, (await shop("run", { cmd })).job.id)).job;
  box.lines = ["pitch"];
  writeFileSync(box.path("early"), "");
  // (the last two follow at once: they stay where they are)
  const at = [1, 2.2, 4, 4.35, 4.7];
  const starts = async (noise: number, soft = 0, chord = 0) => {
    const pcm = tones(at, 6);
    let r = 1;
    const hiss = (much: number) => ((r = (r * 48271) % 2147483647) / 2147483647 - 0.5) * 2 * much * 32767;
    for (let i = 44, k = 0; i < pcm.length; i += 2, k++) {
      const letter = at.slice(0, 3).some((t) => k / 16000 >= t - soft && k / 16000 < t);
      // (a voice has more in it than one low tone; the music is only low, and grows louder)
      const wave = (hz: number) => Math.sin((2 * Math.PI * hz * k) / 16000) * 32767;
      const over = chord ? (pcm.readInt16LE(i) ? 0.026 * wave(2000) : 0) + chord * (k < 0.62 * 16000 ? 0.35 : 1) * wave(131) : 0;
      pcm.writeInt16LE(Math.round(pcm.readInt16LE(i) + over + hiss(noise) + (letter ? hiss(0.012) : 0)), i);
    }
    writeFileSync(box.path("a.wav"), pcm);
    const j = await run("words a.wav");
    assert.equal(j.state, "done", j.output);
    return JSON.parse(readFileSync(box.path("a.wav.json"), "utf8")).words.map((x: any) => x.start);
  };
  const near = (got: number[], want: number[], what: string) => assert.ok(got.length === want.length && want.every((t, i) => Math.abs(t - got[i]) <= 0.025), `${what}: ${got} for ${want}`);
  const moved = [0.95, 2.15, 3.95, 4.3, 4.65];
  near(await starts(0), moved, "silence");
  near(await starts(0.002), moved, "a room");
  near(await starts(0.0005, 0.12), [0.83, 2.03, 3.83, 4.3, 4.65], "a soft first letter");
  near(await starts(0.018), [0.5, 1.7, 3.5, 4.3, 4.65], "a loud background");
  near(await starts(0, 0, 0.03), moved, "low music");
  // Begun in the end of the word before, then the pause: its own sound is after it
  writeFileSync(box.path("early"), "tail");
  near(await starts(0), [0.95, 2.15, 3.95, 4.15, 4.5], "a pause between two words");
  near(await starts(0.002), [0.95, 2.15, 3.95, 4.15, 4.5], "that pause in a room");
  // The other way around: this word, the pause that belongs to it, a bit of the next one
  writeFileSync(box.path("early"), "comma");
  near(await starts(0), [0.95, 2.2, 4, 4.35, 4.7], "a word with a comma");
});

await test("words: a long one in pieces, no word lost, cut or twice; stopped, both files are there and it goes on from there", async () => {
  if (!canHear("words in pieces")) return;
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  const { box } = w.of("shop");
  const run = async (cmd: string) => (await ended(shop, (await shop("run", { cmd })).job.id)).job;
  box.lines = ["pitch"];
  let t = 0.1;
  const at = Array.from({ length: 90 }, (_, k) => (t += k % 6 === 5 ? 0.6 : 0.37 + (k % 3) * 0.02));
  writeFileSync(box.path("a.wav"), tones(at, t + 1));
  const heard = () => JSON.parse(readFileSync(box.path("a.wav.json"), "utf8"));
  const right = (list: any[], what: string) => {
    assert.deepEqual(list.map((x) => x.word), at.slice(0, list.length).map((_, k) => `n${k}`), what);
    list.forEach((x, k) => assert.ok(Math.abs(x.start - at[k]) < 0.05, `${what}: word ${k} at ${x.start}, not ${at[k]}`));
  };
  assert.equal((await run("WORDS_PIECE=7 words a.wav")).state, "done");
  right(heard().words, "whole");
  assert.deepEqual([heard().words.length, heard().until], [90, undefined]);
  // It is killed at its third piece: nothing of the sound stays on the disk
  const no = await run("rm a.wav.json a.wav.srt; mkdir tmp; touch stop; TMPDIR=/work/tmp WORDS_PIECE=7 words a.wav");
  assert.deepEqual(readdirSync(box.path("tmp")), []);
  assert.deepEqual([no.state, /Written up to 0:00:1\d of 0:00:\d\d\. If this stops/.test(no.output)], ["failed", true], no.output);
  const half = heard();
  right(half.words, "half");
  assert.ok(half.until > 10 && half.words.length > 20 && half.words.length < 60, String(half.until));
  assert.match(readFileSync(box.path("a.wav.srt"), "utf8"), /-->/);
  // The same file brought in again has a new time; another of the same size and time is another
  const other = tones(at.map((t) => t + 0.05), t + 1);
  assert.equal(other.length, readFileSync(box.path("a.wav")).length);
  writeFileSync(box.path("b.wav"), other);
  const fresh2 = await run("rm stop; touch -r a.wav b.wav; cp a.wav.json b.wav.json; WORDS_PIECE=7 words b.wav");
  assert.doesNotMatch(fresh2.output, /Going on/);
  assert.match(fresh2.output, /\bn0\b/);
  const go = await run("cp a.wav again; rm a.wav; mv again a.wav; touch -t 203001010000 a.wav; WORDS_PIECE=7 words a.wav");
  assert.match(go.output, /Going on at 0:00:1\d/);
  assert.doesNotMatch(go.output, /\bn0\b/);
  right(heard().words, "gone on");
  assert.deepEqual([heard().words.length, heard().until], [90, undefined]);
  // look: words of this very video, also when it came in after them; not those of another
  const said = async (what: string) => {
    const r = await run(`${what}; ${spoken("drawn")} ${lookCommand("v.mkv", { from: 1, to: 3 })} > look.jpg`);
    assert.equal(r.state, "done", JSON.stringify(r));
    return readFileSync(box.path("drawn"), "utf8");
  };
  writeFileSync(box.path("sitecustomize.py"), DRAWN);
  const film = "ffmpeg -v error -y -f lavfi -i testsrc=s=160x90:r=5:d=8 -i a.wav -t 8 -c:a pcm_s16le";
  assert.match(await said(`${film} v.mkv; words v.mkv; touch -t 203001010000 v.mkv`), /\bn3\b/);
  assert.match(await said(`${film} -g 3 v.mkv; touch -t 200001010000 v.mkv`), /words are of another video/);
});

await test("words without sound says so before it installs; hyperframes sends nothing to its maker's site; a computer that was on before a release gets our commands", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  const c = w.of("shop");
  const run = async (cmd: string) => (await ended(shop, (await shop("run", { cmd })).job.id)).job;
  c.box.lines = null;
  for (const x of ["publish film", "cloud render", "feedback --rating 1", "--json share film"]) {
    const j = await run(`hyperframes ${x}`);
    assert.deepEqual([j.exit, /sends to another company's site/.test(j.output)], [2, true], x);
  }
  assert.match((await run("hyperframes render film")).output, /no network/);
  if (canHear("a video without sound")) {
    await run("ffmpeg -v error -f lavfi -i testsrc=s=320x180:d=1 -pix_fmt yuv420p mute.mp4");
    const mute = await run("words mute.mp4");
    assert.deepEqual([mute.state, mute.output.trim()], ["failed", "There is no sound in mute.mp4"]);
  }
  const bin = join(c.box.dir, "ctl", "bin");
  await run(`rm -r ${bin}`);
  c.restart();
  assert.match((await run("command -v words")).output, /\/bin\/words/);
});

await test("the tools' cache: only files of our list, each once from its maker and only with its checksum; nobody else's bytes get in", async () => {
  const real = globalThis.fetch;
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  await shop("run", { cmd: "true", wait: 10 });
  const way = Object.assign(new (ComputerWay as any)({}, {}), { env: w.env, ctx: { props: w.of("shop").box.ways[0][1], waitUntil: () => {} } });
  const ask = (path: string, init?: RequestInit): Promise<Response> => way.fetch(new Request(`http://tools.internal/${path}`, init));
  const [, sha, size, , from] = toolFiles.split("\n").find((l) => l.includes("/preprocessor_config.json"))!.split(" ");
  const right = `{
  "chunk_length": 30,
  "feature_extractor_type": "WhisperFeatureExtractor",
  "feature_size": 128,
  "hop_length": 160,
  "n_fft": 400,
  "n_samples": 480000,
  "nb_max_frames": 3000,
  "padding_side": "right",
  "padding_value": 0.0,
  "processor_class": "WhisperProcessor",
  "return_attention_mask": false,
  "sampling_rate": 16000
}
`;
  const asked: string[] = [];
  let answer = "x".repeat(Number(size));
  globalThis.fetch = (async (u: any) => (asked.push(String(u?.url ?? u)), new Response(answer))) as any;
  const err = console.error;
  console.error = () => {};
  try {
    assert.equal((await ask("0".repeat(64))).status, 404);
    assert.equal((await ask(sha, { method: "PUT", body: "mine" })).status, 404);
    assert.deepEqual(asked, []);
    assert.equal((await ask(sha)).status, 502, "other bytes than the list says");
    assert.deepEqual(w.FILES.keys().filter((k) => k.startsWith("tools/")), []);
    answer = right;
    for (let i = 0; i < 2; i++) assert.equal(await (await ask(sha)).text(), right);
    assert.deepEqual(asked, [from, from], "the second time from ours");
    assert.deepEqual(w.FILES.keys().filter((k) => k.startsWith("tools/")), [`tools/${sha}`]);
  } finally {
    globalThis.fetch = real;
    console.error = err;
  }
});

await test("our own image has the tools of a plain start, and the same files with the same checksums; no GSAP", () => {
  const docker = readFileSync(join(ROOT, "containers/computer/Dockerfile"), "utf8");
  assert.ok(docker.includes(` ${TOOLS} \\\n`), "TOOLS of computer-rules.ts");
  const list = toolFiles.trim().split("\n").map((l) => l.split(" "));
  for (const f of list) assert.ok(f.length === 5 && /^(words|animate)$/.test(f[0]) && /^[0-9a-f]{64}$/.test(f[1]) && Number(f[2]) > 0 && /^https:\/\//.test(f[4]), f.join(" "));
  assert.doesNotMatch(toolFiles.replaceAll("/pool/updates/main/", "/"), /\/(main|master|latest)\//, "no address that can change");
  assert.doesNotMatch(toolFiles, /chrome-for-testing|\/av-\d/, "Google's build of Chrome: not free to hand on");
  assert.match(readFileSync(join(ROOT, ".github/workflows/computer-image.yml"), "utf8"), /\n    defaults:\n      run:\n(        #.*\n)*        shell: bash\n/, "with pipefail");
  assert.doesNotMatch(readFileSync(join(ROOT, "src/capabilities/computer/tools/package-lock.txt"), "utf8"), /node_modules\/gsap"/);
});

await test("with our own image: no install and no snapshot; it doesn't start twice: the plain one", async () => {
  const w = fresh();
  const shop = as(w, "shop");
  await shop("grant", { id: "a", minutes: 60, days: 365 });
  const { box } = w.of("shop");
  box.images = { tools: "registry.cloudflare.com/x/computer@sha256:1" };
  const did: string[] = [];
  const exec = box.exec;
  let bad = false;
  box.exec = async (cmd: string[], o: any) => {
    did.push(cmd.join(" "));
    if (bad && box.started.at(-1).image === box.images.tools) throw new Error("could not start");
    return exec(cmd, o);
  };
  assert.equal((await shop("run", { cmd: "echo hi", wait: 10 })).job.output, "hi");
  assert.deepEqual([box.started.map((s: any) => s.image), box.snapshots, did.some((c) => /apt-get install/.test(c))], [[box.images.tools], 0, false]);
  await shop("off");
  await isOff(shop);
  bad = true;
  assert.equal((await ended(shop, (await shop("run", { cmd: "echo again" })).job.id)).job.output, "again");
  assert.deepEqual(box.started.slice(1).map((s: any) => s.image === box.images.tools), [true, true, false]);
});

for (const w of all) await w.stop();
console.log(`${passed} ok, ${failed} failed`);
process.exit(failed ? 1 : 0);
