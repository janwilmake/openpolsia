// How well a company's email arrives: counted per day, per domain and per
// kind (app email, newsletter, replies, and first emails to people who made
// contact elsewhere: sendMail contactedVia) in the company's own database, and
// copied to D1 at most every five minutes. From those counts follows the
// step the company WOULD have in the limits that grow with good sending
// (STEPS). It is only shown to the admin: no limit reads it, and counting
// never stops a send.
//
// - A send is counted on its day; what comes back (delivered, bounced,
//   marked as spam, unsubscribed, answered) on the day of its send, so a
//   day's bounces are always some of the people mailed that day.
// - People, not emails: rates are of the different people mailed in 7 days
//   (mail_week), so the same good addresses every day hide no bad ones.
// - The step is worked out again from the days each time (replaySteps), so
//   there is no state to go wrong while the rules are being measured.
// - The D1 rows hold no address. They stay 90 days, also when the company or
//   the domain is removed (a bad record isn't wiped by starting again), and
//   go with the owner's account (account.ts).
// - What came back for the company's own email also pauses it to people who
//   never wrote (companyMailCounts; app-mail.ts COMPANY_MAIL_PAUSE): from
//   the emails themselves, not from the steps.
// - Not known: what happened to email sent before this was deployed; replied
//   is NULL for the days before replies were counted (unknown, not 0).
// - What the founder and the admin see of it: mail-numbers.ts.

import type { Env } from "../../platform/types";
import { knownPaidCompany } from "../../platform/paid-limits";
import { companyAddresses } from "../../platform/hosts";
import { addressKey, singleAddress } from "./mail";
import { doh, guessZone } from "../domains/domain-dns";

export type MailKind = "app" | "newsletter" | "reply" | "first_contact";

const DAY_MS = 86400_000;
export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const msOf = (day: string) => Date.parse(`${day}T00:00:00Z`);

export const MAIL_RECORD = {
  /** The day counts, in the company's database and in D1 */
  keepDays: 90,
  /** Which email an event belongs to (the app email log keeps as long) */
  sentDays: 14,
  copyMs: 5 * 60_000,
  /** D1 refused the copy: the next try */
  retryMs: 3600_000
};

// ---------- Counting (the company's own database) ----------

