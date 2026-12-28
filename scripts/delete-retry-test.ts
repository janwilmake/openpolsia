// Deletes that must still happen (src/platform/delete-retry.ts, migration
// 0157): node scripts/check.mjs trash (and delete-retry). An app's database
// object and a repo whose delete failed are kept in D1 and tried again by
// the cron, waiting longer each time, until gone; never dropped; the admins
// hear of one once, after 5 failures; repos.ts deleteAllRepos queues a
// failed repo and skips one already gone. Node's SQLite stands in for D1.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ALERT_AFTER, queueDeleteRetry, runDeleteRetries } from "../src/platform/delete-retry";
import { deleteAllRepos } from "../src/capabilities/git/repos";
import { REPO_PROXY_TOKEN_TABLE_SQL, REPO_TABLE_SQL } from "../src/capabilities/git/repo-tables";
import { TRASH_SQL } from "../src/platform/trash";

const ROOT = process.cwd();
function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(q, a),
    first: async () => (db.prepare(q).get(...args) as any) ?? null,
    all: async () => ({ results: db.prepare(q).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(q).run(...args).changes) } })
  });
  return { prepare: (q: string) => stmt(q) } as unknown as D1Database;
}
let n = 0;
async function test(name: string, fn: () => Promise<void>) {
  await fn();
  n++;
  console.log(`ok   ${name}`);
}

const main = new DatabaseSync(":memory:");
main.exec(readFileSync(join(ROOT, "migrations/0157_delete_retry.sql"), "utf8"));
main.exec("CREATE TABLE company (id TEXT PRIMARY KEY); CREATE TABLE company_trash (company_id TEXT)");
const DB = d1(main);
const rows = () => main.prepare(`SELECT * FROM delete_retry ORDER BY id`).all() as any[];

let hostFails = true;
const destroyed: string[] = [];
const APP_HOST = {
  idFromName: (n: string) => n,
  get: (id: string) => ({
    destroy: async (inc: string) => {
      if (hostFails) throw new Error("object unreachable");
      destroyed.push(`${id}|${inc}`);
      return true;
    }
  })
};
let artifactsFail: "no" | "error" | "missing" = "error";
const deletedRepos: string[] = [];
const ARTIFACTS = {
  delete: async (name: string) => {
    if (artifactsFail === "error") throw new Error("Artifacts 503");
    if (artifactsFail === "missing") throw Object.assign(new Error("not found"), { code: "NOT_FOUND" });
    deletedRepos.push(name);
  }
};
const mails: string[] = [];
const env: any = { DB, APP_HOST, ARTIFACTS, ADMIN_EMAILS: "admin@example.com", RESEND_API_KEY: "re_test" };
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: any, init: any) => {
  if (String(url).includes("resend")) {
    mails.push(String(init?.body || ""));
    return new Response(JSON.stringify({ id: "m1" }), { status: 200 });
  }
  return realFetch(url, init);
}) as typeof fetch;

const T0 = Date.parse("2026-12-15T12:00:00Z");

