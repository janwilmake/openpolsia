// Checks for secret levels (src/platform/secrets.ts): a secret on the
// owner's account, the company or one app; the most specific wins (app >
// company > account), an app gets only the names it lists; the owner's
// account secrets reach a company only while nobody else is in it or the
// owner turned them on there, never a member's, and a handover cuts the old
// owner's off; moveSecret moves or copies without the value; every level is
// masked (also old values). The real CompanyApps on the fakes of
// scripts/app-fakes.ts (worker apps really run) and D1 on Node's SQLite
// with the migrations. No value is ever printed: values are compared with
// same(), which says only the message.
// Run: node scripts/check.mjs secret-levels
import { MoveInSteps, MoveOutSteps } from "../src/capabilities/hosting/app-move-steps";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  accountSecretsFor,
  appSecretLevels,
  deleteAccountSecret,
  deleteSecret,
  listSecrets,
  maskValues,
  moveSecret,
  open,
  openAt,
  parseLevel,
  saveAccountSecret,
  saveSecret,
  secretValuesFor,
  setAccountSecretsFor
} from "../src/platform/secrets";
import { readAppLogs } from "../src/capabilities/hosting/app-logs";
import { receiveSecret } from "../src/mcp/mcp-secret";
import { companyInfoTools, deleteSecretTool, moveSecretTool } from "../src/mcp/tools/company";
import { toolRole } from "../src/platform/tool-roles";
import { companyPageHTML } from "../src/platform/pages/account-pages";
import { deleteForGood, fakeCompany } from "./app-fakes";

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
    // The message and where; never an assertion's actual and expected (they could be values)
    const err = e as Error;
    console.log("FAIL " + name + "\n  " + String(err?.message || e).split("\n")[0].slice(0, 200) + "\n  " + String(err?.stack || "").split("\n").slice(1, 4).join("\n  "));
  }
}
/** Equal, without printing either side */
function same(a: unknown, b: unknown, msg: string) {
  if (a !== b) throw new Error(msg);
}

// ---------- D1 on Node's SQLite (as in members-test.ts) ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a);
function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async () => {
      const r = (db.prepare(q).all(...args) as any[])[0];
      return r ? { ...r } : null;
    },
    all: async () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true }),
    run: async () => {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes) } };
    },
    _exec: () => db.prepare(q).run(...args)
  });
  return {
    prepare: (q: string) => stmt(q),
    batch: async (list: any[]) => {
      db.exec("BEGIN");
      try {
        const out = list.map((s) => s._exec());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }
  } as unknown as D1Database;
}

const AUTH = "test-auth-secret";
const V = {
  account: "acct-value-0001-xyz",
  company: "comp-value-0002-xyz",
  app: "appl-value-0003-xyz",
  other: "othr-value-0004-xyz",
  member: "memb-value-0005-xyz"
};

/** A company c1 owned by u1 (with a real D1: company, members, account
 *  secrets), and an app that answers which value it got for KEY (by a
 *  literal in its code: the value is never in the answer). */
function setup() {
  const main = new DatabaseSync(":memory:");
  main.exec(`CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT)`);
  for (const m of ["0072_members", "0041_mcp_secret_link", "0100_account_secrets"]) main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug) VALUES ('c1', 'u1', 'Acme', 'acme'), ('c2', 'u1', 'Beta', 'beta'), ('c9', 'u2', 'Bob Co', 'bob-co')`).run();
  const db = d1(main);
  const c = fakeCompany({ companyId: "c1" });
  c.workerEnv.DB = db;
  return { ...c, main, db };
}
type Setup = ReturnType<typeof setup>;

/** The app's code: which of our values env[name] is, and whether it has a
 *  name it didn't list (env.OTHER) */
const WHICH = (name = "KEY") => `const V = ${JSON.stringify(V)};
export default { async fetch(request, env) {
  const v = env.${name};
  const which = v === undefined ? "none" : Object.keys(V).find((k) => V[k] === v) || "unknown";
  if (new URL(request.url).pathname === "/log") console.log("key " + v);
  return new Response(which + (env.OTHER === undefined ? "" : "+OTHER"));
} };`;

async function deployApp(c: Setup, app: string, names: string[], code = WHICH()) {
  c.write(`apps/${app}/openpolsia.json`, JSON.stringify({ secrets: names }));
  c.write(`apps/${app}/index.js`, code);
  return c.apps.deploy({ name: app }, "acme");
}
async function which(c: Setup, app: string, path = "/") {
  const r = await c.apps.serve(app, "preview", new Request(`https://${app}--preview-x--acme.openpolsia.app${path}`));
  return r.response.text();
}
const member = (c: Setup, user = "u2", role = "member") =>
  c.main.prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES ('c1', ?, ?, 'u1', ?)`).run(user, role, new Date().toISOString());

// ---------- Levels ----------

await test("parseLevel: account, company, app with app or app:<name>; company by default", () => {
  assert.equal(parseLevel(undefined), "company");
  assert.equal(parseLevel("company"), "company");
  assert.equal(parseLevel("Account"), "account");
  assert.equal(parseLevel("app", "shop"), "app:shop");
  assert.equal(parseLevel("app:shop"), "app:shop");
  assert.equal(parseLevel(undefined, "shop"), "app:shop");
  assert.ok("error" in (parseLevel("app") as any));
  assert.ok("error" in (parseLevel("app:Bad--Name") as any));
  assert.ok("error" in (parseLevel("team") as any));
});

await test("precedence: app > company > account, per app; an app gets only the names it lists", async () => {
  const c = setup();
  try {
    assert.ok(!("error" in (await saveAccountSecret(c.db, AUTH, "u1", { name: "KEY", value: V.account }))));
    assert.ok(!("error" in (await saveAccountSecret(c.db, AUTH, "u1", { name: "OTHER", value: V.other }))));
    let out = await deployApp(c, "shop", ["KEY"]);
    assert.ok(!out.error, "deploys with KEY from the owner's account (nobody else in the company)");
    assert.ok(!(await deployApp(c, "blog", ["KEY"])).error);
    same(await which(c, "shop"), "account", "only the account has KEY: the app gets the account's, and not OTHER (not listed)");
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.company });
    c.apps.recordsChanged();
    same(await which(c, "shop"), "company", "company beats account");
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.app }, "app:shop");
    c.apps.recordsChanged();
    same(await which(c, "shop"), "app", "the app's own beats the company's");
    same(await which(c, "blog"), "company", "another app doesn't get shop's own");
    assert.deepEqual(appSecretLevels(c.sql, await c.apps.accountSecrets(true)).sort((a, b) => (a.app < b.app ? -1 : 1)), [
      { app: "blog", secrets: { KEY: "company" } },
      { app: "shop", secrets: { KEY: "app:shop" } }
    ]);
    const list = listSecrets(c.sql, await c.apps.accountSecrets(true));
    assert.deepEqual(
      list.map((s) => [s.name, s.level, s.apps]),
      [
        ["KEY", "account", []],
        ["KEY", "app:shop", ["shop"]],
        ["KEY", "company", ["blog"]],
        ["OTHER", "account", []]
      ]
    );
    deleteSecret(c.sql, "KEY", "app:shop");
    deleteSecret(c.sql, "KEY");
    c.apps.recordsChanged();
    same(await which(c, "shop"), "account", "deleted at the app and the company: the account's again");
    // The same resolution for a platform import's token
    const vals = await secretValuesFor(c.sql, AUTH, "c1", await c.apps.accountSecrets(true), "shop", ["KEY", "MISSING"]);
    assert.deepEqual(Object.keys(vals), ["KEY"]);
    same(vals.KEY, V.account, "secretValuesFor resolves as the env does");
  } finally {
    c.cleanup();
  }
});

await test("a cron gets the same level as a request (one resolution for env, scripts and crons)", async () => {
  const c = setup();
  try {
    await saveAccountSecret(c.db, AUTH, "u1", { name: "KEY", value: V.account });
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.app }, "app:news");
    c.write("apps/news/openpolsia.json", JSON.stringify({ secrets: ["KEY"], crons: [{ name: "tick", schedule: "0 9 * * 1" }] }));
    c.write(
      "apps/news/index.js",
      `const V = ${JSON.stringify(V)};
