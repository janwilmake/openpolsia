// Checks for the free -> trial -> paid work (no Cloudflare): node scripts/check.mjs funnel
// - the paywall helper (src/platform/paywall.ts): the refusal and its
//   marker, the card hint (owner, not the owner, ChatGPT, an agent trial),
//   the expansion of a tool answer, "trial ends in N hours", the funnel
//   events
// - the marker on each paywalled company tool (the company DO's side; the
//   endpoint's expansion of it: mcp-test.ts, setupDomain and
//   setupMailDomain): deployApp (code, database, payments, crons), more apps,
//   queryAppDb, runAppScript, runAppCron, createRepo
// - the funnel queries (src/platform/trial-funnel.ts): steps per ?ref and
//   client, rates, median times, paywalls per feature, trial outcomes, and
//   the backfill from revenue_event, Stripe's subscriptions and the DOs
// - sign-ups on static sites (static-signups.ts): the limits per visitor,
//   day and company by plan, a repeat, Turnstile, the newsletter box, and
//   testAppWrite and queryAppDb on a free company's site
// Runs with Node's SQLite standing in for D1 and the DO's storage.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PAYWALL_FEATURES, PAYWALL_WHY, cardHint, expandPaywall, paywall, paywallError, paywallOf, planState, recordFunnel, trialEndsIn, trialUsedOf } from "../src/platform/paywall";
import { CARD_HOW } from "../src/platform/pricing";
import { backfillTrialFunnel, median, trialFunnel } from "../src/platform/trial-funnel";
import { STATIC_SIGNUP_LIMITS, handleStaticSignup, readStaticSignups, storeStaticSignup, visitorNet, type StaticSignup } from "../src/capabilities/hosting/static-signups";
import { mcpContext, mcpRunTool } from "../src/mcp/mcp-tools";
import { REPO_TABLE_SQL } from "../src/capabilities/git/repo-tables";
import { EVAL_USER_IDS } from "../src/platform/evals";
import { fakeCompany, sqlShim } from "./app-fakes";

const ROOT = process.env.OP_ROOT || process.cwd();
const ORIGIN = "https://firmkit.cc";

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

/** D1 on Node's SQLite (prepare/bind/first/all/run/batch). */
function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(q, a),
    first: async () => (db.prepare(q).get(...args) as any) ?? null,
    all: async () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })) }),
    run: async () => ({ meta: { changes: Number(db.prepare(q).run(...args).changes) } }),
    _run: () => db.prepare(q).run(...args)
  });
  return { prepare: (q: string) => stmt(q), batch: async (list: any[]) => list.map((s) => s._run()) } as unknown as D1Database;
}

