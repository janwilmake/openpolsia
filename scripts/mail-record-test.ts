// How well a company's email arrives (src/capabilities/email/mail-record.ts):
// the counts, the step a company would have, the copy in D1. Real SQLite.
// Run: node scripts/check.mjs app-mail
import { pruneRetention } from "../src/platform/retention-list";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sqlShim } from "./app-fakes";
import {
  MAIL_RECORD, MAIL_RECORD_SQL, STEPS, clearMailRecord, copyMailRecord, mailCopyAt, mailRecordOf, addReplyCounts,
  recordDomain, recordEvent, recordRefused, recordReplied, recordSent, recordUnsubscribed, replaySteps, stepLimit, stepsNow, type RecordDay
} from "../src/capabilities/email/mail-record";
import { mailNumbers, mailNumbersForAi, mailNumbersLine, mailRecordOverview } from "../src/capabilities/email/mail-numbers";
import { CompanyDO } from "../src/platform/company-do";
import { APP_MAIL_SQL, CompanyAppMail } from "../src/capabilities/email/app-mail";
import { COMPANY_MAIL_PAUSE } from "../src/capabilities/email/mail-pause";
import { CARD_TABLE_SQL } from "../src/platform/cards";
import { forgetPaidAccounts } from "../src/platform/paid-limits";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}
const assert = (await import("node:assert/strict")).default;

const ROOT = process.env.OP_ROOT || process.cwd();
const DAY = 86400_000;
const T0 = Date.parse("2026-03-01T12:00:00Z");
/** Day 1 is the first */
const day = (n: number) => new Date(T0 + (n - 1) * DAY).toISOString().slice(0, 10);

/** One day: this many people mailed, all else delivered */
const d = (n: number, people: number, o: Partial<RecordDay> = {}): RecordDay => {
  const bounced = o.bounced ?? 0;
  return { day: day(n), people, week: 1e9, delivered: people - bounced, gmail: 0, counted: people - bounced, bounced, complained: 0, newsletterDelivered: 0, newsletterUnsubscribed: 0, ...o };
};
const step = (days: RecordDay[], today: number) => replaySteps(days, day(today)).step;

await test("the plan's table: the day each limit opens, for 40, 100 and 1,000 a day and for the full limit", () => {
  const opens = (perDay: (limit: number) => number, until: number) => {
    const days: RecordDay[] = [];
    const out: Record<number, number> = {};
    for (let n = 1; n <= until; n++) {
      const limit = STEPS[step(days, n)].limit;
      out[limit] ??= n;
      days.push(d(n, perDay(limit)));
    }
    delete out[250];
    return out;
  };
  assert.deepEqual(opens(() => 40, 60), { 500: 8, 1000: 21, 2500: 46 });
  assert.deepEqual(opens(() => 100, 60), { 500: 4, 1000: 9, 2500: 19, 5000: 44 });
  assert.deepEqual(opens((l) => Math.min(l, 1000), 30), { 500: 3, 1000: 5, 2500: 7, 5000: 12, 10000: 17, 25000: 27 });
  assert.deepEqual(opens((l) => l, 30), { 500: 3, 1000: 5, 2500: 7, 5000: 12, 10000: 17, 25000: 22 });
});

await test("slowed at 8 bounces and 5%, not at 7 or under 5%; the same good addresses again hide nothing", () => {
  assert.equal(step([d(1, 40, { bounced: 7 })], 1), 1, "7 of 40");
  assert.equal(step([d(1, 161, { bounced: 8 })], 1), 1, "8 of 161");
  const s = replaySteps([d(1, 160, { bounced: 8 })], day(1));
  assert.deepEqual([s.step, s.why, s.slowedAt], [0, "8 of 160 people bounced", day(1)]);
  // 23 own addresses every day and 8 bad ones over the week: 31 different people
  const week = [1, 2, 3, 4, 5, 6, 7].map((n) => d(n, n === 7 ? 25 : 24, { bounced: n === 7 ? 2 : 1, week: 23 + n + (n === 7 ? 1 : 0) }));
  assert.equal(step(week.slice(0, 6), 6), 1);
  assert.equal(replaySteps(week, day(7)).why, "8 of 31 people bounced");
  // Bounces of eight days ago no longer count
  assert.equal(step([d(1, 20, { bounced: 4 }), d(8, 20, { bounced: 4 })], 8), 1);
  assert.equal(step([d(1, 20, { bounced: 4 }), d(7, 20, { bounced: 4 })], 7), 0);
});