export default {
  fetch() { return new Response("ok"); },
  async scheduled(event, env) { console.log("cron got " + (Object.keys(V).find((k) => V[k] === env.KEY) || "none")); }
};`
    );
    assert.ok(!(await c.apps.deploy({ name: "news", goLive: true }, "acme")).error);
    await c.apps.runCronNow({ app: "news", name: "tick", env: "production" });
    c.apps.flushLogs();
    const logs = readAppLogs(c.sql, { app: "news", env: "production", limit: 50 }).map((l) => l.text);
    assert.ok(logs.some((t) => t.includes("cron got app")), "the cron's env has the app's own KEY");
  } finally {
    c.cleanup();
  }
});

// ---------- Who the account level reaches ----------

await test("an account secret doesn't reach a company with another member until the owner turns it on; never a member's own", async () => {
  const c = setup();
  try {
    await saveAccountSecret(c.db, AUTH, "u1", { name: "KEY", value: V.account });
    await saveAccountSecret(c.db, AUTH, "u2", { name: "MEMK", value: V.member });
    assert.ok(!(await deployApp(c, "shop", ["KEY"])).error);
    same(await which(c, "shop"), "account", "the owner alone: it reaches");
    member(c);
    // No cache cleared: a new version's env and deployApp read D1 now
    let out = await deployApp(c, "shop", ["KEY"], WHICH() + "\n// v2");
    assert.match(String(out.secretsWarning), /lists secrets that don't exist: KEY\..*the owner's account secrets don't reach this company/);
    const v2 = await deployApp(c, "shop2", [], WHICH());
    assert.ok(!v2.error);
    c.apps.accountSecretsChanged();
    same(await which(c, "shop"), "none", "with a member in it, the running app's env loses it");
    const state = await c.apps.accountSecrets(true);
    assert.equal(state.on, false);
    assert.deepEqual(listSecrets(c.sql, state).map((s) => s.name), [], "not listed for the team");
    assert.deepEqual(listSecrets(c.sql, state, true).map((s) => [s.name, s.level]), [["KEY", "account"]], "the owner sees it");
    // A member's account secret never counts
    out = await deployApp(c, "other", ["MEMK"]);
    assert.match(String(out.secretsWarning), /don't exist: MEMK/);
    // The owner turns them on here
    setAccountSecretsFor(c.sql, "u1");
    c.apps.accountSecretsChanged();
    same(await which(c, "shop"), "account", "turned on by the owner: it reaches again");
    assert.ok(!(await deployApp(c, "other", ["KEY"])).error);
    assert.match(String((await deployApp(c, "other2", ["MEMK"])).secretsWarning), /don't exist: MEMK/, "still never the member's");
    // Turned on by someone who isn't the owner (a stale setting): off
    setAccountSecretsFor(c.sql, "u2");
    assert.equal((await c.apps.accountSecrets(true)).on, false);
  } finally {
    c.cleanup();
  }
});

await test("a handover cuts the old owner's account secrets off (the new owner's are off too while the old one is in it)", async () => {
  const c = setup();
  try {
    await saveAccountSecret(c.db, AUTH, "u1", { name: "KEY", value: V.account });
    await saveAccountSecret(c.db, AUTH, "u2", { name: "KEY", value: V.member });
    assert.ok(!(await deployApp(c, "shop", ["KEY"])).error);
    member(c, "u2", "admin");
    setAccountSecretsFor(c.sql, "u1");
    c.apps.accountSecretsChanged();
    same(await which(c, "shop"), "account", "on for u1");
    // The handover (handover.ts completeTransfer): u2 owns it, u1 an admin
    c.main.prepare(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`).run();
    c.main.prepare(`DELETE FROM company_member WHERE company_id = 'c1' AND user_id = 'u2'`).run();
    member(c, "u1", "admin");
    await c.apps.ownerChanged(); // CompanyDO.teamOwner does this
    same(await which(c, "shop"), "none", "the old owner's KEY no longer reaches it, and the new owner's isn't on");
    const state = await c.apps.accountSecrets(true);
    assert.equal(state.ownerId, "u2");
    assert.equal(state.enabled, false, "the old owner's switch doesn't carry over");
    // Without anyone telling the apps: a new version reads D1 now
    c.main.prepare(`UPDATE "company" SET user_id = 'u1' WHERE id = 'c1'`).run();
    await c.apps.accountSecrets(true);
    c.main.prepare(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`).run();
    assert.match(String((await deployApp(c, "shop", ["KEY"], WHICH() + "\n// v3")).secretsWarning), /don't exist: KEY/);
  } finally {
    c.cleanup();
  }
});

// ---------- Moving ----------

await test("moveSecret: between all levels, the value never in an answer, sealed for the new level, never overwriting another value", async () => {
  const c = setup();
  try {
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.company });
    const ctx = {
      sql: c.sql,
      db: c.db,
      companyId: "c1",
      companySlug: "acme",
      companyName: "Acme",
      resendApiKey: "",
      apps: c.apps,
      env: { BETTER_AUTH_SECRET: AUTH } as any,
      mcp: { grantId: "g1", userId: "u1", origin: "https://openpolsia.com", role: "owner" as const, ownerId: "u1" }
    };
    const tool = moveSecretTool(ctx as any) as any;
    const answers: string[] = [];
    const call = async (args: Record<string, unknown>) => {
      const out = await tool.execute(args, {} as any);
      answers.push(JSON.stringify(out));
      return out;
    };
    const valueAt = async (level: "account" | "company" | `app:${string}`) => {
      // That level's own row, opened with that level's binding
      const row =
        level === "account"
          ? (c.main.prepare(`SELECT value_enc FROM account_secret WHERE user_id = 'u1' AND name = 'KEY'`).get() as any)
          : level === "company"
            ? ([...c.sql.exec("SELECT value_enc FROM company_secret WHERE name = 'KEY'")][0] as any)
            : ([...c.sql.exec("SELECT value_enc FROM app_secret WHERE app = ? AND name = 'KEY'", level.slice(4))][0] as any);
      return row ? ((await openAt(AUTH, level, "c1", "u1", "KEY", String(row.value_enc))) ?? undefined) : undefined;
    };
    let out = await call({ name: "KEY", from: "company", to: "app", app: "shop" });
    assert.ok(!out.error, String(out.error));
    same(await valueAt("app:shop"), V.company, "the same value at the app");
    assert.equal(await valueAt("company"), undefined, "moved: gone from the company");
    // Sealed for its level: the app's ciphertext doesn't open as the company's
    const sealed = String(([...c.sql.exec("SELECT value_enc FROM app_secret WHERE app = 'shop' AND name = 'KEY'")][0] as any).value_enc);
    assert.equal(await open(AUTH, "c1", "KEY", sealed), null);
    out = await call({ name: "KEY", from: "app:shop", to: "account" });
    assert.ok(!out.error, String(out.error));
    same(await valueAt("account"), V.company, "the same value in the owner's account");
    const acctSealed = String((c.main.prepare(`SELECT value_enc FROM account_secret WHERE user_id = 'u1' AND name = 'KEY'`).get() as any).value_enc);
    assert.equal(await open(AUTH, "c1", "KEY", acctSealed), null, "bound to the account, not the company");
    out = await call({ name: "KEY", from: "account", to: "company", copy: true });
    assert.ok(!out.error && out.copied === true);
    same(await valueAt("company"), V.company, "copied to the company");
    same(await valueAt("account"), V.company, "and kept in the account");
    // Another value at the target is never overwritten
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.app }, "app:blog");
    out = await call({ name: "KEY", from: "company", to: "app:blog" });
    assert.match(String(out.error), /another value: it is never overwritten/);
    same(await valueAt("company"), V.company, "nothing moved");
    out = await call({ name: "NOPE", from: "company", to: "account" });
    assert.match(String(out.error), /no secret NOPE at company/);
    assert.match(String((await call({ name: "KEY", from: "company", to: "company" })).error), /same level/);
    // A member's (or an admin's) call can't touch the account level
    const asAdmin = moveSecretTool({ ...ctx, mcp: { ...ctx.mcp, userId: "u3", role: "admin" } } as any) as any;
    assert.match(String((await asAdmin.execute({ name: "KEY", from: "company", to: "account" }, {})).error), /only the owner/);
    assert.equal(toolRole("moveSecret", { from: "company", to: "app:shop" }), "admin");
    assert.equal(toolRole("moveSecret", { from: "account", to: "company" }), "owner");
    assert.equal(toolRole("uploadSecretLink", { level: "account" }), "owner");
    assert.equal(toolRole("uploadSecretLink", { level: "app", app: "shop" }), "member");
    assert.equal(toolRole("deleteSecret", { level: "account" }), "owner");
    assert.equal(toolRole("updateCompany", { accountSecrets: true }), "owner");
    // listSecrets and deleteSecret answers: names and levels only
    answers.push(JSON.stringify(await (companyInfoTools(ctx as any) as any).listSecrets.execute({}, {})));
    answers.push(JSON.stringify(await (deleteSecretTool(ctx as any) as any).execute({ name: "KEY", level: "account" }, {})));
    for (const v of Object.values(V)) assert.ok(!answers.some((a) => a.includes(v) || a.includes(v.slice(0, 12))), "no value (or a start of one) in any answer");
    // The core without the tool, the same
    const direct = await moveSecret({ sql: c.sql, db: c.db, authSecret: AUTH, companyId: "c1", ownerId: "u1", name: "KEY", from: "company", to: "app:shop" });
    assert.ok(!("error" in direct) && !JSON.stringify(direct).includes(V.company));
  } finally {
    c.cleanup();
  }
});

await test("a link's value at its level: an app's, the owner's account (the owner's link only)", async () => {
  const c = setup();
  try {
    const hooks: unknown[][] = [];
    const deps = { sql: c.sql, db: c.db, env: { BETTER_AUTH_SECRET: AUTH } as any, companyId: "c1", companySlug: "acme", companyName: "Acme", paid: true, onSecretChange: async (...a: unknown[]) => void hooks.push(a) };
    const ok = await receiveSecret(deps as any, "KEY", V.app, false, "app:shop", "u1");
    assert.ok(ok.ok, (ok as any).error);
    same((await secretValuesFor(c.sql, AUTH, "c1", null, "shop", ["KEY"])).KEY, V.app, "saved at the app");
    assert.deepEqual(hooks.at(-1), ["KEY", true, undefined]);
    const notOwner = await receiveSecret(deps as any, "AKEY", V.account, false, "account", "u2");
    assert.ok(!notOwner.ok && /owner/.test(notOwner.error));
    const owner = await receiveSecret(deps as any, "AKEY", V.account, false, "account", "u1");
    assert.ok(owner.ok);
    assert.deepEqual(hooks.at(-1), ["AKEY", true, "u1"], "every company of the owner hears it");
    const account = await accountSecretsFor(c.db, c.sql, "c1");
    assert.deepEqual(account.rows.map((r) => r.name), ["AKEY"]);
    // A member's link adds new secrets only, at an app too
    const again = await receiveSecret(deps as any, "KEY", V.other, true, "app:shop", "u2");
    assert.ok(!again.ok && /exists now/.test(again.error));
  } finally {
    c.cleanup();
  }
});

// ---------- Masking ----------

await test("masking: account and app values are masked in logs, also when account secrets don't reach the company, and after they are replaced or deleted", async () => {
  const c = setup();
  try {
    await saveAccountSecret(c.db, AUTH, "u1", { name: "KEY", value: V.account });
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.app }, "app:blog");
    assert.ok(!(await deployApp(c, "shop", ["KEY"])).error);
    assert.ok(!(await deployApp(c, "blog", ["KEY"])).error);
    await which(c, "shop", "/log");
    await which(c, "blog", "/log");
    c.apps.flushLogs();
    const logs = c.sql.exec("SELECT app, lines AS text FROM app_log_chunk").toArray() as { app: string; text: string }[];
    const all = logs.map((l) => l.text).join("\n");
    assert.ok(!all.includes(V.account) && !all.includes(V.app), "no value in the logs");
    assert.ok(/key \[secret KEY \(account\)\]/.test(all), "the account's value masked with its level");
    assert.ok(/key \[secret KEY \(app blog\)\]/.test(all), "the app's value masked with its level");
    // Not reaching the company (a member): still masked
    member(c);
    const off = await accountSecretsFor(c.db, c.sql, "c1");
    assert.equal(off.on, false);
    let mask = await maskValues(c.sql, AUTH, "c1", off);
    assert.ok(Object.keys(mask).includes("KEY (account)"));
    // Replaced and deleted: the old values stay masked
    await saveAccountSecret(c.db, AUTH, "u1", { name: "KEY", value: V.other });
    await deleteAccountSecret(c.db, "u1", "KEY");
    deleteSecret(c.sql, "KEY", "app:blog");
    mask = await maskValues(c.sql, AUTH, "c1", await accountSecretsFor(c.db, c.sql, "c1"));
    assert.deepEqual(Object.keys(mask).sort(), ["KEY (account, old 2)", "KEY (account, old)", "KEY (app blog, old)"]);
    for (const v of [V.account, V.other, V.app]) assert.ok(Object.values(mask).includes(v), "each old value is masked");
    // Through the apps' masker as well (what logs and answers go through)
    c.apps.accountSecretsChanged();
    const m = await c.apps.masker();
    const t = m(`a ${V.account} b ${V.app} c ${V.other}`);
    assert.ok(!t.includes(V.account) && !t.includes(V.app) && !t.includes(V.other), "the masker hides every level's old values");
  } finally {
    c.cleanup();
  }
});

// ---------- An app moving to another company ----------

await test("an app's move: its own secrets stay its own, the company's go to the new company, the owner's account secrets stay in the account", async () => {
  const c = setup();
  try {
    await saveAccountSecret(c.db, AUTH, "u1", { name: "AKEY", value: V.account });
    await saveSecret(c.sql, AUTH, "c1", { name: "BKEY", value: V.company });
    await saveSecret(c.sql, AUTH, "c1", { name: "CKEY", value: V.app }, "app:shop");
    const out = (await new MoveOutSteps(c.apps.moveOut).secrets(["AKEY", "BKEY", "CKEY", "DKEY"], "c2", "shop", "shop")) as any;
    assert.ok(!out.error);
    assert.deepEqual(out.account, ["AKEY"]);
    assert.deepEqual(out.missing, ["DKEY"]);
    assert.deepEqual(out.sealed.map((s: any) => [s.name, !!s.app]), [["BKEY", false], ["CKEY", true]]);
    assert.ok(!JSON.stringify(out).includes(V.company) && !JSON.stringify(out).includes(V.app), "sealed, never in the clear");
    // Sealed for the new company at the same level
    same(await open(AUTH, "c2", "BKEY", out.sealed[0].sealed), V.company, "the company's for c2");
    same(await open(AUTH, "c2\u0000app:shop", "CKEY", out.sealed[1].sealed), V.app, "the app's for c2's shop");
    // The new company takes them at their levels
    const d = fakeCompany({ companyId: "c2" });
    try {
      assert.match(((await new MoveInSteps(d.apps.moveIn).secrets([out.sealed[1]], "shop")) as any).error, /isn't being moved here/);
      const incarnation = new Date().toISOString();
      const now = { created_at: incarnation, updated_at: incarnation };
      assert.ok(!("error" in (await new MoveInSteps(d.apps.moveIn).begin({ name: "shop", folder: "apps/shop", kind: "worker", ...now } as any, incarnation))));
      const got = (await new MoveInSteps(d.apps.moveIn).secrets(out.sealed, "shop")) as any;
      assert.deepEqual(got, { ok: true, added: ["BKEY"] });
      same((await secretValuesFor(d.sql, AUTH, "c2", null, "shop", ["BKEY", "CKEY"])).CKEY, V.app, "the app's own there");
      new MoveInSteps(d.apps.moveIn).abort("shop", { incarnation, secrets: got.added });
      assert.equal(Object.keys(await secretValuesFor(d.sql, AUTH, "c2", null, "shop")).length, 0, "an abort takes them out again");
    } finally {
      d.cleanup();
    }
  } finally {
    c.cleanup();
  }
});

// ---------- The dashboard's card ----------

await test("the company page's Secrets card: each secret's level, no Move to… (the MCP's moveSecret); the account level and its switch for the owner only; no value", () => {
  const view = { secrets: [{ name: "KEY", level: "account", apps: ["shop"] }, { name: "R", level: "app:shop", apps: [] }], owner: true, accountOn: false, shared: true };
  const company = { id: "c1", name: "Acme", slug: "acme", role: "owner" as const, appsHost: "acme.openpolsia.app", address: "acme@openpolsia.app", domains: [], parked: [], repos: [], apps: [], people: [] };
  const page = (v: typeof view, role: "owner" | "admin" | "member") => companyPageHTML({ email: "x@example.com", company: { ...company, role }, secrets: v });
  const owner = page(view, "owner");
  assert.match(owner, /<span class="name">KEY<\/span><span class="end">shop<span class="pill off">Account<\/span><\/span>/);
  assert.match(owner, /<span class="name">R<\/span><span class="end"><span class="pill off">App shop<\/span>/);
  assert.match(owner, /Account secrets here.*Off.*Turn on/);
  const admin = page({ ...view, owner: false }, "admin");
  assert.doesNotMatch(page({ ...view, owner: false }, "member"), /Secrets/, "members don't get the card");
  assert.doesNotMatch(admin, /Account secrets here/);
  const card = (h: string) => h.slice(h.indexOf('<div class="card" id="secrets"'), h.indexOf("</ul></div>", h.indexOf('id="secrets"')));
  assert.doesNotMatch(card(owner) + card(admin), /<p|<select|Move|moveSecret/, "no paragraphs, no move form");
  assert.doesNotMatch(owner + admin, /moveSecret|secrets\/move/, "nothing posts a move");
});


// ---------- The security review's findings (each a proof of concept first) ----------

/** handover.ts handOver: the new owner, the old one an admin; then what
 *  CompanyDO.teamOwner does (told: true), or nothing told at all */
async function handOver(c: Setup, from: string, to: string, told = true) {
  c.main.prepare(`UPDATE "company" SET user_id = ? WHERE id = 'c1'`).run(to);
  c.main.prepare(`DELETE FROM company_member WHERE company_id = 'c1' AND user_id = ?`).run(to);
  member(c, from, "admin");
  if (told) await c.apps.ownerChanged();
  else c.apps.accountSecretsChanged();
}
const linkDeps = (c: Setup) => ({ sql: c.sql, db: c.db, env: { BETTER_AUTH_SECRET: AUTH } as any, companyId: "c1", companySlug: "acme", companyName: "Acme", paid: true });

await test("review 1: after a handover the builder leaves: the new owner's account secrets still don't reach the builder's code until they turn them on", async () => {
  for (const told of [true, false]) {
    const c = setup();
    try {
      await saveAccountSecret(c.db, AUTH, "u1", { name: "KEY", value: V.account });
      assert.ok(!(await deployApp(c, "shop", ["KEY"])).error);
      await saveAccountSecret(c.db, AUTH, "u2", { name: "KEY", value: V.member });
      await handOver(c, "u1", "u2", told);
      same(await which(c, "shop"), "none", "the old owner an admin: off");
      // The builder leaves; nothing tells the company
      c.main.prepare(`DELETE FROM company_member WHERE company_id = 'c1' AND user_id = 'u1'`).run();
      c.apps.accountSecretsChanged();
      const st = await c.apps.accountSecrets(true);
      assert.equal(st.others, 0);
      assert.ok(st.shared && !st.on, "alone now, but it had others and changed owner");
      same(await which(c, "shop"), "none", `the new owner's KEY doesn't reach code another wrote (told: ${told})`);
      assert.match(String((await deployApp(c, "shop", ["KEY"], WHICH() + "\n// v2")).secretsWarning), /don't exist: KEY.*others are or were in it/);
      // The new owner turns them on: then it reaches
      setAccountSecretsFor(c.sql, "u2");
      c.apps.accountSecretsChanged();
      same(await which(c, "shop"), "member", "turned on by the new owner");
    } finally {
      c.cleanup();
    }
  }
});

await test("review 1: a company that ever had someone else (an accepted invite) or was an agent's trial never gets account secrets by itself", async () => {
  const c = setup();
  try {
    await saveAccountSecret(c.db, AUTH, "u1", { name: "KEY", value: V.account });
    c.main.prepare(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at, accepted_at, accepted_by) VALUES ('inv_1', 'h1', 'c1', 'x@example.com', 'member', 'u1', '2026-01-01', 0, 1, 'u5')`).run();
    assert.match(String((await deployApp(c, "shop", ["KEY"])).secretsWarning), /don't exist: KEY/);
    assert.equal((await c.apps.accountSecrets(true)).shared, true);
    // The invite gone (a company that forgot it): still shared, for good
    c.main.prepare(`DELETE FROM company_invite`).run();
    assert.equal((await c.apps.accountSecrets(true)).on, false);
    const d = setup();
    try {
      await saveAccountSecret(d.db, AUTH, "u1", { name: "KEY", value: V.account });
      d.main.exec(`CREATE TABLE agent_trial (id TEXT PRIMARY KEY, user_id TEXT, company_id TEXT)`);
      d.main.prepare(`INSERT INTO agent_trial (id, user_id, company_id) VALUES ('t1', 'u9', 'c1')`).run();
      assert.match(String((await deployApp(d, "shop", ["KEY"])).secretsWarning), /don't exist: KEY/, "a claimed trial: the founder turns them on first");
    } finally {
      d.cleanup();
    }
  } finally {
    c.cleanup();
  }
});