export const MAIL_RECORD_SQL = `
  CREATE TABLE IF NOT EXISTS mail_day (
    day TEXT NOT NULL,
    domain TEXT NOT NULL,
    kind TEXT NOT NULL,
    sent INTEGER NOT NULL DEFAULT 0,
    people INTEGER NOT NULL DEFAULT 0,
    delivered INTEGER NOT NULL DEFAULT 0,
    gmail INTEGER NOT NULL DEFAULT 0,
    bounced INTEGER NOT NULL DEFAULT 0,
    bounced_3m INTEGER NOT NULL DEFAULT 0,
    bounced_30m INTEGER NOT NULL DEFAULT 0,
    complained INTEGER NOT NULL DEFAULT 0,
    unsubscribed INTEGER NOT NULL DEFAULT 0,
    refused INTEGER NOT NULL DEFAULT 0,
    replied INTEGER DEFAULT 0,
    rev INTEGER NOT NULL DEFAULT 0,
    copied INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, domain, kind)
  );
  CREATE TABLE IF NOT EXISTS mail_sent (
    resend_id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    day TEXT NOT NULL,
    domain TEXT NOT NULL,
    kind TEXT NOT NULL,
    address TEXT NOT NULL,
    delivered INTEGER NOT NULL DEFAULT 0,
    bounced INTEGER NOT NULL DEFAULT 0,
    complained INTEGER NOT NULL DEFAULT 0,
    unsubscribed INTEGER NOT NULL DEFAULT 0,
    replied INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS mail_sent_by_day ON mail_sent (day, domain, address);
  CREATE TABLE IF NOT EXISTS mail_week (
    day TEXT NOT NULL,
    domain TEXT NOT NULL,
    people INTEGER NOT NULL,
    PRIMARY KEY (day, domain)
  );
  CREATE TABLE IF NOT EXISTS mail_record_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

/** Tables from before replies were counted get their column; the days they
 *  have stay unknown (NULL, also after + 1). */
export function addReplyCounts(sql: any): void {
  const has = (table: string) => sql.exec(`PRAGMA table_info(${table})`).toArray().some((c: { name: string }) => c.name === "replied");
  if (!has("mail_sent")) sql.exec("ALTER TABLE mail_sent ADD COLUMN replied INTEGER NOT NULL DEFAULT 0");
  if (has("mail_day")) return;
  sql.exec("ALTER TABLE mail_day ADD COLUMN replied INTEGER DEFAULT 0");
  sql.exec("UPDATE mail_day SET replied = NULL");
}

const COUNTS = ["sent", "people", "delivered", "gmail", "bounced", "bounced_3m", "bounced_30m", "complained", "unsubscribed", "refused", "replied"] as const;
type Count = (typeof COUNTS)[number];

/** Counting must never stop a send or a webhook. */
function quietly(what: string, fn: () => void): void {
  try {
    fn();
  } catch (e) {
    console.error(`mail record: ${what} not counted`, String(e).slice(0, 200));
  }
}

function add(sql: any, day: string, domain: string, kind: string, counts: Count[]): void {
  if (!counts.length) return;
  sql.exec(
    `INSERT INTO mail_day (day, domain, kind, ${counts.join(", ")}, rev) VALUES (?, ?, ?, ${counts.map(() => "1").join(", ")}, 1)
     ON CONFLICT(day, domain, kind) DO UPDATE SET ${counts.map((c) => `${c} = ${c} + 1`).join(", ")}, rev = rev + 1`,
    day,
    domain,
    kind
  );
}

/** The own domain an address is on, or "" for our shared ones. */
export function recordDomain(slug: string, from: string): string {
  const a = singleAddress(from);
  return !a || companyAddresses(slug).includes(a) ? "" : a.slice(a.lastIndexOf("@") + 1);
}

/** One live email went out. */
export function recordSent(sql: any, mail: { resendId: string; kind: MailKind; domain: string; to: string }, now = Date.now()): void {
  quietly("a send", () => {
    const day = dayOf(now);
    const address = addressKey(mail.to);
    const again = sql.exec("SELECT 1 FROM mail_sent WHERE address = ? AND day = ? AND domain = ? LIMIT 1", address, day, mail.domain).toArray().length > 0;
    const added = sql
      .exec(
        "INSERT INTO mail_sent (resend_id, at, day, domain, kind, address) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(resend_id) DO NOTHING RETURNING resend_id",
        mail.resendId || `unknown:${crypto.randomUUID()}`,
        now,
        day,
        mail.domain,
        mail.kind,
        address
      )
      .toArray();
    // (The same id: a repeated request that Resend sent once)
    if (added.length) add(sql, day, mail.domain, mail.kind, again ? ["sent"] : ["sent", "people"]);
  });
}

/** An email that didn't go: a limit, a blocked address, or Resend said no.
 *  App email is refused before its address is chosen: counted as shared. */
export function recordRefused(sql: any, kind: MailKind, domain = "", now = Date.now()): void {
  quietly("a refusal", () => add(sql, dayOf(now), domain, kind, ["refused"]));
}

interface SentRow {
  resend_id: string;
  at: number;
  day: string;
  domain: string;
  kind: string;
  address: string;
  delivered: number;
  bounced: number;
  complained: number;
  unsubscribed: number;
  replied: number;
}

/** What came back for one email, by its id at Resend: each once. */
export function recordEvent(sql: any, resendId: string, what: "delivered" | "bounced" | "complained", at = Date.now()): void {
  quietly("an event", () => {
    const row = sql.exec("SELECT * FROM mail_sent WHERE resend_id = ?", resendId).toArray()[0] as SentRow | undefined;
    if (!row || row[what]) return;
    const before = sql.exec(`SELECT 1 FROM mail_sent WHERE address = ? AND day = ? AND domain = ? AND ${what} > 0 LIMIT 1`, row.address, row.day, row.domain).toArray().length > 0;
    sql.exec(`UPDATE mail_sent SET ${what} = 1 WHERE resend_id = ?`, resendId);
    if (what === "delivered") return add(sql, row.day, row.domain, row.kind, row.address.endsWith("@gmail.com") ? ["delivered", "gmail"] : ["delivered"]);
    if (before) return;
    if (what === "complained") return add(sql, row.day, row.domain, row.kind, ["complained"]);
    const after = at - row.at;
    add(sql, row.day, row.domain, row.kind, ["bounced", ...(after <= 3 * 60_000 ? (["bounced_3m"] as const) : []), ...(after <= 30 * 60_000 ? (["bounced_30m"] as const) : [])]);
  });
}

/** The company's own email (sendMail, replies), in different people: mailed
 *  and bounced since a time, and who marked one as spam in sentDays (a
 *  complaint can come days later). Forgiven ones (2) no longer count. */
export function companyMailCounts(sql: any, since: number): { people: number; bounced: number; complained: number } {
  const row = sql
    .exec(
      `SELECT COUNT(DISTINCT CASE WHEN at >= ?1 THEN address END) AS people, COUNT(DISTINCT CASE WHEN at >= ?1 AND bounced = 1 THEN address END) AS bounced,
         COUNT(DISTINCT CASE WHEN complained = 1 THEN address END) AS complained
       FROM mail_sent WHERE kind IN ('reply', 'first_contact')`,
      since
    )
    .toArray()[0];
  return { people: Number(row.people), bounced: Number(row.bounced), complained: Number(row.complained) };
}

/** The company's email is turned back on (app-mail.ts unpause): what came
 *  back so far no longer pauses it. The day counts stay. */
export function forgiveCompanyMail(sql: any): void {
  for (const what of ["bounced", "complained"]) sql.exec(`UPDATE mail_sent SET ${what} = 2 WHERE ${what} = 1 AND kind IN ('reply', 'first_contact')`);
}

/** Someone unsubscribed: counted for the last email of that kind they got
 *  ("company": the link to stop in email of the company itself). */
export function recordUnsubscribed(sql: any, kind: "app" | "newsletter" | "company", address: string): void {
  quietly("an unsubscribe", () => {
    const key = addressKey(singleAddress(address) || address);
    const row = sql.exec("SELECT * FROM mail_sent WHERE address = ? AND kind IN (?, ?) ORDER BY at DESC LIMIT 1", key, ...(kind === "company" ? ["reply", "first_contact"] : [kind, kind])).toArray()[0] as SentRow | undefined;
    if (!row || row.unsubscribed) return;
    sql.exec("UPDATE mail_sent SET unsubscribed = 1 WHERE resend_id = ?", row.resend_id);
    add(sql, row.day, row.domain, row.kind, ["unsubscribed"]);
  });
}

/** A person wrote to the company (the caller checked who: not automated, the
 *  From authenticated): a reply to the last email they got from it in
 *  sentDays, once per email. */
export function recordReplied(sql: any, address: string, now = Date.now()): void {
  quietly("a reply", () => {
    const row = sql.exec("SELECT * FROM mail_sent WHERE address = ? AND at >= ? ORDER BY at DESC LIMIT 1", addressKey(address), now - MAIL_RECORD.sentDays * DAY_MS).toArray()[0] as SentRow | undefined;
    if (!row || row.replied) return;
    sql.exec("UPDATE mail_sent SET replied = 1 WHERE resend_id = ?", row.resend_id);
    add(sql, row.day, row.domain, row.kind, ["replied"]);
  });
}

/** For each day with news: the different people mailed in the 7 days up to
 *  it, per domain and for the company ("*"). Before the counts are read. */
function countWeeks(sql: any): void {
  const days = sql.exec("SELECT DISTINCT day FROM mail_day WHERE rev > copied").toArray() as { day: string }[];
  for (const { day } of days) {
    const first = dayOf(msOf(day) - 6 * DAY_MS);
    // Its emails are partly forgotten: the count made then stays
    if (msOf(first) < Date.now() - MAIL_RECORD.sentDays * DAY_MS) continue;
    const put = "INSERT INTO mail_week (day, domain, people) VALUES (?, ?, ?) ON CONFLICT(day, domain) DO UPDATE SET people = excluded.people";
    for (const r of sql.exec("SELECT domain, COUNT(DISTINCT address) AS n FROM mail_sent WHERE day >= ? AND day <= ? GROUP BY domain", first, day).toArray() as { domain: string; n: number }[]) {
      sql.exec(put, day, r.domain, r.n);
    }
    sql.exec(put, day, "*", (sql.exec("SELECT COUNT(DISTINCT address) AS n FROM mail_sent WHERE day >= ? AND day <= ?", first, day).toArray()[0] as { n: number }).n);
  }
}

// ---------- The step a company would have ----------

interface Step {
  limit: number;
  /** One day counts for at most this share of the limit toward the next step */
  dayShare: number;
}

/** Emails a day per step; a step opens when the limit before it was
 *  delivered once. STEPS[0]: slowed. */
export const STEPS: Step[] = [
  { limit: 50, dayShare: 1 },
  { limit: 250, dayShare: 1 / 2 },
  { limit: 500, dayShare: 1 / 2 },
  { limit: 1000, dayShare: 1 / 2 },
  { limit: 2500, dayShare: 1 / 5 },
  { limit: 5000, dayShare: 1 / 5 },
  { limit: 10_000, dayShare: 1 / 5 },
  { limit: 25_000, dayShare: 1 / 5 }
];

export const STEP_RULES = {
  windowDays: 7,
  /** Going up: under this bounce rate, or fewer than okBounces */
  okBounceRate: 0.02,
  okBounces: 3,
  okComplaintRate: 0.0005,
  okComplaints: 1,
  okUnsubscribeRate: 0.02,
  okUnsubscribes: 10,
  /** From this step on: the strict rules for bounces, and a DMARC record */
  bigStep: 4,
  slow: { bounces: 8, bounceRate: 0.05, bigBounces: 25, bigBounceRate: 0.03, complaints: 2, complaintRate: 0.001 },
  pause: { bounces: 20, bounceRate: 0.1, complaints: 5, complaintRate: 0.005, secondSlowDays: 30 },
  back: { delivered: 100, days: 3, bounceRate: 0.02 },
  idleDays: 60,
  idleStep: 3,
  /** Our shared address stops here */
  sharedStep: 2
};

/** One day of one company (or of one of its domains), all kinds together. */
export interface RecordDay {
  day: string;
  /** Different people that day, and in the 7 days up to it */
  people: number;
  week: number;
  /** Everything delivered, and how much of it to Gmail */
  delivered: number;
  gmail: number;
  /** Delivered app email and newsletters: replies and first emails open no step */
  counted: number;
  bounced: number;
  complained: number;
  newsletterDelivered: number;
  newsletterUnsubscribed: number;
}

export interface StepNow {
  /** 1 to 7; 0 slowed; -1 paused */
  step: number;
  since: string;
  why: string;
  slowedAt: string | null;
  /** Delivered toward the next step, and how much it takes */
  delivered: number;
  needed: number | null;
}

/** The step at the end of `today`, from the days with email (any order). */
export function replaySteps(input: RecordDay[], today: string): StepNow {
  const R = STEP_RULES;
  const days = new Map(input.filter((d) => d.day <= today && (d.people > 0 || d.delivered > 0)).map((d) => [d.day, d]));
  const first = [...days.keys()].sort()[0];
  if (!first) return { step: 1, since: today, why: "no email yet", slowedAt: null, delivered: 0, needed: STEPS[1].limit };
  const sum = (from: number, to: number) => {
    let week = Infinity;
    const t = { people: 0, delivered: 0, gmail: 0, bounced: 0, complained: 0, newsletterDelivered: 0, newsletterUnsubscribed: 0, days: 0 };
    for (let at = from; at <= to; at += DAY_MS) {
      const d = days.get(dayOf(at));
      if (!d) continue;
      t.people += d.people;
      week = d.week;
      t.delivered += d.delivered;
      t.gmail += d.gmail;
      t.bounced += d.bounced;
      t.complained += d.complained;
      t.newsletterDelivered += d.newsletterDelivered;
      t.newsletterUnsubscribed += d.newsletterUnsubscribed;
      if (d.delivered > 0) t.days++;
    }
    // (A shorter time than a week has at most the people of each day together)
    t.people = Math.min(t.people, week);
    return t;
  };
  const rate = (n: number, of: number) => n / Math.max(of, n, 1);
  // Gmail reports no complaints: only the others' mail says something
  const complaints = (t: { complained: number; delivered: number; gmail: number }) => rate(t.complained, t.delivered - t.gmail);

  let step = 1;
  let since = first;
  let why = "first email";
  let credit = 0;
  let lastMail = msOf(first);
  // After a slow-down the count starts again
  let fresh = msOf(first);
  let fellFrom = 1;
  let slowedAt: string | null = null;
  const go = (to: number, day: string, reason: string) => {
    step = to;
    since = day;
    why = reason;
    credit = 0;
  };
  for (let at = msOf(first); at <= msOf(today) && step >= 0; at += DAY_MS) {
    const day = dayOf(at);
    const now = days.get(day);
    if (!now) {
      if (day !== today) continue;
    }
    // The day's start: the days before it decide
    if (at - lastMail >= R.idleDays * DAY_MS && step > R.idleStep) go(R.idleStep, day, `${R.idleDays} days without email`);
    const before = sum(Math.max(fresh, at - R.windowDays * DAY_MS), at - DAY_MS);
    if (step === 0) {
      const all = sum(fresh, at - DAY_MS);
      if (all.delivered >= R.back.delivered && all.days >= R.back.days && rate(before.bounced, before.people) < R.back.bounceRate) {
        go(Math.max(1, fellFrom - 1), day, `${all.delivered} delivered after the slow-down`);
      }
    } else if (
      step < STEPS.length - 1 &&
      credit >= STEPS[step].limit &&
      (before.bounced < R.okBounces || rate(before.bounced, before.people) < R.okBounceRate) &&
      (before.complained <= R.okComplaints || complaints(before) < R.okComplaintRate) &&
      (before.newsletterUnsubscribed < R.okUnsubscribes || rate(before.newsletterUnsubscribed, before.newsletterDelivered) < R.okUnsubscribeRate)
    ) {
      go(step + 1, day, `${STEPS[step].limit} delivered`);
    }
    if (!now) continue;
    lastMail = at;
    if (step > 0) credit += Math.min(now.counted, STEPS[step].limit * STEPS[step].dayShare);

    // The day itself: too much came back
    const week = sum(at - (R.windowDays - 1) * DAY_MS, at);
    const bounces = `${week.bounced} of ${Math.max(week.people, week.bounced)} people bounced`;
    const spam = `${week.complained} marked it as spam`;
    if (week.bounced >= R.pause.bounces && rate(week.bounced, week.people) >= R.pause.bounceRate) {
      go(-1, day, bounces);
    } else if (week.complained >= R.pause.complaints && complaints(week) >= R.pause.complaintRate) {
      go(-1, day, spam);
    } else if (step > 0) {
      const own = sum(Math.max(fresh, at - (R.windowDays - 1) * DAY_MS), at);
      const big = step >= R.bigStep;
      const tooMany = own.bounced >= (big ? R.slow.bigBounces : R.slow.bounces) && rate(own.bounced, own.people) >= (big ? R.slow.bigBounceRate : R.slow.bounceRate);
      const tooMuchSpam = own.complained >= R.slow.complaints && complaints(own) >= R.slow.complaintRate;
      if (tooMany || tooMuchSpam) {
        const second = slowedAt !== null && at - msOf(slowedAt) <= R.pause.secondSlowDays * DAY_MS;
        fellFrom = step;
        go(second ? -1 : 0, day, `${tooMany ? bounces : spam}${second ? ", the second slow-down in 30 days" : ""}`);
        slowedAt = day;
        fresh = at + DAY_MS;
      }
    }
  }
  if (step === 0) {
    const all = sum(fresh, msOf(today));
    return { step, since, why, slowedAt, delivered: all.delivered, needed: R.back.delivered };
  }
  return { step, since, why, slowedAt, delivered: Math.floor(credit), needed: step > 0 && step < STEPS.length - 1 ? STEPS[step].limit : null };
}

/** What a step is worth: the shared address stops at 500, and more than
 *  1,000 a day needs a DMARC record. */
export function stepLimit(now: StepNow, has: { ownDomain: boolean; dmarc: boolean }): { limit: number; waitsFor?: "own domain" | "dmarc" } {
  if (now.step < 0) return { limit: 0 };
  if (!has.ownDomain && now.step > STEP_RULES.sharedStep) return { limit: STEPS[STEP_RULES.sharedStep].limit, waitsFor: "own domain" };
  if (!has.dmarc && now.step >= STEP_RULES.bigStep) return { limit: STEPS[STEP_RULES.bigStep - 1].limit, waitsFor: "dmarc" };
  return { limit: STEPS[now.step].limit };
}

const DAY_SUMS = `SUM(people) AS people, COALESCE((SELECT w.people FROM mail_week w WHERE w.day = mail_day.day AND w.domain = ?), SUM(people)) AS week, SUM(delivered) AS delivered, SUM(gmail) AS gmail, SUM(CASE WHEN kind IN ('reply', 'first_contact') THEN 0 ELSE delivered END) AS counted,
  SUM(bounced) AS bounced, SUM(complained) AS complained, SUM(CASE WHEN kind = 'newsletter' THEN delivered ELSE 0 END) AS newsletterDelivered,
  SUM(CASE WHEN kind = 'newsletter' THEN unsubscribed ELSE 0 END) AS newsletterUnsubscribed`;

export interface StepRow extends StepNow {
  /** "*" the whole company, "" our shared address, else the own domain */
  domain: string;
  limit: number;
  waitsFor: string | null;
  /** Different people mailed in the last 7 days */
  people: number;
}

/** The company's step, and each of its domains'. dmarc: whether a domain
 *  has the record (asked only from step 4 on). */
export async function stepsNow(sql: any, dmarc: (domain: string) => Promise<boolean>, now = Date.now()): Promise<StepRow[]> {
  const today = dayOf(now);
  const week = dayOf(now - 6 * DAY_MS);
  countWeeks(sql);
  const domains = (sql.exec("SELECT DISTINCT domain FROM mail_day WHERE sent > 0 ORDER BY domain").toArray() as { domain: string }[]).map((r) => r.domain);
  const own = domains.filter(Boolean);
  const out: StepRow[] = [];
  for (const domain of domains.length ? ["*", ...domains] : []) {
    const days = sql.exec(`SELECT day, ${DAY_SUMS} FROM mail_day ${domain === "*" ? "" : "WHERE domain = ?"} GROUP BY day ORDER BY day`, domain, ...(domain === "*" ? [] : [domain])).toArray() as RecordDay[];
    const step = replaySteps(days, today);
    const mine = domain === "*" ? own : domain ? [domain] : [];
    let has = false;
    if (step.step >= STEP_RULES.bigStep) for (const d of mine) has = has || (await dmarc(d));
    const l = stepLimit(step, { ownDomain: mine.length > 0, dmarc: has });
    out.push({ domain, ...step, limit: l.limit, waitsFor: l.waitsFor ?? null, people: days.filter((d) => d.day >= week).at(-1)?.week ?? 0 });
  }
  return out;
}

/** Whether a domain, or the one it is under, has a DMARC record. */
export async function hasDmarc(domain: string): Promise<boolean> {
  for (const name of new Set([domain, guessZone(domain)])) {
    const r = await doh(`_dmarc.${name}`, "TXT");
    if (r?.answers.some((a) => /^"?\s*v=DMARC1\b/i.test(a.data))) return true;
  }
  return false;
}

// ---------- The copy in D1 ----------

export interface MailRecordHost {
  sql: any;
  db: D1Database;
  companyId: string;
  dmarc?: (domain: string) => Promise<boolean>;
}

const dirty = (sql: any): boolean => sql.exec("SELECT 1 FROM mail_day WHERE rev > copied LIMIT 1").toArray().length > 0;

/** When the next copy is due (ms), or null: nothing new was counted. */
export function mailCopyAt(sql: any): number | null {
  try {
    if (!dirty(sql)) return null;
    const row = sql.exec("SELECT value FROM mail_record_state WHERE key = 'next_copy'").toArray()[0] as { value: string } | undefined;
    return Number(row?.value) || 0;
  } catch {
    return null;
  }
}

/** Copy what changed to D1, and the steps with it. Never throws: D1 down
 *  (or no table yet) is tried again in an hour. */
export async function copyMailRecord(h: MailRecordHost, now = Date.now()): Promise<boolean> {
  const { sql, db, companyId } = h;
  const next = (at: number) => sql.exec("INSERT INTO mail_record_state (key, value) VALUES ('next_copy', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(at));
  try {
    // First: a second call meanwhile finds nothing due
    next(now + MAIL_RECORD.copyMs);
    for (const t of ["mail_day", "mail_week"]) sql.exec(`DELETE FROM ${t} WHERE day < ?`, dayOf(now - MAIL_RECORD.keepDays * DAY_MS));
    sql.exec("DELETE FROM mail_sent WHERE at < ?", now - MAIL_RECORD.sentDays * DAY_MS);
    const rows = sql.exec("SELECT * FROM mail_day WHERE rev > copied ORDER BY day LIMIT 500").toArray() as (Record<Count, number | null> & { day: string; domain: string; kind: string; rev: number })[];
    if (!rows.length) return true;
    const owner = await db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(companyId).first<{ user_id: string }>();
    if (!owner) throw new Error("no such company");
    const paid = await knownPaidCompany(db, companyId);
    const steps = await stepsNow(sql, h.dmarc || hasDmarc, now);
    const at = new Date(now).toISOString();
    const statements = [
      // (The owner of that day stays: a company handed over takes no record along)
      ...rows.map((r) =>
        db
          .prepare(
            `INSERT INTO mail_record_day (company_id, user_id, day, domain, kind, ${COUNTS.join(", ")}) VALUES (?, ?, ?, ?, ?, ${COUNTS.map(() => "?").join(", ")})
             ON CONFLICT(company_id, day, domain, kind) DO UPDATE SET ${COUNTS.map((c) => `${c} = excluded.${c}`).join(", ")}`
          )
          .bind(companyId, owner.user_id, r.day, r.domain, r.kind, ...COUNTS.map((c) => r[c] ?? null))
      ),
      ...steps.map((s) =>
        db
          .prepare(
            `INSERT INTO mail_record_step (company_id, domain, user_id, paid, step, day_limit, waits_for, since, why, slowed_at, people, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(company_id, domain) DO UPDATE SET user_id = excluded.user_id, paid = COALESCE(excluded.paid, paid), step = excluded.step, day_limit = excluded.day_limit,
               waits_for = excluded.waits_for, since = excluded.since, why = excluded.why, slowed_at = excluded.slowed_at, people = excluded.people, updated_at = excluded.updated_at`
          )
          .bind(companyId, s.domain, owner.user_id, paid === null ? null : paid ? 1 : 0, s.step, s.limit, s.waitsFor, s.since, s.why, s.slowedAt, s.people, at)
      )
    ];
    for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
    // What was counted while this ran is copied next time
    for (const r of rows) sql.exec("UPDATE mail_day SET copied = ? WHERE day = ? AND domain = ? AND kind = ?", r.rev, r.day, r.domain, r.kind);
    return true;
  } catch (e) {
    console.error("mail record not copied", String(e).slice(0, 200));
    try {
      next(now + MAIL_RECORD.retryMs);
    } catch {}
    return false;
  }
}

/** Company deleted (its last counts were copied). */
export function clearMailRecord(sql: any): void {
  for (const t of ["mail_day", "mail_week", "mail_sent", "mail_record_state"]) sql.exec(`DELETE FROM ${t}`);
}

/** Admin: one company's counts of the last 14 days and its steps. */
export async function mailRecordOf(sql: any, dmarc = hasDmarc, now = Date.now()): Promise<Record<string, unknown>> {
  return {
    note: "Measuring only: no limit uses these steps yet.",
    steps: await stepsNow(sql, dmarc, now),
    days: sql.exec(`SELECT day, domain, kind, ${COUNTS.join(", ")} FROM mail_day WHERE day >= ? ORDER BY day DESC, domain, kind`, dayOf(now - 13 * DAY_MS)).toArray()
  };
}
