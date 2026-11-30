// Tests for the weekly growth routine (src/growth.ts) and its wiring in
// src/company-do.ts, with Node's built-in SQLite (Node 22.5+) standing in
// for the Durable Object's. Run: npm run check:growth.
// - added once, a few hours before the weekly founder update (same weekday),
//   for new companies and existing ones (ensureInit, behind a storage flag)
// - free companies: skipped without an AI call (before the AI slot and run)
// - the procedure: ?ref= tags, cards, no posting claims, outreach rules,
//   payment link, the Growth log and the verdict
// - the run context: today's date, the day, and when the verdict is due
// - ?ref= and utm_source tags count as sources in getAnalytics
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GROWTH_ROUTINE,
  GROWTH_TITLE,
  GROWTH_DESCRIPTION,
  GROWTH_LEAD_MS,
  addGrowthRoutine,
  growthFirstRunAt,
  growthRunContext,
  trialOrPaidOnly,
  type Sql
} from "../src/growth";
import { hitFrom, applyHits, ensureAnalytics, analyticsSummary } from "../src/analytics";

function db(): Sql {
  const raw = new DatabaseSync(":memory:");
  raw.exec(
    "CREATE TABLE task (id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'todo', recurrence TEXT, next_run_at TEXT, routine TEXT, paused INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)"
  );
  return {
    exec(query: string, ...b: any[]) {
      const many = b.length === 0 && query.split(";").filter((s) => s.trim()).length > 1;
      const rows: any[] = many ? (raw.exec(query), []) : (raw.prepare(query).all(...b) as any[]);
      return Object.assign(rows[Symbol.iterator](), { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() }) as any;
    }
  };
}
const rows = (sql: Sql, q: string, ...b: any[]) => sql.exec(q, ...b).toArray() as any[];

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log("ok -", name);
}

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-11-30T12:00:00Z");
/** The weekly founder update, as addWeeklyUpdate in company-do.ts makes it */
function weeklyUpdate(sql: Sql, at: number) {
  sql.exec(
    "INSERT INTO task (id, title, status, recurrence, next_run_at, routine, created_at) VALUES ('w', 'Weekly update for the founder', 'todo', 'weekly', ?, 'weekly_update', ?)",
    new Date(at).toISOString(),
    new Date(NOW - DAY).toISOString()
  );
}
const growthTasks = (sql: Sql) => rows(sql, "SELECT * FROM task WHERE routine = ?", GROWTH_ROUTINE);

test("new company: added once, weekly, a few hours before the first weekly update (same weekday)", () => {
  const sql = db();
  const update = NOW + 2 * DAY;
  weeklyUpdate(sql, update);
  assert.equal(addGrowthRoutine(sql, NOW, 2 * DAY), true);
  assert.equal(addGrowthRoutine(sql, NOW, 2 * DAY), false, "a second call adds nothing");
  const t = growthTasks(sql);
  assert.equal(t.length, 1);
  assert.equal(t[0].title, GROWTH_TITLE);
  assert.equal(t[0].description, GROWTH_DESCRIPTION);
  assert.equal(t[0].recurrence, "weekly");
  assert.equal(t[0].status, "todo");
  const at = Date.parse(t[0].next_run_at);
  assert.equal(at, update - GROWTH_LEAD_MS);
  assert.ok(GROWTH_LEAD_MS >= 2 * HOUR && GROWTH_LEAD_MS <= 6 * HOUR, "a few hours");
  assert.equal(new Date(at).getUTCDay(), new Date(update).getUTCDay(), "same weekday");
});

test("existing company: lines up with the weekly update it already has", () => {
  const sql = db();
  weeklyUpdate(sql, NOW + 5 * DAY);
  addGrowthRoutine(sql, NOW, DAY);
  assert.equal(Date.parse(growthTasks(sql)[0].next_run_at), NOW + 5 * DAY - GROWTH_LEAD_MS);
});

test("weekly update too close or overdue: the same slot next week, still before an update", () => {
  for (const update of [NOW + HOUR, NOW + GROWTH_LEAD_MS]) {
    const sql = db();
    weeklyUpdate(sql, update);
    const at = growthFirstRunAt(sql, NOW, DAY);
    assert.ok(at > NOW + 5 * 60 * 1000, "in the future");
    assert.equal(at, update + 7 * DAY - GROWTH_LEAD_MS, "before the update after next");
  }
  // An overdue update runs now and next in a week: growth goes before that one
  const sql = db();
  weeklyUpdate(sql, NOW - 2 * DAY);
  assert.equal(growthFirstRunAt(sql, NOW, DAY), NOW + 7 * DAY - GROWTH_LEAD_MS);
});

