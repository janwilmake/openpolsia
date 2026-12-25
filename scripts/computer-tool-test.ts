// The tool "computer" (src/mcp/tools/computer.ts): a founder's AI on the
// company's own Linux computer. The tool, its engine (computer-work.ts), the
// company's budget (apps.ts) and its files are the real ones; the container
// is this machine's shell (computer-fake.ts).
// - one call: files in, a command, results back, no link in any answer or row
// - who: only companies of the platform's own founder, an owner or admin; a
//   connection revoked since moves no file; not ComputerPlease's computer
// - money: held before a start, counted once at $0.02 a minute with no
//   mark-up on top; a failed start, a lost answer and a company that never
//   hears the end cost nothing; the same call again is the same job
// - the limit a month: checked with what is held, lower at once, higher only
//   by the founder's click
//
// Run: node scripts/check.mjs computer-tool
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { SELLER, computerWorld, later } from "./computer-fake";
import { fakeCompany } from "./app-fakes";
import { fileObjects } from "./file-index-fakes";
import { DOC_REV_SQL } from "../src/platform/doc-store";
import { MIN } from "../src/capabilities/computer/computer-rules";
import { mcpContext, mcpRunTool, type McpCaller, type McpDeps } from "../src/mcp/mcp-tools";
import { computerDoor } from "../src/mcp/tools/computer";
import { handleMcpFileLink } from "../src/mcp/mcp-files";
import { toolRole } from "../src/platform/tool-roles";
import { oneTimeHash } from "../src/platform/one-time";
import { walletPage } from "../src/capabilities/payments/wallet-tools";
import { COMPUTER_HOLD_MS, COMPUTER_MONTH, COMPUTER_USD_PER_MINUTE, USAGE_PRICES, markupOf, monthOf } from "../src/platform/usage";
import { setSelfHandler } from "../src/platform/self-fetch";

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

const ORIGIN = "https://openpolsia.com";
const CHAT_MESSAGE = "CREATE TABLE IF NOT EXISTS chat_message (id TEXT PRIMARY KEY, role TEXT NOT NULL, content TEXT NOT NULL, source TEXT, created_at TEXT NOT NULL)";

/** R2 in memory, with what files.ts asks of it */
function bucket() {
  const at = new Map<string, Uint8Array>();
  const meta = (key: string) => ({ key, size: at.get(key)!.byteLength, uploaded: new Date(), httpMetadata: { contentType: "application/octet-stream" }, httpEtag: '"1"' });
  return {
    at,
    head: async (k: string) => (at.has(k) ? meta(k) : null),
    get: async (k: string) => (at.has(k) ? { ...meta(k), body: new Blob([at.get(k)! as Uint8Array<ArrayBuffer>]).stream() } : null),
    put: async (k: string, body: any) => (at.set(k, new Uint8Array(await new Response(body).arrayBuffer())), meta(k)),
    delete: async (k: string | string[]) => void [k].flat().forEach((x) => at.delete(x)),
    list: async ({ prefix = "" } = {}) => ({ objects: [...at.keys()].filter((k) => k.startsWith(prefix)).map(meta), truncated: false })
  };
}

