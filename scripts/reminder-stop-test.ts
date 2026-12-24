// Checks for the founder's stop link (src/platform/reminder-stop.ts): node
// scripts/check.mjs reminder-stop. D1 on Node's SQLite, no network.
// GET shows a button (mail scanners open links), POST stops (the button, a
// mail client's one-click unsubscribe); a wrong signature, a link for
// another founder or a cut link doesn't; both brands' hosts.
// (The older weekly review's email and its reminder, which this link came
// with, ended on 24 December 2026.)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { STOP_PATH, handleReminderStop, stopUrl } from "../src/platform/reminder-stop";
import { BRANDS } from "../src/platform/brand";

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
  const conv = (a: unknown) => (a === undefined ? null : a);
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async () => {
      const r = (db.prepare(q).all(...args) as any[])[0];
      return r ? { ...r } : null;
    },
    all: async () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: {} }),
    run: async () => {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes) } };
    }
  });
  return { prepare: (q: string) => stmt(q) } as unknown as D1Database;
}
main.exec(readFileSync(join(ROOT, "migrations/0052_weekly_review.sql"), "utf8"));
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const SECRET = "test-better-auth-secret-0123456789abcdef";
const env = { DB, BETTER_AUTH_SECRET: SECRET } as any;

await test("stop link: opening it shows a button; that button and a one-click unsubscribe (POST) stop our reminders for that founder (weekly_review_stop: connect-welcome, connect-reminder and notices read it); a wrong, cut or other founder's link doesn't", async () => {
  const stop = await stopUrl(SECRET, "u1", BRANDS.openpolsia);
  const other = await stopUrl(SECRET, "u3", BRANDS.openpolsia);
  const hit = (u: string, method = "GET") => handleReminderStop(new Request(u, { method }), env, new URL(u));
  // Wrong signature, someone else's id with u1's signature, cut
  const sig = stop.slice(stop.lastIndexOf(".") + 1);
  for (const bad of [stop.slice(0, -2) + "xx", other.slice(0, other.lastIndexOf(".") + 1) + sig, stop.slice(0, stop.lastIndexOf(".")), `https://openpolsia.com${STOP_PATH}`]) {
    const r = await hit(bad);
    assert.equal(r.status, 404, bad);
    assert.match(await r.text(), /Link not valid/);
  }
  assert.equal(q(`SELECT COUNT(*) AS n FROM weekly_review_stop`)[0].n, 0);
  assert.equal((await hit(stop, "DELETE")).status, 405);
  const asks = await hit(stop);
  assert.equal(asks.status, 200);
  assert.match(await asks.text(), /<form method="post"><button[^>]*>Stop the emails</);
  assert.equal(q(`SELECT COUNT(*) AS n FROM weekly_review_stop`)[0].n, 0, "opening it stops nothing: mail scanners do");
  const r = await hit(stop, "POST");
  assert.equal(r.status, 200);
  assert.match(await r.text(), /You won't get these reminders again/);
  assert.equal((await hit(stop, "POST")).status, 200, "twice is fine");
  assert.equal((await hit(other, "POST")).status, 200, "one-click POST");
  assert.deepEqual(q(`SELECT user_id FROM weekly_review_stop ORDER BY user_id`).map((x) => x.user_id), ["u1", "u3"]);
  // Firmkit's host answers in Firmkit's name
  // A Firmkit founder's link is on firmkit.ai and verifies there; the
  // signature doesn't depend on the host, so the same link on
  // openpolsia.com verifies too
  const fk = await stopUrl(SECRET, "u2", BRANDS.firmkit);
  assert.ok(fk.startsWith("https://firmkit.ai" + STOP_PATH + "u2."), fk);
  const fkRes = await hit(fk, "POST");
  assert.equal(fkRes.status, 200);
  const fkPage = await fkRes.text();
  assert.match(fkPage, /<title>Firmkit<\/title>/);
  assert.match(fkPage, /You won't get these reminders again/);
  const onOp = fk.replace("https://firmkit.ai", "https://openpolsia.com");
  assert.equal((await hit(onOp)).status, 200);
  assert.equal((await hit(onOp.slice(0, -2) + "xx")).status, 404, "a wrong signature on either host");
  assert.equal((await hit(fk.slice(0, -2) + "xx")).status, 404);
  assert.ok(q(`SELECT user_id FROM weekly_review_stop`).some((x) => x.user_id === "u2"));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