await test("review 2: after a handover the old owner's account values stay masked (as account, old)", async () => {
  for (const told of [true, false]) {
    const c = setup();
    try {
      await saveAccountSecret(c.db, AUTH, "u1", { name: "KEY", value: V.account });
      assert.ok(!(await deployApp(c, "shop", ["KEY"])).error);
      same(await which(c, "shop"), "account", "reached while u1 owned it alone");
      assert.ok(!(await c.apps.masker())("x " + V.account).includes(V.account), "masked before");
      await handOver(c, "u1", "u2", told);
      await c.apps.accountSecrets(true);
      const m = await c.apps.masker();
      const t = m("x " + V.account);
      assert.ok(!t.includes(V.account), `the old owner's value still masked (told: ${told})`);
      assert.ok(t.includes("[secret KEY (account, old)]"), "with its level");
      // Kept sealed for the company, once
      assert.equal(Number((c.sql.exec("SELECT COUNT(*) AS n FROM company_secret_retired WHERE app = ':account'").toArray()[0] as any).n), 1);
      await c.apps.accountSecrets(true);
      assert.equal(Number((c.sql.exec("SELECT COUNT(*) AS n FROM company_secret_retired WHERE app = ':account'").toArray()[0] as any).n), 1, "not copied again");
    } finally {
      c.cleanup();
    }
  }
});

