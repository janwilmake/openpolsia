// What a company gets of a person's calendars, all that are on as one
// (calendars.ts). One choice per company, the person's own (Jan, 2 January
// 2027, as with social accounts: social/inbox-share.ts):
//
//   on      the appointments with their details; the company's people, AIs
//           and apps can add appointments (an app never reads details)
//   off     only when they are free or busy
//   hidden  nothing
//
// - Alone in the company: on by itself. More people: off. Joined through
//   Claude without a page that says so: hidden, until they choose.
// - Somebody joins a company of one: what was on stays on (keepCalendars,
//   right before), and whoever invites hears it then (calendarLine).
// - Only for who is in the company now: leaving ends it at once, and who
//   comes back starts as anybody new.
import { oneLine } from "../../mcp/tools/context";
import { recordAudit, recordGrantAudit } from "../../platform/audit";
import type { Env } from "../../platform/types";
import { SOCIALS_WAIT } from "../social/personal";

export const LEVELS = ["on", "off", "hidden"] as const;
export type Level = (typeof LEVELS)[number];
export const isLevel = (v: unknown): v is Level => (LEVELS as readonly unknown[]).includes(v);
/** Said of each, to whoever chooses */
export const LEVEL_TEXT: Record<Level, string> = {
  on: "See appointments and add new ones",
  off: "Only see when you're free or busy",
  hidden: "See nothing"
};

const OTHERS = `EXISTS (SELECT 1 FROM company_member om WHERE om.company_id = c.id)`;
/** Who is in which company: the owner and the members */
const PEOPLE = `(SELECT id AS company_id, user_id, 1 AS owner FROM "company" UNION ALL SELECT company_id, user_id, 0 FROM company_member)`;

export interface CompanyCalendar {
  company: string;
  companyName: string;
  userId: string;
  name: string;
  email: string;
  owner: boolean;
  level: Level;
  /** The person chose it (else it is as it starts) */
  chosen: boolean;
  /** Other people are in the company */
  others: boolean;
  /** Since when they have a calendar connected */
  since: string;
}

/** Each company of a person with a calendar, or each person with one in a
 *  company. Throws when D1 does: "off" and "not known" aren't the same. */
export async function readCalendars(db: D1Database, who: { userId: string; companyId?: string } | { companyId: string }): Promise<CompanyCalendar[]> {
  const user = "userId" in who ? who.userId : null;
  const { results } = await db
    .prepare(
      `SELECT c.id AS company, c.name AS companyName, u.id AS userId, u.name, u.email, MAX(m.owner) AS owner, s.level AS chosen, ${OTHERS} AS others,
              (SELECT MAX(a.connected_at) FROM calendar_account a WHERE a.user_id = u.id) AS since,
              CASE WHEN ${SOCIALS_WAIT("m")} THEN 'hidden' WHEN ${OTHERS} THEN 'off' ELSE 'on' END AS start
         FROM ${PEOPLE} m JOIN "company" c ON c.id = m.company_id JOIN "user" u ON u.id = m.user_id
         LEFT JOIN calendar_share s ON s.company_id = c.id AND s.user_id = u.id
        WHERE (?1 IS NULL OR m.user_id = ?1) AND (?2 IS NULL OR c.id = ?2) AND EXISTS (SELECT 1 FROM calendar_account a WHERE a.user_id = u.id)
        GROUP BY c.id, u.id ORDER BY c.created_at, owner DESC, u.email`
    )
    .bind(user, who.companyId ?? null)
    .all<{ company: string; companyName: string; userId: string; name: string | null; email: string; owner: number; chosen: string | null; others: number; since: string; start: Level }>();
  return (results || []).map((r) => ({ ...r, name: r.name || r.email, owner: !!r.owner, others: !!r.others, chosen: r.chosen !== null, level: isLevel(r.chosen) ? r.chosen : r.start, since: r.since }));
}
/** The same to show: [] when it can't be read (also before the migration) */
export const calendarsIn = (db: D1Database | undefined, who: Parameters<typeof readCalendars>[1]): Promise<CompanyCalendar[]> =>
  db ? readCalendars(db, who).catch((e) => (console.error("shared calendars not read", String((e as Error)?.message || e).slice(0, 160)), [])) : Promise.resolve([]);

