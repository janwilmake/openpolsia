// /approvals without waiting (approvals.ts, approvals-client.ts): node
// scripts/check.mjs approvals-instant. First the server: the JSON the list's
// script asks for says only what is so (running, done, waiting again with why
// and the card as it is now, gone, signed out), a decision goes on when the
// browser leaves, the forms work as they did, and the page's reads don't grow
// with its posts. Then the script itself in headless Chrome, on that server:
// the next card at once, a double click, a failure, the last card, a lost
// connection, leaving halfway, signed out, the passkey (a virtual
// authenticator), and no script at all. Test data only (approvals-fakes.ts).
// Chrome: CHROME, else where macOS or Linux has it. Without one that half is
// skipped, except in CI. OP_SHOTS=<folder>: a picture of each step.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalsWorld, SECRET } from "./approvals-fakes";
import { stepupFor } from "./stepup-fake";
import { settleCard } from "../src/platform/confirmations";
import { postsWaiting } from "../src/capabilities/social/post-approval";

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A world with two companies */
const world = () => {
  const w = approvalsWorld();
  w.company("acme", "Acme");
  w.company("beta", "Beta");
  return w;
};
type World = ReturnType<typeof world>;
const fieldsOf = (html: string, id: string) => {
  const form = html.split(`action="/approvals/${id}"`)[1]?.split("</form>")[0] ?? "";
  return Object.fromEntries([...form.matchAll(/name="(seen|to)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
};
const list = async (w: World, cookie = "") => (await w.ask("/approvals", { headers: { cookie } })).text();
const send = (w: World, id: string, body: Record<string, string>, o: { json?: boolean; cookie?: string } = {}) =>
  w.ask(`/approvals/${id}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: o.cookie ?? "", ...(o.json === false ? {} : { accept: "application/json" }) }, body: new URLSearchParams(body).toString() });
const answer = async (r: Response | Promise<Response>) => (await (await r).json()) as { state: string; why?: string; html?: string; was?: string; card?: string };
const state = (w: World, id: string, cookie = "") => answer(w.ask(`/approvals/${id}`, { headers: { accept: "application/json", cookie } }));
const rowOf = (w: World, id: string) => w.q("SELECT * FROM confirmation WHERE id = ?", id)[0];

await test("Post, as JSON: done only once it is out, with the post's link; two at once and a third time post once; the work is handed to waitUntil, so it goes on when the browser leaves", async () => {
  const w = world();
  const id = await w.post("acme", "Hello");
  const f = { decision: "approve", ...fieldsOf(await list(w), id) };
  let go = () => {};
  w.publish = () => new Promise((r) => (go = () => r({ url: "https://x.com/acme/status/7" })));
  w.waits.length = 0;
  const first = send(w, id, f);
  await sleep(20);
  assert.equal(w.waits.length, 1);
  assert.deepEqual(await state(w, id), { state: "running" });
  const second = await answer(send(w, id, f));
  assert.equal(second.state, "running", "not done, and not said to be");
  go();
  // What the page would do is not awaited here: only what waitUntil keeps alive
  await w.waits[0];
  assert.equal(rowOf(w, id).status, "approved");
  const done = await answer(first);
  assert.deepEqual([done.state, done.was], ["done", "approved"]);
  assert.match(done.html!, /<a href="https:\/\/x\.com\/acme\/status\/7" target="_blank" rel="noopener">/);
  assert.equal((await answer(send(w, id, f))).state, "done");
  assert.equal(w.published.length, 1);
  // The list's own line after a page per decision has the link too
  assert.match(await (await w.ask(`/approvals?done=${id}&n=1`)).text(), /<p class="done" role="status">Post: [^\n]*x\.com\/acme\/status\/7/);
});

await test("Reject: declined, nothing posted; then Post from an old page says it was declined", async () => {
  const w = world();
  const id = await w.post("acme", "Hello");
  const f = fieldsOf(await list(w), id);
  assert.deepEqual(await answer(send(w, id, { decision: "reject" })), { state: "done", was: "declined", html: "Post: declined" });
  assert.equal((await answer(send(w, id, { decision: "approve", ...f }))).was, "declined");
  assert.equal(w.published.length, 0);
});

await test("a post the network refuses comes back: why, and its card as it is now, which can be posted again; the old card's form posts nothing", async () => {
  const w = world();
  const id = await w.post("acme", "Too much");
  const f = { decision: "approve", ...fieldsOf(await list(w), id) };
  w.publish = async () => ({ error: "X says <no>: duplicate content." });
  const no = await answer(send(w, id, f));
  assert.equal(no.state, "waiting");
  assert.match(no.why!, /^Not posted: X says &lt;no&gt;: duplicate content\./);
  assert.match(no.card!, new RegExp(`^<section class="c more" id="${id}">`));
  assert.match(no.card!, /Last time:<\/strong> /);
  w.publish = async () => ({ url: "https://x.com/acme/status/8" });
  assert.equal((await answer(send(w, id, f))).state, "waiting", "the page from before the try");
  assert.equal(w.published.length, 0);
  assert.equal((await answer(send(w, id, { decision: "approve", ...fieldsOf(no.card!, id) }))).state, "done");
});

await test("changed since the page: nothing posted, the card as it is now; signed out, another's, decided elsewhere, expired: said so, nothing done", async () => {
  const w = world();
  const id = await w.post("acme", "First words");
  const f = { decision: "approve", ...fieldsOf(await list(w), id) };
  w.objects.acme.sql.exec("UPDATE card SET payload = json_set(payload, '$.text', 'Other words')");
  const changed = await answer(send(w, id, f));
  assert.deepEqual([changed.state, changed.why], ["waiting", "It changed. Read it again."]);
  assert.match(changed.card!, /Other words/);
  w.signedIn = false;
  assert.deepEqual(await answer(send(w, id, { decision: "reject" })), { state: "out", why: `Signed out. <a href="/approvals">Sign in</a>` });
  assert.equal((await state(w, id)).state, "out");
  w.signedIn = true;
  assert.equal(rowOf(w, id).status, "pending");
  assert.equal((await state(w, "cf_0000000000000000")).state, "unknown");
  w.main.prepare(`UPDATE confirmation SET status = 'done' WHERE id = ?`).run(id);
  assert.deepEqual(await answer(send(w, id, f)), { state: "gone", why: "Already handled elsewhere." });
  const old = w.act("acme", "Close the shop");
  w.main.prepare(`UPDATE confirmation SET expires_at = ? WHERE id = ?`).run(Date.now() - 1, old);
  const gone = await answer(send(w, old, { decision: "approve" }, { cookie: await stepupFor(w.main, SECRET, "u1") }));
  assert.match(gone.why!, /^Expired\./);
  assert.match(gone.card!, /data-old/);
  assert.doesNotMatch(gone.card!, /<form/);
  assert.equal(w.published.length, 0);
});

await test("what needs a passkey: without a check nothing is claimed and it says so; with one it runs, and a failure has its reason", async () => {
  const w = world();
  const id = w.act("acme", "Close the shop");
  const seen = fieldsOf(await list(w), id).seen;
  const no = await answer(send(w, id, { decision: "approve", seen }));
  assert.equal(no.state, "waiting");
  assert.equal(no.why, `Needs your passkey. <a href="/approvals/verify?next=%2Fapprovals">Verify it&#39;s you</a>`.replace("&#39;", "'"));
  assert.equal(rowOf(w, id).status, "pending");
  const cookie = await stepupFor(w.main, SECRET, "u1");
  assert.equal((await answer(send(w, id, { decision: "approve", seen: "0" }, { cookie }))).why, "It changed. Read it again.");
  const ran = await answer(send(w, id, { decision: "approve", seen }, { cookie }));
  assert.equal(ran.state, "failed");
  assert.match(ran.why!, /^Close the shop: \S/);
  assert.equal(rowOf(w, id).status, "failed");
});

await test("cut off after the browser left: the post's own card knows what came of it (still going out, out, failed and waiting again)", async () => {
  const w = world();
  const ago = (id: string, ms: number) => w.main.prepare(`UPDATE confirmation SET status = 'approved', decided_at = ?, result = NULL WHERE id = ?`).run(Date.now() - ms, id);
  const card = (id: string, status: string) => w.objects.acme.sql.exec("UPDATE card SET status = ? WHERE id = ?", status, rowOf(w, id).card_id);
  const id = await w.post("acme", "Long video");
  ago(id, 60_000);
  /** Asked twice: the first time the company's object writes down what the card says */
  const later = async (id: string) => (assert.equal((await state(w, id)).state, "running"), await sleep(5), state(w, id));
  card(id, "sending");
  assert.equal((await later(id)).state, "running");
  card(id, "done");
  assert.deepEqual(await later(id), { state: "done", was: "approved", html: "Post: Done." });
  // Rejected or scheduled meanwhile (in the chat, say): that, not "Done."
  for (const [status, was, html] of [["rejected", "declined", "Post: declined"], ["scheduled", "approved", "Post: Scheduled."]]) {
    const x = await w.post("acme", status);
    ago(x, 60_000);
    card(x, status);
    assert.deepEqual(await later(x), { state: "done", was, html });
  }
  const two = await w.post("acme", "Another");
  ago(two, 60_000);
  assert.equal((await later(two)).state, "waiting");
  // Never lost: nobody asks, and the next visit lists it again (declined too); one claimed just now isn't
  const [three, four, five] = [await w.post("acme", "Third"), await w.post("beta", "Fourth"), await w.post("acme", "Fifth")];
  ago(three, 60_000);
  ago(five, 5_000);
  w.main.prepare(`UPDATE confirmation SET status = 'declined', decided_at = ?, result = NULL WHERE id = ?`).run(Date.now() - 60_000, four);
  const html = await list(w);
  assert.deepEqual([three, four, five].map((x) => html.includes(`id="${x}"`)), [true, true, false]);
  assert.deepEqual([three, four, five].map((x) => rowOf(w, x).status), ["pending", "pending", "approved"]);
  assert.equal((await answer(send(w, three, { decision: "approve", ...fieldsOf(html, three) }))).state, "done");
  // Never forever: something else without an answer
  const act = w.act("acme", "Close the shop");
  ago(act, 60_000);
  assert.equal((await state(w, act)).state, "running");
  ago(act, 16 * 60_000);
  assert.deepEqual([(await state(w, act)).state, rowOf(w, act).status], ["failed", "approved"], "asking writes nothing");
});

await test("six posts of one company, one after the other, while its object needs a moment before a card says it is going out: each is posted once and says so", async () => {
  for (const claim of [650, 800]) {
    const w = world();
    for (let i = 0; i < 6; i++) await w.post("acme", `P${i}`, i + 1);
    const html = await list(w);
    const ids = w.q("SELECT id FROM confirmation ORDER BY created_at DESC").map((r) => r.id as string);
    w.publish = async (t) => (await sleep(400), { url: `https://x.com/acme/status/${t}` });
    w.lag = { d1: 5, object: 20, claim };
    const all: Promise<{ state: string; html?: string; why?: string }>[] = [];
    for (const id of ids) all.push(answer(send(w, id, { decision: "approve", ...fieldsOf(html, id) }))), await sleep(300);
    const said = await Promise.all(all);
    assert.deepEqual(said.map((a) => a.state), Array(6).fill("done"), JSON.stringify(said));
    said.forEach((a, i) => assert.match(a.html!, new RegExp(`status/P${i}"`)));
    assert.equal(w.published.length, 6);
    assert.deepEqual(w.q("SELECT status, COUNT(*) AS n FROM confirmation WHERE result IS NOT NULL GROUP BY status"), [{ status: "approved", n: 6 }]);
  }
});

await test("the click's own outcome counts: decided, whatever its row says by then; a row closed by its card shows what came of it; the object stopping halfway is no lost answer", async () => {
  const w = world();
  const id = await w.post("acme", "Hello");
  const f = { decision: "approve", ...fieldsOf(await list(w), id) };
  w.publish = async () => (setTimeout(() => w.main.prepare(`UPDATE confirmation SET status = 'done' WHERE id = ?`).run(id), 0), await sleep(5), { url: "https://x.com/acme/status/9" });
  const own = await answer(send(w, id, f));
  assert.deepEqual([own.state, own.was], ["done", "approved"]);
  assert.match(own.html!, /status\/9"/);
  assert.equal(rowOf(w, id).status, "approved", "its true status");
  w.main.prepare(`UPDATE confirmation SET status = 'done' WHERE id = ?`).run(id);
  assert.match((await state(w, id)).html!, /status\/9"/);
  const two = await w.post("acme", "Two");
  const g = { decision: "approve", ...fieldsOf(await list(w), two) };
  const real = w.objects.acme.mcpLinkCardDecision;
  w.objects.acme.mcpLinkCardDecision = async () => Promise.reject(new Error("evicted"));
  const no = await answer(send(w, two, g));
  assert.deepEqual([no.state, no.why], ["waiting", "That didn't work. Try again."]);
  // Tried, and when: a browser whose own answer got lost knows from this that it didn't work out
  assert.ok((await state(w, two) as any).tried < 5000);
  // (also when the company's object read the list just before it was put back)
  w.main.prepare(`UPDATE confirmation SET status = 'approved' WHERE id = ?`).run(two);
  const pass = postsWaiting({ ...w.env.DB, batch: async (l: any) => (w.main.prepare(`UPDATE confirmation SET status = 'pending' WHERE id = ?`).run(two), w.env.DB.batch(l)) }, "acme", w.objects.acme.sql);
  await pass;
  assert.ok((await state(w, two) as any).tried < 5000);
  w.objects.acme.mcpLinkCardDecision = real;
  assert.equal((await answer(send(w, two, g))).state, "done");
});

await test("a company that can't be read now: its refund request stays, says so, and is back as it was after", async () => {
  const w = world();
  const refund = w.stripe("acme", "Refund 5 euro", 2);
  const other = w.stripe("beta", "Refund 6 euro", 3);
  const post = await w.post("acme", "Hello");
  w.down.add("acme");
  const html = await list(w);
  assert.match(html.split(`id="${refund}"`)[1].split("</section>")[0], /Can&#39;t be read right now|Can't be read right now/);
  assert.match(html.split(`id="${other}"`)[1], /Refund 6 euro/);
  assert.equal((await state(w, refund)).state, "waiting");
  // A click then: nothing done, nothing closed
  assert.equal((await w.ask(`/approvals/${post}`)).status, 503);
  assert.match((await answer(send(w, post, { decision: "reject" }))).why!, /^Not now\. This can't be read right now\./);
  assert.deepEqual([refund, post].map((x) => rowOf(w, x).status), ["pending", "pending"]);
  w.down.clear();
  assert.match(await list(w), /Refund 5 euro/);
});

await test("declined here while a yes from elsewhere is posting it: running, never 'declined'; the row ends as what happened", async () => {
  const w = world();
  const id = await w.post("acme", "Both");
  const f = fieldsOf(await list(w), id);
  w.publish = async () => (await sleep(400), { url: "https://x.com/acme/status/4" });
  const [real, card] = [w.objects.acme.mcpLinkCardDecision, rowOf(w, id).card_id];
  // The card still waits when the ✕ is taken up; the yes gets to it first
  let yes: any;
  w.objects.acme.mcpLinkCardDecision = async (...a: any[]) => {
    yes = real({}, card, "approve", "owner@example.com", "chat", f.seen, false, "u1");
    while (w.objects.acme.sql.exec("SELECT status FROM card WHERE id = ?", card)[0].status !== "sending") await sleep(5);
    return real(...a);
  };
  assert.deepEqual(await answer(send(w, id, { decision: "reject" })), { state: "running" });
  assert.deepEqual([rowOf(w, id).status, rowOf(w, id).result], ["declined", null]);
  assert.equal((await yes).status, 200);
  await settleCard(w.env.DB, "acme", card, "approved", "Posted on X: https://x.com/acme/status/4", null);
  const now = await state(w, id);
  assert.deepEqual([now.state, now.was], ["done", "approved"]);
  assert.match(now.html!, /status\/4"/);
  // Two clicks on /approvals, the first one listed again after it took long: the one that posts writes its own status
  w.objects.acme.mcpLinkCardDecision = real;
  const two = await w.post("acme", "Slow");
  const g = fieldsOf(await list(w), two);
  w.lag.claim = 100;
  const first = answer(send(w, two, { decision: "approve", ...g }));
  await sleep(150);
  w.main.prepare(`UPDATE confirmation SET status = 'declined' WHERE id = ?`).run(two);
  assert.equal((await first).was, "approved");
  assert.equal(rowOf(w, two).status, "approved");
  // Its card is gone: nothing was decided
  const three = await w.post("acme", "Gone");
  w.objects.acme.sql.exec("DELETE FROM card WHERE id = ?", rowOf(w, three).card_id);
  w.main.prepare(`UPDATE confirmation SET status = 'approved', decided_at = ? WHERE id = ?`).run(Date.now() - 60_000, three);
  await state(w, three);
  await sleep(5);
  assert.equal((await state(w, three)).state, "gone");
});

await test("a company whose object never answers holds nothing up: the others show after a few seconds, its own request stays, also when it only has an old claim", async () => {
  const w = world();
  w.company("gamma", "Gamma");
  const refund = w.stripe("acme", "Refund 5 euro", 2);
  const post = await w.post("acme", "Hello");
  await w.post("beta", "Fine");
  const old = await w.post("gamma", "Old claim");
  w.main.prepare(`UPDATE confirmation SET status = 'approved', decided_at = ? WHERE id = ?`).run(Date.now() - 60_000, old);
  w.silent.add("acme").add("gamma");
  const html = await Promise.race([list(w), sleep(6000).then(() => "never")]);
  assert.match(html, /Fine/);
  for (const id of [refund, post]) assert.ok(html.includes(`id="${id}"`));
  assert.deepEqual([refund, post, old].map((x) => rowOf(w, x).status), ["pending", "pending", "approved"]);
});

await test("asking changes nothing; live money keeps its own page: only Review, in the list and in the answer; without the script's header everything is a page as before", async () => {
  const w = world();
  const refund = w.stripe("acme", "Refund 5 euro", 2);
  const id = await w.post("acme", "Hello");
  const html = await list(w);
  for (const h of [html.split(`id="${refund}"`)[1].split("</section>")[0], (await state(w, refund)).card!]) {
    assert.match(h, new RegExp(`<form method="get" action="/approvals/${refund}"><button type="submit" class="primary">Review`));
    assert.doesNotMatch(h, /method="post"|name="decision"/);
  }
  const before = w.q("SELECT id, status FROM confirmation ORDER BY id");
  await state(w, id);
  assert.deepEqual(w.q("SELECT id, status FROM confirmation ORDER BY id"), before);
  const went = await send(w, id, { decision: "approve", ...fieldsOf(html, id), next: refund, n: "0" }, { json: false });
  assert.deepEqual([went.status, went.headers.get("location")], [303, `/approvals?done=${id}&n=1#${refund}`]);
  assert.match((await w.ask(`/approvals/${id}`)).headers.get("content-type")!, /text\/html/);
});

await test("the page: scripts by its nonce only, fetches to us only, never framed; one waiting count; its reads don't grow with the posts of a company, and go side by side", async () => {
  const w = world();
  w.act("acme", "Close the shop");
  for (let i = 0; i < 3; i++) await w.post("acme", `Post ${i}`);
  const reads = async () => {
    w.calls.d1 = 0;
    const r = await w.ask("/approvals");
    return { r, html: await r.text(), n: w.calls.d1 };
  };
  const three = await reads();
  const csp = three.r.headers.get("content-security-policy")!;
  assert.match(csp, /^default-src 'none'; connect-src 'self'; script-src 'nonce-[\w-]+';.*frame-ancestors 'none'/);
  assert.doesNotMatch(csp.match(/script-src[^;]*/)![0], /unsafe/);
  const nonce = csp.match(/'nonce-([\w-]+)'/)![1];
  assert.ok([...three.html.matchAll(/<script([^>]*)>/g)].every((m) => m[1] === ` nonce="${nonce}"`));
  assert.match(three.html, /aria-label="Approvals, 4 waiting"/);
  for (let i = 3; i < 9; i++) await w.post("acme", `Post ${i}`);
  assert.equal((await reads()).n, three.n);
  // Rounds of 40 ms one after the other: 5 at most
  w.lag = { d1: 40, object: 40 };
  const t = performance.now();
  await list(w);
  assert.ok(performance.now() - t < 5.9 * 40, `${Math.round(performance.now() - t)} ms`);
});

// ---------- In Chrome ----------

const CHROME = [process.env.CHROME, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((p) => p && existsSync(p));
if (!CHROME) {
  if (process.env.CI) throw new Error("no Chrome for the browser check (set CHROME)");
  console.log("skip the browser half: no Chrome here (set CHROME)");
} else {
  const port = 9800 + Math.floor(Math.random() * 190);
  const chrome = spawn(CHROME, ["--headless=new", "--use-mock-keychain", "--disable-gpu", "--no-first-run", "--no-sandbox", `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "approvals-"))}`, "about:blank"], { stdio: "ignore" });
  try {
    let target: any;
    for (let i = 0; i < 150 && !target; i++) {
      await sleep(200);
      target = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l: any) => l.find((x: any) => x.type === "page")).catch(() => null);
    }
    if (!target) throw new Error("Chrome did not start");
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((r) => (ws.onopen = r));
    let n = 0;
    const asked = new Map<number, (v: any) => void>();
    const problems: string[] = [];
    ws.onmessage = (m) => {
      const d = JSON.parse(String(m.data));
      if (d.id) return asked.get(d.id)?.(d.result ?? { error: d.error });
      if (d.method === "Runtime.exceptionThrown") problems.push(String(d.params.exceptionDetails?.exception?.description || d.params.exceptionDetails?.text));
      if (d.method === "Log.entryAdded" && d.params.entry.source === "security") problems.push(d.params.entry.text);
    };
    const cmd = (method: string, params: any = {}): Promise<any> => new Promise((r) => (asked.set(++n, r), ws.send(JSON.stringify({ id: n, method, params }))));
    for (const m of ["Page", "Runtime", "Log", "Network"]) await cmd(`${m}.enable`);
    const size = (wide: boolean) => cmd("Emulation.setDeviceMetricsOverride", { width: wide ? 1280 : 390, height: wide ? 900 : 844, deviceScaleFactor: 1, mobile: !wide });
    const js = async (expression: string) => (await cmd("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result?.value;
    const until = async (expression: string, ms = 8000) => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (await js(expression)) return;
      throw new Error(`never: ${expression}\n${await js("document.body.innerText")}`);
    };
    const open = async (url: string) => {
      await cmd("Page.navigate", { url: "about:blank" });
      await cmd("Page.navigate", { url });
      await until(`location.href.startsWith(${JSON.stringify(url)})&&document.readyState==='complete'`);
    };
    const shot = async (name: string) => {
      if (!process.env.OP_SHOTS) return;
      await sleep(350);
      writeFileSync(join(process.env.OP_SHOTS, `${name}.png`), Buffer.from((await cmd("Page.captureScreenshot", { format: "png" })).data, "base64"));
    };
    /** The one card shown (its post's words, else its title), and what the top says */
    const SHOWN = `[...document.querySelectorAll('.c')].filter(c=>c.getClientRects().length).map(c=>(c.querySelector('.said')||c.querySelector('h2')).textContent).join('|')`;
    const runs = () => js(`[...document.querySelectorAll('#runs .done')].filter(p=>!p.hidden).map(p=>p.textContent).join(' | ')`);
    const centre = (sel: string) => js(`(()=>{const b=[...document.querySelectorAll(${JSON.stringify(sel)})].find(x=>x.getClientRects().length);if(!b)return null;b.scrollIntoView({block:'nearest'});const r=b.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`);
    const press = async (x: number, y: number) => {
      for (const type of ["mousePressed", "mouseReleased"]) await cmd("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    };
    const click = async (sel: string) => {
      const at = await centre(sel);
      assert.ok(at, `no ${sel}: ${await js("document.body.innerText")}`);
      await press(at[0], at[1]);
      return at as [number, number];
    };
    const POST = ".deck-in button.primary";
    const NO = ".deck-in button.no";
    // (the script counts 700 ms from when it saw the other card)
    const PAUSE = 850;

    for (const wide of [false, true]) {
      const on = wide ? "desktop" : "phone";
      await size(wide);
      await cmd("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: wide ? "light" : "dark" }] });
      await test(`${on}: Post goes on to the next card at once, the result comes later; a double click decides one; a failure brings its card back; the last card claims nothing while something runs`, async () => {
        const w = world();
        for (const [i, t] of ["Slow one", "Fails", "Quick one", "Last one"].entries()) await w.post(i % 2 ? "beta" : "acme", t, i + 1);
        const go: Record<string, () => void> = {};
        w.publish = (text) => {
          if (text === "Slow one" || text === "Last one") return new Promise((r) => (go[text] = () => r({ url: "https://x.com/acme/status/1" })));
          return Promise.resolve(text === "Fails" ? { error: "X refused it: duplicate content." } : { url: "https://x.com/acme/status/2" });
        };
        const s = await w.serve();
        try {
          await open(`${s.origin}/approvals`);
          assert.equal(await js(SHOWN), "Slow one");
          await shot(`${on}-1-list`);
          const at = await click(POST);
          assert.equal(await js(SHOWN), "Fails", "at once");
          // The second half of a double click, on what is there now
          await press(at[0], at[1]);
          await sleep(100);
          assert.equal(await js(SHOWN), "Fails");
          assert.deepEqual(w.q("SELECT COUNT(*) AS n FROM confirmation WHERE status != 'pending'")[0].n, 1, "one decided");
          assert.equal(await runs(), "Post on X…");
          assert.equal(await js(`document.querySelectorAll('#runs .done:not([hidden])').length`), 1);
          assert.equal(await js(`document.querySelector('.opn-bell').getAttribute('aria-label')`), "Approvals, 3 waiting");
          await shot(`${on}-2-running`);
          await sleep(PAUSE);
          await click(POST);
          assert.equal(await js(SHOWN), "Quick one");
          await until(`document.querySelector('#runs .bad')`);
          assert.equal(await js(SHOWN), "Quick one", "the card being read stays");
          assert.match(await runs(), /Post on X: not done\. Open/);
          assert.equal(await js(`document.querySelectorAll('.c').length`), 3);
          await shot(`${on}-3-failed`);
          await click("#runs .bad a");
          await until(`${SHOWN}==='Fails'`);
          assert.match(await js(`document.querySelector('.c:target .failed').textContent`), /^Not posted: X refused it: duplicate content\./);
          await until(`!document.querySelector('#runs .bad')`);
          await shot(`${on}-4-opened`);
          await sleep(PAUSE);
          await click(NO);
          await until(`/Post: declined/.test(document.querySelector('#runs').textContent)`);
          assert.equal(await runs(), "Post on X…", "one line: what still runs first");
          await sleep(PAUSE);
          for (const _ of [1, 2]) (await click(POST), await sleep(PAUSE));
          assert.equal(await js(`document.querySelectorAll('.c').length`), 0);
          assert.match(await js(`document.querySelector('.caught').innerText`), /^Nothing else waits\s+Your companies/);
          assert.equal(await runs(), "2 still running…");
          assert.equal(await js(`[...document.querySelectorAll('.bits')].filter(b=>b.getClientRects().length).length`), 0);
          await shot(`${on}-5-last`);
          go["Slow one"]();
          go["Last one"]();
          await until(`/all caught up/.test(document.querySelector('.caught h2').textContent)`);
          assert.match(await js(`document.querySelector('.caught').innerText`), /4 decided just now\./);
          assert.equal(await js(`document.querySelector('#runs a').href`), "https://x.com/acme/status/1");
          assert.deepEqual([...w.published].sort(), ["Last one", "Quick one", "Slow one"]);
          await shot(`${on}-6-done`);
        } finally {
          s.close();
        }
      });
    }
    await size(false);

    /** The page's clock, ahead */
    const ahead = (ms: number) => js(`(()=>{const n=Date.now.bind(Date);Date.now=()=>n()+${ms}})()`);
    await test("no answer: never 'not done' before the server knows. On its way for long and then posted: checking, then 'we don't know' with its card, then the result; never arrived: not done, once it can't arrive any more", async () => {
      const w = world();
      const a = await w.post("acme", "Late one", 1);
      await w.post("acme", "Never arrives", 2);
      await w.post("acme", "Third", 3);
      let how = "off";
      let arrive = async () => {};
      const s = await w.serve((method, path) => {
        if (method === "POST" && how) arrive = async () => void (await send(w, a, { decision: "approve", ...fieldsOf(await list(w), path.split("/").pop()!) }));
        return method === "POST" && how ? "drop" : null;
      });
      const said: string[] = [];
      try {
        await open(`${s.origin}/approvals`);
        await click(POST);
        await until(`/No answer yet, still checking/.test(document.querySelector('#runs').textContent)`);
        assert.equal(await js(SHOWN), "Never arrives");
        await shot("phone-7-no-answer");
        for (const end = Date.now() + 5000; Date.now() < end; await sleep(100)) said.push(await runs());
        assert.ok(said.every((x) => x === "No answer yet, still checking…"), said.join("\n"));
        await ahead(10_000);
        await until(`document.querySelector('#runs .bad.unsure')`, 6000);
        assert.equal(await runs(), "Post on X: no answer yet, it may have gone through. Open");
        await click("#runs .bad a");
        await until(`${SHOWN}==='Late one'`);
        assert.equal(await js(`document.querySelector('.c:target .failed.unsure').textContent`), "No answer yet: we don't know if this went through. Still checking.");
        await shot("phone-9-unsure");
        await arrive();
        // It asks less often by now: as after a lost connection
        await js(`void dispatchEvent(new Event('online'))`);
        await until(`/x\\.com/.test(document.querySelector('#runs').textContent)`);
        assert.equal(await js(`[...document.querySelectorAll('.c')].map(c=>c.querySelector('.said').textContent).join('|')`), "Never arrives|Third");
        assert.deepEqual(w.published, ["Late one"]);
        await sleep(PAUSE);
        await click(POST);
        await sleep(300);
        await ahead(61_000);
        await until(`/not done\\. Open/.test(document.querySelector('#runs').textContent)`);
        how = "";
        await click("#runs .bad a");
        await until(`${SHOWN}==='Never arrives'`);
        assert.equal(await js(`document.querySelector('.c:target .failed').textContent`), "Not done. Try again.");
        assert.deepEqual(w.published, ["Late one"]);
        await sleep(PAUSE);
        await click(POST);
        await until(`document.querySelectorAll('.past p').length===2`);
        assert.deepEqual(w.published, ["Late one", "Never arrives"]);
      } finally {
        s.close();
      }
    });

    await test("left before the decision got through: the next visit doesn't say 'not done' while it can still arrive, then says what came of it", async () => {
      const w = world();
      const a = await w.post("acme", "On its way", 1);
      await w.post("acme", "Next", 2);
      let held = async () => {};
      const s = await w.serve((method, path) => {
        if (method !== "POST") return null;
        held = async () => void (await send(w, a, { decision: "approve", ...fieldsOf(await list(w), path.split("/").pop()!) }));
        return "drop";
      });
      try {
        await open(`${s.origin}/approvals`);
        await click(POST);
        await open(`${s.origin}/approvals`);
        assert.equal(await js(SHOWN), "Next", "decided: not shown again as if nothing happened");
        await sleep(1500);
        assert.equal(await runs(), "No answer yet, still checking…");
        await held();
        await until(`/x\\.com/.test(document.querySelector('#runs').textContent)`);
        assert.equal(await js(`localStorage.getItem('approvals')`), "[]");
      } finally {
        s.close();
      }
    });

    await test("a double tap never decides the card that comes under it: Later, See all, Open, back", async () => {
      const w = world();
      const long = " word".repeat(900);
      await w.post("acme", "Long" + long, 1);
      await w.post("acme", "Not meant" + long, 2);
      await w.post("acme", "Third" + long, 3);
      const s = await w.serve();
      const now = () => js(`${SHOWN}.split(' ')[0]`);
      /** What is under the finger right after, wherever it is by then */
      const tapNext = async () => {
        const at = (await centre(POST)) as [number, number];
        await press(at[0], at[1]);
        await sleep(60);
      };
      try {
        await open(`${s.origin}/approvals`);
        await click(".deck-in a.later");
        assert.equal(await now(), "Not");
        await tapNext();
        assert.equal(await now(), "Not", "Later");
        await sleep(PAUSE);
        await js("location.hash='#'+document.querySelector('.c').id");
        await tapNext();
        assert.equal(await now(), "Long", "Open, a link to a card");
        await sleep(PAUSE);
        await click(".top a");
        await tapNext();
        await sleep(PAUSE);
        await js("history.back()");
        await until(`location.hash!=='#all'`);
        await tapNext();
        assert.equal(await js(`document.querySelectorAll('.c').length`), 3);
        assert.equal(w.q("SELECT COUNT(*) AS n FROM confirmation WHERE status = 'pending'")[0].n, 3);
        await sleep(PAUSE);
        await click(POST);
        assert.equal(await js(`document.querySelectorAll('.c').length`), 2, "after the pause it does");
      } finally {
        s.close();
      }
    });

    await test("six posts, one tap each 750 ms, a slow object: no 'already handled', and every link stays in reach", async () => {
      const w = world();
      for (let i = 0; i < 6; i++) await w.post("acme", "P" + i, i + 1);
      w.publish = async (t) => (await sleep(1200), { url: `https://x.com/acme/status/${t}` });
      const s = await w.serve();
      try {
        await open(`${s.origin}/approvals`);
        w.lag = { d1: 10, object: 30, claim: 700 };
        for (let i = 0; i < 6; i++) await click(POST), await sleep(750);
        await until(`/all caught up/.test(document.querySelector('.caught h2')?.textContent)`, 15000);
        assert.equal(await js(`document.querySelectorAll('#runs .bad').length`), 0);
        assert.equal(w.published.length, 6);
        assert.equal(await js(`document.querySelector('.past summary').textContent`), "Just decided (6)");
        assert.equal(await js(`[...document.querySelectorAll('.past a')].map(a=>a.href.slice(-2)).sort().join()`), "P0,P1,P2,P3,P4,P5");
        await shot("phone-10-six");
        await click(".past summary");
        await shot("phone-11-six-open");
      } finally {
        s.close();
      }
    });

    await test("another account's decisions kept in this browser: nothing said, and forgotten", async () => {
      const w = world();
      await w.post("acme", "Mine", 1);
      const s = await w.serve();
      try {
        await open(`${s.origin}/approvals`);
        await js(`localStorage.setItem('approvals',JSON.stringify([['cf_0000000000000000',false,Date.now()]]))`);
        await open(`${s.origin}/approvals`);
        await until(`localStorage.getItem('approvals')==='[]'`);
        assert.equal(await runs(), "");
        assert.equal(await js(SHOWN), "Mine");
        // Kept for days, and it still waits: known at once
        await js(`localStorage.setItem('approvals',JSON.stringify([[document.querySelector('.c').id,false,Date.now()-864e5]]))`);
        await open(`${s.origin}/approvals`);
        await until(`document.querySelector('.c .failed')`);
        assert.equal(await js(`document.querySelector('.c .failed').textContent`), "Not done. Try again.");
      } finally {
        s.close();
      }
    });

    await test("left while it runs: the server finishes it, and the next visit says what came of it, also a failure", async () => {
      const w = world();
      await w.post("acme", "Goes out", 1);
      await w.post("acme", "Goes wrong", 2);
      w.publish = async (t) => (await sleep(2000), t === "Goes out" ? { url: "https://x.com/acme/status/3" } : { error: "X is down." });
      const s = await w.serve();
      try {
        await open(`${s.origin}/approvals`);
        await click(POST);
        await sleep(PAUSE);
        await click(POST);
        await open(`${s.origin}/approvals/passkeys`);
        await sleep(2400);
        assert.deepEqual(w.published, ["Goes out"]);
        await open(`${s.origin}/approvals`);
        await until(`/x\\.com\\/acme\\/status\\/3/.test(document.querySelector('#runs').textContent)&&document.querySelector('.c .failed')`);
        assert.match(await js(`document.querySelector('.c').innerText`), /X is down\./);
        assert.equal(await js(`localStorage.getItem('approvals')`), "[]");
      } finally {
        s.close();
      }
    });

    await test("signed out meanwhile: the card is back with Sign in; changed meanwhile: its new words, to read first", async () => {
      const w = world();
      await w.post("acme", "Old words", 1);
      const s = await w.serve();
      try {
        await open(`${s.origin}/approvals`);
        w.signedIn = false;
        await click(POST);
        await until(`document.querySelector('.c .failed')`);
        assert.equal(await js(`document.querySelector('.c .failed').innerText`), "Signed out. Sign in");
        assert.equal(await js(`document.querySelectorAll('.caught').length`), 0);
        w.signedIn = true;
        w.objects.acme.sql.exec("UPDATE card SET payload = json_set(payload, '$.text', 'New words')");
        await sleep(PAUSE);
        await click(POST);
        await until(`${SHOWN}==='New words'`);
        assert.equal(await js(`document.querySelector('.c .failed').innerText`), "It changed. Read it again.");
        assert.equal(w.published.length, 0);
        await sleep(PAUSE);
        await click(POST);
        await until(`/all caught up/.test(document.querySelector('.caught h2')?.textContent)`);
        assert.deepEqual(w.published, ["New words"]);
      } finally {
        s.close();
      }
    });

    await test("Approve with a passkey: asked in place, then on to the next card; one check for both; what fails says why", async () => {
      const w = world();
      w.act("acme", "Close the shop", 1);
      w.act("acme", "Close the other shop", 2);
      const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
      const jwk = publicKey.export({ format: "jwk" });
      const cose = Buffer.concat([Buffer.from("a5010203262001215820", "hex"), Buffer.from(jwk.x!, "base64url"), Buffer.from("225820", "hex"), Buffer.from(jwk.y!, "base64url")]);
      w.main.prepare(`INSERT INTO account_passkey (id, user_id, rp_id, public_key, counter, transports, created_at, ready_at) VALUES (?, 'u1', 'localhost', ?, 0, '["internal"]', '2026-01-01T00:00:00.000Z', 0)`).run(Buffer.from("key-one-key-one-").toString("base64url"), cose.toString("base64url"));
      await cmd("WebAuthn.enable");
      const { authenticatorId } = await cmd("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
      await cmd("WebAuthn.addCredential", { authenticatorId, credential: { credentialId: Buffer.from("key-one-key-one-").toString("base64"), isResidentCredential: false, rpId: "localhost", privateKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"), signCount: 0 } });
      const checks: string[] = [];
      const s = await w.serve((m, p) => void (p.endsWith("auth/verify") && checks.push(m)));
      try {
        await open(`${s.origin}/approvals`);
        assert.equal(await js(SHOWN), "Close the shop");
        await click(POST);
        await until(`${SHOWN}==='Close the other shop'`);
        await until(`document.querySelector('#runs .bad')`);
        assert.match(await runs(), /^Close the shop: \S/);
        await sleep(PAUSE);
        await click(POST);
        await until(`document.querySelectorAll('#runs .bad').length===2`);
        assert.equal(checks.length, 1);
        assert.match(await js(`document.querySelector('.caught').innerText`), /^Nothing else waits/, "not all well");
        assert.deepEqual(w.q("SELECT DISTINCT status FROM confirmation"), [{ status: "failed" }]);
        await shot("phone-8-acts-failed");
      } finally {
        s.close();
        await cmd("WebAuthn.disable");
      }
    });

    await test("See all: each decision leaves the rest in place; without scripts a decision is a page, as before", async () => {
      const w = world();
      for (const [i, t] of ["One", "Two", "Three"].entries()) await w.post("acme", t, i + 1);
      const s = await w.serve();
      try {
        await open(`${s.origin}/approvals`);
        await click(".top a");
        await until(`${SHOWN}==='One|Two|Three'`);
        await sleep(PAUSE);
        await click(NO);
        assert.equal(await js(SHOWN), "Two|Three");
        await until(`/declined/.test(document.querySelector('#runs').textContent)`);
        await cmd("Emulation.setScriptExecutionDisabled", { value: true });
        await open(`${s.origin}/approvals`);
        await click(POST);
        await until(`location.search.includes('done=')&&document.readyState==='complete'`);
        assert.match(await runs(), /^Post: /);
        assert.equal(await js(SHOWN), "Three");
        assert.deepEqual(w.published, ["Two"]);
      } finally {
        await cmd("Emulation.setScriptExecutionDisabled", { value: false });
        s.close();
      }
    });

    await test("a picture whose link ran out: its card is asked for once, and only the picture changes; the next card's pictures load ahead", async () => {
      const w = world();
      await w.post("acme", "Words only", 1);
      const b = await w.post("acme", "With a picture", 2, { media: ["two.png"] });
      const asked: string[] = [];
      let at = "";
      const s = await w.serve((m, p) => void (asked.push(`${m} ${p}`), p.includes("/media/") && (at ||= p)));
      try {
        // (nothing here serves the picture: as a link that ran out)
        await open(`${s.origin}/approvals`);
        assert.equal(await js(`document.querySelector('.c img').loading`), "eager", "before its card shows");
        await until(`document.querySelector('.c img').getAttribute('src')!==${JSON.stringify(`${s.origin}${at}`)}`);
        await sleep(400);
        assert.equal(asked.filter((x) => x === `GET /approvals/${b}`).length, 1);
        assert.equal(await js(SHOWN), "Words only");
        await click(".deck-in a.later");
        await until(`${SHOWN}==='With a picture'`);
        await sleep(PAUSE);
        await click(POST);
        await until(`/x\\.com/.test(document.querySelector('#runs').textContent)`);
        assert.deepEqual(w.published, ["With a picture"]);
      } finally {
        s.close();
      }
    });

    await test("no script error and nothing the page's CSP refused, in all of that", () => assert.deepEqual(problems, []));
    ws.close();
  } finally {
    chrome.kill();
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