/** The D1 tables the funnel reads. */
function mainDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT, brand TEXT);
    CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT, slug TEXT, created_at TEXT, active INTEGER);
    CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, stripe_customer_id TEXT, subscription_status TEXT DEFAULT 'none', stripe_subscription_id TEXT, subscribed_company_count INTEGER);
    CREATE TABLE revenue_event (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, user_id TEXT, stripe_customer_id TEXT, amount_usd REAL NOT NULL, kind TEXT NOT NULL, billing_reason TEXT);
  `);
  db.exec(readFileSync(join(ROOT, "migrations/0038_mcp.sql"), "utf8"));
  db.exec(readFileSync(join(ROOT, "migrations/0042_mcp_sessions.sql"), "utf8"));
  db.exec(readFileSync(join(ROOT, "migrations/0050_mcp_grant_ref.sql"), "utf8"));
  db.exec(readFileSync(join(ROOT, "migrations/0063_trial_funnel.sql"), "utf8"));
  return db;
}

const textOf = (a: any) => JSON.parse(a.content[0].text);
const H = 3600_000;

// ---------- The helper ----------

const CARD = "a saved card with a monthly top-up or auto-recharge";

await test("paywallError: the plain sentence, what still works, and the marker; every feature has one sentence", () => {
  assert.deepEqual(paywallError("payments"), { error: `Taking payments in an app needs ${CARD}.`, paywall: "payments" });
  assert.deepEqual(paywallError("crons", "Run it by hand."), { error: `Scheduled jobs need ${CARD}. Run it by hand.`, paywall: "crons" });
  assert.deepEqual(paywall("mail_domain"), { paywall: "mail_domain" });
  for (const f of PAYWALL_FEATURES) {
    assert.match(PAYWALL_WHY[f], /^[A-Z].* needs? a saved card with a monthly top-up or auto-recharge\.$/, f);
    assert.doesNotMatch(PAYWALL_WHY[f], /OpenPolsia|Firmkit|Company plan/, "the same text on both brands, no plan");
  }
  assert.equal(paywallOf({ error: "x", paywall: "database" }), "database");
  assert.equal(paywallOf({ paywall: "nope" }), null, "an unknown feature is no marker");
  assert.equal(paywallOf([{ paywall: "database" }]), null);
});

await test("cardHint: how to add the card and the offer for the owner; ask the owner for someone else; ChatGPT gets why and pricing only; an agent trial its claim link", () => {
  const hint = cardHint("payments", { origin: ORIGIN }) as any;
  assert.equal(hint.feature, "payments");
  assert.equal(hint.why, PAYWALL_WHY.payments);
  assert.equal(hint.card.how, CARD_HOW);
  assert.match(hint.offer, /^Ask the founder once, in two lines/);
  assert.doesNotMatch(JSON.stringify(hint), /trial|subscribe|Company plan/);
  assert.match((cardHint("payments", { origin: ORIGIN, notOwner: true }) as any).askOwner, /ask the owner/);
  assert.deepEqual(cardHint("payments", { origin: ORIGIN, chatgpt: true }), { feature: "payments", why: PAYWALL_WHY.payments, pricing: `${ORIGIN}/pricing` });
  assert.equal((cardHint("payments", { origin: ORIGIN, claimUrl: `${ORIGIN}/claim/x` }) as any).claim.link, `${ORIGIN}/claim/x`);
});

await test("trialUsedOf reads our records (the funnel's backfill)", async () => {
  const main = mainDb();
  const db = d1(main);
  main.prepare(`INSERT INTO user_billing (user_id, subscription_status) VALUES ('u1', 'none'), ('u2', 'cancelled'), ('u3', 'none')`).run();
  main.prepare(`UPDATE user_billing SET stripe_subscription_id = 'sub_x' WHERE user_id = 'u3'`).run();
  await recordFunnel(db, "u4", "trial_started");
  assert.deepEqual(await Promise.all(["u1", "u2", "u3", "u4", "u9"].map((u) => trialUsedOf(db, u))), [false, true, true, true, false]);
  assert.equal((await planState(db, "u2", null)).trialUsed, true);
});

await test("trialEndsIn", () => {
  const now = Date.parse("2026-12-06T10:00:00Z");
  assert.equal(trialEndsIn(new Date(now + 31 * H).toISOString(), now), "trial ends in 31 hours");
  assert.equal(trialEndsIn(new Date(now + 10 * 60_000).toISOString(), now), "trial ends in 1 hour");
  assert.equal(trialEndsIn(new Date(now - 1).toISOString(), now), "trial ends now");
  assert.equal(trialEndsIn(null, now), null);
});

await test("expandPaywall: a marked answer gets the card hint for this connection; others come back as they are", async () => {
  const main = mainDb();
  const db = d1(main);
  main.prepare(`INSERT INTO "company" (id, user_id, name, active) VALUES ('c1', 'u1', 'Acme', NULL), ('c2', 'u2', 'Beta', 0)`).run();
  main.prepare(`INSERT INTO user_billing (user_id, subscription_status) VALUES ('u2', 'active')`).run();
  const answer = (v: unknown, isError = true) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 1) }], isError });
  const marked = answer(paywallError("database"));
  const x = await expandPaywall(marked, { origin: ORIGIN });
  assert.equal(x.feature, "database");
  const out = textOf(x.answer);
  assert.equal(out.error, PAYWALL_WHY.database);
  assert.deepEqual(out.paywall, cardHint("database", { origin: ORIGIN }));
  assert.equal(x.answer.isError, true);
  assert.ok(textOf((await expandPaywall(marked, { origin: ORIGIN, notOwner: true })).answer).paywall.askOwner);
  // Not marked: the same object; a marker inside a value (a document's text) is data
  for (const a of [answer({ ok: true }, false), answer({ content: '{"paywall": "database"}' }, false), { content: [{ type: "text" as const, text: 'not json "paywall": "x"' }], isError: false }]) {
    const y = await expandPaywall(a, { origin: ORIGIN });
    assert.equal(y.answer, a);
    assert.equal(y.feature, null);
  }
  assert.equal((await expandPaywall({ unknownTool: true }, { origin: ORIGIN })).feature, null);
  // planState: the trial's end only while active
  main.prepare(`UPDATE user_billing SET trial_ends_at = '2026-12-09T10:00:00.000Z' WHERE user_id = 'u2'`).run();
  assert.deepEqual(await planState(db, "u2", "c2"), { status: "active", trialEndsAt: "2026-12-09T10:00:00.000Z", covered: false, trialUsed: true });
  assert.deepEqual(await planState(db, "u9", null), { status: "none", trialEndsAt: null, covered: false, trialUsed: false });
});

await test("recordFunnel: one row per founder, step and feature; first and last time, hits; a backfill only moves the first time earlier; no table: no error", async () => {
  const main = mainDb();
  const db = d1(main);
  await recordFunnel(db, "u1", "paywall", { feature: "payments", companyId: "c1", at: "2026-12-02T10:00:00.000Z" });
  await recordFunnel(db, "u1", "paywall", { feature: "payments", at: "2026-12-03T10:00:00.000Z" });
  await recordFunnel(db, "u1", "paywall", { feature: "payments", at: "2026-12-01T10:00:00.000Z", backfill: true });
  await recordFunnel(db, "u1", "paywall", { feature: "own_domain", at: "2026-12-04T10:00:00.000Z" });
  assert.deepEqual(
    main.prepare(`SELECT feature, company_id, first_at, last_at, hits FROM funnel_event ORDER BY feature`).all().map((r) => ({ ...r })),
    [
      { feature: "own_domain", company_id: null, first_at: "2026-12-04T10:00:00.000Z", last_at: "2026-12-04T10:00:00.000Z", hits: 1 },
      { feature: "payments", company_id: "c1", first_at: "2026-12-01T10:00:00.000Z", last_at: "2026-12-03T10:00:00.000Z", hits: 2 }
    ]
  );
  main.exec("DROP TABLE funnel_event");
  await recordFunnel(db, "u1", "paid"); // logs, never throws
});

// ---------- The marker on each paywalled tool (the company DO's side) ----------

await test("each paywalled tool answers with its marker on the free plan: deployApp (code, database, payments, crons), more apps, queryAppDb, runAppScript, runAppCron, createRepo", async () => {
  const opts = { paid: true, companyId: "c5" };
  const co = fakeCompany(opts);
  const apps = co.apps as any;
  const setTier = (paid: boolean) => (apps.paidCache = { value: paid, at: Date.now() });
  co.sql.exec(REPO_TABLE_SQL);
  const ctx = (paid: boolean) =>
    mcpContext({ sql: co.sql, db: d1(mainDb()), apps: co.apps, artifacts: {} as any, companyId: "c5", companySlug: "free", companyName: "Free", paid }, { userId: "u5", grantId: "g5", client: "x" });
  const call = async (name: string, args: Record<string, unknown>, paid = false) => textOf(await mcpRunTool(ctx(paid), name, args));
  try {
    // While paid: a worker app with a database, a script and a cron
    setTier(true);
    co.write("apps/db/index.js", 'import { DurableObject } from "cloudflare:workers";\nexport class App extends DurableObject { async fetch() { return new Response("ok") } }\nexport default { async scheduled() {} };');
    co.write("apps/db/openpolsia.json", JSON.stringify({ crons: [{ name: "daily", schedule: "0 9 * * *" }] }));
    co.write("apps/db/scripts/fix.sql", "UPDATE x SET y = 1;");
    assert.equal((await call("deployApp", { app: "db" }, true)).error, undefined);
    setTier(false);
    // (its crons wait for the card, so its code and database do too)
    const cases: [string, Record<string, unknown>, string][] = [
      ["queryAppDb", { app: "db", env: "preview", sql: "SELECT 1" }, "crons"],
      ["runAppScript", { app: "db", script: "fix.sql", env: "preview" }, "crons"],
      ["runAppCron", { app: "db", name: "daily", env: "preview" }, "crons"]
    ];
    for (const [tool, args, feature] of cases) {
      const out = await call(tool, args);
      assert.equal(out.paywall, feature, `${tool}: ${JSON.stringify(out)}`);
      assert.equal(out.error, PAYWALL_WHY[feature as keyof typeof PAYWALL_WHY], tool);
    }
    // deployApp on the free plan (the website: other apps meet more_apps
    // first): a small worker app runs free; what it needs the card for
    const deploys: [string, Record<string, string>, string | null][] = [
      ["code", { "index.js": "export default { fetch() { return new Response('hi') } }", "openpolsia.json": "{}" }, null],
      ["data", { "index.js": 'import { DurableObject } from "cloudflare:workers";\nexport class App extends DurableObject {}', "openpolsia.json": "{}" }, null],
      ["fetches", { "index.js": "export default { async fetch() { return fetch('https://api.example.com/x') } }", "openpolsia.json": "{}" }, null],
      ["shop", { "index.js": "export default { fetch() { return new Response('hi') } }", "openpolsia.json": JSON.stringify({ stripe: { webhook: "/stripe/webhook", events: ["checkout.session.completed"] } }) }, "payments"],
      ["jobs", { "index.js": "export default { scheduled() {} }", "openpolsia.json": JSON.stringify({ crons: [{ name: "a", schedule: "0 9 * * *" }] }) }, "crons"],
      ["mail", { "index.js": "export default { fetch() { return new Response('hi') } }", "openpolsia.json": JSON.stringify({ email: true }) }, "server_code"],
      ["kv", { "index.js": "export default { fetch() { return new Response('hi') } }", "openpolsia.json": "{}", "wrangler.json": JSON.stringify({ kv_namespaces: [{ binding: "CACHE", id: "x" }] }) }, "database"]
    ];
    for (const [name, files, feature] of deploys) {
      for (const [p, c] of Object.entries(files)) co.write(`apps/site/${p}`, c);
      const out = await call("deployApp", { app: "site" });
      co.sql.exec("DELETE FROM document WHERE title = 'apps/site/wrangler.json'");
      if (!feature) {
        assert.equal(out.error, undefined, `${name}: ${JSON.stringify(out)}`);
        assert.equal(out.kind, "worker");
        assert.match(out.plan, /a small worker app runs free/, "the free limits, said once");
        // Code that fetches a web address: told at once that it gets a 403 (review of #704)
        if (name === "fetches") assert.match(String(out.fetchRefused), /fetches web addresses: without a saved card .* gets a 403/);
        else assert.equal(out.fetchRefused, undefined, name);
        continue;
      }
      if (out.paywall !== feature) {
        // A settings file this check got wrong is refused before the plan: say so
        assert.fail(`${name}: ${JSON.stringify(out)}`);
      }
      assert.match(out.error, /needs? a saved card with a monthly top-up or auto-recharge\. This app uses .+\. Without a card, leave that out: a small worker app runs free \(100 ms of CPU per request, one database, no outgoing requests\)\.$/);
    }
    // More apps than the free plan's three (db counts already, and the website)
    for (const p of ["index.js", "openpolsia.json"]) co.sql.exec("DELETE FROM document WHERE title = ?", `apps/site/${p}`);
    co.write("apps/site/index.html", "<h1>1</h1>");
    // Two other apps first: the website still has its place
    co.write("apps/third/index.html", "<h1>3</h1>");
    const third = await call("deployApp", { app: "third" });
    assert.equal(third.error, undefined, String(third.error));
    const site = await call("deployApp", { app: "site" });
    assert.equal(site.error, undefined, String(site.error));
    co.write("apps/second/index.html", "<h1>2</h1>");
    const more = await call("deployApp", { app: "second" });
    assert.equal(more.paywall, "more_apps");
    assert.match(more.error, /This plan allows 3 apps .* or add a card with auto-recharge \(up to 500 apps\)\./);
    // Repos: 2 on the free plan
    for (const n of ["r1", "r2"]) co.sql.exec("INSERT INTO repo (name, artifact_name, created_at) VALUES (?, ?, ?)", n, n, new Date().toISOString());
    const repo = await call("createRepo", { name: "r3" });
    assert.equal(repo.paywall, "more_repos");
    assert.match(repo.error, /This company has 2 of 2 repos\. With a saved card \(a monthly top-up or auto-recharge\): no limit\./);
    assert.equal((await call("createRepo", { name: "r3" }, true)).paywall, undefined, "a paid plan's limit is no paywall");
    // Past the gate: no repo limit (25 was the old one)
    for (let i = 4; i <= 30; i++) co.sql.exec("INSERT OR IGNORE INTO repo (name, artifact_name, created_at) VALUES (?, ?, ?)", `r${i}`, `r${i}`, new Date().toISOString());
    const many = await call("createRepo", { name: "r31" }, true);
    assert.ok(!/ of \d+ repos/.test(String(many.error || "")), `no repo limit when paid: ${JSON.stringify(many)}`);
  } finally {
    co.cleanup?.();
  }
});

// ---------- The funnel ----------

await test("trialFunnel: steps per ?ref and client, rates of the step before, median hours, paywalls per feature, trials' outcome; eval users and earlier founders left out", async () => {
  const main = mainDb();
  const db = d1(main);
  const now = Date.parse("2026-12-06T12:00:00Z");
  const at = (h: number) => new Date(now - h * H).toISOString();
  const grant = (id: string, user: string, created: string, ref: string | null, client: string, clientId = "c-" + client) =>
    main
      .prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at, ref) VALUES (?, ?, '', 'full', ?, ?, ?, ?)`)
      .run(id, user, clientId, client, created, ref);
  // u1: ?ref=mcp-so, Claude: live after 2 h, paywall (payments) after 4 h, trial after 6 h, paid after 78 h
  grant("g1", "u1", at(100), "mcp-so", "Claude");
  grant("g1b", "u1", at(50), null, "Cursor"); // a later grant doesn't change the source
  await recordFunnel(db, "u1", "site_live", { feature: "site", at: at(98) });
  await recordFunnel(db, "u1", "paywall", { feature: "payments", at: at(96) });
  await recordFunnel(db, "u1", "paywall", { feature: "own_domain", at: at(95) });
  await recordFunnel(db, "u1", "checkout", { feature: "payments", at: at(95) });
  await recordFunnel(db, "u1", "trial_started", { at: at(94) });
  await recordFunnel(db, "u1", "paid", { at: at(22) });
  // u2: no ref, ChatGPT: live after 4 h, paywall (own_domain), trial, cancelled
  grant("g2", "u2", at(80), null, "ChatGPT", "https://chatgpt.com/oauth/client.json");
  await recordFunnel(db, "u2", "site_live", { at: at(76) });
  await recordFunnel(db, "u2", "paywall", { feature: "own_domain", at: at(70) });
  await recordFunnel(db, "u2", "trial_started", { at: at(60) });
  await recordFunnel(db, "u2", "cancelled", { at: at(1) });
  // u3: ?ref=mcp-so, Claude Code (its server name dropped): connected only
  grant("g3", "u3", at(10), "mcp-so", "Claude Code (openpolsia)");
  // u4: connected before the window, a trial in it (counts for the trials, not the cohort)
  grant("g4", "u4", at(40 * 24), null, "Claude");
  await recordFunnel(db, "u4", "paywall", { feature: "database", at: at(30) });
  await recordFunnel(db, "u4", "trial_started", { at: at(20) });
  main.prepare(`INSERT INTO user_billing (user_id, subscription_status) VALUES ('u4', 'active')`).run();
  // An eval user: never counted
  grant("ge", EVAL_USER_IDS.free, at(5), "mcp-so", "Claude");
  await recordFunnel(db, EVAL_USER_IDS.free, "trial_started", { at: at(4) });

  const r = await trialFunnel({ DB: db }, { days: 30, now });
  assert.deepEqual(
    { ...r.total, rates: undefined },
    { connected: 3, siteLive: 2, paywall: 2, checkout: 1, trialStarted: 2, paid: 1, trialCancelled: 1, rates: undefined }
  );
  assert.deepEqual(r.total.rates, { siteLive: 0.667, paywall: 1, trialStarted: 1, paid: 0.5 });
  assert.deepEqual(
    r.byRef.map((x) => [x.ref, x.connected, x.siteLive, x.trialStarted, x.paid]),
    [
      ["?ref=mcp-so", 2, 1, 1, 1],
      ["(no ref)", 1, 1, 1, 0]
    ]
  );
  assert.deepEqual(
    r.byClient.map((x) => [x.client, x.connected, x.trialCancelled]),
    [
      ["ChatGPT", 1, 1],
      ["Claude", 1, 0],
      ["Claude Code", 1, 0]
    ]
  );
  assert.deepEqual(r.medianHours, { connectedToSiteLive: 3, siteLiveToPaywall: 4, paywallToTrial: 6, connectedToTrial: 13, trialToPaid: 72 });
  assert.deepEqual(r.paywalls, [
    { feature: "own_domain", founders: 2, hits: 2, trialAfter: 2 },
    { feature: "database", founders: 1, hits: 1, trialAfter: 1 },
    { feature: "payments", founders: 1, hits: 1, trialAfter: 1 }
  ]);
  assert.deepEqual(r.trials, { started: 3, paid: 1, cancelled: 1, open: 1, endedUnpaid: 0 });
  assert.equal(median([]), null);
  assert.equal(median([3, 1, 2, 10]), 2.5);
});

