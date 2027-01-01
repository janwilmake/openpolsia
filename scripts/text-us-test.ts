// "Text us" (src/platform/text-us.ts, migration 0225): node scripts/check.mjs
// text-us. D1 on Node's SQLite, no network. The page is off but for admins;
// its code links a number once, within half an hour, and only for our own
// company; a later code wins; Disconnect takes off only one's own number.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CODE_MS, TEXT_US_CODE, TEXT_US_OPEN, TEXT_US_PATH, handleTextUs, textUsAccount, textUsFrom } from "../src/platform/text-us";

const ROOT = process.env.OP_ROOT || process.cwd();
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
const main = new DatabaseSync(":memory:");
function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map((x) => (x === undefined ? null : x))),
    first: async () => {
      const r = (db.prepare(q).all(...args) as any[])[0];
      return r ? { ...r } : null;
    },
    all: async () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: {} }),
    run: async () => ({ success: true, results: [], meta: { changes: Number(db.prepare(q).run(...args).changes) } })
  });
  return { prepare: (q: string) => stmt(q) } as unknown as D1Database;
}
main.exec(`CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT); CREATE TABLE "company" (id TEXT PRIMARY KEY, slug TEXT, user_id TEXT);
  INSERT INTO "user" VALUES ('u1', 'one@x.example'), ('u2', 'two@x.example');
  INSERT INTO "company" VALUES ('ours', 'firmkit', 'u1'), ('other', 'acme', 'u2');
  CREATE TABLE phone_number (number TEXT, company_id TEXT, app TEXT, released_at TEXT, created_at TEXT);
  INSERT INTO phone_number VALUES ('+12025550100', 'ours', 'line', NULL, '1'), ('+18885550100', 'ours', 'line', NULL, '2');
  CREATE TABLE whatsapp_sender (company_id TEXT, number TEXT); INSERT INTO whatsapp_sender VALUES ('ours', '+12025550100');`);
main.exec(`CREATE TABLE account_deletion (user_id TEXT PRIMARY KEY)`);
for (const m of ["0201_one_time", "0225_text_us"]) main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
const DB = d1(main);
const env = { DB, ADMIN_EMAILS: "one@x.example" } as any;
const authOf = (id: string | null): any => ({ api: { getSession: async () => (id ? { user: { id, email: id === "u1" ? "one@x.example" : "two@x.example", name: null } } : null) } });
const visit = (id: string | null, o: { open?: boolean; country?: string; body?: string } = {}) => {
  const url = new URL("https://firmkit.ai" + TEXT_US_PATH);
  const request = new Request(url, o.body === undefined ? {} : { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: o.body });
  Object.defineProperty(request, "cf", { value: { country: o.country ?? "NL" } });
  return handleTextUs(request, env, url, authOf(id), o.open);
};
const codeIn = (html: string) => "fk-" + TEXT_US_CODE.exec(html)![1];
const NL = "+31600000001";
const hook = (company: string, From: string, Body: string) => textUsFrom(DB, company, new URLSearchParams({ From, Body }));

await test("off: only an admin sees the page; signed out: sign in first", async () => {
  assert.equal(TEXT_US_OPEN, false);
  const no = await visit("u2");
  assert.deepEqual([no.status, no.headers.get("location")], [302, "https://firmkit.ai/account"]);
  assert.equal((await visit("u1")).status, 200);
  assert.ok([302, 303].includes((await visit(null, { open: true })).status));
  assert.equal(main.prepare("SELECT COUNT(*) AS n FROM one_time WHERE user_id = 'u2'").get()!.n, 0);
});

await test("the button: WhatsApp first abroad, a text to the toll-free number first in the US, the code in the message and only its hash kept", async () => {
  const nl = await (await visit("u1")).text();
  const us = await (await visit("u1", { country: "US" })).text();
  assert.ok(nl.indexOf("https://wa.me/12025550100?text=") > 0 && nl.indexOf("wa.me") < nl.indexOf("sms:"));
  assert.ok(us.indexOf("sms:+18885550100?&amp;body=") > 0 && us.indexOf("sms:") < us.indexOf("wa.me"));
  assert.ok(!JSON.stringify(main.prepare("SELECT * FROM one_time").all()).includes(codeIn(nl).slice(3)));
});

await test("a message with the code links its number, once; without one a number is nobody's; not after half an hour, not for another company", async () => {
  const code = codeIn(await (await visit("u1")).text());
  assert.equal(await hook("ours", NL, "Hi, I am one@x.example"), null);
  assert.equal(await hook("other", NL, code), null);
  assert.equal(await textUsAccount(DB, NL, code, Date.now() + CODE_MS + 1000), null);
  assert.equal(await hook("ours", "whatsapp:" + NL, `Hi Firmkit! (${code.toUpperCase()}) help`), "one@x.example");
  assert.equal(await hook("ours", NL, "and another thing"), "one@x.example");
  assert.equal(await hook("ours", "+31600000002", code), null, "used");
  assert.equal(await hook("ours", "22395", code), null);
});

await test("the newest code wins; Disconnect takes off only one's own number; a failing database loses no message", async () => {
  const code = codeIn(await (await visit("u2", { open: true })).text());
  assert.equal(await hook("ours", NL, code), "two@x.example");
  const off = (id: string) => visit(id, { open: true, body: new URLSearchParams({ number: NL }).toString() });
  assert.equal((await off("u1")).status, 303);
  assert.equal(await hook("ours", NL, "hi"), "two@x.example");
  assert.ok((await (await visit("u2", { open: true })).text()).includes(NL));
  await off("u2");
  assert.equal(await hook("ours", NL, "hi"), null);
  // A link that couldn't be saved leaves the code good; an account being deleted gets no number
  const again = codeIn(await (await visit("u2", { open: true })).text());
  const noSave = { prepare: (q: string) => { if (q.includes("INSERT INTO text_us_number")) throw new Error("down"); return DB.prepare(q); } } as unknown as D1Database;
  assert.equal(await textUsFrom(noSave, "ours", new URLSearchParams({ From: NL, Body: again })), null);
  main.exec("INSERT INTO account_deletion VALUES ('u1')");
  assert.equal(await hook("ours", NL, codeIn(await (await visit("u1")).text())), null);
  assert.equal(await hook("ours", NL, again), "two@x.example");
  const slow = { prepare: () => ({ bind: () => ({ first: () => new Promise(() => {}) }) }) } as unknown as D1Database;
  assert.equal(await textUsFrom(slow, "ours", new URLSearchParams({ From: NL, Body: "hi" })), null, "a slow database: the message goes on");
  const broken = { prepare: () => { throw new Error("down"); } } as unknown as D1Database;
  assert.equal(await textUsFrom(broken, "ours", new URLSearchParams({ From: NL, Body: "hi" })), null);
});

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