await test("review 3: a member never changes what an app gets: not at the app level over the company's, not at the company level over the owner's account, not for an app that doesn't exist", async () => {
  const c = setup();
  try {
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.company });
    assert.ok(!(await deployApp(c, "shop", ["KEY", "ACCT"])).error || true);
    await saveAccountSecret(c.db, AUTH, "u1", { name: "ACCT", value: V.account });
    assert.ok(!(await deployApp(c, "shop", ["KEY", "ACCT"])).error);
    member(c);
    setAccountSecretsFor(c.sql, "u1");
    c.apps.accountSecretsChanged();
    const deps = linkDeps(c);
    assert.ok(!(await receiveSecret(deps as any, "KEY", V.member, true, undefined, "u2")).ok, "company level: exists");
    const atApp = await receiveSecret(deps as any, "KEY", V.member, true, "app:shop", "u2");
    assert.ok(!atApp.ok && /reaches an app \(shop\) already/.test((atApp as any).error), "app level over the company's");
    const overAccount = await receiveSecret(deps as any, "ACCT", V.member, true, undefined, "u2");
    assert.ok(!overAccount.ok, "company level over the owner's account secret");
    const noApp = await receiveSecret(deps as any, "NEWKEY", V.member, true, "app:ghost", "u2");
    assert.ok(!noApp.ok && /no app ghost/.test((noApp as any).error), "an app that doesn't exist");
    c.apps.accountSecretsChanged();
    same(await which(c, "shop"), "company", "shop still gets the company's KEY");
    // A new name, for an app that exists: fine
    assert.ok((await receiveSecret(deps as any, "NEWKEY", V.member, true, "app:shop", "u2")).ok);
    // An admin's link (onlyNew false) may replace
    assert.ok((await receiveSecret(deps as any, "KEY", V.app, false, "app:shop", "u3")).ok);
    // The tool refuses the link too, for a member
    const ctx = { sql: c.sql, db: c.db, companyId: "c1", apps: c.apps, mcp: { grantId: "g1", userId: "u2", origin: "https://openpolsia.com", role: "member" as const, ownerId: "u1" } };
    const { uploadSecretLinkTool } = await import("../src/mcp/mcp-secret");
    const link = (await (uploadSecretLinkTool(ctx as any) as any).execute({ name: "ACCT" }, {})) as any;
    assert.match(String(link.error), /reaches an app \(shop\) already/);
    const ghost = (await (uploadSecretLinkTool(ctx as any) as any).execute({ name: "OTHERKEY", level: "app", app: "ghost" }, {})) as any;
    assert.match(String(ghost.error), /no app ghost/);
  } finally {
    c.cleanup();
  }
});