await test("backfillTrialFunnel: paid from revenue_event, trials and ends from Stripe's subscriptions, the first live app from the DOs; twice changes nothing", async () => {
  const main = mainDb();
  const db = d1(main);
  const now = Date.parse("2026-12-06T12:00:00Z");
  const s = (iso: string) => Date.parse(iso) / 1000;
  main.prepare(`INSERT INTO user_billing (user_id, stripe_customer_id, subscription_status, stripe_subscription_id) VALUES ('u1', 'cus_1', 'cancelled', NULL), ('u2', 'cus_2', 'active', 'sub_2'), ('u3', 'cus_3', 'active', 'sub_3')`).run();
  main.prepare(`INSERT INTO revenue_event (id, created_at, user_id, amount_usd, kind) VALUES ('in_1', '2026-11-20T00:00:00.000Z', 'u3', 50, 'subscription'), ('in_2', '2026-12-20T00:00:00.000Z', 'u3', 50, 'subscription'), ('in_0', '2026-11-01T00:00:00.000Z', 'u2', 0, 'subscription')`).run();
  main.prepare(`INSERT INTO "company" (id, user_id, created_at) VALUES ('c1', 'u1', '2026-11-01'), ('c2', 'u2', '2026-11-02'), ('c3', 'u3', '2026-11-03'), ('c4', 'u4', '2026-11-04')`).run();
  const subscriptions = [
    { id: "sub_1", customer: "cus_1", status: "canceled", created: s("2026-11-10T00:00:00Z"), trial_start: s("2026-11-10T00:00:00Z"), trial_end: s("2026-11-13T00:00:00Z"), canceled_at: s("2026-11-11T00:00:00Z"), ended_at: s("2026-11-13T00:00:00Z") },
    { id: "sub_2", customer: "cus_2", status: "trialing", created: s("2026-12-05T00:00:00Z"), trial_start: s("2026-12-05T00:00:00Z"), trial_end: s("2026-12-08T00:00:00Z"), canceled_at: null, ended_at: null },
    { id: "sub_3", customer: "cus_3", status: "active", created: s("2026-11-17T00:00:00Z"), trial_start: s("2026-11-17T00:00:00Z"), trial_end: s("2026-11-20T00:00:00Z"), canceled_at: null, ended_at: null },
    { id: "sub_x", customer: "cus_other", status: "active", created: 1, trial_start: 1, trial_end: 2, canceled_at: null, ended_at: null }
  ];
  const LIVE: Record<string, string | null | "boom"> = { c1: "2026-11-02T00:00:00.000Z", c2: null, c3: "2026-11-04T00:00:00.000Z", c4: "boom" };
  const liveAt = async (id: string) => {
    if (LIVE[id] === "boom") throw new Error("DO unreachable");
    return LIVE[id] as string | null;
  };
  const r = await backfillTrialFunnel({ DB: db }, { subscriptions, liveAt, now });
  assert.deepEqual(r, { paid: 1, subscriptions: 3, trialsStarted: 3, cancelled: 1, trialEnds: 1, siteLive: 2, companiesRead: 3, companiesUnread: 1, next: null });
  const rows = () => main.prepare(`SELECT user_id, kind, first_at, hits FROM funnel_event ORDER BY user_id, kind`).all().map((x) => ({ ...x }));
  const first = rows();
  assert.deepEqual(first, [
    { user_id: "u1", kind: "cancelled", first_at: "2026-11-13T00:00:00.000Z", hits: 1 },
    { user_id: "u1", kind: "site_live", first_at: "2026-11-02T00:00:00.000Z", hits: 1 },
    { user_id: "u1", kind: "trial_started", first_at: "2026-11-10T00:00:00.000Z", hits: 1 },
    { user_id: "u2", kind: "trial_started", first_at: "2026-12-05T00:00:00.000Z", hits: 1 },
    { user_id: "u3", kind: "paid", first_at: "2026-11-20T00:00:00.000Z", hits: 1 },
    { user_id: "u3", kind: "site_live", first_at: "2026-11-04T00:00:00.000Z", hits: 1 },
    { user_id: "u3", kind: "trial_started", first_at: "2026-11-17T00:00:00.000Z", hits: 1 }
  ]);
  assert.equal((main.prepare(`SELECT trial_ends_at FROM user_billing WHERE user_id = 'u2'`).get() as any).trial_ends_at, "2026-12-08T00:00:00.000Z");
  await backfillTrialFunnel({ DB: db }, { subscriptions, liveAt, now });
  assert.deepEqual(rows(), first, "a second run changes nothing");
  // Stripe not read: the rest still runs
  assert.equal((await backfillTrialFunnel({ DB: db }, { subscriptions: null, liveAt, now })).subscriptions, 0);
  // Many companies never live: read a few at a time, going on from next (no stall on the first ones)
  for (let i = 0; i < 5; i++) main.prepare(`INSERT INTO "company" (id, user_id, created_at) VALUES (?, ?, '2026-11-10')`).run(`n${i}`, `un${i}`);
  const read: string[] = [];
  const quiet = async (id: string) => (read.push(id), null);
  let page = await backfillTrialFunnel({ DB: db }, { subscriptions: null, liveAt: quiet, maxCompanies: 2, now });
  const seen = [...read];
  while (page.next) page = await backfillTrialFunnel({ DB: db }, { subscriptions: null, liveAt: quiet, maxCompanies: 2, now, after: page.next });
  assert.deepEqual(seen, ["c2", "c4"], "the first page");
  assert.deepEqual(read, ["c2", "c4", "n0", "n1", "n2", "n3", "n4"], "every company once, in order");
});