const worlds: { stop(): Promise<void>; clean(): void }[] = [];
function world() {
  const FILES = bucket();
  const w = computerWorld({ FILES });
  const files = fileObjects(w.env.DB);
  const companies = new Map<string, ReturnType<typeof make>>();
  /** Runs before a door call; throwing loses it, "after" loses its answer */
  const on: { door?: (op: string, a: any, when: "before" | "after") => unknown } = {};
  const calls: { op: string; a: any }[] = [];
  function make(id: string, user: string) {
    const c = fakeCompany({ companyId: id });
    for (const s of [DOC_REV_SQL, CHAT_MESSAGE]) c.sql.exec(s);
    const deps: McpDeps = { sql: c.sql as any, db: w.env.DB, env: w.env, apps: c.apps, companyId: id, companySlug: id, companyName: id, paid: true, transact: (fn) => fn() };
    const caller: McpCaller = { userId: user, grantId: "g-" + id, client: "Claude", origin: ORIGIN, role: "owner" } as McpCaller;
    w.main.prepare("INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, NULL, 'full', 'c', 'Claude', 'x')").run(caller.grantId, user);
    const raw = async (args: Record<string, unknown>, by: Partial<McpCaller> = {}) => mcpRunTool(mcpContext(deps, { ...caller, ...by }), "computer", args) as any;
    return {
      ...c,
      deps,
      raw,
      call: async (args: Record<string, unknown>, by: Partial<McpCaller> = {}) => JSON.parse((await raw(args, by)).content[0].text),
      used: () => c.apps.usage.computerUsd(monthOf(Date.now())),
      minutes: () => (c.apps.usage.computerUsd(monthOf(Date.now())).used / COMPUTER_USD_PER_MINUTE),
      doc: (title: string) => (c.sql.exec("SELECT content FROM document WHERE title = ?", title) as any)[0]?.content as string | undefined,
      file: async (path: string, bytes: Uint8Array) => {
        FILES.at.set(`${id}/files/${path}`, bytes);
        files.rows(id).set({ key: `${id}/files/${path}`, size: bytes.byteLength, ver: "1", updated_at: "x" });
      }
    };
  }
  w.env.COMPANY_DO = {
    idFromName: (n: string) => ({ name: n }),
    get: ({ name }: { name: string }) => ({
      ...files.door(name),
      computerDoor: async (op: any, a: any) => {
        calls.push({ op, a });
        await on.door?.(op, a, "before");
        const r = structuredClone(await computerDoor(companies.get(name)!.deps, op, structuredClone(a)));
        await on.door?.(op, a, "after");
        return r;
      }
    })
  };
  for (const [id, user] of [[SELLER, "u_jan"], ["side", "u_jan"], ["shop", "u_sam"]]) companies.set(id, make(id, user));
  setSelfHandler(async (r) => handleMcpFileLink(r, w.env, new URL(r.url)));
  worlds.push({ stop: w.stop, clean: () => companies.forEach((c) => c.cleanup()) });
  /** The company's own computer: its object, box and rows */
  const own = (id: string) => {
    const x = w.objects.get(`own:${id}`)!;
    // (not made yet: no rows)
    return { ...x, q: (sql: string) => (!x ? [] : x.storage.db.prepare(sql).all() as any[]).map((r) => ({ ...r })) };
  };
  return { w, on, calls, FILES, side: companies.get("side")!, shop: companies.get("shop")!, own };
}
const until = async (ok: () => unknown, what: string, ms = 15_000) => {
  const end = performance.now() + ms;
  while (!(await ok())) {
    if (performance.now() > end) throw new Error("never: " + what);
    await new Promise((r) => setTimeout(r, 30));
  }
};
type W = ReturnType<typeof world>;
/** Three minutes without work: it goes off, and the company has heard it all */
const sleeps = async (x: W) => {
  later(4 * MIN);
  await x.own("side").storage.setAlarm(Date.now());
  await until(async () => (await x.own("side").storage.get("s")).phase === "off" && !x.side.used().held && !x.own("side").q("SELECT * FROM owed").length, "off and settled");
};