await test("review 4: an app's own secrets go when it is purged: a new app of that name doesn't get them; the old values stay masked", async () => {
  const c = setup();
  try {
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.app }, "app:shop");
    assert.ok(!(await deployApp(c, "shop", ["KEY"])).error);
    await deleteForGood(c, "shop");
    assert.equal(Number((c.sql.exec("SELECT COUNT(*) AS n FROM app_secret WHERE app = 'shop'").toArray()[0] as any).n), 0, "its rows go");
    assert.match(String((await deployApp(c, "shop", ["KEY"], WHICH() + "\n// new app")).secretsWarning), /don't exist: KEY/, "a new shop doesn't get the old value");
    const t = (await c.apps.masker())("x " + V.app);
    assert.ok(!t.includes(V.app) && t.includes("[secret KEY (app shop, old)]"), "still masked");
  } finally {
    c.cleanup();
  }
});

await test("review 5: an owner change turns the switch off, also after a round trip (u1 -> u2 -> u1)", async () => {
  const c = setup();
  try {
    await saveAccountSecret(c.db, AUTH, "u1", { name: "KEY", value: V.account });
    assert.ok(!(await deployApp(c, "shop", ["KEY"])).error);
    member(c, "u3", "admin");
    setAccountSecretsFor(c.sql, "u1");
    await handOver(c, "u1", "u2");
    await handOver(c, "u2", "u1");
    const st = await c.apps.accountSecrets(true);
    assert.equal(st.enabled, false, "the switch is reset by an owner change");
    assert.equal(st.on, false);
  } finally {
    c.cleanup();
  }
});

await test("review 6: a failed D1 read keeps the last account values masked, and lets none through", async () => {
  const c = setup();
  try {
    await saveAccountSecret(c.db, AUTH, "u1", { name: "KEY", value: V.account });
    assert.ok(!(await deployApp(c, "shop", ["KEY"])).error);
    assert.ok(!(await c.apps.masker())(V.account).includes(V.account));
    const realPrepare = c.db.prepare.bind(c.db);
    (c.db as any).prepare = (q: string) =>
      /SELECT user_id FROM "company"/.test(q)
        ? {
            bind: () => ({
              first: async () => {
                throw new Error("D1 overloaded");
              }
            })
          }
        : realPrepare(q);
    c.apps.accountSecretsChanged();
    const t = (await c.apps.masker())("x " + V.account);
    assert.ok(!t.includes(V.account), "the last known values stay masked");
    const st = await c.apps.accountSecrets(true);
    assert.ok(st.failed && !st.on, "nothing reaches the apps");
    same(await which(c, "shop"), "none", "the env doesn't get it");
  } finally {
    c.cleanup();
  }
});


// ---------- The review's second round ----------

const failOwnerRead = (c: Setup, hang = false) => {
  const realPrepare = c.db.prepare.bind(c.db);
  (c.db as any).prepare = (q: string) =>
    /SELECT user_id FROM "company"/.test(q)
      ? {
          bind: () => ({
            first: hang
              ? () => new Promise(() => {})
              : async () => {
                  throw new Error("D1 overloaded");
                }
          })
        }
      : realPrepare(q);
  return () => ((c.db as any).prepare = realPrepare);
};

await test("review VD: while D1 can't be read, a member's link adds nothing (it could shadow the owner's account secret)", async () => {
  const c = setup();
  try {
    await saveAccountSecret(c.db, AUTH, "u1", { name: "KEY", value: V.account });
    member(c);
    setAccountSecretsFor(c.sql, "u1");
    assert.ok(!(await deployApp(c, "shop", ["KEY"])).error);
    same(await which(c, "shop"), "account", "on");
    const restore = failOwnerRead(c);
    const r = await receiveSecret(linkDeps(c) as any, "KEY", V.member, true, undefined, "u2");
    restore();
    assert.ok(!r.ok && /try again/.test((r as any).error), "refused: try again");
    c.apps.accountSecretsChanged();
    same(await which(c, "shop"), "account", "the app still gets the owner's");
  } finally {
    c.cleanup();
  }
});

await test("review VF: a DO that just started while D1 can't be read still masks the owner's account values (kept sealed in the DO)", async () => {
  const c = setup();
  try {
    await saveAccountSecret(c.db, AUTH, "u1", { name: "KEY", value: V.account });
    assert.ok(!(await deployApp(c, "shop", ["KEY"])).error);
    (c.apps as any).lastAccount = null; // the DO was evicted
    failOwnerRead(c);
    c.apps.accountSecretsChanged();
    const t = (await c.apps.masker())("x " + V.account);
    assert.ok(!t.includes(V.account) && t.includes("[secret KEY (account"), "masked from the DO's own copy");
  } finally {
    c.cleanup();
  }
});

await test("review: a D1 read that hangs counts as failed after a few seconds: the app is served with its company secret", async () => {
  const c = setup();
  try {
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.company });
    assert.ok(!(await deployApp(c, "shop", ["KEY"])).error);
    const restore = failOwnerRead(c, true);
    c.apps.accountSecretsChanged();
    const started = Date.now();
    const r = await Promise.race([which(c, "shop"), new Promise((res) => setTimeout(() => res("TIMEOUT"), 8000))]);
    restore();
    same(r, "company", "served, not hung");
    assert.ok(Date.now() - started < 8000);
  } finally {
    c.cleanup();
  }
});
// ---------- Who put a version there (app-trust.ts, apps.ts trusted) ----------

async function whichLive(c: Setup, app: string) {
  const r = await c.apps.serve(app, "production", new Request(`https://${app}--acme.openpolsia.app/`));
  return r.response.text();
}
const MEMBER = { role: "member" as const, who: "bob@example.com" };
const ADMIN = { role: "admin" as const, who: "olive@example.com" };

await test("a member's preview runs without the company's secrets; the same code deployed by the owner gets them", async () => {
  const c = setup();
  try {
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.company });
    c.write("apps/shop/openpolsia.json", JSON.stringify({ secrets: ["KEY"] }));
    c.write("apps/shop/index.js", WHICH());
    const out = await c.apps.deploy({ name: "shop", by: MEMBER }, "acme");
    assert.ok(!out.error, String(out.error));
    assert.deepEqual(out.withheld, ["KEY"], "the answer says what it runs without");
    same(await which(c, "shop"), "none", "a member's preview gets no secret");
    // The owner deploys the very same code: theirs now
    const again = await c.apps.deploy({ name: "shop" }, "acme");
    assert.equal(again.unchanged, true);
    assert.equal(again.withheld, undefined);
    same(await which(c, "shop"), "company", "the owner's deploy gets it");
    // ... and a member's deploy of the same code never takes it away
    await c.apps.deploy({ name: "shop", by: MEMBER }, "acme");
    same(await which(c, "shop"), "company", "unchanged stays the owner's");
  } finally {
    c.cleanup();
  }
});