// ---------- Sign-ups on static sites ----------

const signup = (email: string): StaticSignup => ({ email, name: null, message: null, fields: {}, page: "/", ref: null });

await test("storeStaticSignup: 5 a visitor a day, 50 a day and 500 in all on the free plan (500 and 5,000 paid), a repeat not counted, the next day again", () => {
  const sql = sqlShim(new DatabaseSync(":memory:"));
  const day1 = new Date("2026-12-06T10:00:00Z");
  for (let i = 0; i < 5; i++) assert.deepEqual(storeStaticSignup(sql, "site", "production", "free", signup(`a${i}@x.co`), "v1", day1), { ok: true, added: true });
  assert.deepEqual(storeStaticSignup(sql, "site", "production", "free", signup("a0@x.co"), "v1", day1), { ok: true, added: false }, "a repeat: thanked, not counted");
  assert.equal(storeStaticSignup(sql, "site", "production", "free", signup("a5@x.co"), "v1", day1).ok, false);
  for (let i = 5; i < 50; i++) assert.equal(storeStaticSignup(sql, "site", "production", "free", signup(`b${i}@x.co`), "v" + i, day1).ok, true, String(i));
  const full = storeStaticSignup(sql, "site", "production", "free", signup("c@x.co"), "vc", day1);
  assert.deepEqual(full, { ok: false, error: "Too many sign-ups today, please try again tomorrow.", status: 429 });
  assert.equal(storeStaticSignup(sql, "site", "production", "paid", signup("c@x.co"), "vc", day1).ok, true, "a paid plan's day holds 500");
  // The total: 500 on the free plan
  for (let d = 2; d <= 11; d++) {
    const day = new Date(`2026-12-${String(5 + d).padStart(2, "0")}T10:00:00Z`);
    for (let i = 0; i < 50 && readStaticSignups(sql, "site", "production").total < STATIC_SIGNUP_LIMITS.total.free; i++) {
      storeStaticSignup(sql, "site", "production", "free", signup(`d${d}-${i}@x.co`), `v${d}-${i}`, day);
    }
  }
  assert.equal(readStaticSignups(sql, "site", "production").total, 500);
  const capped = storeStaticSignup(sql, "site", "production", "free", signup("late@x.co"), "vl", new Date("2026-12-20T10:00:00Z"));
  assert.deepEqual(capped, { ok: false, error: "Sign-ups are closed for now. Please try again later.", status: 507 });
  assert.equal(readStaticSignups(sql, "site", "production", 3).rows.length, 3);
  // The preview's test sign-ups don't count toward the caps; at most 100 kept
  assert.equal(storeStaticSignup(sql, "site", "preview", "free", signup("t0@x.co"), "vt0", new Date("2026-12-20T10:00:00Z")).ok, true);
  for (let i = 1; i < 100; i++) storeStaticSignup(sql, "site", "preview", "free", signup(`t${i}@x.co`), `vt${i}`, new Date("2026-12-20T10:00:00Z"));
  assert.equal(readStaticSignups(sql, "site", "preview").total, 100);
  assert.equal(storeStaticSignup(sql, "site", "preview", "free", signup("t100@x.co"), "vtx", new Date("2026-12-20T10:00:00Z")).ok, false);
});

