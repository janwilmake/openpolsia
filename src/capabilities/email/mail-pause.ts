// The pause of a company's own email (sendMail, replies) to people who never
// wrote to it, when too much of it bounced or was marked as spam: when, what
// counts, and what the founder and the owner are told, of this pause and of
// the apps' (app-mail.ts pause). The pause itself is a row that outreach.ts
// reads on each send (app_mail_state company_paused). Only a bounce, a
// complaint or the admin needs this file, so it is behind late().

import { escapeHtml } from "../../platform/types";
import type { CompanyAppMail } from "./app-mail";

const DAY_MS = 86400_000;

/** When the company's own email (sendMail, replies: mail_sent) stops to
 *  people who never wrote. Most such email has small daily limits (ELSEWHERE_LIMITS,
 *  UNPROVEN_LIMITS), so it takes few to see a bad list; rates are of all
 *  different people it mailed in those days, answers too. */
export const COMPANY_MAIL_PAUSE = {
  windowDays: 7,
  /** People whose address bounced hard: this many, and this share */
  bounces: 3,
  bounceRate: 0.04,
  /** People who marked one as spam, of all emails still kept (MAIL_RECORD.sentDays) */
  complaints: 1
};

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

/** After a bounce or complaint of the company's own email: pause it to
 *  people who never wrote (COMPANY_MAIL_PAUSE). The reason when it was
 *  paused now (the caller tells the founder and the owner), or null. */
export function pauseCompanyMail(sql: any, mail: Pick<CompanyAppMail, "paused">, now = Date.now()): string | null {
  if (mail.paused() || mail.paused("company_paused")) return null;
  const P = COMPANY_MAIL_PAUSE;
  const c = companyMailCounts(sql, now - P.windowDays * DAY_MS);
  const reason =
    c.complained >= P.complaints
      ? `${c.complained === 1 ? "1 person" : `${c.complained} people`} marked an email from your company as spam.`
      : c.bounced >= P.bounces && c.bounced >= P.bounceRate * c.people
        ? `${c.bounced} of the ${c.people} people your company emailed in the last ${P.windowDays} days bounced.`
        : null;
  if (reason) sql.exec("INSERT INTO app_mail_state (key, value) VALUES ('company_paused', ?) ON CONFLICT(key) DO NOTHING", JSON.stringify({ at: new Date(now).toISOString(), reason }));
  return reason;
}

/** For the admin: paused or not, and the counts that decide it. */
export function companyMailStatus(sql: any, mail: Pick<CompanyAppMail, "paused">) {
  return { paused: mail.paused("company_paused"), last7Days: companyMailCounts(sql, Date.now() - COMPANY_MAIL_PAUSE.windowDays * DAY_MS) };
}

/** What a pause says: a card and an email for the founder (key: that email's
 *  idempotency key), an alert for the owner. pausedAt: of the company's own
 *  email, null: of its apps'. */
export function pausedNotice(p: { slug: string; companyId: string; reason: string; pausedAt: string | null }) {
  const own = p.pausedAt !== null;
  // Each pause of the company's own email is told (one complaint is enough for the next); the apps' once in 6 hours
  const kind = own ? `company_mail_paused:${p.companyId}:${p.pausedAt}` : `app_mail_paused:${p.companyId}`;
  const stopped = own ? "Your company's own email to people who never wrote to it (sign-ups, subscribers, people you know from elsewhere) stopped" : "Email from your apps, newsletters and email to sign-ups stopped";
  return {
    title: own ? "Your company's email to new people is paused" : "Your company's email is paused",
    line: `${stopped}: ${p.reason} Answers to people who wrote, and email to buyers, still go${own ? ", and so do your apps' email and newsletters" : ""}. This protects the delivery of your email and everyone's on OpenPolsia.`,
    next: own
      ? "Check who you write to first: only people who asked for it, at an address they gave you themselves, and stop when someone doesn't want it. Then write to OpenPolsia and we turn it back on."
      : "Check that your forms only email the person who filled them in, with what they asked for (a confirmation, a receipt), and that a bot can't type in other people's addresses. In Claude, ask Open Polsia to show the app email log (appLogs emails). Once it is fixed, write to OpenPolsia and we turn it back on.",
    alert: {
      kind,
      subject: `${own ? "Company" : "App"} email paused: ${p.slug}`,
      html: `<p>${own ? "The company's own email to people who never wrote, of" : "Live app email of"} ${escapeHtml(p.slug)} (${escapeHtml(p.companyId)}) is paused: ${escapeHtml(p.reason)}</p><p>Unpause: POST /admin/api/company/${escapeHtml(p.companyId)}/app-mail {"paused": false}</p>`
    },
    key: own ? kind : `app-mail-paused-${p.companyId}-${new Date().toISOString().slice(0, 13)}`
  };
}