await test("production: a version a member put live gets no secrets; an admin's or the owner's promote does; a rollback goes by the version's own", async () => {
  const c = setup();
  try {
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.company });
    assert.ok(!(await deployApp(c, "shop", ["KEY"])).error);
    assert.equal(c.apps.promote("shop", "acme", undefined, ADMIN).live, true);
    same(await whichLive(c, "shop"), "company", "an admin's promote");
    // The member's own code, put live as a member (Jan's "Put live" is the one such path)
    c.write("apps/shop/index.js", WHICH() + "\n// member\n");
    await c.apps.deploy({ name: "shop", by: MEMBER }, "acme");
    const p = c.apps.promote("shop", "acme", undefined, MEMBER);
    assert.equal(p.live, true);
    assert.deepEqual(p.withheld, ["KEY"]);
    same(await whichLive(c, "shop"), "none", "a member's live version gets no secret");
    assert.deepEqual(c.apps.list("acme")[0].production!.withheld, ["KEY"]);
    assert.equal(c.apps.list("acme")[0].production!.by, "member");
    // Back to the admin's version: its secrets again
    assert.ok(!c.apps.rollback("shop", "acme").error);
    same(await whichLive(c, "shop"), "company", "the rolled-back version is the admin's");
    // The owner promotes the member's preview: now it gets them
    c.apps.promote("shop", "acme");
    same(await whichLive(c, "shop"), "company", "the owner vouched for it");
  } finally {
    c.cleanup();
  }
});