await test("paused at 20 bounces and 10%, at 5 complaints and 0.5%, or at the second slow-down in 30 days", () => {
  assert.equal(step([d(1, 201, { bounced: 20 })], 1), 0, "just under 10%: slowed");
  assert.equal(step([d(1, 200, { bounced: 20 })], 1), -1);
  assert.equal(step([d(1, 2000, { complained: 1 })], 1), 1, "one complaint never slows");
  assert.equal(step([d(1, 2001, { complained: 2 })], 1), 1, "under 0.1%");
  assert.equal(step([d(1, 2000, { complained: 2 })], 1), 0);
  assert.equal(step([d(1, 1001, { complained: 5 })], 1), 0);
  assert.equal(step([d(1, 1000, { complained: 5 })], 1), -1);
  // Gmail tells nothing: the rate is of the others
  assert.equal(step([d(1, 4000, { complained: 2, gmail: 2000 })], 1), 0);
  const twice = (second: number) => [d(1, 100, { bounced: 8 }), ...[2, 3, 4].map((n) => d(n, 50)), d(second, 100, { bounced: 8 })];
  assert.equal(step(twice(20), 20), -1);
  assert.equal(step(twice(40), 40), 0, "39 days later: slowed again");
});

await test("back from slowed: 100 delivered over 3 days with under 2% bounces, one step below where it was; nothing opens on too many bounces; 60 quiet days", () => {
  const up = [d(1, 250), d(2, 250), d(3, 500), d(4, 500)];
  assert.equal(step(up, 5), 3);
  const slowed = [...up, d(5, 100, { bounced: 8, week: 100 })];
  assert.equal(step(slowed, 6), 0);
  assert.equal(step([...slowed, d(6, 50), d(7, 50)], 8), 0, "two days");
  assert.equal(step([...slowed, d(6, 30), d(7, 30), d(8, 30)], 9), 0, "90 delivered");
  assert.equal(step([...slowed, d(6, 50), d(7, 50), d(8, 50)], 9), 2);
  // 3 bounces of 150 is 2%: the next step waits; 2 bounces never matter
  assert.equal(step([d(1, 125, { bounced: 3, counted: 125 }), d(2, 25, { counted: 125 })], 3), 1);
  assert.equal(step([d(1, 50, { bounced: 2, counted: 125 }), d(2, 25, { counted: 125 })], 3), 2);
  // Replies open nothing
  assert.equal(step([d(1, 250, { counted: 0 }), d(2, 250, { counted: 0 }), d(3, 250, { counted: 0 })], 4), 1);
  // Two months without email: 1,000 at most
  const big = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((n) => d(n, n < 3 ? 250 : n < 5 ? 500 : n < 7 ? 1000 : 2500));
  assert.equal(step(big, 12), 5);
  assert.equal(step(big, 11 + 59), 5);
  assert.equal(step(big, 11 + 60), 3);
});

await test("the shared address stops at 500, over 1,000 needs DMARC", () => {
  const at = (n: number) => ({ step: n, since: "", why: "", slowedAt: null, delivered: 0, needed: null });
  assert.deepEqual(stepLimit(at(3), { ownDomain: false, dmarc: false }), { limit: 500, waitsFor: "own domain" });
  assert.deepEqual(stepLimit(at(5), { ownDomain: true, dmarc: false }), { limit: 1000, waitsFor: "dmarc" });
  assert.deepEqual(stepLimit(at(5), { ownDomain: true, dmarc: true }), { limit: 5000 });
  assert.deepEqual([stepLimit(at(0), { ownDomain: true, dmarc: true }).limit, stepLimit(at(-1), { ownDomain: true, dmarc: true }).limit], [50, 0]);
  assert.equal(recordDomain("acme", "Acme <hi@acme.example>"), "acme.example");
  assert.equal(recordDomain("acme", "nonsense"), "");
});

function company() {
  const db = new DatabaseSync(":memory:");
  const sql = sqlShim(db) as any;
  sql.exec(MAIL_RECORD_SQL);
  const row = (n: number, domain = "", kind = "app") => ({ ...(db.prepare("SELECT * FROM mail_day WHERE day = ? AND domain = ? AND kind = ?").get(day(n), domain, kind) as any) });
  return { db, sql, row };
}
const at = (n: number, ms = 0) => T0 + (n - 1) * DAY + ms;