await test("one call: files in (a document, a stored file), a command, results back as a document and a file; no link in an answer or a row", async () => {
  const x = world();
  x.side.write("notes/names.txt", "Ada\nBob\n");
  await x.side.file("videos/raw.bin", Uint8Array.from({ length: 5000 }, (_, i) => i % 256));
  const a = await x.side.call({
    command: "wc -l < notes/names.txt | tr -d ' '; sed s/^/hi-/ notes/names.txt > out.txt; head -c 1000 videos/raw.bin > cut.bin",
    files: ["notes/names.txt", "/videos/raw.bin"],
    save: { "out.txt": "notes/hi.txt", "cut.bin": "videos/cut.bin" }
  });
  assert.deepEqual([a.state, a.exit, a.output, a.saved], ["done", 0, "2", ["notes/hi.txt", "videos/cut.bin"]]);
  assert.equal(x.side.doc("notes/hi.txt"), "hi-Ada\nhi-Bob\n");
  assert.deepEqual(x.FILES.at.get("side/files/videos/cut.bin"), Uint8Array.from({ length: 1000 }, (_, i) => i % 256));
  const said = JSON.stringify([a, x.own("side").q("SELECT * FROM jobs"), noted]);
  // (the platform's own origin is no link)
  assert.ok(!/https?:\/\/[^/"\\]+\/|mcp\/(file|upload)|opup_/.test(said), said);
});

await test("what can't go in or out is refused before a computer starts; another company's path is only a path of this one", async () => {
  const x = world();
  x.shop.write("secret.txt", "the shop's");
  for (const [args, why] of [
    [{ command: "x", files: ["secret.txt"] }, /secret\.txt: No file/],
    [{ command: "x", files: ["../shop/secret.txt"] }, /isn't a path/],
    [{ command: "x", save: { "a.txt": "" } }, /is a folder/],
    [{ command: "x", save: { "/etc/passwd": "a.txt" } }, /isn't a file in \/work/],
    [{ command: "x", save: { "a.txt": "../b.txt" } }, /save: \.\.\/b\.txt/],
    [{ command: "x", look: "/etc/passwd" }, /look is a file/],
    [{}, /Give command/],
    [{ command: "x", job: "j1" }, /Give command/]
  ] as [any, RegExp][]) assert.match((await x.side.call(args)).error, why, JSON.stringify(args));
  assert.equal(x.w.objects.size, 0);
  assert.equal(x.calls.length, 0);
});

await test("who: only the platform's own founder's companies, whatever is open; an owner or admin; not for an app; a revoked connection moves nothing", async () => {
  const x = world();
  assert.match((await x.shop.call({ command: "echo hi" })).error, /isn't available for this company yet/);
  assert.match((await x.side.call({ command: "echo hi" }, { app: "site" } as any)).error, /isn't available/);
  assert.equal(x.w.objects.size, 0);
  assert.equal(toolRole("computer"), "admin");
  // Revoked while the command runs: nothing is saved
  const run = x.side.call({ command: "sleep 1; echo x > a.txt", save: { "a.txt": "a.txt" } });
  await until(() => x.own("side")?.q("SELECT 1 FROM jobs WHERE state = 'running'").length, "running");
  x.w.main.prepare("UPDATE mcp_grant SET revoked_at = 'now'").run();
  const a = await run;
  assert.equal(a.state, "failed");
  assert.match(a.note, /a\.txt wasn't saved as a\.txt: .*revoked/);
  assert.equal(x.side.doc("a.txt"), undefined);
});

await test("its own computer: not the one the company has with ComputerPlease, whose minutes it never uses", async () => {
  const x = world();
  await x.side.call({ command: "echo hi" });
  assert.ok(x.w.objects.has("own:side"));
  assert.ok(!x.w.objects.has(`${SELLER}:computer:production:side`));
});

await test("money: a block is held while it is on; off, the time it was on is counted once at $0.02 a minute, no mark-up", async () => {
  const x = world();
  assert.equal(USAGE_PRICES.computer_ms * MIN, 0.02);
  assert.equal(markupOf("computer_ms" as any, 100), 0);
  const a = await x.side.call({ command: "echo hi" });
  assert.deepEqual(a.thisMonth, { used: "$0.00", heldWhileItIsOn: "$0.20", limit: "$10.00" });
  later(2 * MIN);
  await sleeps(x);
  const used = x.own("side").q("SELECT SUM(used) AS n FROM runs")[0].n;
  assert.ok(used >= 6 * MIN && used < 7 * MIN, String(used));
  assert.ok(Math.abs(x.side.used().used - (used / MIN) * 0.02) < 1e-9);
  assert.deepEqual(x.calls.map((c) => c.op), ["hold", "settle"]);
  // Told again (its answer got lost): not counted again
  const s = x.calls[1].a;
  await computerDoor(x.side.deps, "settle", s);
  assert.ok(Math.abs(x.side.used().used - (used / MIN) * 0.02) < 1e-9);
});

await test("a longer job gets the next block by itself; each block counts once", async () => {
  const x = world();
  const run = x.side.call({ command: "sleep 2; echo end" });
  await until(() => x.own("side")?.q("SELECT 1 FROM jobs WHERE state = 'running'").length, "running");
  later(9 * MIN + 30_000);
  await x.own("side").storage.setAlarm(Date.now());
  await until(() => x.calls.filter((c) => c.op === "hold").length === 2, "a second block");
  // (the clock's jump ended the tool's wait too: asked again with the job, as an AI does)
  const { job, state } = await run;
  assert.ok(["running", "done"].includes(state), state);
  let j: any;
  await until(async () => (j = await x.side.call({ job })).state === "done", "the job done");
  assert.equal(j.output, "end");
  await sleeps(x);
  assert.ok(x.side.minutes() > 13 && x.side.minutes() < 14.5, String(x.side.minutes()));
});

await test("a start that fails costs nothing, and the job says so", async () => {
  const x = world();
  const ns = x.w.env.COMPUTERS;
  ns.get({ name: "own:side" });
  x.own("side").box.broken = "start";
  const a = await x.side.call({ command: "echo hi" });
  assert.equal(a.state, "failed");
  assert.match(a.note, /couldn't be started\. Nothing was counted/);
  await until(() => !x.side.used().held, "let go");
  assert.equal(x.side.used().used, 0);
});

await test("it goes away by itself: the time is given back", async () => {
  const x = world();
  const run = x.side.call({ command: "sleep 60" });
  await until(() => x.own("side")?.q("SELECT 1 FROM jobs WHERE state = 'running'").length, "running");
  later(5 * MIN);
  x.own("side").box.crash();
  assert.match((await run).note, /went away by itself/);
  await until(() => !x.side.used().held, "settled");
  assert.equal(x.side.used().used, 0);
  // Gone just as the next command starts: the same words, not "the disk may be full"
  const { box } = x.own("side");
  const exec = box.exec;
  box.exec = async (cmd: string[], o: any) => {
    if (/cat > .*j[0-9a-f]+\.sh/.test(cmd.join(" "))) box.crash();
    return exec(cmd, o);
  };
  assert.match((await x.side.call({ command: "echo next" })).note, /went away by itself/);
  await until(() => !x.side.used().held, "settled again");
  assert.equal(x.side.used().used, 0);
});

await test("an unknown outcome costs nothing: a hold whose answer got lost is let go; one nobody ends is dropped, never counted at its most", async () => {
  const x = world();
  x.on.door = (op, _a, when) => {
    if (op === "hold" && when === "after") throw new Error("lost");
  };
  assert.match((await x.side.call({ command: "echo hi" })).error, /wallet didn't answer/);
  assert.ok(x.side.used().held > 0, "the company did hold it");
  assert.equal(x.own("side").box.started.length, 0);
  later(2 * MIN);
  await until(() => !x.side.used().held, "let go");
  assert.equal(x.side.used().used, 0);
  // The company never hears the end
  x.on.door = (op) => {
    if (op === "settle") throw new Error("not there");
  };
  await x.side.call({ command: "echo hi" });
  later(COMPUTER_HOLD_MS + MIN);
  x.side.apps.usage.expireHolds();
  assert.deepEqual(x.side.used(), { used: 0, held: 0 });
});

await test("an end that couldn't be told is told again, once it can be, and counts once", async () => {
  const x = world();
  let lost = 0;
  x.on.door = (op, _a, when) => {
    if (op === "settle" && when === "after" && lost++ < 2) throw new Error("lost");
  };
  await x.side.call({ command: "echo hi" });
  later(4 * MIN);
  await x.own("side").storage.setAlarm(Date.now());
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 300));
    later(6_000);
  }
  await until(() => !x.own("side").q("SELECT * FROM owed").length, "told");
  assert.equal(x.calls.filter((c) => c.op === "settle").length, 3);
  assert.ok(x.side.minutes() > 4 && x.side.minutes() < 5, String(x.side.minutes()));
});

await test("the same call again while it runs is the same job: one command, one block", async () => {
  const x = world();
  const args = { command: "echo x >> n.txt; sleep 1; cat n.txt" };
  const [a, b] = await Promise.all([x.side.call(args), x.side.call(args)]);
  assert.equal(a.job, b.job);
  assert.deepEqual([a.output, b.output], ["x", "x"]);
  assert.equal(x.calls.filter((c) => c.op === "hold").length, 1);
});

await test("no saved card, or no room under the month's limit: refused before a start, with what is held counted too", async () => {
  const x = world();
  (x.side.apps as any).paidCache = { value: false, at: Date.now(), known: true };
  assert.match((await x.side.call({ command: "echo hi" })).error, /saved card/);
  (x.side.apps as any).paidCache = { value: true, at: Date.now(), known: true };
  assert.deepEqual((await x.side.call({ monthlyLimit: 0.3 })).thisMonth.limit, "$0.30");
  // Two blocks at once: only one fits
  const two = await Promise.all(["a", "b"].map((id) => x.side.apps.computerHold(id, 10 * MIN)));
  assert.equal(two.filter((r) => r === null).length, 1);
  const no = await x.side.call({ command: "echo hi" });
  assert.match(no.error, /limit of \$0\.30 a month .*\$0\.20 held.*Only the founder can raise it/s);
  assert.equal(x.own("side").box.started.length, 0);
});

await test("the limit reached while it works: the job stops and says why, /work is kept, and no more than was held is counted", async () => {
  const x = world();
  await x.side.call({ monthlyLimit: 0.2 });
  const run = x.side.call({ command: "echo keep > k.txt; sleep 60" });
  await until(() => x.own("side")?.q("SELECT 1 FROM jobs WHERE state = 'running'").length, "running");
  await new Promise((r) => setTimeout(r, 300));
  later(11 * MIN);
  await x.own("side").storage.setAlarm(Date.now());
  const a = await run;
  assert.equal(a.state, "stopped");
  assert.match(a.note, /limit of \$0\.20 a month/);
  await until(() => !x.side.used().held, "settled");
  assert.ok(Math.abs(x.side.used().used - 0.2) < 1e-9, String(x.side.used().used));
  assert.ok(x.own("side").q("SELECT 1 FROM kept").length);
});

await test("the limit goes up only by the founder's click: the AI gets a link and nothing changes; not an admin, not over the most", async () => {
  const x = world();
  const limit = () => x.side.apps.usage.computerLimit();
  assert.equal(limit(), COMPUTER_MONTH.usd);
  assert.equal(COMPUTER_MONTH.usd, 10);
  assert.match((await x.side.call({ monthlyLimit: 20 }, { role: "admin" })).error, /Only the founder/);
  assert.ok((await x.side.call({ monthlyLimit: COMPUTER_MONTH.maxUsd + 1 })).error);
  const a = await x.side.call({ monthlyLimit: 20 });
  assert.equal(limit(), 10);
  const token = a.url.split("/").pop();
  const hash = await oneTimeHash("wallet-link", token);
  const url = new URL(a.url);
  const click = (user: string, decision?: string) => walletPage(new Request(url, decision ? { method: "POST", body: new URLSearchParams({ decision }) } : {}), x.w.env, url, hash, user);
  assert.equal((await click("u_sam", "confirm")).status, 404);
  const page = await (await click("u_jan")).text();
  assert.match(page, /computer cost up to \$20\.00 a month/);
  assert.match(page, /\$0\.02 for each minute/);
  assert.equal(limit(), 10);
  assert.match(await (await click("u_jan", "confirm")).text(), /may now cost up to \$20\.00/);
  assert.equal(limit(), 20);
  assert.equal((await click("u_jan", "confirm")).status, 410);
  // Lower: at once
  await x.side.call({ monthlyLimit: 5 });
  assert.equal(limit(), 5);
});

await test("a command that fails saves nothing and shows its output; a result that isn't there is said; a job can be asked for and stopped", async () => {
  const x = world();
  const bad = await x.side.call({ command: "echo half > a.txt; echo oops; exit 3", save: { "a.txt": "a.txt" } });
  assert.deepEqual([bad.state, bad.exit, bad.output, bad.saved], ["failed", 3, "oops", undefined]);
  assert.equal(x.side.doc("a.txt"), undefined);
  const none = await x.side.call({ command: "echo ok", save: { "gone.txt": "gone.txt" } });
  assert.equal(none.state, "failed");
  assert.match(none.note, /The command ended well, but gone\.txt wasn't saved.*There is no file/);
  const again = await x.side.call({ job: bad.job });
  assert.deepEqual([again.state, again.output], ["failed", "oops"]);
  const run = x.side.call({ command: "sleep 60" });
  await until(() => x.own("side").q("SELECT 1 FROM jobs WHERE state = 'running'").length, "running");
  const id = x.own("side").q("SELECT id FROM jobs WHERE state = 'running'")[0].id;
  assert.equal((await x.side.call({ job: id, stop: true })).state, "stopped");
  assert.equal((await run).state, "stopped");
});

await test("the stop switch, or another owner since: refused, the one that is on stops, and its minutes are still counted once", async () => {
  for (const how of ["stop", "owner"]) {
    const x = world();
    await x.side.call({ command: "echo hi > a.txt" });
    if (how === "stop") x.w.env.COMPUTERS_STOP = "1";
    else x.w.main.prepare("UPDATE company SET user_id = 'u_sam' WHERE id = 'side'").run();
    assert.ok((await x.side.call({ command: "echo again" })).error, how);
    later(MIN);
    await x.own("side").storage.setAlarm(Date.now());
    await until(async () => (await x.own("side").storage.get("s")).phase === "off" && !x.side.used().held, how + ": off and settled");
    assert.ok(x.side.minutes() >= 1 && x.side.minutes() < 2.5, `${how} ${x.side.minutes()}`);
    assert.equal(x.own("side").box.started.length, 1);
  }
});

await test("look: the result as an image in the answer (with ffmpeg here), or why it can't be shown", async () => {
  const x = world();
  const ffmpeg = (process.env.PATH ?? "").split(":").some((d) => existsSync(d + "/ffmpeg"));
  const no = await x.side.raw({ command: "echo hi > t.txt", look: "t.txt" });
  assert.equal(no.content.length, 1);
  assert.match(JSON.parse(no.content[0].text).look, /can't be shown/);
  if (!ffmpeg) return;
  for (const [cmd, out] of [["ffmpeg -v error -f lavfi -i testsrc=s=320x240 -frames:v 1 p.png", "p.png"], ["ffmpeg -v error -f lavfi -i testsrc=s=320x240:d=3 -pix_fmt yuv420p v.mp4", "v.mp4"]]) {
    const a = await x.side.raw({ command: cmd, look: out });
    assert.deepEqual([a.content[1]?.type, a.content[1]?.mimeType, a.content[1]?.data.slice(0, 4)], ["image", "image/jpeg", "/9j/"], a.content[0].text);
  }
});

for (const w of worlds) await w.stop();
for (const w of worlds) w.clean();
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