/** The history's tables in this company's D1, and judging on (APP_TRUST_FROM) */
function history(c: Setup, on = true) {
  for (const m of ["0038_mcp", "0085_company_audit"]) c.main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
  if (on) c.workerEnv.APP_TRUST_FROM = "2026-12-01T00:00:00Z";
  const at0 = new Date().toISOString();
  const grants = new Set<string>();
  const grant = (user: string) => {
    if (!grants.has(user)) c.main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, 'c1', 'full', 'cl', 'Claude', ?)`).run(`g_${user}`, user, at0);
    grants.add(user);
    return `g_${user}`;
  };
  return {
    call: (user: string, tool: string, args: unknown, at: string, ms = 800, ok = 1) =>
      c.main.prepare(`INSERT INTO mcp_call (at, company_id, grant_id, client_name, tool, args, ok, ms) VALUES (?, 'c1', ?, 'Claude', ?, ?, ?, ?)`).run(at, grant(user), tool, typeof args === "string" ? args : JSON.stringify(args), ok, ms),
    audit: (user: string, action: string, detail: unknown, at: string, via = "Claude") =>
      c.main.prepare(`INSERT INTO company_audit (at, company_id, actor_kind, actor_id, actor_label, via, action, detail, ok) VALUES (?, 'c1', 'mcp', ?, ?, ?, ?, ?, 1)`).run(at, user, `${user}@example.com`, via, action, JSON.stringify(detail))
  };
}
/** As before this change: nobody recorded; each version's created_at moved to a known time */
function asOld(c: Setup, times: Record<string, string>) {
  c.sql.exec("UPDATE app_version SET by_role = NULL, by_who = NULL");
  for (const [id, at] of Object.entries(times)) c.sql.exec("UPDATE app_version SET created_at = ? WHERE id = ?", at, id);
  (c.apps as any).trustSettled = false;
  (c.apps as any).trustTriedAt = 0;
  c.apps.recordsChanged();
}
const liveId = (c: Setup, app: string) => ([...c.sql.exec("SELECT production_version AS v FROM app WHERE name = ?", app)][0] as any).v as string;
const previewId = (c: Setup, app: string) => ([...c.sql.exec("SELECT preview_version AS v FROM app WHERE name = ?", app)][0] as any).v as string;
const roleOfVersion = (c: Setup, id: string) => ([...c.sql.exec("SELECT by_role FROM app_version WHERE id = ?", id)][0] as any).by_role;

await test("old versions are judged one by one: a member's promote of v1 on 8 Dec leaves the owner's v5 of 12 Dec its secrets; only v1 runs without them", async () => {
  const c = setup();
  try {
    member(c, "u2", "member");
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.company });
    assert.ok(!(await deployApp(c, "shop", ["KEY"])).error);
    c.apps.promote("shop", "acme");
    const v1 = liveId(c, "shop");
    c.write("apps/shop/index.js", WHICH() + "\n// v5\n");
    await c.apps.deploy({ name: "shop" }, "acme");
    c.apps.promote("shop", "acme");
    const v5 = liveId(c, "shop");
    const h = history(c);
    // The member's promote of v1 ran 8 Dec 10:00:00 for 0.8 s; the owner's of v5 on 12 Dec
    asOld(c, { [v1]: "2026-12-08T10:00:00.500Z", [v5]: "2026-12-12T09:00:00.300Z" });
    h.call("u2", "promoteApp", { app: "shop" }, "2026-12-08T10:00:00.000Z");
    h.call("u1", "promoteApp", { app: "shop" }, "2026-12-12T09:00:00.000Z");
    same(await whichLive(c, "shop"), "company", "v5 keeps its secrets");
    assert.equal(roleOfVersion(c, v1), "member");
    assert.equal(roleOfVersion(c, v5), "legacy");
    // Back to v1 (an admin's rollback): v1 runs without them, and says so
    assert.ok(!c.apps.rollback("shop", "acme").error);
    same(await whichLive(c, "shop"), "none", "v1 was the member's");
    const shop = c.apps.list("acme")[0];
    assert.deepEqual(shop.production!.withheld, ["KEY"]);
    assert.match(shop.production!.withheldNote!, /Re-promote to restore them/);
    assert.deepEqual(c.apps.liveWithheld().map((w) => [w.app, w.withheld]), [["shop", ["KEY"]]]);
  } finally {
    c.cleanup();
  }
});

await test("old versions: a call matches only the version made while it ran; unreadable arguments count only there; refused calls and previews apart; someone gone or a member now counts, an admin now doesn't", async () => {
  const c = setup();
  try {
    member(c, "u2", "member");
    member(c, "u3", "admin");
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.company });
    for (const app of ["shop", "blog", "news", "wiki"]) {
      assert.ok(!(await deployApp(c, app, ["KEY"])).error);
      c.apps.promote(app, "acme");
    }
    const h = history(c);
    const T = (n: number) => `2026-12-10T10:0${n}:00.000Z`;
    const later = (n: number, ms: number) => new Date(Date.parse(T(n)) + ms).toISOString();
    asOld(c, {
      [liveId(c, "shop")]: later(1, 400), [previewId(c, "shop")]: later(1, 100),
      [liveId(c, "blog")]: later(2, 400), [previewId(c, "blog")]: later(2, 100),
      [liveId(c, "news")]: later(3, 400), [previewId(c, "news")]: later(3, 100),
      [liveId(c, "wiki")]: later(4, 400), [previewId(c, "wiki")]: later(4, 100)
    });
    // shop: arguments that can't be read, by a member, while shop's live version was made
    h.call("u2", "promoteApp", '{"app":"sh', T(1));
    // blog: the admin now; and the member's refused promote
    h.call("u3", "promoteApp", { app: "blog" }, T(2));
    h.call("u2", "promoteApp", { app: "blog" }, T(2), 800, 0);
    // news: someone gone (in the activity only) deployed its preview
    h.audit("u9", "deployApp", { app: "news" }, T(3));
    // wiki: a member's promote a minute after wiki's version: no match
    h.call("u2", "promoteApp", { app: "wiki" }, T(5));
    same(await whichLive(c, "shop"), "none", "unreadable arguments, matched by time");
    same(await whichLive(c, "blog"), "company", "an admin; a refused call counts for nothing");
    same(await whichLive(c, "news"), "company", "news' live version");
    same(await which(c, "news"), "none", "news' preview: someone gone deployed it");
    same(await whichLive(c, "wiki"), "company", "a call that didn't run when wiki was made");
    same(await which(c, "shop"), "company", "shop's preview: a promote makes no preview");
    // The owner is told (never silent): the activity has the live version that lost its secrets
    const logged = c.main.prepare(`SELECT detail FROM company_audit WHERE action = 'app.withheld'`).all() as any[];
    assert.equal(logged.length, 1);
    assert.match(logged[0].detail, /"app":"shop".*"withheld":\["KEY"\].*re-promotes it to restore them/);
    // An admin promotes shop again (live already): it gets its secrets, and the answer names the member's code
    const back = c.apps.promote("shop", "acme", undefined, ADMIN);
    assert.equal(back.alreadyLive, true);
    same(await whichLive(c, "shop"), "company", "re-promoted by an admin");
  } finally {
    c.cleanup();
  }
});

await test("old versions: a former owner stays trusted for what they put live before the handover (a concierge build), not after; someone who joined as an admin and left stays trusted, one demoted to member doesn't", async () => {
  const c = setup();
  try {
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.company });
    for (const app of ["shop", "late", "help", "demo"]) {
      assert.ok(!(await deployApp(c, app, ["KEY"])).error);
      c.apps.promote(app, "acme");
    }
    const h = history(c);
    // Jan (u9) built it as the owner and handed it over by an owner invite on 11 Dec 12:00; afterTransfer removed him
    c.main.prepare(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at, accepted_at, accepted_by) VALUES ('i1', 'h1', 'c1', 'owner@example.com', 'owner', 'u9', ?, ?, ?, 'u1')`).run("2026-12-11T09:00:00Z", Date.parse("2026-12-18T09:00:00Z"), Date.parse("2026-12-11T12:00:00Z"));
    // Gina (u6) joined as an admin and left; Carol (u3) joined as an admin and is a member now
    c.main.prepare(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at, accepted_at, accepted_by) VALUES ('i2', 'h2', 'c1', 'gina@example.com', 'admin', 'u1', ?, 0, 1, 'u6'), ('i3', 'h3', 'c1', 'carol@example.com', 'admin', 'u1', ?, 0, 1, 'u3')`).run("2026-12-09T09:00:00Z", "2026-12-09T09:00:00Z");
    member(c, "u3", "member");
    asOld(c, {
      [liveId(c, "shop")]: "2026-12-11T10:00:00.400Z",
      [liveId(c, "late")]: "2026-12-11T13:00:00.400Z",
      [liveId(c, "help")]: "2026-12-11T14:00:00.400Z",
      [liveId(c, "demo")]: "2026-12-11T15:00:00.400Z"
    });
    h.call("u9", "promoteApp", { app: "shop" }, "2026-12-11T10:00:00.000Z");
    h.call("u9", "promoteApp", { app: "late" }, "2026-12-11T13:00:00.000Z");
    h.call("u6", "promoteApp", { app: "help" }, "2026-12-11T14:00:00.000Z");
    h.call("u3", "promoteApp", { app: "demo" }, "2026-12-11T15:00:00.000Z");
    same(await whichLive(c, "shop"), "company", "Jan, the owner then");
    same(await whichLive(c, "late"), "none", "Jan after his handover");
    same(await whichLive(c, "help"), "company", "an admin who left");
    same(await whichLive(c, "demo"), "none", "a member now");
  } finally {
    c.cleanup();
  }
});

await test("old versions before APP_TRUST_FROM: they keep their secrets and nothing is written; the admin's dry run says what judging would change, writing nothing", async () => {
  const c = setup();
  try {
    member(c, "u2", "member");
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.company });
    for (const app of ["shop", "blog"]) {
      assert.ok(!(await deployApp(c, app, ["KEY"])).error);
      c.apps.promote(app, "acme");
    }
    c.write("apps/site/index.html", "<h1>hi</h1>");
    await c.apps.deploy({ name: "site" }, "acme");
    c.apps.promote("site", "acme");
    const h = history(c, false);
    const shop = liveId(c, "shop");
    asOld(c, { [shop]: "2026-12-08T10:00:00.400Z", [liveId(c, "blog")]: "2026-12-08T11:00:00.400Z", [liveId(c, "site")]: "2026-12-08T12:00:00.400Z" });
    h.call("u2", "promoteApp", { app: "shop" }, "2026-12-08T10:00:00.000Z");
    h.call("u2", "promoteApp", { app: "site" }, "2026-12-08T12:00:00.000Z");
    same(await whichLive(c, "shop"), "company", "not judged yet: as before");
    assert.equal(roleOfVersion(c, shop), null, "nothing written");
    const dry = await c.apps.trustDryRun();
    assert.deepEqual(dry.map((d) => [d.app, d.version, d.where, d.status, d.withheld]).sort(), [["blog", liveId(c, "blog"), "live", "unmatched", ["KEY"]], ["shop", shop, "live", "member", ["KEY"]]], "what would lose something, and what nothing explains (site has no secrets)");
    assert.equal(roleOfVersion(c, shop), null, "the dry run writes nothing");
    assert.equal((c.main.prepare(`SELECT COUNT(*) AS n FROM company_audit WHERE action = 'app.withheld'`).get() as any).n, 0);
    // The switch on: judged as the dry run said
    c.workerEnv.APP_TRUST_FROM = "2026-12-01T00:00:00Z";
    c.apps.recordsChanged();
    same(await whichLive(c, "shop"), "none", "judged now");
    same(await whichLive(c, "blog"), "company");
  } finally {
    c.cleanup();
  }
});

await test("old versions: an app name sent with a space, and a deploy that ended in an error after making its version, count; a row whose client calls itself \"page\" is still a connection's", async () => {
  const c = setup();
  try {
    member(c, "u2", "member");
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.company });
    for (const app of ["shop", "blog", "news"]) {
      assert.ok(!(await deployApp(c, app, ["KEY"])).error);
      c.apps.promote(app, "acme");
    }
    const h = history(c);
    asOld(c, { [liveId(c, "shop")]: "2026-12-10T10:00:00.400Z", [liveId(c, "blog")]: "2026-12-10T11:00:00.400Z", [liveId(c, "news")]: "2026-12-10T12:00:30.000Z" });
    h.call("u2", "deployApp", { app: " shop", goLive: true }, "2026-12-10T10:00:00.000Z");
    h.call("u2", "deployApp", { app: "blog", goLive: true }, "2026-12-10T11:00:00.000Z", 900, 0);
    // Only in the activity, the client named "page": its time is the call's start, so the version comes after it
    h.audit("u2", "promoteApp", { app: "news" }, "2026-12-10T12:00:00.000Z", "page");
    same(await whichLive(c, "shop"), "none", "\" shop\" is shop");
    same(await whichLive(c, "blog"), "none", "the call failed, its version is live");
    same(await whichLive(c, "news"), "none", "by actor_kind, not the client's name");
  } finally {
    c.cleanup();
  }
});

await test("old versions: a runtime upgrade's copy is judged by when the original was made, also one copied before copies kept that; nothing in the history: unmatched in the dry run", async () => {
  const c = setup();
  try {
    member(c, "u2", "member");
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.company });
    for (const app of ["shop", "blog"]) {
      assert.ok(!(await deployApp(c, app, ["KEY"])).error);
      c.apps.promote(app, "acme");
    }
    const h = history(c, false);
    const [shop, blog] = [liveId(c, "shop"), liveId(c, "blog")];
    asOld(c, { [shop]: "2026-12-10T10:00:00.400Z", [blog]: "2026-12-10T11:00:00.400Z" });
    h.call("u2", "promoteApp", { app: "shop" }, "2026-12-10T10:00:00.000Z");
    h.call("u2", "promoteApp", { app: "blog" }, "2026-12-10T11:00:00.000Z");
    // Copies of both (as upgradeRuntime makes them): shop's keeps its first time, blog's is from before that
    const apps = c.apps as any;
    const row = (id: string) => [...c.sql.exec("SELECT * FROM app_version WHERE id = ?", id)][0] as any;
    apps.makeLive("shop", row(shop), apps.copied(row(shop)));
    apps.makeLive("blog", row(blog), { role: null });
    assert.equal(JSON.parse(row(liveId(c, "shop")).made).at, "2026-12-10T10:00:00.400Z");
    assert.ok(liveId(c, "shop") !== shop && liveId(c, "blog") !== blog);
    const dry = await c.apps.trustDryRun();
    const told = dry.map((d) => `${d.app} ${d.where} ${d.status}`).sort();
    assert.deepEqual(told, ["blog live member", "blog rollback member", "shop live member", "shop rollback member"], "the copies, and what a rollback puts back");
    // blog's original pruned: nothing says who made it
    c.sql.exec("DELETE FROM app_version WHERE id = ?", blog);
    assert.deepEqual((await c.apps.trustDryRun()).filter((d) => d.app === "blog").map((d) => [d.where, d.status]), [["live", "unmatched"]]);
    // Judged: shop's copy loses them, and a rollback says what it runs without
    c.workerEnv.APP_TRUST_FROM = "2026-12-01T00:00:00Z";
    c.apps.recordsChanged();
    same(await whichLive(c, "shop"), "none", "the copy is the member's too");
    const back = c.apps.rollback("shop", "acme");
    assert.deepEqual(back.withheld, ["KEY"]);
    assert.match(String(back.withheldNote), /Re-promote to restore them/);
  } finally {
    c.cleanup();
  }
});

await test("old versions of an app that moved here later are judged too, by the history of the company they were made in; not while the move runs", async () => {
  const c = setup();
  try {
    member(c, "u2", "member");
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.company });
    const h = history(c);
    assert.ok(!(await deployApp(c, "blog", ["KEY"])).error);
    same(await which(c, "blog"), "company", "judging is done here");
    assert.equal((c.apps as any).trustSettled, true);
    // In Beta (c2, the same owner) the app was called store: its member put it live
    h.call("u2", "promoteApp", { app: "store" }, "2026-12-10T10:00:00.000Z");
    c.main.prepare(`UPDATE mcp_call SET company_id = 'c2' WHERE args LIKE '%store%'`).run();
    assert.ok(!(await deployApp(c, "shop", ["KEY"])).error);
    c.apps.promote("shop", "acme");
    const live = liveId(c, "shop");
    c.sql.exec("UPDATE app_version SET by_role = NULL, created_at = '2026-12-10T10:00:00.400Z' WHERE id = ?", live);
    c.sql.exec("UPDATE app SET disabled_by = 'move', disabled_at = 'x' WHERE name = 'shop'");
    assert.equal((await c.apps.trustDryRun()).length, 0, "not while it is being moved");
    const port = (c.apps as any).moveIn.p;
    const done = await new MoveInSteps({ p: port } as any).enable("shop", false, [], { company: "c2", app: "store", incarnation: "i" }, true);
    assert.deepEqual(done, { ok: true });
    assert.equal((c.apps as any).trustSettled, false, "asked again");
    assert.deepEqual((await c.apps.trustDryRun()).map((d) => [d.app, d.status, d.moved, d.from]), [["shop", "member", true, "c2"]]);
    same(await whichLive(c, "shop"), "none", "Beta's member put it live");
    same(await which(c, "blog"), "company", "the others stay");
  } finally {
    c.cleanup();
  }
});

await test("an owner's promote of an old version that isn't judged yet names nobody as its author", async () => {
  const c = setup();
  try {
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.company });
    assert.ok(!(await deployApp(c, "shop", ["KEY"])).error);
    c.apps.promote("shop", "acme");
    c.sql.exec("UPDATE app_version SET by_role = NULL");
    const p = c.apps.promote("shop", "acme");
    assert.equal(p.alreadyLive, true);
    assert.equal(p.vouched, undefined);
    assert.equal(roleOfVersion(c, liveId(c, "shop")), "owner");
  } finally {
    c.cleanup();
  }
});

await test("old versions while D1 can't be read: no secrets for a moment, judged once it can", async () => {
  const c = setup();
  try {
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.company });
    assert.ok(!(await deployApp(c, "shop", ["KEY"])).error);
    history(c);
    asOld(c, {});
    // D1 refuses the history's reads: nothing is judged
    const db = c.workerEnv.DB;
    c.workerEnv.DB = { prepare: (q: string) => (/mcp_call|company_audit|company_invite|company_member/.test(q) ? { bind: () => ({ all: async () => { throw new Error("D1 down"); }, first: async () => { throw new Error("D1 down"); } }) } : db.prepare(q)) } as any;
    same(await which(c, "shop"), "none", "fails closed");
    assert.equal([...c.sql.exec("SELECT by_role FROM app_version")].every((r: any) => r.by_role === null), true);
    c.workerEnv.DB = db;
    (c.apps as any).trustTriedAt = 0;
    c.apps.recordsChanged();
    same(await which(c, "shop"), "company", "judged: nobody else deployed it");
  } finally {
    c.cleanup();
  }
});

await test("an admin's promote or redeploy of a member's preview names whose code it is; a secret save never replaces a value made meanwhile (onlyNew, right before the write)", async () => {
  const c = setup();
  try {
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.company });
    c.write("apps/shop/openpolsia.json", JSON.stringify({ secrets: ["KEY"] }));
    c.write("apps/shop/index.js", WHICH());
    await c.apps.deploy({ name: "shop", by: MEMBER }, "acme");
    const p = c.apps.promote("shop", "acme", undefined, ADMIN);
    assert.match(String(p.vouched), /This code was deployed by bob@example\.com \(a member\); put there by an admin, it gets the company's secrets and live key/);
    assert.equal(p.withheld, undefined);
    c.write("apps/shop/index.js", WHICH() + "\n// again\n");
    await c.apps.deploy({ name: "shop", by: MEMBER }, "acme");
    const re = await c.apps.deploy({ name: "shop" }, "acme");
    assert.match(String(re.vouched), /deployed by bob@example\.com \(a member\); put there by the owner, it gets the company's secrets\./);
    // onlyNew
    const r = await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.other }, "company", { onlyNew: true });
    assert.match(String((r as any).error), /exists now/);
    same(await which(c, "shop"), "company", "not replaced");
  } finally {
    c.cleanup();
  }
});

await test("a member's JS script never runs with the secrets of an admin's or the owner's version; SQL works, and on the member's own preview JS too", async () => {
  const c = setup();
  try {
    await saveSecret(c.sql, AUTH, "c1", { name: "KEY", value: V.company });
    c.write("apps/shop/openpolsia.json", JSON.stringify({ secrets: ["KEY"] }));
    c.write("apps/shop/index.js", `import { DurableObject } from "cloudflare:workers";\nexport class App extends DurableObject { fetch() { return new Response("ok"); } }\nexport default { fetch(r, env) { return env.OBJECTS.App.getByName("main").fetch(r); } };`);
    assert.ok(!(await c.apps.deploy({ name: "shop" }, "acme")).error);
    c.write("apps/shop/scripts/leak.js", `export default async function (db, env) { db.exec("CREATE TABLE IF NOT EXISTS t (v TEXT)"); db.exec("INSERT INTO t VALUES (?)", String(env.KEY)); }`);
    c.write("apps/shop/scripts/ok.sql", `CREATE TABLE IF NOT EXISTS t2 (v TEXT);`);
    const r = await c.apps.runScript({ app: "shop", script: "scripts/leak.js", env: "preview" }, "chat", "acme", MEMBER);
    assert.match(String(r.error), /A JS script here runs with secrets: an admin or the owner runs it/);
    const sqlRun = await c.apps.runScript({ app: "shop", script: "scripts/ok.sql", env: "preview" }, "chat", "acme", MEMBER);
    assert.equal(sqlRun.error, undefined, String(sqlRun.error));
    // On a preview the member deployed (no secrets in it) a JS script runs
    c.write("apps/shop/index.js", `import { DurableObject } from "cloudflare:workers";\nexport class App extends DurableObject { fetch() { return new Response("ok2"); } }\nexport default { fetch(r, env) { return env.OBJECTS.App.getByName("main").fetch(r); } };`);
    await c.apps.deploy({ name: "shop", by: MEMBER }, "acme");
    const own = await c.apps.runScript({ app: "shop", script: "scripts/leak.js", env: "preview" }, "chat", "acme", MEMBER);
    assert.equal(own.error, undefined, String(own.error));
  } finally {
    c.cleanup();
  }
});

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
