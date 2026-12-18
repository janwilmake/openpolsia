// Tests for crons of worker apps (src/app-crons.ts, the scheduled operation
// of both wrappers in src/app-runtime.ts, CompanyApps in src/apps.ts, the
// runners in src/app-cron-runner.ts): cron parsing and next times (UTC, no
// DST), the minimum interval, the checks of openpolsia.json and deployApp,
// the live schedule following promote / rollback / delete / turning off,
// due runs with catch-up once, gating, overlap (3 at once, in slots), the
// time limit (15 minutes; tests shorten it with cronTimeoutMs), the company
// DO only handing runs over (a long run holds up nothing), a runner
// restarting midway, runs with no result, the daily cap, run records and
// log lines, runAppCron (its answer after cronAnswerMs) and listApps, and
// the alarm merging crons with tasks. The wrappers really run (Node imports
// the generated modules); the Worker Loader, facets, SQLite and the
// runners' alarms are fakes (scripts/app-fakes.ts), not workerd, and the
// company DO itself (D1 gating, its storage alarm) isn't run here:
// alarmWithCrons gets a fake host, or one on CompanyApps.
// Run: npm run check:app-crons (scripts/check.mjs bundles it).
import assert from "node:assert/strict";
import {
  parseCron,
  nextCronTime,
  parseCrons,
  hasScheduledHandler,
  earlierAlarm,
  alarmWithCrons,
  CRON_LIMITS
} from "../src/capabilities/hosting/app-crons";
import { parseAppSettings } from "../src/capabilities/hosting/apps";
import { appTools } from "../src/capabilities/hosting/apps-tools";
import { saveSecret, appSecretLevels } from "../src/platform/secrets";
import { readAppLogs } from "../src/capabilities/hosting/app-logs";
import { CRON_RUNNER } from "../src/capabilities/hosting/app-cron-runner";
import { RUNTIMES } from "../src/capabilities/hosting/runtimes/index";
import { fakeCompany, deleteForGood } from "./app-fakes";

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

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const P = (expr: string) => {
  const c = parseCron(expr);
  assert.ok(!("error" in c), JSON.stringify(c));
  return c as Exclude<ReturnType<typeof parseCron>, { error: string }>;
};
const next = (expr: string, from: string) => iso(nextCronTime(P(expr), Date.parse(from)));

// ---------- Cron expressions ----------

