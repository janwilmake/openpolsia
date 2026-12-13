// What came back for a company's email, from the counts in D1
// (mail-record.ts): for the founder's AI (getAnalytics), the company's page
// on the dashboard, and the admin. Only these read them, so this is in the
// second part of the Worker (late.ts).

import { MAIL_RECORD, dayOf, type MailKind } from "./mail-record";

const DAY_MS = 86400_000;
const DAYS = 30;

/** One kind of email over some days. replied: null when none of those days
 *  counted replies (unknown, not 0); replyOf: the emails of the days that did. */
export interface MailNumbers {
  kind: MailKind;
  sent: number;
  people: number;
  delivered: number;
  bounced: number;
  complained: number;
  unsubscribed: number;
  replied: number | null;
  replyOf: number;
  /** The first day with replies counted */
  replySince: string | null;
}

const SUMS = "SUM(sent) AS sent, SUM(people) AS people, SUM(delivered) AS delivered, SUM(bounced) AS bounced, SUM(complained) AS complained, SUM(unsubscribed) AS unsubscribed";
// (A day on which nothing went out says nothing about replies either)
const COUNTED = "replied IS NOT NULL AND sent > 0";
const REPLIED = `SUM(CASE WHEN ${COUNTED} THEN replied END) AS replied, SUM(CASE WHEN ${COUNTED} THEN sent ELSE 0 END) AS replyOf, MIN(CASE WHEN ${COUNTED} THEN day END) AS replySince`;

/** 2.4 of 100; null: unknown, or nothing to divide by. */
const percent = (n: number | null, of: number): number | null => (n === null || !of ? null : Math.round((1000 * n) / of) / 10);

/** The company's last 30 days per kind, today included; null: not read. */
export async function mailNumbers(db: D1Database, companyId: string, now = Date.now()): Promise<MailNumbers[] | null> {
  try {
    const r = await db
      .prepare(`SELECT kind, ${SUMS}, ${REPLIED} FROM mail_record_day WHERE company_id = ? AND day >= ? GROUP BY kind HAVING SUM(sent) > 0 ORDER BY kind`)
      .bind(companyId, dayOf(now - (DAYS - 1) * DAY_MS))
      .all<MailNumbers>();
    return r.results || [];
  } catch (e) {
    console.error("mail numbers not read", String(e).slice(0, 200));
    return null;
  }
}

/** For the founder's AI. */
export function mailNumbersForAi(kinds: MailNumbers[] | null): Record<string, unknown> | string {
  if (!kinds) return "not read just now";
  if (!kinds.length) return `none sent in the last ${DAYS} days`;
  return {
    days: DAYS,
    note:
      "Percentages are of the emails sent. first_contact: sendMail with contactedVia; reply: the company's other email to one person. " +
      `people: different people a day, added up (under the kind of their first email that day). replied: any email from that person within ${MAIL_RECORD.sentDays} days counts, also about something else, once per email sent; "unknown": sent before replies were counted (say so, never 0). Gmail doesn't report spam.`,
    kinds: kinds.map((k) => ({
      kind: k.kind,
      sent: k.sent,
      people: k.people,
      delivered: k.delivered,
      deliveredPercent: percent(k.delivered, k.sent),
      bounced: k.bounced,
      bouncedPercent: percent(k.bounced, k.sent),
      ...(k.replied === null ? { replied: "unknown" } : { replied: k.replied, repliedPercent: percent(k.replied, k.replyOf), ...(k.replyOf < k.sent ? { repliesCountedSince: k.replySince } : {}) }),
      spam: k.complained,
      spamPercent: percent(k.complained, k.sent),
      unsubscribed: k.unsubscribed,
      unsubscribedPercent: percent(k.unsubscribed, k.sent)
    }))
  };
}

/** The one line on the company's page, all kinds together; "": nothing sent. */
export function mailNumbersLine(kinds: MailNumbers[] | null): string {
  const sum = (of: (k: MailNumbers) => number) => (kinds || []).reduce((n, k) => n + of(k), 0);
  const sent = sum((k) => k.sent);
  if (!sent) return "";
  const replies = percent((kinds || []).every((k) => k.replied === null) ? null : sum((k) => k.replied || 0), sum((k) => k.replyOf));
  const [bounced, spam, left] = [sum((k) => k.bounced), sum((k) => k.complained), sum((k) => k.unsubscribed)];
  return [
    `${sent.toLocaleString("en-US")} sent`,
    `${percent(bounced, sent)}% bounced`,
    replies === null ? "replies unknown" : `${replies}% replied`,
    ...(spam ? [`${percent(spam, sent)}% spam`] : []),
    ...(left ? [`${percent(left, sent)}% unsubscribed`] : [])
  ].join(" · ");
}

/** Admin: who causes the bounces (last 7 days, most bounces first), how
 *  many companies would be on each step, what came back per kind of email,
 *  and how fast bounces come back. */
export async function mailRecordOverview(db: D1Database, now = Date.now()): Promise<Record<string, unknown>> {
  const since = dayOf(now - 6 * DAY_MS);
  try {
    const companies = await db
      .prepare(
        `SELECT d.company_id AS id, c.slug, d.*, s.people, s.paid, s.step, s.day_limit, s.waits_for, s.since, s.why, s.slowed_at
         FROM (SELECT company_id, MAX(user_id) AS owner, SUM(sent) AS sent, SUM(delivered) AS delivered, SUM(gmail) AS gmail, SUM(bounced) AS bounced,
                 SUM(complained) AS complained, SUM(unsubscribed) AS unsubscribed, SUM(refused) AS refused, ${REPLIED}
               FROM mail_record_day WHERE day >= ? GROUP BY company_id) d
         LEFT JOIN "company" c ON c.id = d.company_id LEFT JOIN mail_record_step s ON s.company_id = d.company_id AND s.domain = '*'
         ORDER BY d.bounced DESC, d.complained DESC, d.sent DESC LIMIT 50`
      )
      .bind(since)
      .all<any>();
    const steps = await db.prepare(`SELECT step, paid, COUNT(*) AS companies FROM mail_record_step WHERE domain = '*' GROUP BY step, paid ORDER BY step, paid`).all();
    const kinds = await db.prepare(`SELECT kind, ${SUMS}, ${REPLIED} FROM mail_record_day WHERE day >= ? GROUP BY kind ORDER BY kind`).bind(since).all<MailNumbers>();
    const speed = await db
      .prepare(`SELECT kind, SUM(bounced) AS bounced, SUM(bounced_3m) AS within3Minutes, SUM(bounced_30m) AS within30Minutes FROM mail_record_day WHERE day >= ? GROUP BY kind ORDER BY kind`)
      .bind(since)
      .all();
    return {
      note: "Measuring only: no limit uses these steps yet. Step 0 is slowed, -1 paused; a company that hasn't paid keeps the free limits.",
      companies: (companies.results || []).map(({ company_id: _, ...c }) => ({ ...c, bouncePercent: Math.round((1000 * c.bounced) / Math.max(c.people || 0, c.bounced, 1)) / 10, replyPercent: percent(c.replied, c.replyOf) })),
      steps: steps.results || [],
      kinds: (kinds.results || []).map((k) => ({ ...k, bouncePercent: percent(k.bounced, k.sent), replyPercent: percent(k.replied, k.replyOf), spamPercent: percent(k.complained, k.sent) })),
      bounceSpeed: speed.results || []
    };
  } catch (e) {
    return { error: String((e as Error)?.message || e).slice(0, 200) };
  }
}