await test("a failed wipe of an app's database object is kept, not dropped; tried later, waiting longer each time; gone once it works", async () => {
  await queueDeleteRetry(DB, "co1", "app-object", { key: "k1", env: "production", cls: "App", name: "main", incarnation: "i1" }, new Error("boom"), T0);
  await queueDeleteRetry(DB, "co1", "app-object", { key: "k1", env: "production", cls: "App", name: "main", incarnation: "i1" }, new Error("boom"), T0);
  assert.equal(rows().length, 1, "once per object");
  assert.equal(rows()[0].next_at, new Date(T0 + 15 * 60_000).toISOString());
  assert.deepEqual(await runDeleteRetries(env, T0), { done: 0, failed: 0, alerted: 0 }, "not due yet");
  let t = T0 + 15 * 60_000;
  const waits: number[] = [];
  for (let i = 1; i < ALERT_AFTER; i++) {
    assert.deepEqual(await runDeleteRetries(env, t), { done: 0, failed: 1, alerted: 0 });
    const next = Date.parse(rows()[0].next_at);
    waits.push((next - t) / 60_000);
    t = next;
  }
  assert.deepEqual(waits, [15, 30, 60, 120], "15 minutes, doubling");
  assert.equal(mails.length, 0);
  assert.deepEqual(await runDeleteRetries(env, t), { done: 0, failed: 1, alerted: 1 }, "the 5th failure: the admins hear of it");
  assert.equal(mails.length, 1);
  assert.ok(mails[0].includes("co1") && mails[0].includes("object unreachable"), "which company, the error");
  t = Date.parse(rows()[0].next_at);
  assert.deepEqual(await runDeleteRetries(env, t), { done: 0, failed: 1, alerted: 0 }, "once, not every time");
  for (let i = 0; i < 10; i++) {
    t = Date.parse(rows()[0].next_at);
    await runDeleteRetries(env, t);
  }
  assert.ok(Date.parse(rows()[0].next_at) - t <= 24 * 3600_000, "at most a day apart, and still there");
  hostFails = false;
  assert.deepEqual(await runDeleteRetries(env, Date.parse(rows()[0].next_at)), { done: 1, failed: 0, alerted: 0 });
  assert.equal(rows().length, 0, "gone once deleted");
  assert.ok(destroyed.length === 1 && destroyed[0].endsWith("|i1"), "that incarnation only");
});

await test("a deleted company's repos: one Artifacts refuses is queued and deleted later; one already gone isn't", async () => {
  const own = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...a: any[]) => (/^\s*SELECT/.test(q) ? own.prepare(q).all(...a) : (a.length ? own.prepare(q).run(...a) : own.exec(q), [])) };
  for (const q of [REPO_TABLE_SQL, REPO_PROXY_TOKEN_TABLE_SQL, TRASH_SQL]) sql.exec(q);
  const add = () => ["site", "crm"].forEach((n) => sql.exec("INSERT INTO repo (name, artifact_name, folder, remote, created_at) VALUES (?, ?, '', '', '')", n, "co2-" + n));
  add();
  artifactsFail = "error";
  await deleteAllRepos(sql, ARTIFACTS as any, DB, "co2");
  assert.deepEqual(rows().map((r) => [r.company_id, r.kind, r.ref]), [["co2", "repo", "co2-crm"], ["co2", "repo", "co2-site"]]);
  assert.equal(sql.exec("SELECT 1 FROM repo").length, 0, "the company's own rows go as before");
  artifactsFail = "no";
  // Never while its company is there (or in the trash): a new repo of that name has the same storage name
  main.exec("INSERT INTO company VALUES ('co2')");
  assert.deepEqual(await runDeleteRetries(env, Date.now() + 16 * 60_000), { done: 0, failed: 2, alerted: 0 });
  main.exec("DELETE FROM company; INSERT INTO company_trash VALUES ('co2')");
  assert.deepEqual(await runDeleteRetries(env, Date.now() + 40 * 60_000), { done: 0, failed: 2, alerted: 0 });
  assert.deepEqual(deletedRepos, []);
  main.exec("DELETE FROM company_trash");
  assert.deepEqual(await runDeleteRetries(env, Date.now() + 3 * 3600_000), { done: 2, failed: 0, alerted: 0 });
  assert.deepEqual(deletedRepos, ["co2-crm", "co2-site"]);
  assert.equal(rows().length, 0);
  artifactsFail = "missing";
  add();
  await deleteAllRepos(sql, ARTIFACTS as any, DB, "co3");
  assert.equal(rows().length, 0, "already gone: nothing to retry");
});

await test("before migration 0157: a failure is only logged; the cron does nothing", async () => {
  const bare = d1(new DatabaseSync(":memory:"));
  await queueDeleteRetry(bare, "co1", "repo", "x", new Error("boom"));
  assert.deepEqual(await runDeleteRetries({ ...env, DB: bare }), { done: 0, failed: 0, alerted: 0 });
});

console.log(`\n${n} passed, 0 failed`);