test("no weekly update (the founder deleted it): the fallback delay", () => {
  const sql = db();
  assert.equal(growthFirstRunAt(sql, NOW, DAY), NOW + DAY);
  addGrowthRoutine(sql, NOW, DAY);
  assert.equal(Date.parse(growthTasks(sql)[0].next_run_at), NOW + DAY);
});

test("an existing growth routine (edited by the founder) is left alone", () => {
  const sql = db();
  sql.exec(
    "INSERT INTO task (id, title, description, status, recurrence, next_run_at, routine, paused, created_at) VALUES ('g', 'My growth', 'my own text', 'todo', 'weekly', ?, ?, 1, ?)",
    new Date(NOW + DAY).toISOString(),
    GROWTH_ROUTINE,
    new Date(NOW).toISOString()
  );
  assert.equal(addGrowthRoutine(sql, NOW, DAY), false);
  const t = growthTasks(sql);
  assert.equal(t.length, 1);
  assert.equal(t[0].description, "my own text");
  assert.equal(t[0].paused, 1);
});

test("only trial and paid companies run it (and the weekly update); other routines are not affected", () => {
  assert.equal(trialOrPaidOnly(GROWTH_ROUTINE), true);
  assert.equal(trialOrPaidOnly("weekly_update"), true);
  assert.equal(trialOrPaidOnly("email_replies"), false);
  assert.equal(trialOrPaidOnly(null), false);
  assert.equal(trialOrPaidOnly(undefined), false);
});

test("the procedure: look back, experiments with goals, ?ref= tags, cards, no posting claims, outreach rules, payment link, log, verdict", () => {
  const d = GROWTH_DESCRIPTION;
  const words = d.split(/\s+/).length;
  assert.ok(words >= 200 && words <= 340, `concise (${words} words)`);
  for (const s of [
    "Growth log",
    "getAnalytics",
    "queryAppDb",
    "?ref=",
    "?ref=<channel>",
    "listCards",
    "never say you posted",
    "card's buttons",
    "email_reply",
    "at most 20 a day",
    "no thanks",
    "payment link",
    "decision",
    "hypothesis, action, goal metric, result",
    "Tried X, result Y",
    "keep going, adjust or pivot",
    "keeps the sign-up list and the subdomain",
    "day 14",
    "every 4 weeks",
    "Never invent numbers",
    "active trial or subscription",
    "pause"
  ]) {
    assert.ok(d.includes(s), `mentions ${JSON.stringify(s)}`);
  }
  assert.ok(/10 sign-ups from LinkedIn/.test(d) && /2% to 4%/.test(d), "concrete goal examples");
});

test("run context: today, the day since the start, and the verdict on day 14 then every 4 weeks", () => {
  const start = NOW;
  let c = growthRunContext(start, start, null);
  assert.equal(c.verdictDue, false);
  assert.ok(c.text.includes("today is 2026-11-30") && c.text.includes("day 0") && c.text.includes("day 14"), c.text);
  assert.equal(growthRunContext(start + 7 * DAY, start, null).verdictDue, false);
  // the third weekly run, a few minutes early
  c = growthRunContext(start + 14 * DAY - 10 * 60 * 1000, start, null);
  assert.equal(c.verdictDue, true);
  assert.ok(c.text.includes("verdict is due"), c.text);
  const verdict = start + 14 * DAY;
  for (const w of [1, 2, 3]) assert.equal(growthRunContext(verdict + w * 7 * DAY, start, verdict).verdictDue, false, `week ${w} after`);
  assert.equal(growthRunContext(verdict + 28 * DAY - 10 * 60 * 1000, start, verdict).verdictDue, true, "4 weeks later");
  // a growth routine that started late (company paid after a pause) still waits 14 days
  assert.equal(growthRunContext(start + 3 * DAY, start, null).verdictDue, false);
});

