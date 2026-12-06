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
// - routines still on an earlier default text get the current one, once
//   (src/routine-texts.ts); texts the founder or the AI changed stay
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
  routineSiteLine,
  type Sql
} from "../src/growth";
import { hitFrom, applyHits, ensureAnalytics, analyticsSummary } from "../src/analytics";
import { appAddress, isActiveDomain, ownDomainRedirect, ownDomainsOf, platformAppUrl, sentToOwnDomain, websiteAddress } from "../src/app-address";
import { postLinks, tagSiteLinks } from "../src/cards";
import { OLD_ROUTINE_TEXTS, refreshRoutineTexts } from "../src/routine-texts";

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

test("the procedure: look back, experiments with goals, ?ref= tags, cards, no posting claims, outreach rules, checkout through payments, log, verdict", () => {
  const d = GROWTH_DESCRIPTION;
  const words = d.split(/\s+/).length;
  assert.ok(words >= 200 && words <= 360, `concise (${words} words)`);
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
    "checkout on the site through OpenPolsia's payments",
    "stripeStatus",
    "decision",
    "hypothesis, action, goal metric, result",
    "Tried X, result Y",
    "keep going, adjust or pivot",
    "keeps the sign-up list and the subdomain",
    "day 14",
    "every 4 weeks",
    "Never invent numbers, reviews or claims",
    "Never invent numbers",
    "active trial or subscription",
    "pause"
  ]) {
    assert.ok(d.includes(s), `mentions ${JSON.stringify(s)}`);
  }
  assert.ok(/10 sign-ups from LinkedIn/.test(d) && /2% to 4%/.test(d), "concrete goal examples");
  // Sign-ups wherever the site keeps form submissions, not only a signups table
  assert.ok(/enquiries, contacts, leads/.test(d) && /email column/.test(d), "every table of form submissions");
  // The AI makes the checkout itself (payment links need no approval)
  assert.ok(/nothing to buy, create one yourself/.test(d) && !/propose one/.test(d), "creates the checkout itself");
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
    view("https://acme.openpolsia.app/?ref=linkedin"),
    view("https://acme.openpolsia.app/pricing?ref=LinkedIn"),
    view("https://acme.openpolsia.app/?utm_source=newsletter&utm_medium=email"),
    view("https://acme.openpolsia.app/?ref=email", "https://mail.example.com/"),
    view("https://acme.openpolsia.app/", "https://www.reddit.com/r/startups")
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
  // (only while the company AI runs: aiOn, company-ai.ts)
  const existing = doSrc.match(/if \(aiOn && !\(await this\.ctx\.storage\.get\("growthRoutineAdded"\)\) && \(await this\.ctx\.storage\.get\("companyId"\)\)\) \{\s*addGrowthRoutine\(sql, Date\.now\(\), [^)]*\);\s*await this\.ctx\.storage\.put\("growthRoutineAdded", true\);/);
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
  assert.ok(!m![1].includes("getWebsiteStats"), "sign-ups from queryAppDb (getWebsiteStats is gone)");
  assert.ok(/enquiries, contacts, leads/.test(m![1]), "sign-ups from every table of form submissions");
  assert.ok(/nothing to buy yet, create the checkout yourself/.test(m![1]) && !/as a decision card; once the founder agrees/.test(m![1]), "makes the checkout itself");
});