await test("counting: people once a day, an event once and on the day of its send, how fast bounces come back, unsubscribes, refusals", () => {
  const { sql, row } = company();
  const send = (id: string, to: string, n: number, kind: any = "app") => recordSent(sql, { resendId: id, kind, domain: "", to }, at(n));
  send("a1", "ann@gmail.com", 1);
  send("a2", "Ann+1@gmail.com", 1);
  send("a2", "Ann+1@gmail.com", 1);
  send("b1", "bob@x.example", 1);
  send("c1", "carl@x.example", 1);
  recordEvent(sql, "a1", "delivered", at(1));
  recordEvent(sql, "a1", "delivered", at(1));
  recordEvent(sql, "b1", "bounced", at(1, 180_000));
  recordEvent(sql, "c1", "bounced", at(3));
  recordEvent(sql, "unknown", "bounced", at(1));
  recordRefused(sql, "app", "", at(1));
  const r = row(1);
  assert.deepEqual([r.sent, r.people, r.delivered, r.gmail, r.bounced, r.bounced_3m, r.bounced_30m, r.refused], [4, 3, 1, 1, 2, 1, 1, 1]);
  send("n1", "ann@gmail.com", 2, "newsletter");
  recordUnsubscribed(sql, "newsletter", "ann@gmail.com");
  recordUnsubscribed(sql, "newsletter", "ann@gmail.com");
  recordUnsubscribed(sql, "newsletter", "nobody@x.example");
  assert.equal(row(2, "", "newsletter").unsubscribed, 1);
  // Counting never stops a send: no tables is only a log line
  const error = console.error;
  console.error = () => {};
  try {
    recordSent(sqlShim(new DatabaseSync(":memory:")), { resendId: "x", kind: "app", domain: "", to: "a@x.example" });
  } finally {
    console.error = error;
  }
});