test("?ref= and utm_source tags count as sources (getAnalytics, dashboard panel)", () => {
  const raw = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...b: any[]) {
      const many = b.length === 0 && query.split(";").filter((s) => s.trim()).length > 1;
      const r: any[] = many ? (raw.exec(query), []) : (raw.prepare(query).all(...b) as any[]);
      return Object.assign(r[Symbol.iterator](), { toArray: () => r, [Symbol.iterator]: () => r[Symbol.iterator]() }) as any;
    }
  };
  ensureAnalytics(sql, NOW);
  const ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const page = { status: 200, headers: new Headers({ "content-type": "text/html" }) };
  const view = (url: string, referer?: string) =>
    hitFrom(new Request(url, { headers: { "user-agent": ua, "sec-fetch-dest": "document", ...(referer ? { referer } : {}) } }), page, "site", "production", { now: NOW })!;
  const hits = [
    view("https://acme.openpolsia.com/?ref=linkedin"),
    view("https://acme.openpolsia.com/pricing?ref=LinkedIn"),
    view("https://acme.openpolsia.com/?utm_source=newsletter&utm_medium=email"),
    view("https://acme.openpolsia.com/?ref=email", "https://mail.example.com/"),
    view("https://acme.openpolsia.com/", "https://www.reddit.com/r/startups")
  ];
  assert.equal(applyHits(sql, hits, NOW), 5);
  const s = analyticsSummary(sql, "site", "production", 7, NOW);
  const src = Object.fromEntries(s.sources.map((x) => [x.key, x.n]));
  assert.deepEqual(src, { linkedin: 2, newsletter: 1, email: 1, "reddit.com": 1 });
});

// Wiring in company-do.ts (a Durable Object: checked in its source)
const root = process.env.OP_ROOT || join(dirname(fileURLToPath(import.meta.url)), "..");
const doSrc = readFileSync(join(root, "src/company-do.ts"), "utf8");

test("company-do: added for new companies and, once, for existing ones", () => {
  const create = doSrc.indexOf("addGrowthRoutine(sql, Date.now(), 2 * 24 * 3600 * 1000)");
  assert.ok(create > -1, "new companies");
  assert.ok(doSrc.indexOf("this.addWeeklyUpdate(2 * 24 * 3600 * 1000)") < create, "after the weekly update it lines up with");
  const existing = doSrc.match(/if \(!\(await this\.ctx\.storage\.get\("growthRoutineAdded"\)\) && \(await this\.ctx\.storage\.get\("companyId"\)\)\) \{\s*addGrowthRoutine\(sql, Date\.now\(\), [^)]*\);\s*await this\.ctx\.storage\.put\("growthRoutineAdded", true\);/);
  assert.ok(existing, "existing companies, behind a flag (a deleted routine stays deleted)");
  assert.ok(doSrc.indexOf('this.addWeeklyUpdate(24 * 3600 * 1000)') < existing!.index!, "after the weekly update");
  assert.ok(doSrc.indexOf('put("growthRoutineAdded", true)', create) > create, "the flag is set for new companies too");
});

test("company-do: free companies skip it before any AI slot or call, a week ahead", () => {
  const skip = doSrc.indexOf("if (trialOrPaidOnly(task.routine) && !subscriptionActive) {");
  assert.ok(skip > -1);
  const block = doSrc.slice(skip, doSrc.indexOf("return;", skip));
  assert.ok(block.includes("7 * 24 * 3600 * 1000") && block.includes("status = 'todo'"), "moved a week ahead");
  assert.ok(skip < doSrc.indexOf("acquireAiSlot(this.env.DB"), "before the AI slot");
  assert.ok(skip < doSrc.indexOf("await executeOperatorTask(opCtx"), "before the AI run");
  assert.ok(!doSrc.includes('task.routine === "weekly_update" && !subscriptionActive'), "one rule for both");
});

test("company-do: a growth run gets the run context; the verdict date is kept after a good run", () => {
  const ctx = doSrc.indexOf("growthRunContext(Date.now()");
  const run = doSrc.indexOf("await executeOperatorTask(opCtx, task.id, task.title, description)");
  assert.ok(ctx > -1 && run > ctx);
  assert.ok(doSrc.indexOf('put("growthVerdictAt"', run) > run, "after the run");
});

test("company-do: the weekly founder update leads with the growth results", () => {
  const m = doSrc.match(/const WEEKLY_UPDATE_DESCRIPTION = `([^`]*)`/);
  assert.ok(m);
  const first = m![1].split("\n1. ")[1] || "";
  assert.ok(first.startsWith("Lead with growth") && first.includes("Growth log") && first.includes("Tried X, result Y"), first.slice(0, 200));
  assert.ok(/You have N things waiting for you/.test(first), "then the cards waiting");
  // unchanged older copies get the new text
  assert.ok(/WHERE routine = 'weekly_update' AND description IN \([^)]*\)",\s*WEEKLY_UPDATE_DESCRIPTION,\s*WEEKLY_UPDATE_DESCRIPTION_V1,\s*WEEKLY_UPDATE_DESCRIPTION_V2,\s*WEEKLY_UPDATE_DESCRIPTION_V3,\s*WEEKLY_UPDATE_DESCRIPTION_V4\s*\)/.test(doSrc));
  assert.ok(!m![1].includes("getWebsiteStats"), "sign-ups from queryAppDb (getWebsiteStats is gone)");
});

console.log(`\n${passed} growth checks passed`);