await test("visitorNet: an IPv6 visitor by its /64, IPv4 as it is", () => {
  assert.equal(visitorNet("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), "2001:db8:1:2::/64");
  assert.equal(visitorNet("2001:db8:1:2::1"), "2001:db8:1:2::/64");
  assert.equal(visitorNet("2001:DB8:0001:0002:ffff::"), "2001:db8:1:2::/64");
  assert.equal(visitorNet("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(visitorNet("198.51.100.7"), "198.51.100.7");
});

await test("handleStaticSignup: with our widget on the host every live sign-up passes Turnstile (once: the newsletter box goes straight to the list); own domains and previews without; 4 KB of extra fields", async () => {
  const stored: StaticSignup[] = [];
  const tokens: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    if (String(url).includes("turnstile")) {
      const token = new URLSearchParams(String(init?.body || "")).get("response") || "";
      tokens.push(token);
      // A token works once (Cloudflare: timeout-or-duplicate)
      const ok = token === "good" && tokens.filter((t) => t === token).length === 1;
      return Response.json({ success: ok, hostname: "acme.openpolsia.app" });
    }
    return realFetch(url, init);
  }) as any;
  const subscribed: any[] = [];
  const env = {
    TURNSTILE_SITE_KEY: "k",
    TURNSTILE_SECRET_KEY: "s",
    BETTER_AUTH_SECRET: "x",
    // The company's list (newsletter.ts listSubscribe, in the company DO)
    COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ listSubscribe: async (app: string, appEnv: string, input: any) => (subscribed.push({ app, appEnv, ...input }), { ok: true, status: "pending" }) }) }
  } as any;
  const deps = (appEnv: "production" | "preview" = "production") => ({
    env,
    companyId: "c1",
    app: "site",
    appEnv,
    store: async (s: StaticSignup) => (stored.push(s), { ok: true as const, added: true })
  });
  const post = (body: string, host = "acme.openpolsia.app", appEnv: "production" | "preview" = "production") =>
    handleStaticSignup(new Request(`https://${host}/signup`, { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded" } }), deps(appEnv));
  try {
    const robot = await post("email=a%40x.co&cf-turnstile-response=bad");
    assert.equal(robot.status, 400);
    assert.match(await robot.text(), /I&#39;m not a robot|I'm not a robot/);
    assert.equal((await post("email=a%40x.co")).status, 400, "no token where our widget is on: refused (a bot can't fill the list)");
    assert.equal(stored.length, 0);
    // A good token, with the newsletter box: checked once, then straight to the list
    const nl = await post("email=c%40x.co&cf-turnstile-response=good&newsletter=yes&consent=News%20now%20and%20then&form=home");
    assert.equal(nl.status, 200);
    assert.match(await nl.text(), /Check your inbox and confirm your subscription/);
    assert.deepEqual(tokens.filter((t) => t === "good"), ["good"], "the token is verified once");
    assert.deepEqual(subscribed, [{ app: "site", appEnv: "production", email: "c@x.co", form: "home", page: null, ref: null, consent: "News now and then" }]);
    assert.equal(nl.headers.get("x-openpolsia-signup"), "1");
    // On an own domain the widget isn't ours; a preview (testAppWrite) has none
    const n = tokens.length;
    assert.equal((await post("email=b%40x.co", "www.acme.com")).status, 200);
    assert.equal((await post("email=p%40x.co", "site--preview-t--acme.openpolsia.app", "preview")).status, 200);
    assert.equal(tokens.length, n, "no check there");
    // Only the field kept as the name (or message) is left out of the others
    await post("business_name=Kites%20Ltd&name=Ann&last_name=Lee&email=n%40x.co&message=Hi&comments=Later&email_updates=no", "www.acme.com");
    assert.deepEqual([stored.at(-1)!.name, stored.at(-1)!.message, stored.at(-1)!.fields], ["Ann", "Hi", { business_name: "Kites Ltd", last_name: "Lee", comments: "Later", email_updates: "no" }]);
    await post("first_name=Ann&email=o%40x.co", "www.acme.com");
    assert.deepEqual([stored.at(-1)!.name, stored.at(-1)!.fields], ["Ann", {}]);
    // A second address (a friend's, the same one again) is never kept
    await post("email=q%40x.co&confirm_email=q%40x.co&friend=f%40x.co&city=Gouda", "www.acme.com");
    assert.deepEqual(stored.at(-1)!.fields, { city: "Gouda" });
    // At most 4 KB of extra fields
    const big = Array.from({ length: 20 }, (_, i) => `f${i}=${"x".repeat(400)}`).join("&");
    assert.equal((await post(`email=d%40x.co&${big}`, "www.acme.com")).status, 200);
    const fields = stored.at(-1)!.fields;
    assert.ok(JSON.stringify(fields).length <= STATIC_SIGNUP_LIMITS.fieldsBytes && Object.keys(fields).length >= 5, String(JSON.stringify(fields).length));
  } finally {
    globalThis.fetch = realFetch;
  }
});

await test("a free company's static site: testAppWrite on /signup saves the sign-up; queryAppDb lists them (untrusted markers), whatever the SQL; whoami counts them", async () => {
  const co = fakeCompany({ paid: false, companyId: "c7" });
  const ctx = mcpContext({ sql: co.sql, db: d1(mainDb()), apps: co.apps, companyId: "c7", companySlug: "acme", companyName: "Acme", paid: false }, { userId: "u7", grantId: "g7", client: "x" });
  try {
    co.write("apps/site/index.html", '<form method="post" action="/signup"><input name="email"></form>');
    assert.equal(textOf(await mcpRunTool(ctx, "deployApp", { app: "site" })).error, undefined);
    const w = textOf(await mcpRunTool(ctx, "testAppWrite", { app: "site", method: "POST", path: "/signup", contentType: "application/x-www-form-urlencoded", body: "email=test%40example.com&name=Test" }));
    assert.equal(w.status, 200, JSON.stringify(w));
    const q = textOf(await mcpRunTool(ctx, "queryAppDb", { app: "site", env: "preview", sql: "SELECT email FROM signups" }));
    assert.equal(q.total, 1);
    assert.equal(q.paywall, undefined);
    assert.match(q.rows[0].email, /UNTRUSTED/);
    assert.match(q.rows[0].email, /test@example\.com/);
    assert.equal(textOf(await mcpRunTool(ctx, "queryAppDb", { app: "site", env: "production", sql: "SELECT 1" })).error, "site isn't live, so it has no live database yet. Read its preview database with env \"preview\", or put it live first (promoteApp).");
    assert.equal(textOf(await mcpRunTool(ctx, "promoteApp", { app: "site" })).error, undefined);
    const who = textOf(await mcpRunTool(ctx, "whoami", {}));
    assert.equal(who.stage.signUps, 0, "the preview's test sign-up isn't a real one");
    // deleteSignups: by address, or before a time
    await mcpRunTool(ctx, "testAppWrite", { app: "site", method: "POST", path: "/signup", contentType: "application/x-www-form-urlencoded", body: "email=two%40example.com" });
    assert.match(textOf(await mcpRunTool(ctx, "deleteSignups", { app: "site", env: "preview" })).error, /Give emails, or before/);
    assert.deepEqual(textOf(await mcpRunTool(ctx, "deleteSignups", { app: "site", env: "preview", emails: ["TEST@example.com"] })), { deleted: 1, app: "site", env: "preview" });
    assert.equal(textOf(await mcpRunTool(ctx, "deleteSignups", { app: "site", env: "preview", before: "2999-01-01T00:00:00Z" })).deleted, 1);
    assert.equal(textOf(await mcpRunTool(ctx, "queryAppDb", { app: "site", env: "preview", sql: "SELECT 1" })).total, 0);
  } finally {
    co.cleanup?.();
  }
});

await test("sign-ups saved on the free plan stay listed after the upgrade to an app with its own database (queryAppDb savedWhileStatic, whoami); on Free a small worker's database is read, one that sends email is served as files (no paywall hit)", async () => {
  const co = fakeCompany({ paid: false, companyId: "c8" });
  const apps = co.apps as any;
  const ctx = (paid: boolean) => mcpContext({ sql: co.sql, db: d1(mainDb()), apps: co.apps, companyId: "c8", companySlug: "acme", companyName: "Acme", paid }, { userId: "u8", grantId: "g8", client: "x" });
  try {
    co.write("apps/site/index.html", '<form method="post" action="/signup"><input name="email"></form>');
    assert.equal(textOf(await mcpRunTool(ctx(false), "deployApp", { app: "site", goLive: true })).error, undefined);
    assert.equal((await apps.staticSignup("site", "production", signup("early@x.co"), "v1")).ok, true);
    // The upgrade: a database app with handleSignup
    apps.paidCache = { value: true, at: Date.now() };
    co.write("apps/site/index.js", 'import { DurableObject } from "cloudflare:workers";\nimport { serveFiles, isSignup, handleSignup } from "./__openpolsia.js";\nexport class App extends DurableObject { async fetch(request) { if (isSignup(request)) return handleSignup(request, this.ctx.storage.sql); return serveFiles(request); } }');
    assert.equal(textOf(await mcpRunTool(ctx(true), "deployApp", { app: "site", goLive: true })).error, undefined);
    const q = textOf(await mcpRunTool(ctx(true), "queryAppDb", { app: "site", env: "production", sql: "SELECT COUNT(*) AS n FROM sqlite_master" }));
    assert.equal(q.savedWhileStatic.total, 1, JSON.stringify(q).slice(0, 300));
    assert.match(q.savedWhileStatic.rows[0].email, /UNTRUSTED[\s\S]*early@x\.co/);
    assert.equal((await co.apps.signupSummary("site"))?.total, 1, "whoami counts them");
    // Back on Free: a small worker app runs free, its own database is read
    apps.paidCache = { value: false, at: Date.now() };
    const free = textOf(await mcpRunTool(ctx(false), "queryAppDb", { app: "site", env: "production", sql: "SELECT 1 AS one" }));
    assert.equal(free.paywall, undefined, JSON.stringify(free).slice(0, 300));
    assert.deepEqual(free.rows, [{ one: 1 }]);
    assert.equal(free.savedWhileStatic.total, 1);
    // One that sends email waits for the card: served as files, the saved sign-ups listed, no paywall
    apps.paidCache = { value: true, at: Date.now() };
    co.write("apps/site/openpolsia.json", '{"email": true}');
    assert.equal(textOf(await mcpRunTool(ctx(true), "deployApp", { app: "site", goLive: true })).error, undefined);
    apps.paidCache = { value: false, at: Date.now() };
    const paused = textOf(await mcpRunTool(ctx(false), "queryAppDb", { app: "site", env: "production", sql: "SELECT 1" }));
    assert.equal(paused.total, 1);
    assert.equal(paused.paywall, undefined);
    assert.match(paused.note, /it uses email \("email"\), which needs a saved card with a monthly top-up or auto-recharge/);
  } finally {
    co.cleanup?.();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