await test("replies: a database from before they were counted gets the columns once, its days stay unknown, new days count; first emails open no step", async () => {
  const db = new DatabaseSync(":memory:");
  const sql = sqlShim(db) as any;
  // The tables as they were
  sql.exec(MAIL_RECORD_SQL.replace("    replied INTEGER DEFAULT 0,\n", "").replace(",\n    replied INTEGER NOT NULL DEFAULT 0", ""));
  assert.ok(!(db.prepare("SELECT sql FROM sqlite_master WHERE name IN ('mail_day', 'mail_sent')").all() as any[]).some((t) => t.sql.includes("replied")));
  db.prepare("INSERT INTO mail_sent (resend_id, at, day, domain, kind, address) VALUES ('old', ?, ?, '', 'reply', 'ann@x.example')").run(at(1), day(1));
  db.prepare("INSERT INTO mail_day (day, domain, kind, sent, people, delivered) VALUES (?, '', 'reply', 4, 4, 4)").run(day(1));
  sql.exec(MAIL_RECORD_SQL);
  for (let i = 0; i < 2; i++) addReplyCounts(sql);
  const row = (n: number, kind = "reply") => ({ ...(db.prepare("SELECT sent, people, delivered, replied FROM mail_day WHERE day = ? AND kind = ?").get(day(n), kind) as any) });
  recordReplied(sql, "ann@x.example", at(2));
  recordSent(sql, { resendId: "same-day", kind: "reply", domain: "", to: "bob@x.example" }, at(1));
  recordReplied(sql, "bob@x.example", at(2));
  assert.deepEqual(row(1), { sent: 5, people: 5, delivered: 4, replied: null }, "unknown, not 0 or 2");
  recordSent(sql, { resendId: "n1", kind: "reply", domain: "", to: "ann@x.example" }, at(3));
  assert.equal(row(3).replied, 0);
  recordReplied(sql, "ann@x.example", at(4));
  recordReplied(sql, "ann@x.example", at(5));
  assert.equal(row(3).replied, 1);
  addReplyCounts(sql);
  assert.equal(row(3).replied, 1, "a later start changes nothing");

  // Unknown for the founder too, and in D1
  const { DB } = d1();
  const numbers = async () => (await mailNumbers(DB, "c1", at(5)))!;
  assert.equal(mailNumbersLine(await numbers()), "", "nothing sent: no line");
  assert.equal(mailNumbersForAi(await numbers()), "none sent in the last 30 days");
  const { db: old, DB: before } = d1();
  old.prepare("INSERT INTO mail_record_day (company_id, user_id, day, domain, kind, sent, people, delivered, bounced) VALUES ('c1', 'u1', ?, '', 'reply', 40, 40, 39, 1)").run(day(1));
  const unknown = (await mailNumbers(before, "c1", at(5)))!;
  assert.equal(mailNumbersLine(unknown), "40 sent · 2.5% bounced · replies unknown");
  assert.deepEqual((({ replied, repliedPercent }) => [replied, repliedPercent])((mailNumbersForAi(unknown) as any).kinds[0]), ["unknown", undefined]);
  // A newer day with only a failed send says nothing about replies
  before.prepare("INSERT INTO mail_record_day (company_id, user_id, day, domain, kind, refused, replied) VALUES ('c1', 'u1', ?, '', 'reply', 1, 0)").bind(day(2)).run();
  const still = (await mailNumbers(before, "c1", at(5)))!;
  assert.deepEqual([still[0].replied, still[0].replyOf, still[0].replySince, mailNumbersLine(still)], [null, 0, null, "40 sent · 2.5% bounced · replies unknown"]);
  assert.equal((mailNumbersForAi(still) as any).kinds[0].replied, "unknown");
  assert.equal(((await mailRecordOverview(before, at(5))) as any).kinds[0].replyPercent, null);
  const realNow = Date.now;
  try {
    Date.now = () => at(5);
    assert.equal(await copyMailRecord({ sql, db: DB, companyId: "c1", dmarc: async () => true }, at(5)), true);
  } finally {
    Date.now = realNow;
  }
  // 5 emails without and 1 with replies counted: the rate is of the 1
  assert.deepEqual((({ sent, replied, repliedPercent, repliesCountedSince }) => [sent, replied, repliedPercent, repliesCountedSince])((mailNumbersForAi(await numbers()) as any).kinds[0]), [6, 1, 100, day(3)]);
  const seen = (await mailRecordOverview(DB, at(5))) as any;
  assert.deepEqual(seen.kinds.map((k: any) => [k.kind, k.sent, k.replied, k.replyOf, k.replyPercent]), [["reply", 6, 1, 1, 100]]);
  assert.deepEqual([seen.companies[0].replied, seen.companies[0].replyPercent], [1, 100]);

  // No limit changes: 300 delivered first emails are toward no step, as 300 replies; 300 app emails are
  const toward = async (kind: any) => {
    const c = company();
    for (let i = 0; i < 300; i++) {
      recordSent(c.sql, { resendId: `s${i}`, kind, domain: "", to: `p${i}@x.example` }, at(1));
      recordEvent(c.sql, `s${i}`, "delivered", at(1));
    }
    const s = (await stepsNow(c.sql, async () => true, at(1)))[0];
    return [s.step, s.delivered, s.people];
  };
  assert.deepEqual([await toward("reply"), await toward("first_contact"), (await toward("app"))[1]], [[1, 0, 300], [1, 0, 300], 125]);
});