test("existing routines on an earlier default text get the current one, once; changed texts stay", () => {
  const weekly = doSrc.match(/const WEEKLY_UPDATE_DESCRIPTION = `([^`]*)`/)![1];
  const current: Record<string, string> = { weekly_update: weekly, [GROWTH_ROUTINE]: GROWTH_DESCRIPTION };
  assert.ok(OLD_ROUTINE_TEXTS.weekly_update.length >= 1 && OLD_ROUTINE_TEXTS[GROWTH_ROUTINE].length >= 1);
  const sql = db();
  const add = (id: string, routine: string | null, description: string) =>
    sql.exec("INSERT INTO task (id, title, description, routine, created_at) VALUES (?, 't', ?, ?, ?)", id, description, routine, new Date(NOW).toISOString());
  const olds: [string, string][] = [];
  for (const [routine, texts] of Object.entries(OLD_ROUTINE_TEXTS)) {
    assert.ok(!texts.includes(current[routine]), `${routine}: the current text is not an old one`);
    texts.forEach((t, i) => {
      assert.ok(!t.includes("${"), `${routine} ${i}: stored text, no template left`);
      add(`${routine}-${i}`, routine, t);
      olds.push([`${routine}-${i}`, routine]);
    });
  }
  // The texts as PR #93 left them behind (the last old default of each)
  assert.ok(/propose a concrete pre-order offer[^\n]*as a decision card; once the founder agrees/.test(OLD_ROUTINE_TEXTS.weekly_update.at(-1)!));
  assert.ok(/if there is none, propose one\./.test(OLD_ROUTINE_TEXTS[GROWTH_ROUTINE].at(-1)!));
  const oldWeekly = OLD_ROUTINE_TEXTS.weekly_update.at(-1)!;
  const oldGrowth = OLD_ROUTINE_TEXTS[GROWTH_ROUTINE].at(-1)!;
  add("weekly-edited", "weekly_update", oldWeekly + "\nAlso mention the newsletter.");
  add("growth-edited", GROWTH_ROUTINE, "Only LinkedIn this month.");
  add("growth-current", GROWTH_ROUTINE, GROWTH_DESCRIPTION);
  add("plain-task", null, oldGrowth);
  add("other-routine", "email_replies", oldWeekly);
  add("swapped", GROWTH_ROUTINE, oldWeekly);

  assert.equal(refreshRoutineTexts(sql, current), olds.length);
  const desc = (id: string) => rows(sql, "SELECT description FROM task WHERE id = ?", id)[0].description;
  for (const [id, routine] of olds) assert.equal(desc(id), current[routine], id);
  assert.equal(desc("weekly-edited"), oldWeekly + "\nAlso mention the newsletter.", "changed by the founder or the AI: stays");
  assert.equal(desc("growth-edited"), "Only LinkedIn this month.");
  assert.equal(desc("growth-current"), GROWTH_DESCRIPTION);
  assert.equal(desc("plain-task"), oldGrowth, "a task that is not the growth routine");
  assert.equal(desc("other-routine"), oldWeekly, "another routine");
  assert.equal(desc("swapped"), oldWeekly, "only its own routine's old texts");
  assert.equal(refreshRoutineTexts(sql, current), 0, "nothing left on a second run");

  // In company-do.ts: in ensureInit, once per company (a storage flag), with the current texts
  const once = doSrc.match(/if \(!\(await this\.ctx\.storage\.get\("(routineTexts\w+)"\)\)\) \{\s*refreshRoutineTexts\(sql, \{ weekly_update: WEEKLY_UPDATE_DESCRIPTION, \[GROWTH_ROUTINE\]: GROWTH_DESCRIPTION \}\);\s*await this\.ctx\.storage\.put\("(routineTexts\w+)", true\);/);
  assert.ok(once, "behind a flag, with both current texts");
  assert.equal(once![1], once![2], "the same flag");
  const init = doSrc.indexOf("private async ensureInit()");
  assert.ok(init > -1 && once!.index! > init && once!.index! < doSrc.indexOf("this.initialized = true;", init), "in ensureInit");
  assert.ok(once!.index! > doSrc.indexOf('["task", "routine", "TEXT"]'), "after the routine column exists");
});

// ---------- The website's address in links (app-address.ts) ----------

test("growth and weekly-update runs get the website's address: the own domain once active", () => {
  assert.equal(
    routineSiteLine("https://mybusiness.example", true),
    "The website's address is https://mybusiness.example (the company's own domain). Use it in every link you write or propose; the openpolsia.app address only redirects there."
  );
  assert.ok(routineSiteLine("https://acme.openpolsia.app", false).startsWith("The website's address is https://acme.openpolsia.app."));
  const own = ownDomainsOf([
    { hostname: "mybusiness.example", app_name: "site", env: "production", verified_at: "x", cf_id: "cf1", status: "active", ssl_status: "active", updated_at: new Date().toISOString() }
  ]);
  assert.equal(websiteAddress("acme", own), "https://mybusiness.example");
  assert.equal(websiteAddress("acme", {}), "https://acme.openpolsia.app");
  // In company-do.ts: both routines, before the run, from the domains read for it
  const line = doSrc.indexOf("routineSiteLine(websiteAddress(companySlug, own), !!own[MAIN_APP]?.production)");
  assert.ok(line > -1);
  assert.ok(doSrc.lastIndexOf("if (trialOrPaidOnly(task.routine as string | null)) {", line) > doSrc.lastIndexOf("growthRunContext(Date.now()", line), "growth and the weekly update");
  assert.ok(line < doSrc.indexOf("await executeOperatorTask(opCtx, task.id, task.title, description)"), "before the run");
  assert.ok(doSrc.lastIndexOf("await Promise.all([this.apps.tier(), this.apps.ownDomains()]);", line) > -1, "the domains are read first");
});

test("own domains: only active ones count (proven, at Cloudflare, hostname and certificate active)", () => {
  const row = (o: any) => ({ hostname: "x.example", app_name: "site", env: "production", verified_at: "t", cf_id: "cf", status: "active", ssl_status: "active", updated_at: new Date().toISOString(), ...o });
  assert.equal(isActiveDomain(row({})), true);
  for (const o of [{ verified_at: null }, { cf_id: null }, { status: "pending" }, { ssl_status: "pending_validation" }, { updated_at: null }, { updated_at: new Date(Date.now() - 7 * 3600_000).toISOString() }]) assert.equal(isActiveDomain(row(o)), false, JSON.stringify(o));
  const own = ownDomainsOf([
    row({ hostname: "mybusiness.example" }),
    row({ hostname: "preview.mybusiness.example", env: "preview" }),
    row({ hostname: "shop.example", app_name: "shop", status: "pending" })
  ]);
  assert.deepEqual(own, { site: { production: "mybusiness.example", preview: "preview.mybusiness.example" } });
  assert.equal(appAddress("site", "acme", "preview", "tok12345", own), "https://preview.mybusiness.example");
  assert.equal(appAddress("shop", "acme", "production", null, own), "https://shop--acme.openpolsia.app", "pending: the openpolsia.app address");
  assert.equal(appAddress("shop", "acme", "preview", "tok12345", own), "https://shop--preview-tok12345--acme.openpolsia.app");
  assert.equal(platformAppUrl("site", "acme", "production"), "https://acme.openpolsia.app");
  // The redirect: path and query kept; 301 live, 302 preview; only what people open (GET, HEAD)
  const r = ownDomainRedirect(new Request("https://acme.openpolsia.app/pricing?ref=x"), "mybusiness.example", "production");
  assert.equal(r.status, 301);
  assert.equal(r.headers.get("location"), "https://mybusiness.example/pricing?ref=x");
  assert.equal(sentToOwnDomain(new Request("https://acme.openpolsia.app/signup", { method: "POST", body: "a=1" })), false, "a form post or webhook is answered where it was sent");
  assert.equal(sentToOwnDomain(new Request("https://acme.openpolsia.app/", { method: "HEAD" })), true);
  // Only page loads: a browser's navigation, or a client that says nothing (curl, crawlers)
  const get = (headers: Record<string, string>) => sentToOwnDomain(new Request("https://acme.openpolsia.app/", { headers }));
  assert.equal(get({}), true);
  assert.equal(get({ "sec-fetch-mode": "navigate" }), true);
  for (const h of [
    { upgrade: "websocket", connection: "Upgrade" },
    { authorization: "Bearer x" },
    { origin: "https://other.example" },
    { "sec-fetch-mode": "cors" },
    { "sec-fetch-mode": "no-cors" }
  ]) assert.equal(get(h), false, JSON.stringify(h));
  assert.equal(r.headers.get("access-control-allow-origin"), "*", "a script that follows the redirect may read it");
  const p = ownDomainRedirect(new Request("https://site--preview-tok12345--acme.openpolsia.app/a?b=1"), "preview.mybusiness.example", "preview");
  assert.equal(p.status, 302);
  assert.equal(p.headers.get("location"), "https://preview.mybusiness.example/a?b=1");
  assert.equal(p.headers.get("cache-control"), "no-store");
});

test("cards: links to the website's own domain and to its openpolsia.app address both get ?ref; Facebook shares the own domain", () => {
  const siteRef = { slug: "acme", domain: "mybusiness.example" };
  assert.equal(
    tagSiteLinks("New: https://mybusiness.example/course and acme.openpolsia.app/x. Not www.othermybusiness.com", siteRef, "x"),
    "New: https://mybusiness.example/course?ref=x and https://acme.openpolsia.app/x?ref=x. Not www.othermybusiness.com"
  );
  assert.equal(tagSiteLinks("See mybusiness.example", "acme", "x"), "See mybusiness.example", "a plain slug: only the openpolsia.app address");
  const links = postLinks({ text: "Hello", channels: ["facebook", "x"], link: "https://mybusiness.example/pricing" }, siteRef);
  const fb = links.find((l) => l.channel === "facebook")!;
  assert.equal(decodeURIComponent(fb.url.split("u=")[1]), "https://mybusiness.example/pricing?ref=facebook");
  const bare = postLinks({ text: "Hello", channels: ["facebook"] }, siteRef)[0];
  assert.equal(decodeURIComponent(bare.url.split("u=")[1]), "https://mybusiness.example/?ref=facebook");
  assert.equal(decodeURIComponent(postLinks({ text: "Hello", channels: ["facebook"] }, "acme")[0].url.split("u=")[1]), "https://acme.openpolsia.app/?ref=facebook");
});

console.log(`\n${passed} growth checks passed`);