/** The person's choice, for one company or every one they are in. What it changed */
export async function setLevel(env: Pick<Env, "DB">, user: { id: string; email?: string | null }, companyId: string | null, level: Level, via: string, grantId?: string): Promise<CompanyCalendar[]> {
  const rows = await readCalendars(env.DB, { userId: user.id, ...(companyId ? { companyId } : {}) });
  if (!rows.length) return [];
  const now = Date.now();
  await env.DB.batch(
    rows.map((r) =>
      env.DB.prepare(`INSERT INTO calendar_share (company_id, user_id, level, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(company_id, user_id) DO UPDATE SET level = excluded.level, updated_at = excluded.updated_at`).bind(r.company, user.id, level, now)
    )
  );
  for (const r of rows) {
    const entry = { companyId: r.company, via, action: `calendar.share.${level}` };
    await (grantId ? recordGrantAudit(env.DB, grantId, entry) : recordAudit(env.DB, { ...entry, kind: "user", actorId: user.id, label: user.email ?? null, signedIn: "website" }));
  }
  return rows.map((r) => ({ ...r, level, chosen: true }));
}

/** Right before somebody joins: in a company of one, what is on by itself
 *  stays on; choices of people who left go. Tried twice, never throws:
 *  without it, it is off. */
export async function keepCalendars(db: D1Database, companyId: string): Promise<void> {
  const keep = () =>
    db.batch([
      db.prepare(`DELETE FROM calendar_share WHERE company_id = ?1 AND user_id NOT IN (SELECT user_id FROM ${PEOPLE} WHERE company_id = ?1)`).bind(companyId),
      db.prepare(
        `INSERT INTO calendar_share (company_id, user_id, level, updated_at)
         SELECT c.id, c.user_id, 'on', ?2 FROM "company" c WHERE c.id = ?1 AND NOT ${OTHERS} AND EXISTS (SELECT 1 FROM calendar_account a WHERE a.user_id = c.user_id)
         ON CONFLICT(company_id, user_id) DO NOTHING`
      ).bind(companyId, Date.now())
    ]);
  await keep()
    .catch(keep)
    .catch((e) => console.error("shared calendars not kept", String((e as Error)?.message || e).slice(0, 160)));
}

/** A name in a line to an AI: somebody typed it, so short, on one line, and no quotes of its own */
const said = (name: string) => `"${oneLine(name, 60).replace(/"/g, "'")}"`;
const whoseText = (rows: CompanyCalendar[], userId: string, mine: string) => rows.map((r) => (r.userId === userId ? `${mine} own calendar` : `${said(r.name)}'s calendar`)).join(", ");
/** Who joins will see these people's appointments: for whoever invites. Null: nobody's. */
export async function calendarsNow(db: D1Database | undefined, companyId: string, userId: string, mine = "your"): Promise<{ names: string; mine: boolean } | null> {
  const on = (await calendarsIn(db, { companyId })).filter((r) => r.level === "on");
  return on.length ? { names: whoseText(on, userId, mine), mine: on.some((r) => r.userId === userId) } : null;
}
/** ... said to their AI, with the invite's answer. */
export async function calendarLine(db: D1Database | undefined, companyId: string, userId: string, origin: string): Promise<Record<string, string>> {
  const now = await calendarsNow(db, companyId, userId, "their");
  if (!now) return {};
  return {
    sharedCalendars: `Tell the person this now: whoever joins can see the appointments in, and add new ones to: ${now.names}.${
      now.mine ? ` It stays on. Offer to turn their own off before the person joins (the company then only sees when they are free): changeCalendar action share, level "off", where you have it, else they do it on ${origin}/account#calendars.` : ""
    }`
  };
}

/** A company with other people, where the person didn't choose yet. Asked once per newest calendar (funnel_event calendar_share) */
export async function calendarNudge(db: D1Database | undefined, userId: string, companyId: string): Promise<CompanyCalendar | null> {
  const row = (await calendarsIn(db, { userId, companyId })).find((r) => r.others && !r.chosen && r.level !== "on");
  if (!row || !db) return null;
  const told = await db.prepare(`SELECT last_at FROM funnel_event WHERE user_id = ? AND kind = 'calendar_share' AND feature = ?`).bind(userId, companyId).first<{ last_at: string }>().catch(() => null);
  return told && told.last_at >= row.since ? null : row;
}
export const calendarNudgeLine = (r: CompanyCalendar): string =>
  `Ask the person once, in one sentence: share their own calendar with ${said(r.companyName)}, so the people in it, their AIs and its apps can plan with them? They then see the appointments and can add new ones; now ${r.level === "off" ? "they only see when the person is free or busy" : "they see nothing of it"}. Yes: changeCalendar action share, level "on". No: level "${r.level}", and it isn't asked again.`;