function d1() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE company (id TEXT PRIMARY KEY, user_id TEXT, slug TEXT);
    CREATE TABLE revenue_event (user_id TEXT, kind TEXT, amount_usd REAL); CREATE TABLE wallet_ledger (id INTEGER PRIMARY KEY, user_id TEXT, kind TEXT, amount_micros INTEGER, stripe_id TEXT, ref TEXT);
    INSERT INTO company VALUES ('c1', 'u1', 'acme'), ('c2', 'u2', 'beta')`);
  for (const m of ["0124_mail_record", "0131_mail_replies"]) db.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(q, a),
    first: async () => db.prepare(q).get(...args) ?? null,
    all: async () => ({ results: db.prepare(q).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(q).run(...args).changes) } })
  });
  return { db, DB: { prepare: (q: string) => stmt(q), batch: async (l: any[]) => Promise.all(l.map((s) => s.run())) } as unknown as D1Database };
}

await test("the copy: only what changed, at most every 5 minutes; different people over the week; the owner of the day; an hour's wait after a failure; kept after the company is deleted; gone after 90 days", async () => {
  forgetPaidAccounts();
  const c = company();
  const { db, DB } = d1();
  const dmarc = async () => true;
  const copy = (n: number, ms = 0) => copyMailRecord({ sql: c.sql, db: DB, companyId: "c1", dmarc }, at(n, ms));
  const realNow = Date.now;
  try {
    Date.now = () => at(3);
    assert.equal(mailCopyAt(c.sql), null, "nothing counted");
    for (let n = 1; n <= 3; n++) {
      for (let i = 0; i < 5; i++) recordSent(c.sql, { resendId: `g${n}-${i}`, kind: "app", domain: "acme.example", to: `own${i}@x.example` }, at(n));
      recordSent(c.sql, { resendId: `b${n}`, kind: "app", domain: "", to: `bad${n}@x.example` }, at(n));
      recordEvent(c.sql, `b${n}`, "bounced", at(n));
    }
    assert.equal(mailCopyAt(c.sql), 0);
    assert.equal(await copy(3), true);
    assert.equal(mailCopyAt(c.sql), null, "all copied");
    const rows = () => db.prepare("SELECT day, domain, user_id, sent, people, bounced FROM mail_record_day ORDER BY day, domain").all().map((r) => ({ ...(r as any) }));
    assert.equal(rows().length, 6);
    assert.deepEqual(rows()[0], { day: day(1), domain: "", user_id: "u1", sent: 1, people: 1, bounced: 1 });
    const steps = () => db.prepare("SELECT domain, people, step, paid FROM mail_record_step ORDER BY domain").all().map((r) => Object.values(r as any));
    assert.deepEqual(steps(), [["", 3, 1, 0], ["*", 8, 1, 0], ["acme.example", 5, 1, 0]], "8 different people, not 18");
    // New counts wait for the 5 minutes; the company has a new owner meanwhile
    db.exec("UPDATE company SET user_id = 'u2' WHERE id = 'c1'");
    recordEvent(c.sql, "g1-0", "delivered", at(3));
    assert.equal(mailCopyAt(c.sql), at(3) + MAIL_RECORD.copyMs);
    await copy(3, MAIL_RECORD.copyMs);
    assert.equal(rows()[1].user_id, "u1", "the day stays its owner's");
    // D1 down: again in an hour, nothing lost
    recordEvent(c.sql, "g1-1", "delivered", at(3));
    const error = console.error;
    console.error = () => {};
    db.exec("ALTER TABLE mail_record_day RENAME TO away");
    assert.equal(await copy(3, 2 * MAIL_RECORD.copyMs), false);
    console.error = error;
    assert.equal(mailCopyAt(c.sql), at(3) + 2 * MAIL_RECORD.copyMs + MAIL_RECORD.retryMs);
    db.exec("ALTER TABLE away RENAME TO mail_record_day");
    assert.equal(await copy(3, 2 * 3600_000), true);
    assert.equal((db.prepare("SELECT delivered FROM mail_record_day WHERE day = ? AND domain = 'acme.example'").get(day(1)) as any).delivered, 2);
    // The admin: most bounces first, the rate of different people
    db.prepare("INSERT INTO mail_record_day (company_id, user_id, day, domain, kind, sent, bounced) VALUES ('c2', 'u2', ?, '', 'app', 50, 9)").run(day(3));
    const seen = (await mailRecordOverview(DB, at(3))) as any;
    assert.deepEqual(seen.companies.map((x: any) => [x.slug, x.bounced, x.bouncePercent]), [["beta", 9, 100], ["acme", 3, 37.5]]);
    assert.deepEqual(seen.bounceSpeed.map((x: any) => ({ ...x })), [{ kind: "app", bounced: 12, within3Minutes: 3, within30Minutes: 3 }]);
    const one = (await mailRecordOf(c.sql, dmarc, at(3))) as any;
    assert.equal(one.steps.length, 3);
    assert.ok(!JSON.stringify(one).includes("x.example"), "no addresses");
    // Deleted: the company's own tables are empty, D1 keeps the record for 90 days
    clearMailRecord(c.sql);
    assert.equal((c.db.prepare("SELECT COUNT(*) AS n FROM mail_sent").get() as any).n, 0);
    await pruneRetention(DB, at(91), ["mail_record_day", "mail_record_step"]);
    assert.equal(rows().length, 7);
    await pruneRetention(DB, at(92), ["mail_record_day", "mail_record_step"]);
    assert.equal(rows()[0].day, day(2));
    await pruneRetention(DB, at(200), ["mail_record_day", "mail_record_step"]);
    assert.equal(rows().length + steps().length, 0);
    assert.equal((await stepsNow(c.sql, dmarc, at(3))).length, 0);
  } finally {
    Date.now = realNow;
  }
});

await test("the company's object: the first event copies at once, the next waits for the alarm; an eval company never copies and sets no alarm; a deleted company's late event makes no tables", async () => {
  forgetPaidAccounts();
  const object = (o: { evalCompany?: boolean; tables?: boolean } = {}) => {
    const db = new DatabaseSync(":memory:");
    const sql = sqlShim(db) as any;
    if (o.tables !== false) sql.exec(MAIL_RECORD_SQL);
    const { db: main, DB } = d1();
    const waits: Promise<unknown>[] = [];
    let alarm: number | null = null;
    const self: any = Object.assign(Object.create(CompanyDO.prototype), {
      env: { DB },
      ctx: { storage: { sql, get: async () => "c1", getAlarm: async () => alarm, setAlarm: async (at: number) => void (alarm = at) }, waitUntil: (p: Promise<unknown>) => void waits.push(p) },
      mailCopying: false,
      isEvalCompany: async () => !!o.evalCompany
    });
    const settle = async () => {
      while (waits.length) await waits.shift();
    };
    return { db, sql, main, self, settle, alarm: () => alarm, copied: () => Number((main.prepare("SELECT COALESCE(SUM(delivered), 0) AS n FROM mail_record_day").get() as any).n) };
  };
  const event = (x: any, id: string) => x.self.companyMailEvent({ resendId: id, what: "delivered", at: Date.now() });
  let x = object();
  for (const id of ["r1", "r2"]) recordSent(x.sql, { resendId: id, kind: "reply", domain: "", to: `${id}@x.example` });
  await event(x, "r1");
  await x.settle();
  assert.deepEqual([x.copied(), x.alarm()], [1, null]);
  await event(x, "r2");
  await x.settle();
  assert.equal(x.copied(), 1);
  assert.ok(x.alarm()! > Date.now() + MAIL_RECORD.copyMs - 60_000 && x.alarm()! <= Date.now() + MAIL_RECORD.copyMs);
  x = object({ evalCompany: true });
  recordSent(x.sql, { resendId: "r1", kind: "reply", domain: "", to: "a@x.example" });
  await event(x, "r1");
  await x.settle();
  assert.deepEqual([x.copied(), x.alarm()], [0, null]);
  x = object({ tables: false });
  await event(x, "r1");
  await x.settle();
  assert.equal(x.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master").get()!.n, 0);
});

await test("the company's own email pauses itself to people who never wrote: 3 people bounced and 4% in 7 days, or one spam complaint; told once; app email goes on; the owner turns it back on and what came back is forgiven", async () => {
  const company = () => {
    const sql = sqlShim(new DatabaseSync(":memory:")) as any;
    sql.exec(MAIL_RECORD_SQL);
    sql.exec(APP_MAIL_SQL);
    const mail = new CompanyAppMail({ sql } as any);
    const told: unknown[][] = [];
    const waits: Promise<unknown>[] = [];
    const self: any = Object.assign(Object.create(CompanyDO.prototype, { apps: { value: { mail } } }), {
      env: {},
      ctx: { storage: { sql, get: async () => "c1" }, waitUntil: (p: Promise<unknown>) => void waits.push(p) },
      regionGate: async () => {},
      ensureInit: async () => {},
      hasApps: () => true,
      copyMailSoon: () => {},
      appMailPausedAlert: async (...a: unknown[]) => void told.push(a)
    });
    let n = 0;
    /** One email to them, and what came back */
    const mailed = async (to: string, what?: "delivered" | "bounced" | "complained", o: { kind?: "reply" | "first_contact" | "app" | "newsletter"; ago?: number } = {}) => {
      const resendId = `m${++n}`;
      recordSent(sql, { resendId, kind: o.kind || "first_contact", domain: "", to }, Date.now() - (o.ago || 0) * DAY);
      if (what) await self.companyMailEvent({ resendId, what, at: Date.now() });
      return resendId;
    };
    return { sql, mail, told, self, waits, mailed, paused: () => mail.paused("company_paused")?.reason ?? null };
  };
  assert.deepEqual([COMPANY_MAIL_PAUSE.bounces, COMPANY_MAIL_PAUSE.bounceRate, COMPANY_MAIL_PAUSE.complaints, COMPANY_MAIL_PAUSE.windowDays], [3, 0.04, 1, 7]);

  let c = company();
  for (const to of ["a@x.example", "b@x.example", "b+again@x.example"]) await c.mailed(to, "bounced");
  assert.equal(c.paused(), null, "two people, one of them twice");
  await c.mailed("ok@x.example", "delivered");
  await c.mailed("c@x.example", "bounced", { kind: "reply" });
  assert.equal(c.paused(), "3 of the 4 people your company emailed in the last 7 days bounced.");
  assert.equal(c.mail.paused(), null, "its apps' email goes on");
  await c.mailed("d@x.example", "bounced");
  assert.deepEqual(c.told, [[c.paused(), false, true]], "the founder and the owner, once");
  // Back on: what came back so far is forgiven, a late one counts again
  const late = await c.mailed("late@x.example");
  assert.deepEqual(await c.self.appMailSetPaused(false), { ok: true, wasPaused: true });
  assert.equal(c.paused(), null);
  await c.mailed("e@x.example", "bounced");
  assert.equal(c.paused(), null);
  await c.self.companyMailEvent({ resendId: late, what: "complained", at: Date.now() });
  assert.equal(c.paused(), "1 person marked an email from your company as spam.");
  assert.equal(c.told.length, 2);

  // 3 of 76 is under 4%, 3 of 75 isn't; a bounce of over 7 days ago doesn't count, nor do its apps' and newsletters'
  for (const [people, paused] of [[76, false], [75, true]] as const) {
    c = company();
    await c.mailed("old@x.example", "bounced", { ago: 8 });
    for (const kind of ["app", "newsletter"] as const) for (let i = 0; i < 4; i++) await c.mailed(`${kind}${i}@x.example`, "bounced", { kind });
    for (let i = 0; i < people - 3; i++) await c.mailed(`ok${i}@x.example`);
    for (let i = 0; i < 3; i++) await c.mailed(`bad${i}@x.example`, "bounced");
    assert.equal(!!c.paused(), paused, `3 of ${people}`);
  }
  // A complaint can come after more than a week
  c = company();
  await c.mailed("spam@x.example", "complained", { kind: "reply", ago: 9 });
  assert.match(String(c.paused()), /^1 person marked/);
  // Lifting only its own pause keeps what its apps' email got back
  c.sql.exec("INSERT INTO app_mail_event (at, kind, address) VALUES (?, 'bounce', 'app@x.example')", Date.now());
  await c.self.appMailSetPaused(false);
  assert.equal(c.sql.exec("SELECT 1 FROM app_mail_event").toArray().length, 1);
  c.mail.pause("apps.", Date.now(), true);
  await c.self.appMailSetPaused(false);
  assert.equal(c.sql.exec("SELECT 1 FROM app_mail_event").toArray().length, 0);
  // In the trash: counted, not paused (nobody could be told)
  c = company();
  c.sql.exec("CREATE TABLE company_trashed (id INTEGER)");
  await c.mailed("spam@x.example", "complained");
  assert.deepEqual([c.paused(), c.told.length], [null, 0]);
  // What the founder and the owner are told, each pause once
  c = company();
  delete c.self.appMailPausedAlert;
  const alerts = new DatabaseSync(":memory:");
  alerts.exec("CREATE TABLE alert_log (kind TEXT PRIMARY KEY, last_sent TEXT)");
  c.self.env = { DB: { prepare: (q: string) => ({ bind: (...a: any[]) => ({ first: async () => alerts.prepare(q).get(...a) ?? null }) }) } };
  c.self.storedSlug = async () => "acme";
  c.sql.exec(CARD_TABLE_SQL);
  for (let i = 0; i < 2; i++) {
    await c.mailed(`spam${i}@x.example`, "complained");
    await Promise.all(c.waits);
    await c.self.appMailSetPaused(false);
    await new Promise((done) => setTimeout(done, 5));
  }
  assert.equal(alerts.prepare("SELECT COUNT(*) AS n FROM alert_log").get()!.n, 2);
  const cards = c.sql.exec("SELECT title, body FROM card").toArray();
  assert.equal(cards.length, 2);
  assert.equal(cards[0].title, "Your company's email to new people is paused");
  assert.match(cards[0].body, /stopped: 1 person marked an email from your company as spam\. Answers to people who wrote, and email to buyers, still go, and so do your apps' email and newsletters\./);
  // Already paused for its apps: nothing to tell
  c = company();
  c.mail.pause("apps.", Date.now(), true);
  await c.mailed("spam@x.example", "complained");
  assert.deepEqual([c.paused(), c.told.length], [null, 0]);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