await test("parseCron: numbers, names, lists, ranges, steps, 7 = Sunday, macros", () => {
  const c = P("0,30 9-17/4 1,15 JAN-mar mon-FRI");
  assert.deepEqual(c.minutes, [0, 30]);
  assert.deepEqual(c.hours, [9, 13, 17]);
  assert.deepEqual([...c.days].sort((a, b) => a - b), [1, 15]);
  assert.deepEqual([...c.months].sort((a, b) => a - b), [1, 2, 3]);
  assert.deepEqual([...c.weekdays].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  assert.deepEqual([...P("0 0 * * 7").weekdays], [0]);
  assert.deepEqual([...P("0 0 * * 5-7").weekdays].sort(), [0, 5, 6]);
  assert.deepEqual(P("*/15 * * * *").minutes, [0, 15, 30, 45]);
  assert.deepEqual(P("5/20 * * * *").minutes, [5, 25, 45]);
  assert.deepEqual(P("@daily").minutes, [0]);
  assert.deepEqual(P("@weekly").weekdays, new Set([0]));
  assert.deepEqual(P("  0   9 * *   1 ").hours, [9]);
});

await test("parseCron: clear errors", () => {
  const err = (x: string) => {
    const c = parseCron(x);
    assert.ok("error" in c, x);
    return (c as { error: string }).error;
  };
  assert.match(err("0 9 * *"), /4 fields; a schedule has 5: minute hour day-of-month month day-of-week/);
  assert.match(err("0 0 9 * * 1"), /6 fields/);
  assert.match(err("60 * * * *"), /60 is out of range for the minute \(0-59\)/);
  assert.match(err("0 24 * * *"), /hour/);
  assert.match(err("0 0 0 * *"), /day of month \(1-31\)/);
  assert.match(err("0 0 L * *"), /L, W, # or \?/);
  assert.match(err("0 0 * * 1#2"), /L, W, # or \?/);
  assert.match(err("0 0 ? * MON"), /L, W, # or \?/);
  assert.match(err("0 0 * * FUNDAY"), /isn't a valid day of week/);
  assert.match(err("0 17-9 * * *"), /runs backwards/);
  assert.match(err("*/0 * * * *"), /step of 0/);
  assert.match(err("@every5m"), /isn't known/);
  assert.match(err(""), /empty/);
  // Names that contain L or W are fine
  assert.ok(!("error" in parseCron("0 0 * JUL WED")));
});

await test("nextCronTime: UTC, strictly after, across days, months and years", () => {
  // 2026-11-29 is a Sunday
  assert.equal(next("0 9 * * 1", "2026-11-29T12:00:00Z"), "2026-11-30T09:00:00.000Z");
  assert.equal(next("0 9 * * 1", "2026-11-30T09:00:00Z"), "2026-12-07T09:00:00.000Z", "strictly after");
  assert.equal(next("0 9 * * 1", "2026-11-30T08:59:59.999Z"), "2026-11-30T09:00:00.000Z");
  assert.equal(next("*/15 * * * *", "2026-11-30T10:07:30Z"), "2026-11-30T10:15:00.000Z");
  assert.equal(next("30 23 31 12 *", "2026-12-31T23:31:00Z"), "2027-12-31T23:30:00.000Z");
  assert.equal(next("0 0 29 2 *", "2026-03-01T00:00:00Z"), "2028-02-29T00:00:00.000Z", "leap day");
  assert.equal(nextCronTime(P("0 0 31 2 *"), Date.parse("2026-01-01T00:00:00Z")), null, "never");
  assert.equal(next("0 0 1 * *", "2026-11-30T10:00:00Z"), "2026-12-01T00:00:00.000Z");
  assert.equal(next("15 10 * * SUN", "2026-11-30T10:00:00Z"), "2026-12-06T10:15:00.000Z");
  assert.equal(next("15 10 * * 7", "2026-11-30T10:00:00Z"), "2026-12-06T10:15:00.000Z", "7 is Sunday too");
});

await test("nextCronTime: day of month and day of week both set match either (Vixie); with * both", () => {
  // The 13th, or any Friday: from Tue 2026-12-01 the first is Fri 12-04
  assert.equal(next("0 0 13 * 5", "2026-12-01T00:00:00Z"), "2026-12-04T00:00:00.000Z");
  assert.equal(next("0 0 13 * 5", "2026-12-12T00:00:00Z"), "2026-12-13T00:00:00.000Z");
  // */2 in the day field counts as "*": odd days that are also Mondays
  assert.equal(next("0 0 */2 * 1", "2026-11-30T00:00:00Z"), "2026-12-07T00:00:00.000Z");
});

await test("nextCronTime: no daylight saving time (UTC): hourly stays 60 minutes across DST dates", () => {
  for (const day of ["2026-03-29T00:00:00Z", "2026-10-25T00:00:00Z", "2026-03-08T05:00:00Z", "2026-11-01T05:00:00Z"]) {
    let t = Date.parse(day);
    const c = P("0 * * * *");
    for (let i = 0; i < 6; i++) {
      const n = nextCronTime(c, t)!;
      if (i) assert.equal(n - t, 3600_000, `${day} step ${i}`);
      t = n;
    }
    assert.equal(next("30 2 * * *", day.slice(0, 10) + "T00:00:00Z"), day.slice(0, 10) + "T02:30:00.000Z", "02:30 UTC exists every day");
  }
});

// ---------- openpolsia.json ----------

await test("parseCrons: valid lists, and clear errors for everything else", () => {
  assert.deepEqual(parseCrons(undefined), []);
  assert.deepEqual(parseCrons([{ name: "newsletter", schedule: " 0  9 * * 1 " }]), [{ name: "newsletter", schedule: "0 9 * * 1" }]);
  const err = (x: unknown) => {
    const r = parseCrons(x);
    assert.ok("error" in r, JSON.stringify(x));
    return (r as { error: string }).error;
  };
  assert.match(err({ name: "x" }), /must be a list/);
  assert.match(err(Array.from({ length: 1001 }, (_, i) => ({ name: "c" + i, schedule: "0 * * * *" }))), /1001 crons; at most 1000 per company/);
  assert.equal(parseCrons(Array.from({ length: 1000 }, (_, i) => ({ name: "c" + i, schedule: "0 * * * *" }))).length, 1000, "Cloudflare Paid's 1,000");
  assert.match(err([{ name: "a", schedule: "0 * * * *" }, { name: "a", schedule: "30 * * * *" }]), /two crons are named "a"/);
  assert.match(err([{ name: "News Letter", schedule: "0 * * * *" }]), /cron name "News Letter" isn't valid: lowercase letters, digits and -/);
  assert.match(err([{ name: "x".repeat(41), schedule: "0 * * * *" }]), /at most 40 characters/);
  assert.match(err([{ name: "a", schedule: "0 * * * *", tz: "Europe/Amsterdam" }]), /unknown keys \(tz\)/);
  assert.match(err([{ name: "a" }]), /needs a schedule/);
  assert.match(err(["0 * * * *"]), /is an object with a name and a schedule/);
  // Every minute, as on Cloudflare
  assert.deepEqual(parseCrons([{ name: "tick", schedule: "* * * * *" }, { name: "five", schedule: "*/5 * * * *" }]), [{ name: "tick", schedule: "* * * * *" }, { name: "five", schedule: "*/5 * * * *" }]);
  assert.match(err([{ name: "a", schedule: "0 0 30 2 *" }]), /never runs/);
  assert.match(err([{ name: "a", schedule: "0 9 * *" }]), /the cron "a": "0 9 \* \*" has 4 fields/);
});

await test("openpolsia.json: secrets and crons together; other keys refused", () => {
  const s = parseAppSettings('{"secrets": ["RESEND_KEY"], "crons": [{"name": "newsletter", "schedule": "0 9 * * 1"}]}');
  assert.deepEqual(s, { secrets: ["RESEND_KEY"], crons: [{ name: "newsletter", schedule: "0 9 * * 1" }] });
  assert.deepEqual(parseAppSettings('{"secrets": []}'), { secrets: [], crons: [] });
  const bad = parseAppSettings('{"cron": []}') as { error: string };
  assert.match(bad.error, /unknown keys \(cron\); only "secrets", "crons", "stripe", "email", "ai", "browser", "auth", "meet", "sitemap", "phone", "places", "domains", "assets", "objects", "vars", "kv", "d1", "cache", "limits", "redirect", "block", "redirects" and "entry" are read/);
});

await test("hasScheduledHandler: method, property, shorthand; not just the word", () => {
  const f = (content: string) => hasScheduledHandler([{ path: "index.js", content }]);
  assert.ok(f("export default { async fetch() {}, async scheduled(event, env) {} }"));
  assert.ok(f("export default { fetch, scheduled: run }"));
  assert.ok(f("export default { fetch, scheduled }"));
  assert.ok(f("export class App extends DurableObject { async scheduled (event) {} }"));
  assert.ok(!f("export default { async fetch() { return new Response('scheduled for later') } }"));
  assert.ok(!f("if (x.scheduled === 1) {}"));
  assert.ok(!hasScheduledHandler([{ path: "notes.txt", content: "scheduled()" }]));
});

// ---------- Apps with crons (fakes) ----------

const PLAIN = `export default {
  async fetch() { return new Response("hi"); },
  async scheduled(event, env, ctx) {
    console.log("event " + JSON.stringify({ name: event.name, cron: event.cron, t: event.scheduledTime, ctx: typeof ctx.waitUntil, key: typeof env.MAIL_KEY }));
    if (event.name === "boom") throw new Error("the newsletter broke");
    if (event.name === "slow") await new Promise((r) => setTimeout(r, 150));
  }
};
`;
const CLASS_APP = `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  async fetch(request) {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS ticks (id INTEGER PRIMARY KEY, name TEXT, t INTEGER)");
    return Response.json(this.ctx.storage.sql.exec("SELECT * FROM ticks ORDER BY id").toArray());
  }
  async scheduled(event) {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS ticks (id INTEGER PRIMARY KEY, name TEXT, t INTEGER)");
    this.ctx.storage.sql.exec("INSERT INTO ticks (name, t) VALUES (?, ?)", event.name, event.scheduledTime);
    console.log("tick", event.name);
    if (event.name === "hang") await new Promise(() => {});
  }
}
`;
const settings = (crons: { name: string; schedule: string }[], secrets: string[] = []) => JSON.stringify({ secrets, crons });

/** The time limits hold whatever the wrapper does: the current runtime
 *  stops a run at the deadline the runner sends; DEAF ignores it, so the
 *  runner stops the run itself. */
const DEAF = "rDeaf";
const DEADLINE = "const limit = Number(body.timeoutMs) > 0 ? Number(body.timeoutMs) : 0;";
const kept = RUNTIMES.builds[RUNTIMES.current];
const CRON_BUILDS = {
  ...RUNTIMES.builds,
  [DEAF]: {
    ...kept,
    wrapperSource: (o: Parameters<typeof kept.wrapperSource>[0]) => {
      const js = kept.wrapperSource(o);
      assert.ok(js.includes(DEADLINE), "the wrapper reads the deadline as DEAF expects");
      return js.replace(DEADLINE, "const limit = 0;");
    }
  }
};
const CRON_TEST_RUNTIMES = [DEAF, RUNTIMES.current];

async function setup(opts: { index?: string; crons?: { name: string; schedule: string }[]; live?: boolean; secrets?: string[]; runtime?: string; file?: string; extra?: Record<string, unknown> } = {}) {
  const c = fakeCompany(opts.runtime ? { runtimes: { ...RUNTIMES, builds: CRON_BUILDS, current: opts.runtime } } : {});
  let cronChanges = 0;
  (c.apps as any).o.onCronsChanged = () => cronChanges++;
  if (opts.secrets) for (const n of opts.secrets) await saveSecret(c.sql, "test-auth-secret", "c1", { name: n, value: "secret-value-" + n.toLowerCase() + "-123456" });
  c.write("apps/news/index.js", opts.index ?? PLAIN);
  const own = settings(opts.crons ?? [{ name: "newsletter", schedule: "0 9 * * 1" }], opts.secrets);
  c.write(`apps/news/${opts.file || "openpolsia.json"}`, opts.extra ? JSON.stringify({ ...JSON.parse(own), ...opts.extra }) : own);
  const out = await c.apps.deploy({ name: "news", goLive: opts.live !== false }, "acme");
  assert.ok(!out.error, String(out.error));
  const tools = appTools(c.apps, () => "acme") as any;
  const cronRow = (name = "newsletter") => c.sql.exec("SELECT * FROM app_cron WHERE app = 'news' AND name = ?", name).toArray()[0] as any;
  const runs = () => c.sql.exec("SELECT * FROM app_cron_run WHERE app = 'news' ORDER BY started_at").toArray() as any[];
  const logs = (env: "preview" | "production" = "production") => {
    c.apps.flushLogs();
    return readAppLogs(c.sql, { app: "news", env, limit: 200 }).map((l) => `${l.level} ${l.text}`);
  };
  const lastError = () => (c.sql.exec("SELECT last_error, last_error_env FROM app WHERE name = 'news'").toArray()[0] as any);
  return { ...c, out, tools, cronRow, runs, logs, lastError, cronChanges: () => cronChanges };
}

await test("deployApp: crons need a worker app and a scheduled handler (static check)", async () => {
  const c = fakeCompany();
  try {
    c.write("apps/site2/index.html", "<h1>x</h1>");
    c.write("apps/site2/openpolsia.json", settings([{ name: "a", schedule: "0 * * * *" }]));
    assert.match(String((await c.apps.deploy({ name: "site2" }, "acme")).error), /lists crons, but only worker apps \(index\.js\) run code/);
    c.write("apps/plain/index.js", "export default { async fetch() { return new Response('x'); } };");
    c.write("apps/plain/openpolsia.json", settings([{ name: "a", schedule: "0 * * * *" }]));
    assert.match(String((await c.apps.deploy({ name: "plain" }, "acme")).error), /lists crons \(a\), but the code has no scheduled handler\. Add `async scheduled\(event, env, ctx\)/);
    c.write("apps/db/index.js", 'import { DurableObject } from "cloudflare:workers";\nexport class App extends DurableObject { async fetch() { return new Response("x"); } }');
    c.write("apps/db/openpolsia.json", settings([{ name: "a", schedule: "0 * * * *" }]));
    assert.match(String((await c.apps.deploy({ name: "db" }, "acme")).error), /Add a method `async scheduled\(event\) \{ \.\.\. \}` to class App/);
    // A handler in another module of the app counts
    c.write("apps/plain/jobs.js", "export async function scheduled(event) {}");
    c.write("apps/plain/index.js", "import { scheduled } from './jobs.js';\nexport default { async fetch() { return new Response('x'); }, scheduled };");
    c.write("apps/plain/openpolsia.json", settings([{ name: "a", schedule: "0 * * * *" }]));
    const ok = await c.apps.deploy({ name: "plain" }, "acme");
    assert.ok(!ok.error, String(ok.error));
    assert.deepEqual(ok.crons, [{ name: "a", schedule: "0 * * * *" }]);
    assert.match(String(ok.cronsNote), /live version only.*runAppCron/);
  } finally {
    c.cleanup();
  }
});

await test("every minute: \"* * * * *\" runs on each minute's tick, the next time always the next whole minute (no backlog after a gap)", async () => {
  const c = await setup({ crons: [{ name: "tick", schedule: "* * * * *" }] });
  try {
    const t0 = c.cronRow("tick").next_at;
    assert.equal(t0 % 60_000, 0);
    for (let i = 0; i < 3; i++) await c.apps.runDueCrons(async () => true, t0 + i * 60_000 + 500);
    assert.equal(c.runs().length, 3, "three minutes, three runs");
    assert.equal(c.cronRow("tick").next_at, t0 + 3 * 60_000);
    // The DO was down ten minutes: one run, then on from now
    await c.apps.runDueCrons(async () => true, t0 + 13 * 60_000 + 500);
    assert.equal(c.runs().length, 4);
    assert.equal(c.cronRow("tick").next_at, t0 + 14 * 60_000);
  } finally {
    c.cleanup();
  }
});

await test("many due at once: every one runs, at most CRON_LIMITS.parallel handed over together", async () => {
  const crons = Array.from({ length: 60 }, (_, i) => ({ name: "c" + i, schedule: "* * * * *" }));
  const c = await setup({ crons, index: `export default { async fetch() { return new Response("x"); }, async scheduled() { await new Promise((r) => setTimeout(r, 20)); } };` });
  try {
    let going = 0;
    let most = 0;
    const real = (c.apps as any).dispatchCron.bind(c.apps);
    (c.apps as any).dispatchCron = async (...args: unknown[]) => {
      most = Math.max(most, ++going);
      try {
        return await real(...args);
      } finally {
        going--;
      }
    };
    const due = c.cronRow("c0").next_at;
    await c.apps.runDueCrons(async () => true, due + 500);
    assert.equal(c.runs().length, 60);
    assert.equal(most, CRON_LIMITS.parallel);
    assert.equal(c.sql.exec("SELECT COUNT(*) AS n FROM app_cron WHERE next_at = ?", due + 60_000).toArray()[0].n, 60, "all 60 moved on");
  } finally {
    c.cleanup();
  }
});

await test("a company has at most 1,000 live crons (Cloudflare Paid's per account): deploy refuses past it; a promote that would pass it schedules only what fits (logged)", async () => {
  const c = await setup();
  try {
    // Another app's 999 live crons (as promote leaves them)
    for (let i = 0; i < 999; i++) c.sql.exec("INSERT INTO app_cron (app, name, schedule, next_at) VALUES ('other', ?, '0 9 * * 1', ?)", "c" + i, Date.now() + 86400_000);
    c.write("apps/two/index.js", PLAIN);
    c.write("apps/two/openpolsia.json", settings([{ name: "a", schedule: "0 * * * *" }, { name: "b", schedule: "0 * * * *" }]));
    assert.match(String((await c.apps.deploy({ name: "two" }, "acme")).error), /the company's apps have 1000 scheduled crons; with this app's 2 that is over 1000/);
    // news's own live cron is replaced, not added
    c.write("apps/news/openpolsia.json", settings([{ name: "newsletter", schedule: "0 9 * * 1" }]));
    assert.ok(!(await c.apps.deploy({ name: "news" }, "acme")).error);
    // Filled up meanwhile: the promote schedules what fits
    c.sql.exec("DELETE FROM app_cron WHERE app = 'news'");
    c.sql.exec("INSERT INTO app_cron (app, name, schedule, next_at) VALUES ('other', 'c999', '0 9 * * 1', ?)", Date.now() + 86400_000);
    c.apps.syncCrons("news");
    assert.equal(c.cronRow(), undefined);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(c.logs().some((l) => /crons newsletter: not scheduled, the company has 1000 live crons/.test(l)));
  } finally {
    c.cleanup();
  }
});

await test("only the live version is scheduled: a preview deploy schedules nothing, promote does", async () => {
  const c = await setup({ live: false });
  try {
    assert.equal(c.cronRow(), undefined);
    assert.equal(c.apps.nextCronAt(), null);
    const before = Date.now();
    const p = c.apps.promote("news", "acme") as any;
    assert.equal(p.crons[0].name, "newsletter");
    const row = c.cronRow();
    assert.equal(row.schedule, "0 9 * * 1");
    assert.equal(row.next_at, nextCronTime(P("0 9 * * 1"), before) ?? -1);
    assert.equal(new Date(row.next_at).getUTCDay(), 1);
    assert.equal(c.apps.nextCronAt(), row.next_at);
    assert.equal(c.cronChanges(), 1, "the DO is told (its alarm may move earlier)");
    assert.equal(p.crons[0].nextRunAt, new Date(row.next_at).toISOString());
  } finally {
    c.cleanup();
  }
});

await test("promote keeps an unchanged cron's next time, reschedules a changed one, removes a dropped one; rollback restores", async () => {
  const c = await setup({ crons: [{ name: "newsletter", schedule: "0 9 * * 1" }, { name: "cleanup", schedule: "0 3 * * *" }] });
  try {
    // Pretend the next times were set earlier (so "kept" is visible)
    c.sql.exec("UPDATE app_cron SET next_at = 1234 WHERE app = 'news'");
    c.write("apps/news/openpolsia.json", settings([{ name: "newsletter", schedule: "0 9 * * 1" }, { name: "cleanup", schedule: "0 4 * * *" }, { name: "digest", schedule: "0 12 * * *" }]));
    await c.apps.deploy({ name: "news", goLive: true }, "acme");
    assert.equal(c.cronRow("newsletter").next_at, 1234, "unchanged: kept");
    assert.equal(new Date(c.cronRow("cleanup").next_at).getUTCHours(), 4, "changed: rescheduled");
    assert.ok(c.cronRow("digest"), "new: scheduled");
    c.write("apps/news/openpolsia.json", settings([{ name: "digest", schedule: "0 12 * * *" }]));
    // Live versions are ordered by created_at (milliseconds): two in the same
    // millisecond would leave rollback nothing earlier to go back to
    await new Promise((r) => setTimeout(r, 5));
    await c.apps.deploy({ name: "news", goLive: true }, "acme");
    assert.equal(c.cronRow("newsletter"), undefined, "removed from openpolsia.json: unscheduled");
    assert.equal(c.cronRow("cleanup"), undefined);
    c.apps.rollback("news", "acme");
    assert.ok(c.cronRow("newsletter") && c.cronRow("cleanup") && c.cronRow("digest"), "rollback brings the earlier live crons back");
    // Without openpolsia.json at all: no crons
    c.sql.exec("DELETE FROM document WHERE title = 'apps/news/openpolsia.json'");
    await c.apps.deploy({ name: "news", goLive: true }, "acme");
    assert.equal(c.sql.exec("SELECT COUNT(*) AS n FROM app_cron").toArray()[0].n, 0);
  } finally {
    c.cleanup();
  }
});

await test("deleting an app removes its schedule and runs", async () => {
  const c = await setup();
  try {
    await c.apps.runCronNow({ app: "news", name: "newsletter", env: "production" });
    assert.equal(c.runs().length, 1);
    const changes = c.cronChanges();
    await deleteForGood(c, "news");
    assert.ok(c.cronChanges() > changes, "the DO is told");
    assert.equal(c.sql.exec("SELECT COUNT(*) AS n FROM app_cron").toArray()[0].n, 0);
    assert.equal(c.sql.exec("SELECT COUNT(*) AS n FROM app_cron_run").toArray()[0].n, 0);
    assert.equal(c.apps.nextCronAt(), null);
  } finally {
    c.cleanup();
  }
});

await test("a due cron runs once in the live sandbox: event, env, ctx, log marker, record; next time from now", async () => {
  const c = await setup({ secrets: ["MAIL_KEY"] });
  try {
    const due = Date.parse("2026-11-30T09:00:00Z");
    c.sql.exec("UPDATE app_cron SET next_at = ? WHERE app = 'news'", due);
    const now = due + 2_000;
    let asked = 0;
    assert.equal(await c.apps.runDueCrons(async () => (asked++, true), now), "ok");
    assert.equal(asked, 1);
    const r = c.runs();
    assert.equal(r.length, 1);
    assert.equal(r[0].ok, 1);
    assert.equal(r[0].env, "production");
    assert.equal(r[0].scheduled_at, due);
    assert.equal(r[0].manual, 0);
    assert.ok(r[0].ms >= 0 && r[0].finished_at);
    assert.equal(c.cronRow().next_at, Date.parse("2026-12-07T09:00:00Z"));
    const lines = c.logs();
    const ev = lines.find((l) => l.startsWith("log cron newsletter: event "));
    assert.ok(ev, lines.join("\n"));
    assert.deepEqual(JSON.parse(ev!.slice("log cron newsletter: event ".length)), { name: "newsletter", cron: "0 9 * * 1", t: due, ctx: "function", key: "string" });
    assert.ok(!lines.some((l) => /cron newsletter: ran in/.test(l)), "a scheduled run that went fine is in its record, not a log line each time");
    assert.ok(!lines.some((l) => l.startsWith("request")), "no request line for the internal operation");
    // Nothing due anymore: no second run, no gating check
    assert.equal(await c.apps.runDueCrons(async () => (asked++, true), now + 1000), "ok");
    assert.equal(c.runs().length, 1);
    assert.equal(asked, 1);
    // The preview never runs on schedule
    assert.equal(c.logs("preview").length, 0);
  } finally {
    c.cleanup();
  }
});

await test("the monthly budget reached: due crons move to their next time without running (a line in the logs); a raised budget runs them again", async () => {
  const c = await setup();
  try {
    const due = Date.parse("2026-11-30T09:00:00Z");
    c.sql.exec("UPDATE app_cron SET next_at = ? WHERE app = 'news'", due);
    c.apps.usage.setCap(1);
    c.apps.usage.add("news", { rows_written: 2e6 });
    assert.equal(await c.apps.runDueCrons(async () => true, due + 1000), "ok");
    assert.equal(c.runs().length, 0, "not run");
    assert.equal(c.cronRow().next_at, Date.parse("2026-12-07T09:00:00Z"), "on to its next time");
    assert.ok(c.logs().some((l) => l === "warn cron newsletter: skipped, the company's monthly budget for apps is reached"));
    await c.apps.setBudget(10);
    c.sql.exec("UPDATE app_cron SET next_at = ? WHERE app = 'news'", due);
    await c.apps.runDueCrons(async () => true, due + 2000);
    assert.equal(c.runs().length, 1, "runs again");
  } finally {
    c.cleanup();
  }
});

await test("catch-up once: a cron missed for days runs one time, never a backlog", async () => {
  const c = await setup({ crons: [{ name: "newsletter", schedule: "0 * * * *" }] });
  try {
    const now = Date.parse("2026-11-30T10:20:00Z");
    c.sql.exec("UPDATE app_cron SET next_at = ? WHERE app = 'news'", now - 3 * 86400_000);
    await c.apps.runDueCrons(async () => true, now);
    await c.apps.runDueCrons(async () => true, now + 1);
    assert.equal(c.runs().length, 1);
    assert.equal(c.cronRow().next_at, Date.parse("2026-11-30T11:00:00Z"));
  } finally {
    c.cleanup();
  }
});

await test("gating: a company that may not run crons pauses them: no run, no alarm, no further checks", async () => {
  const c = await setup();
  try {
    const now = Date.now();
    const stale = now - 1000;
    c.sql.exec("UPDATE app_cron SET next_at = ? WHERE app = 'news'", stale);
    let asked = 0;
    assert.equal(await c.apps.runDueCrons(async () => (asked++, false), now), "ok");
    assert.equal(c.runs().length, 0, "nothing ran");
    assert.deepEqual(c.apps.cronPause(now), { reason: "plan", day: new Date(now).toISOString().slice(0, 10) });
    assert.equal(c.apps.nextCronAt(now), null, "no alarm for crons while paused");
    await c.apps.runDueCrons(async () => (asked++, true), now + 60_000);
    assert.equal(asked, 1, "while paused, a wake for a task doesn't look at crons (no D1 read)");
    assert.equal(c.runs().length, 0);
    const view = c.apps.list("acme").find((a) => a.name === "news")!.crons[0];
    assert.equal(view.paused, "plan");
    assert.equal(view.nextRunAt, null);
    // The plan is seen again: it resumes: from now, no catch-up of what was missed
    assert.equal(c.apps.resumeCrons(now), true);
    assert.equal(c.apps.cronPause(now), null);
    assert.ok(c.cronRow().next_at > now);
    assert.equal(c.apps.nextCronAt(now), c.cronRow().next_at);
    assert.equal(c.apps.resumeCrons(now), false, "nothing to resume");
  } finally {
    c.cleanup();
  }
});

await test("gating: paused crons resume on a changed schedule and when the plan is seen paid again", async () => {
  const c = await setup();
  try {
    const pause = async () => {
      c.sql.exec("UPDATE app_cron SET next_at = ? WHERE app = 'news'", Date.now() - 1000);
      await c.apps.runDueCrons(async () => false);
      assert.equal(c.apps.cronPause()?.reason, "plan");
    };
    await pause();
    c.write("apps/news/openpolsia.json", settings([{ name: "newsletter", schedule: "0 10 * * 1" }]));
    await c.apps.deploy({ name: "news", goLive: true }, "acme");
    assert.equal(c.apps.cronPause(), null, "promote with a changed schedule");
    await pause();
    // Free plan (no trial or subscription): runAppCron refuses; the card says why
    (c.apps as any).paidCache = { value: false, at: Date.now() };
    assert.match(String((await c.apps.runCronNow({ app: "news", name: "newsletter", env: "preview" })).error), /^Scheduled jobs need a saved card with a monthly top-up or auto-recharge\.$/);
    assert.equal(c.apps.list("acme").find((a) => a.name === "news")!.crons[0].paused, "plan");
    // Seen on a trial or subscription again: resumed, and the DO told
    const changes = c.cronChanges();
    (c.apps as any).paidCache = { value: false, at: 0 };
    assert.equal(await c.apps.tier(), "paid");
    assert.equal(c.apps.cronPause(), null);
    assert.equal(c.cronChanges(), changes + 1);
    // A new instance (nothing cached) that sees paid resumes too, once
    await pause();
    (c.apps as any).paidCache = null;
    await c.apps.tier();
    assert.equal(c.apps.cronPause(), null);
    (c.apps as any).paidCache = { value: true, at: 0 };
    const before = c.cronChanges();
    await c.apps.tier();
    assert.equal(c.cronChanges(), before, "paid before and after: nothing to do");
  } finally {
    c.cleanup();
  }
});

await test("gating: a failed plan check (D1) is retried: no pause, the due runs stay due", async () => {
  const c = await setup();
  try {
    const now = Date.now();
    c.sql.exec("UPDATE app_cron SET next_at = ? WHERE app = 'news'", now - 1000);
    assert.equal(await c.apps.runDueCrons(async () => { throw new Error("D1 down"); }, now), "retry");
    assert.equal(c.runs().length, 0);
    assert.equal(c.apps.cronPause(now), null);
    assert.equal(c.cronRow().next_at, now - 1000, "still due");
    assert.equal(await c.apps.runDueCrons(async () => true, now + 1), "ok");
    assert.equal(c.runs().length, 1, "runs once the check works");
  } finally {
    c.cleanup();
  }
});

await test("one look at a time: a second wake while the plan check runs gets the same result (no double run)", async () => {
  const c = await setup();
  try {
    const now = Date.now();
    c.sql.exec("UPDATE app_cron SET next_at = ? WHERE app = 'news'", now - 1000);
    let release!: (v: boolean) => void;
    const slow = new Promise<boolean>((r) => (release = r));
    let asked = 0;
    const a = c.apps.runDueCrons(() => (asked++, slow), now);
    const b = c.apps.runDueCrons(async () => (asked++, true), now);
    release(true);
    assert.deepEqual(await Promise.all([a, b]), ["ok", "ok"]);
    assert.equal(asked, 1);
    assert.equal(c.runs().length, 1);
  } finally {
    c.cleanup();
  }
});

await test("turned-off apps aren't due; turned back on they start at their next time", async () => {
  const c = await setup();
  try {
    const now = Date.now();
    c.sql.exec("UPDATE app_cron SET next_at = ? WHERE app = 'news'", now - 1000);
    c.apps.setDisabled("news", true, "test");
    assert.equal(c.apps.nextCronAt(), null);
    assert.equal(await c.apps.runDueCrons(async () => true, now), "ok");
    assert.equal(c.runs().length, 0);
    const view = c.apps.list("acme").find((a) => a.name === "news")!.crons[0];
    assert.equal(view.nextRunAt, null);
    assert.equal(view.paused, "off");
    assert.match(String((await c.apps.runCronNow({ app: "news", name: "newsletter", env: "production" })).error), /turned off/);
    c.apps.setDisabled("news", false);
    assert.ok(c.cronRow().next_at > now);
    assert.equal(c.apps.nextCronAt(), c.cronRow().next_at);
  } finally {
    c.cleanup();
  }
});

await test("openpolsia.json is read leniently at run time: an entry that no longer passes never drops the secrets", async () => {
  const c = await setup({ secrets: ["MAIL_KEY"], crons: [{ name: "newsletter", schedule: "0 9 * * 1" }] });
  try {
    // As if the rules got stricter after this version was deployed
    const v = (c.sql.exec("SELECT production_version FROM app WHERE name = 'news'").toArray()[0] as any).production_version;
    const src = (c.sql.exec("SELECT source_version FROM app_version WHERE id = ?", v).toArray()[0] as any).source_version;
    c.sql.exec(
      "UPDATE app_file SET content = ? WHERE version_id = ? AND path = 'openpolsia.json'",
      JSON.stringify({ secrets: ["MAIL_KEY"], crons: [{ name: "newsletter", schedule: "0 9 * * 1" }, { name: "often", schedule: "0 9 * * 1 *" }, { name: "BAD" }] }),
      src
    );
    assert.equal("error" in parseAppSettings(JSON.stringify({ crons: [{ name: "often", schedule: "0 9 * * 1 *" }] })), true, "deploy stays strict");
    const out = await c.apps.runCronNow({ app: "news", name: "newsletter", env: "production" });
    assert.equal(out.ok, true);
    assert.ok(c.logs().some((l) => l.includes('"key":"string"')), "env.MAIL_KEY still there");
    assert.match(String((await c.apps.runCronNow({ app: "news", name: "often", env: "production" })).error), /has no cron "often"; it has "newsletter"/);
  } finally {
    c.cleanup();
  }
});

await test("firmkit.json is the same settings file: secrets, crons and auth work; both names refused; messages name the file the app has", async () => {
  const c = await setup({ secrets: ["MAIL_KEY"], file: "firmkit.json", extra: { auth: true } });
  try {
    assert.ok(c.cronRow(), "the cron is scheduled");
    assert.equal((await c.apps.runCronNow({ app: "news", name: "newsletter", env: "production" })).ok, true);
    assert.ok(c.logs().some((l) => l.includes('"key":"string"')), "env.MAIL_KEY is there");
    assert.deepEqual(c.apps.authInfo("news", "production", null), { on: true });
    assert.deepEqual(appSecretLevels(c.sql, null).find((a) => a.app === "news")?.secrets, { MAIL_KEY: "company" }, "listed for the app");
    c.write("apps/news/firmkit.json", JSON.stringify({ secrets: ["MAIL_KEY", "NOPE_KEY"] }));
    assert.match(String((await c.apps.deploy({ name: "news", goLive: true }, "acme")).error), /^apps\/news\/firmkit\.json lists secrets that don't exist: NOPE_KEY/);
    c.write("apps/news/firmkit.json", JSON.stringify({ cron: [] }));
    assert.match(String((await c.apps.deploy({ name: "news" }, "acme")).error), /firmkit\.json has unknown keys \(cron\)/);
    c.write("apps/news/openpolsia.json", settings([{ name: "newsletter", schedule: "0 9 * * 1" }]));
    assert.match(String((await c.apps.deploy({ name: "news" }, "acme")).error), /has both openpolsia\.json and firmkit\.json: they are the same settings file\. Keep one/);
    assert.ok(c.cronRow(), "the refused deploys changed nothing");
  } finally {
    c.cleanup();
  }
});

await test("ctx.waitUntil work in a plain app's handler is part of the run (awaited; a rejection fails it)", async () => {
  const WAIT = `export default {
  async fetch() { return new Response("x"); },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(new Promise((r) => setTimeout(() => { console.log("later " + event.name); r(); }, 40)));
    if (event.name === "bad") ctx.waitUntil(Promise.reject(new Error("waitUntil broke")));
  }
};
`;
  const c = await setup({ index: WAIT, crons: [{ name: "good", schedule: "0 9 * * 1" }, { name: "bad", schedule: "0 9 * * 1" }] });
  try {
    const good = await c.apps.runCronNow({ app: "news", name: "good", env: "production" });
    assert.equal(good.ok, true);
    assert.match(String(good.logs), /later good/, "its lines come with the run");
    const bad = await c.apps.runCronNow({ app: "news", name: "bad", env: "production" });
    assert.equal(bad.ok, false);
    assert.match(String(bad.error), /waitUntil broke/);
  } finally {
    c.cleanup();
  }
});

await test("class App: scheduled(event) runs in the live database facet (not the preview's)", async () => {
  const c = await setup({ index: CLASS_APP, crons: [{ name: "tick", schedule: "*/15 * * * *" }] });
  try {
    const due = Date.parse("2026-11-30T10:15:00Z");
    c.sql.exec("UPDATE app_cron SET next_at = ? WHERE app = 'news'", due);
    await c.apps.runDueCrons(async () => true, due + 10);
    const live = await c.apps.queryDb({ name: "news", env: "production", sql: "SELECT name, t FROM ticks" });
    assert.deepEqual(live.rows, [{ name: "tick", t: due }]);
    const preview = await c.apps.queryDb({ name: "news", env: "preview", sql: "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'ticks'" });
    assert.deepEqual(preview.rows, [{ n: 0 }]);
    assert.ok(c.logs().some((l) => l === "log cron tick: tick tick"));
    assert.equal(c.runs()[0].ok, 1);
  } finally {
    c.cleanup();
  }
});

await test("a handler that throws: failed run, error recorded, exception in the logs, last error set", async () => {
  const c = await setup({ crons: [{ name: "boom", schedule: "0 9 * * 1" }] });
  try {
    c.sql.exec("UPDATE app_cron SET next_at = ? WHERE app = 'news'", Date.now() - 1);
    await c.apps.runDueCrons(async () => true);
    const r = c.runs()[0];
    assert.equal(r.ok, 0);
    assert.match(r.error, /the newsletter broke/);
    const lines = c.logs();
    assert.ok(lines.some((l) => l.startsWith("exception cron boom: Error: the newsletter broke")), lines.join("\n"));
    assert.ok(lines.some((l) => /^error cron boom: failed in \d+ms .*: Error: the newsletter broke$/.test(l)), lines.join("\n"));
    const le = c.lastError();
    assert.match(le.last_error, /^cron boom: Error: the newsletter broke/);
    assert.equal(le.last_error_env, "production");
    const view = c.apps.list("acme").find((a) => a.name === "news")!;
    assert.equal(view.crons[0].lastRun!.status, "failed");
  } finally {
    c.cleanup();
  }
});

await test("a scheduled handler only in a comment passes the static check; the run then says there is none", async () => {
  const c = await setup({ index: "// scheduled(event) comes later\nexport default { async fetch() { return new Response('x'); } };" });
  try {
    const out = await c.apps.runCronNow({ app: "news", name: "newsletter", env: "preview" });
    assert.equal(out.ok, false);
    assert.match(String(out.error), /has crons but no scheduled handler/);
  } finally {
    c.cleanup();
  }
});

await test("overlap as on Cloudflare: a run still going doesn't stop the next one, up to 3 at once; past that it is skipped (logged), so they never pile up", async () => {
  const c = await setup({ crons: [{ name: "slow", schedule: "0 9 * * 1" }] });
  try {
    const going = [0, 1, 2].map(() => c.apps.runCronNow({ app: "news", name: "slow", env: "production" }));
    await new Promise((r) => setTimeout(r, 20));
    const fourth = await c.apps.runCronNow({ app: "news", name: "slow", env: "production" });
    assert.equal(fourth.skipped, true);
    assert.match(String(fourth.error), /3 earlier runs of slow are still running \(at most 3 at once\)/);
    for (const r of await Promise.all(going)) assert.equal(r.ok, true);
    assert.equal(c.runs().length, 3);
    assert.ok(c.logs().some((l) => l === "warn cron slow: skipped: 3 earlier runs are still running"));
    // Free again once they ended
    assert.equal((await c.apps.runCronNow({ app: "news", name: "slow", env: "production" })).ok, true);
    // Preview and production are separate
    const p = await c.apps.runCronNow({ app: "news", name: "slow", env: "preview" });
    assert.equal(p.ok, true);
  } finally {
    c.cleanup();
  }
});

for (const rt of CRON_TEST_RUNTIMES)
  await test(`time limit: a run that hangs is stopped and its database facet aborted (runtime ${rt})`, async () => {
  const c = await setup({ runtime: rt,  index: CLASS_APP, crons: [{ name: "hang", schedule: "0 9 * * 1" }] });
  try {
    c.apps.cronTimeoutMs = 100;
    const out = await c.apps.runCronNow({ app: "news", name: "hang", env: "production" });
    assert.equal(out.ok, false);
    assert.match(String(out.error), /Stopped after 0\.1 seconds/);
    assert.equal(c.facets.aborted[c.facets.aborted.length - 1], "news:production");
    assert.equal(c.runs()[0].ok, 0);
    assert.match(c.lastError().last_error, /cron hang: Stopped after/);
    // The cron is free again, and the app answers (its facet restarted)
    c.apps.cronTimeoutMs = 30_000;
    const res = await c.apps.serve("news", "production", new Request("https://news--acme.openpolsia.app/"));
    assert.equal(res.response.status, 200);
  } finally {
    c.cleanup();
  }
});

/** Waits until `fn` holds (at most `ms`). */
async function until(fn: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const LONG = `export default {
  async fetch() { return new Response("x"); },
  async scheduled(event, env, ctx) {
    if (event.name === "long") await new Promise((r) => setTimeout(r, 1200));
    if (event.name === "slow") await new Promise((r) => setTimeout(r, 400));
    if (event.name === "wait") ctx.waitUntil(new Promise((r) => setTimeout(r, 300)));
    console.log("done " + event.name);
  }
};
`;

for (const rt of CRON_TEST_RUNTIMES)
  await test(`time limit without a database: the run is stopped at its deadline (its waitUntil work too), it is recorded failed, and its slot is free at once (runtime ${rt})`, async () => {
  const c = await setup({ runtime: rt,  index: LONG, crons: [{ name: "slow", schedule: "0 9 * * 1" }, { name: "wait", schedule: "0 9 * * 1" }] });
  try {
    c.apps.cronTimeoutMs = 50;
    const abortedBefore = c.facets.aborted.length;
    const out = await c.apps.runCronNow({ app: "news", name: "slow", env: "production" });
    assert.equal(out.ok, false);
    assert.match(String(out.error), /Stopped after 0\.05 seconds \(the limit of one cron run\)/);
    assert.equal(c.facets.aborted.length, abortedBefore, "no facet to abort");
    // This wrapper ignores the deadline: the runner aborted the call
    if (rt === DEAF) assert.ok(c.loaderAborted.length >= 1, "the sandbox call was aborted");
    assert.equal(c.runs()[0].ok, 0);
    assert.match(c.lastError().last_error, /cron slow: Stopped after 0\.05 seconds/);
    // Nothing holds the cron: three more start (and are stopped) at once
    for (let i = 0; i < 3; i++) assert.equal((await c.apps.runCronNow({ app: "news", name: "slow", env: "production" })).skipped, undefined);
    const wait = await c.apps.runCronNow({ app: "news", name: "wait", env: "production" });
    assert.equal(wait.ok, false, "waitUntil work counts within the deadline");
    assert.match(String(wait.error), /Stopped after 0\.05 seconds/);
  } finally {
    c.cleanup();
  }
});

await test("15 minutes: the default deadline; a run longer than the old 30 s completes and records ok (cronTimeoutMs 3 s stands for 15 minutes, so 30 s is 0.1 s; the run takes 1.2 s), and the company DO only hands it over", async () => {
  assert.equal(CRON_LIMITS.timeoutMs, 15 * 60_000);
  const c = await setup({ index: LONG, crons: [{ name: "long", schedule: "0 9 * * 1" }] });
  try {
    // By default the runner gets 15 minutes
    assert.equal((await c.apps.runCronNow({ app: "news", name: "long", env: "preview" })).ok, true);
    assert.equal(c.crons.starts[c.crons.starts.length - 1].job.timeoutMs, 15 * 60_000);
    c.apps.cronTimeoutMs = 3000;
    const due = c.cronRow("long").next_at;
    const t = Date.now();
    const r = await c.apps.startDueCrons(async () => true, due + 500);
    await r.done;
    assert.ok(Date.now() - t < 1000, `handed over, not awaited (${Date.now() - t} ms)`);
    const live = () => c.runs().filter((x) => x.env === "production");
    assert.equal(live().length, 1);
    assert.equal(live()[0].ok, null, "still running");
    await r.ended;
    const run = live()[0];
    assert.equal(run.ok, 1, String(run.error));
    assert.ok(run.ms >= 1200, String(run.ms));
    assert.equal(run.error, null);
    assert.equal(run.slot, 0);
    assert.ok(c.logs().some((l) => l === "log cron long: done long"));
  } finally {
    c.cleanup();
  }
});

await test("the company DO's other due crons run while a long one is still going: the alarm hands runs over and returns", async () => {
  const c = await setup({ index: LONG, crons: [{ name: "long", schedule: "0 9 * * 1" }, { name: "tick", schedule: "* * * * *" }] });
  try {
    c.apps.cronTimeoutMs = 5000;
    const due = Date.parse("2026-11-30T09:00:00Z");
    c.sql.exec("UPDATE app_cron SET next_at = ? WHERE app = 'news'", due);
    let now = due + 500;
    const alarm = () =>
      alarmWithCrons({
        runDueCrons: () => c.apps.startDueCrons(async () => true, now),
        nextCronAt: () => null,
        runTasks: async () => {},
        getAlarm: async () => null,
        setAlarm: async () => {}
      });
    const runsOf = (name: string) => c.runs().filter((r) => r.name === name);
    const t = Date.now();
    await alarm();
    assert.ok(Date.now() - t < 1000, `the alarm didn't wait for the long run (${Date.now() - t} ms)`);
    await until(() => runsOf("tick").length === 1 && runsOf("tick")[0].ok === 1);
    assert.equal(runsOf("long")[0].ok, null, "the long one still runs");
    // The next minute
    now = due + 60_500;
    await alarm();
    await until(() => runsOf("tick").length === 2 && runsOf("tick").every((r) => r.ok === 1));
    assert.equal(runsOf("long").length, 1);
    assert.equal(runsOf("long")[0].ok, null, "still running while the next minute's tick ran");
    await until(() => runsOf("long")[0].ok === 1, 5000);
  } finally {
    c.cleanup();
  }
});

await test("overlap on the schedule: a cron every minute whose runs take longer has at most 3 going (slots 0, 1, 2); the 4th minute's run is skipped (logged); a slot frees as a run ends", async () => {
  const c = await setup({ index: LONG, crons: [{ name: "slow", schedule: "* * * * *" }] });
  try {
    const t0 = c.cronRow("slow").next_at;
    const ended: Promise<unknown>[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await c.apps.startDueCrons(async () => true, t0 + i * 60_000 + 500);
      await r.done;
      ended.push(r.ended);
    }
    assert.equal(c.runs().length, 3);
    assert.deepEqual(c.runs().map((r) => r.slot).sort(), [0, 1, 2]);
    assert.ok(c.logs().some((l) => l === "warn cron slow: skipped: 3 earlier runs are still running"));
    await Promise.all(ended);
    assert.deepEqual(c.runs().map((r) => r.ok), [1, 1, 1]);
    await c.apps.runDueCrons(async () => true, t0 + 4 * 60_000 + 500);
    assert.equal(c.runs().length, 4);
    assert.equal(c.runs()[3].ok, 1);
  } finally {
    c.cleanup();
  }
});

for (const rt of CRON_TEST_RUNTIMES)
  await test(`a runner restarting midway (an update, a crash): its next alarm records the run failed, its late answer changes nothing; runAppCron answers after cronAnswerMs that the run goes on, and where its result shows (runtime ${rt})`, async () => {
  const c = await setup({ runtime: rt,  index: CLASS_APP, crons: [{ name: "hang", schedule: "0 9 * * 1" }] });
  try {
    c.apps.cronTimeoutMs = 1500;
    c.apps.cronAnswerMs = 100;
    const t = Date.now();
    const out = await c.apps.runCronNow({ app: "news", name: "hang", env: "production" });
    assert.ok(Date.now() - t < 1000, `answered fast (${Date.now() - t} ms)`);
    assert.equal(out.running, true);
    assert.equal(out.ok, undefined);
    assert.match(String(out.note), /Still running after 0\.1 seconds: it goes on \(at most 1\.5 seconds\)/);
    assert.match(String(out.next), /listApps \(crons, lastRun\) or appLogs env "production", search "cron hang"/);
    const name = "c1:news:production:hang:0";
    const lease = () => (c.crons.storages.get(name).sql.exec("SELECT state FROM cron_lease").toArray()[0] as any)?.state;
    await until(() => lease() === "running");
    c.crons.restart(name);
    await until(() => c.runs()[0].ok !== null);
    const r = c.runs()[0];
    assert.equal(r.ok, 0);
    assert.match(r.error, /The run stopped before it ended: its runner restarted/);
    assert.equal(lease(), undefined, "the lease is gone");
    await until(() => c.logs().some((l) => /^error cron hang: failed in \d+ms \(run by hand, run .{8}\): The run stopped before it ended/.test(l)));
    assert.match(c.lastError().last_error, /cron hang: The run stopped before it ended/);
    // The old instance's answer at its deadline is ignored (the record stays)
    await new Promise((res) => setTimeout(res, 1700));
    await c.crons.settle();
    assert.equal(c.runs().length, 1);
    assert.match(c.runs()[0].error, /runner restarted/);
    // The slot is free: the next run goes (stopped by the wrapper at its
    // deadline, or by the runner a grace later when that ignores it)
    c.apps.cronAnswerMs = 5000;
    const next = await c.apps.runCronNow({ app: "news", name: "hang", env: "production" });
    assert.equal(next.ok, false);
    assert.match(String(next.error), /Stopped after 1\.5 seconds/);
  } finally {
    c.cleanup();
  }
});

await test("a report sent twice (a retry after a lost answer) is billed and logged once", async () => {
  const c = await setup({ index: LONG, crons: [{ name: "slow", schedule: "0 9 * * 1" }] });
  try {
    const out = await c.apps.runCronNow({ app: "news", name: "slow", env: "production" });
    assert.equal(out.ok, true);
    const month = new Date().toISOString().slice(0, 7);
    const usage = () => JSON.stringify(c.apps.usage.rows(month));
    const before = usage();
    const lines = c.logs().length;
    const run = c.runs()[0];
    await c.apps.cronDone({ run: run.id, app: "news", env: "production", name: "slow", ok: true, ms: 400, logs: [{ at: Date.now(), level: "log", text: "done slow" }] } as any);
    assert.equal(usage(), before, "not billed again");
    assert.equal(c.logs().length, lines, "not logged again");
    assert.equal(c.runs()[0].ok, 1);
  } finally {
    c.cleanup();
  }
});

await test("a busy runner (a run waiting there, or a lost start answer) doesn't fail the run: the next free slot takes it; a lost answer leaves the run to its report", async () => {
  const c = await setup({ index: LONG, crons: [{ name: "slow", schedule: "0 9 * * 1" }] });
  try {
    const name0 = "c1:news:production:slow:0";
    c.crons.ns.get(name0);
    const waiting = { run: "other", companyId: "c1", app: "news", key: "news", env: "production", name: "slow", slot: 0, cron: "x", scheduledTime: 1, timeoutMs: 1000, dispatchedAt: Date.now(), target: { sandbox: {} } };
    c.crons.storages.get(name0).sql.exec("INSERT INTO cron_lease (id, run, job, state, at) VALUES (1, 'other', ?, 'queued', ?)", JSON.stringify(waiting), Date.now());
    const out = await c.apps.runCronNow({ app: "news", name: "slow", env: "production" });
    assert.equal(out.ok, true, String(out.error));
    assert.equal(c.runs()[0].slot, 1);
    assert.equal(c.crons.starts[c.crons.starts.length - 1].job.slot, 1);
    c.crons.storages.get(name0).sql.exec("DELETE FROM cron_lease");
    // The runner takes the run but its answer is lost: the run goes on
    const r0 = c.crons.ns.get(name0);
    const start = r0.start;
    r0.start = async (job: any) => {
      await start(job);
      throw new Error("Network connection lost.");
    };
    const lost = await c.apps.runCronNow({ app: "news", name: "slow", env: "production" });
    assert.equal(lost.ok, true, String(lost.error));
    assert.equal(c.runs().filter((r) => r.ok === 1).length, 2);
  } finally {
    c.cleanup();
  }
});

await test("a run going stops when its app is turned off: recorded failed (stopped), not the app's error, its object stopped", async () => {
  const c = await setup({ index: CLASS_APP, crons: [{ name: "hang", schedule: "0 9 * * 1" }] });
  try {
    c.apps.cronTimeoutMs = 20_000;
    c.apps.cronAnswerMs = 100;
    const out = await c.apps.runCronNow({ app: "news", name: "hang", env: "production" });
    assert.equal(out.running, true);
    const name = "c1:news:production:hang:0";
    await until(() => (c.crons.storages.get(name).sql.exec("SELECT state FROM cron_lease").toArray()[0] as any)?.state === "running");
    const abortedBefore = c.facets.aborted.length;
    assert.equal((c.apps.setDisabled("news", true, "test", "founder") as any).disabled, true);
    await until(() => c.runs()[0].ok !== null);
    assert.equal(c.runs()[0].ok, 0);
    assert.match(c.runs()[0].error, /Stopped: The app was turned off\./);
    assert.equal(c.lastError().last_error, null, "not the app's error");
    await until(() => c.facets.aborted.length > abortedBefore);
  } finally {
    c.cleanup();
  }
});

await test("runs left open from before the runners (no slot) are closed quietly by the first sweep", async () => {
  const c = await setup();
  try {
    c.sql.exec("INSERT INTO app_cron_run (id, app, env, name, cron, scheduled_at, started_at, manual) VALUES ('old0', 'news', 'production', 'newsletter', '0 9 * * 1', 1, 1, 0)");
    const out = await c.apps.runCronNow({ app: "news", name: "newsletter", env: "production" });
    assert.equal(out.ok, true);
    const old = c.runs().find((r) => r.id === "old0");
    assert.equal(old.ok, 0);
    assert.ok(!c.logs().some((l) => /run old0/.test(l)), "no log line");
    assert.equal(c.lastError().last_error, null, "not the app's error");
  } finally {
    c.cleanup();
  }
});

await test("a run with no result long after its deadline counts as failed (its runner is gone): shown as unknown until then, its slot free again", async () => {
  const c = await setup();
  try {
    // The grace covers all a runner may take after the deadline
    assert.ok(CRON_LIMITS.graceMs >= CRON_RUNNER.startLateMs + CRON_RUNNER.stopGraceMs + CRON_RUNNER.watchdogMs + CRON_RUNNER.reportTries * CRON_RUNNER.reportRetryMs + 60_000);
    const old = Date.now() - CRON_LIMITS.timeoutMs - CRON_LIMITS.graceMs - 1000;
    for (const [i, id] of ["lost0", "lost1", "lost2"].entries()) {
      c.sql.exec("INSERT INTO app_cron_run (id, app, env, name, cron, scheduled_at, started_at, manual, slot) VALUES (?, 'news', 'production', 'newsletter', '0 9 * * 1', ?, ?, 0, ?)", id, old, old, i);
    }
    assert.equal(c.apps.list("acme").find((a) => a.name === "news")!.crons[0].lastRun!.status, "unknown");
    const out = await c.apps.runCronNow({ app: "news", name: "newsletter", env: "production" });
    assert.equal(out.ok, true, "three lost runs don't hold its slots");
    for (const r of c.runs().filter((x) => x.id.startsWith("lost"))) {
      assert.equal(r.ok, 0);
      assert.match(r.error, /No result 30 minutes after it started: its runner stopped/);
    }
  } finally {
    c.cleanup();
  }
});

await test("daily cap: past the company's cron runs for today, runs are skipped", async () => {
  const c = await setup();
  try {
    c.sql.exec("INSERT INTO mail_quota (day, kind, n) VALUES (?, 'app_cron', ?)", new Date().toISOString().slice(0, 10), CRON_LIMITS.perDay);
    const out = await c.apps.runCronNow({ app: "news", name: "newsletter", env: "production" });
    assert.equal(out.skipped, true);
    assert.match(String(out.error), /1,500,000 cron runs for today are used up/);
    assert.equal(c.runs().length, 0);
    assert.ok(c.logs().some((l) => l.includes("cron newsletter: skipped: 1,500,000 cron runs today")));
    // No alarm for crons until the next UTC day, then from that midnight
    const today = new Date().toISOString().slice(0, 10);
    const midnight = Date.parse(today + "T00:00:00Z") + 86400_000;
    assert.equal(c.apps.cronPause()?.reason, "limit");
    assert.equal(c.apps.nextCronAt(), Math.max(c.cronRow().next_at, midnight));
    c.sql.exec("UPDATE app_cron SET next_at = ? WHERE app = 'news'", Date.now() - 1000);
    let asked = 0;
    await c.apps.runDueCrons(async () => (asked++, true));
    assert.equal(asked, 0, "nothing looked at for the rest of the day");
    assert.equal(c.apps.list("acme").find((a) => a.name === "news")!.crons[0].paused, "limit");
    assert.equal(c.apps.resumeCrons(), false, "a wake doesn't end the daily limit");
    // The next day: the pause ends; crons start from that midnight
    assert.equal(c.apps.cronPause(midnight + 5000), null);
    assert.equal(c.cronRow().next_at, nextCronTime(P("0 9 * * 1"), midnight - 1));
  } finally {
    c.cleanup();
  }
});

await test("a cron that keeps failing is the app's error when it starts failing, then at most once an hour", async () => {
  const c = await setup({ index: `export default { async fetch() { return new Response("x"); }, async scheduled() { throw new Error("db down"); } };` });
  try {
    let errors = 0;
    const real = (c.apps as any).recordError.bind(c.apps);
    (c.apps as any).recordError = async (...args: unknown[]) => (errors++, real(...args));
    for (let i = 0; i < 3; i++) assert.equal((await c.apps.runCronNow({ app: "news", name: "newsletter", env: "production" })).ok, false);
    assert.equal(errors, 1);
    assert.equal(c.runs().length, 3, "each run is recorded");
    assert.equal(c.logs().filter((l) => /^error cron newsletter: failed/.test(l)).length, 3, "and logged");
  } finally {
    c.cleanup();
  }
});

for (const rt of CRON_TEST_RUNTIMES)
  await test(`a database app's run past its time isn't aborted while another run uses the same object (runtime ${rt})`, async () => {
  const c = await setup({ runtime: rt,  index: CLASS_APP, crons: [{ name: "hang", schedule: "0 9 * * 1" }, { name: "newsletter", schedule: "0 9 * * 1" }] });
  try {
    c.apps.cronTimeoutMs = 100;
    const before = c.facets.aborted.length;
    const [a, b] = await Promise.all([c.apps.runCronNow({ app: "news", name: "hang", env: "production" }), c.apps.runCronNow({ app: "news", name: "hang", env: "production" })]);
    assert.equal(a.ok, false);
    assert.equal(b.ok, false);
    assert.equal(c.facets.aborted.length - before, 1, "the second to pass its time aborts it (the first had passed its own): never left hanging");
  } finally {
    c.apps.cronTimeoutMs = 30_000;
    c.cleanup();
  }
});

await test("run records: the newest 20 per cron are kept (another cron's stay)", async () => {
  const c = await setup();
  try {
    for (let i = 0; i < 25; i++) {
      c.sql.exec("INSERT INTO app_cron_run (id, app, env, name, cron, scheduled_at, started_at, finished_at, ok, ms) VALUES (?, 'news', 'production', 'newsletter', '0 9 * * 1', ?, ?, ?, 1, 5)", "old" + i, i, i, i);
    }
    c.sql.exec("INSERT INTO app_cron_run (id, app, env, name, cron, scheduled_at, started_at, finished_at, ok, ms) VALUES ('other', 'news', 'production', 'other', '0 9 * * 1', 0, 0, 0, 1, 5)");
    await c.apps.runCronNow({ app: "news", name: "newsletter", env: "production" });
    const r = c.runs().filter((x) => x.name === "newsletter");
    assert.equal(r.length, CRON_LIMITS.keepRuns);
    assert.ok(c.runs().some((x) => x.id === "other"));
    assert.equal(r[r.length - 1].manual, 1);
    assert.ok(!r.some((x) => x.id === "old0"));
  } finally {
    c.cleanup();
  }
});

await test("runAppCron and listApps: preview to test, production by hand, unknown names, static apps", async () => {
  const c = await setup({ live: false });
  try {
    // Only on preview yet
    const p = await c.tools.runAppCron.execute({ app: "news", name: "newsletter", env: "preview" }, {} as any);
    assert.equal(p.ok, true, JSON.stringify(p));
    assert.match(String(p.logs), /UNTRUSTED|untrusted/i);
    assert.match(String(p.logs), /cron newsletter: event/);
    assert.match(String(p.note), /never run on schedule/);
    assert.match(String((await c.tools.runAppCron.execute({ app: "news", name: "newsletter", env: "production" }, {} as any)).error), /isn't live/);
    assert.match(String((await c.tools.runAppCron.execute({ app: "news", name: "nope", env: "preview" }, {} as any)).error), /has no cron "nope"; it has "newsletter"/);
    c.apps.promote("news", "acme");
    const live = await c.tools.runAppCron.execute({ app: "news", name: "newsletter", env: "production" }, {} as any);
    assert.equal(live.ok, true);
    assert.equal(live.nextScheduledRun, new Date(c.cronRow().next_at).toISOString());
    const list = (await c.tools.listApps.execute({}, {} as any)).apps as any[];
    const news = list.find((a) => a.name === "news");
    assert.equal(news.crons.length, 1);
    assert.equal(news.crons[0].schedule, "0 9 * * 1");
    assert.equal(news.crons[0].nextRunAt, new Date(c.cronRow().next_at).toISOString());
    assert.equal(news.crons[0].lastRun.status, "ok");
    assert.equal(news.crons[0].lastRun.manual, true);
    // A static app has none
    c.write("apps/calc/index.html", "<h1>calc</h1>");
    await c.apps.deploy({ name: "calc" }, "acme");
    assert.match(String((await c.tools.runAppCron.execute({ app: "calc", name: "x", env: "preview" }, {} as any)).error), /static app/);
  } finally {
    c.cleanup();
  }
});

// ---------- The alarm (alarmWithCrons with a fake host) ----------

await test("earlierAlarm: only ever moves the alarm earlier", () => {
  assert.equal(earlierAlarm(null, 100), 100);
  assert.equal(earlierAlarm(200, 100), 100);
  assert.equal(earlierAlarm(50, 100), null);
  assert.equal(earlierAlarm(100, null), null);
});

function fakeHost(o: { tasks?: () => Promise<void>; tick?: "ok" | "retry"; cronAt: () => number | null; taskAlarm?: number | null }) {
  const calls: string[] = [];
  let alarm: number | null = null;
  const host = {
    calls,
    get alarm() {
      return alarm;
    },
    runDueCrons: async (): Promise<"ok" | "retry"> => {
      calls.push("crons");
      return o.tick ?? "ok";
    },
    nextCronAt: () => o.cronAt(),
    runTasks: async () => {
      calls.push("tasks");
      if (o.taskAlarm !== undefined && o.taskAlarm !== null) alarm = o.taskAlarm;
      await o.tasks?.();
    },
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => {
      calls.push("set " + at);
      alarm = at;
    }
  };
  return host;
}

await test("alarm: crons and the task both run; the alarm ends at the earlier of the next task and the next cron", async () => {
  const soon = Date.now() + 60_000;
  const h = fakeHost({ cronAt: () => soon, taskAlarm: soon + 3600_000 });
  await alarmWithCrons(h);
  assert.deepEqual(h.calls.slice(0, 2), ["crons", "tasks"]);
  assert.equal(h.alarm, soon, "the cron comes first");
  const later = fakeHost({ cronAt: () => Date.now() + 7200_000, taskAlarm: Date.now() + 60_000 });
  await alarmWithCrons(later);
  assert.ok(!later.calls.some((c) => c.startsWith("set")), "the task's earlier alarm stays");
  const none = fakeHost({ cronAt: () => soon, taskAlarm: null });
  await alarmWithCrons(none);
  assert.equal(none.alarm, soon, "no task: the alarm is for the cron");
  const empty = fakeHost({ cronAt: () => null, taskAlarm: null });
  await alarmWithCrons(empty);
  assert.equal(empty.alarm, null, "nothing to wait for");
});

await test("alarm: paused crons (nextCronAt null) get no alarm", async () => {
  const h = fakeHost({ cronAt: () => null, taskAlarm: null });
  await alarmWithCrons(h);
  assert.equal(h.alarm, null);
});

await test("alarm: after a failed plan check the cron alarm comes back in 5 minutes, not at once", async () => {
  const h = fakeHost({ tick: "retry", cronAt: () => Date.now() - 1000, taskAlarm: null });
  const t = Date.now();
  await alarmWithCrons(h);
  assert.ok(h.alarm! >= t + CRON_LIMITS.retryMs && h.alarm! < t + CRON_LIMITS.retryMs + 5000, String(h.alarm! - t));
  assert.equal(h.calls.filter((c) => c === "crons").length, 1, "no in-memory retries meanwhile");
});

await test("alarm: when the task part throws, cron runs are awaited and the alarm is left to the platform's retry", async () => {
  let cronDone = false;
  const h = fakeHost({ cronAt: () => Date.now() + 60_000, taskAlarm: null });
  h.runDueCrons = async () => {
    await new Promise((r) => setTimeout(r, 30));
    cronDone = true;
    return "ok";
  };
  h.runTasks = async () => {
    throw new Error("D1 hiccup");
  };
  await assert.rejects(alarmWithCrons(h), /D1 hiccup/);
  assert.ok(cronDone);
  assert.equal(h.alarm, null, "untouched");
});

await test("alarm: a cron that comes due while a long task runs runs on time (in-memory timer)", async () => {
  let due = Date.now() + 50;
  const h = fakeHost({
    cronAt: () => due,
    tasks: () => new Promise((r) => setTimeout(r, 300)),
    taskAlarm: null
  });
  const orig = h.runDueCrons;
  h.runDueCrons = async () => {
    const out = await orig();
    if (Date.now() >= due) due = Date.now() + 3600_000;
    return out;
  };
  await alarmWithCrons(h, { minTimerMs: 10 });
  // A timer can fire a millisecond early: then it looks once more, right after
  const looks = h.calls.filter((c) => c === "crons").length;
  assert.ok(looks === 2 || looks === 3, h.calls.join(","));
  assert.ok(h.calls.indexOf("tasks") < h.calls.lastIndexOf("crons"), "during the task");
  assert.equal(h.alarm, due, "then the alarm for the next one");
});

await test("alarm: a cron every minute whose runs are slow still runs on time: the next look claims while the last runs go (as on Cloudflare), then the alarm", async () => {
  let due = Date.now() - 1;
  let looks = 0;
  const h = fakeHost({ cronAt: () => due, taskAlarm: null });
  (h as any).runDueCrons = async () => {
    looks++;
    const now = Date.now();
    if (now < due) return { tick: "ok", done: Promise.resolve() };
    due = looks < 3 ? now + 40 : now + 3600_000;
    // Each run takes longer than the gap to the next
    return { tick: "ok", done: new Promise((r) => setTimeout(r, 70)) };
  };
  const t = Date.now();
  await alarmWithCrons(h, { minTimerMs: 5 });
  assert.ok(looks >= 3, String(looks));
  assert.ok(Date.now() - t >= 70, "waited for the last runs");
  assert.equal(h.alarm, due, "then the alarm for the next one");
  // And not forever: maxMs
  let n = 0;
  const busy = fakeHost({ cronAt: () => Date.now() + 5, taskAlarm: null });
  (busy as any).runDueCrons = async () => (n++, { tick: "ok", done: new Promise((r) => setTimeout(r, 20)) });
  await alarmWithCrons(busy, { minTimerMs: 5, maxMs: 60 });
  assert.ok(n >= 2 && n < 30, String(n));
});

await test("alarm: a failing cron check doesn't stop the task", async () => {
  const h = fakeHost({ cronAt: () => null, taskAlarm: 5 });
  h.runDueCrons = async () => {
    throw new Error("boom");
  };
  await alarmWithCrons(h);
  assert.ok(h.calls.includes("tasks"));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
