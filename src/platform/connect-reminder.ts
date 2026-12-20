// The one reminder to connect (Jan, 18 Dec 2026): a founder who did the
// interview (first-run.ts: opened their AI from /start/interview, clicked
// Claude's Add button, or saved a plan) but never connected an AI. Their
// plan waits in the chat or in first_plan; the single step is the connect
// page of their own AI (addLinkFor), then "I installed it" in that chat. When
// no AI read their interview as far as we know (see ReminderStage), there is no plan to
// connect for: the step is the interview page itself (19 Dec: 5 of the 6
// founders who tapped an AI's button had no read).
//
// Who: a signed-in account with an interview_ai or interview_connect event
// (funnel_event) or a first_plan, no connection (mcp_grant, but agent
// trials and connection tokens), the last of those at least REMIND_AFTER_MS
// (24 h) and at most REMIND_WINDOW_MS (7 days) ago. As connect-welcome.ts:
// a verified address, not a placeholder or eval account, no company of their
// own or a team's (so also not while Jan builds their first version:
// start-build.ts makes that company theirs), no open invite to one, never after the stop link
// (weekly_review_stop). Once per account, ever (connect_reminder, migration
// 0178). Hourly cron, PER_RUN a run and PER_DAY a day; one idempotency key
// per account. In the language of their interview (plan_mail_code.lang, else start_flow.lang),
// signed Jan, replies to a person.
import { brandOf, type Brand } from "./brand";
import { reserveDailyLimit } from "./caps";
import { clientLabel, WELCOME_REPLY_TO } from "./connect-welcome";
import { addPath, connectAiOf, CONNECT_PATH, FIRST_RUN_PATH, type InterviewAi } from "./first-run";
import { notEvalUser } from "./evals";
import { noOpenInvite } from "./onboarding";
import { DEFAULT_LANG, fill, isLang, langTag, stringsOf, type Lang } from "./strings";
import { stopUrl } from "./weekly-review";
import { wordsFor, type Look } from "./email-layout";
import type { Env } from "./types";
import { appOf } from "../mcp/mcp-clients";
import { platformEmailOutcome } from "../capabilities/email/mail";

/** No connection this long after the interview: the reminder */
export const REMIND_AFTER_MS = 24 * 3600_000;
/** Interviews older than this are left alone */
export const REMIND_WINDOW_MS = 7 * 86400_000;
/** At most this many a run and a day */
const PER_RUN = 50;
const PER_DAY = 300;

const AI_NAMES: Record<InterviewAi, string> = { claude: "Claude", "grok-bot": "Grok Bot" };

/** The AI whose connect page fits this account: the one it opened the
 *  interview in last (connectAiOf: interview_ai or Claude's Add button, else start_flow.ai), else
 *  the app of a connection it made; null: not known (the choice at /add) */
export async function addAiFor(db: D1Database, userId: string): Promise<InterviewAi | null> {
  const ai = await connectAiOf(db, userId);
  if (ai) return ai;
  const g = await db
    .prepare(
      `SELECT g.client_id, g.client_name, c.redirect_uris FROM mcp_grant g LEFT JOIN mcp_client c ON c.client_id = g.client_id
        WHERE g.user_id = ? AND g.client_id NOT IN ('agent-trial', 'connection-token') ORDER BY g.created_at DESC LIMIT 1`
    )
    .bind(userId)
    .first<{ client_id: string | null; client_name: string | null; redirect_uris: string | null }>()
    .catch(() => null);
  if (!g) return null;
  if (appOf(g)?.ref === "claude") return "claude";
  return clientLabel(g.client_name) === "Grok Bot" ? "grok-bot" : null;
}

/** The connect page on the brand's site: /add/<ai>, or /add (which asks) */
const addUrl = (brand: Brand, ai: InterviewAi | null): string => `https://${brand.siteDomain}${ai ? addPath(ai) : CONNECT_PATH}`;

/** The connect page for this account: /add/<their AI>, else /add. Every
 *  link to /add for a known account uses it. */
export async function addLinkFor(env: Pick<Env, "DB"> | D1Database, userId: string, brand: Brand): Promise<string> {
  return addUrl(brand, await addAiFor("DB" in env ? env.DB : env, userId));
}

/** How far they got: a saved plan (first_plan), the plan in their chat
 *  (they clicked Claude's Add button: interview_connect), the interview
 *  read by their AI (start_fetched; it may not be finished. An unnamed
 *  fetch, "other", counts only when they opened Grok Bot: Grok often
 *  doesn't name itself, Claude always does, so else it may be the founder
 *  opening the link), or only the
 *  AI's button clicked (interview_ai) with no read we saw: not begun, as
 *  far as we know (a cached copy or a pasted interview isn't seen, so the
 *  email also says what to do with a plan they already have) */
export type ReminderStage = "plan" | "chat" | "started" | "unread";

/** The reminder, in their language. ai: their AI's name, null: not known */
export function reminderEmail(brand: Brand, lang: Lang, o: { ai: string | null; link: string; stage: ReminderStage; stop: string }): { subject: string; text: string; look: Look } {
  const t = stringsOf(lang).connectMail;
  const v = { brand: brand.name, ai: o.ai ?? t.yourAi };
  const button = o.stage === "unread" ? t.reminderBeginButton : fill(t.reminderButton, v);
  const stop = `${t.stop}: ${o.stop}`;
  const [subject, first] =
    o.stage === "plan"
      ? [t.reminderPlanSubject, `${t.reminderPlan} ${fill(t.reminderStep, v)}`]
      : o.stage === "chat"
        ? [t.reminderSubject, `${fill(t.reminderInChat, v)} ${fill(t.reminderStep, v)}`]
        : o.stage === "started"
          ? [t.reminderStartedSubject, fill(t.reminderStarted, v)]
          : [t.reminderBeginSubject, t.reminderBegin];
  const then = o.stage === "unread" ? fill(t.reminderBeginThen, v) : fill(t.reminderThen, { said: t.iInstalled });
  return {
    subject,
    text: `${first}

${button}: ${o.link}

${then}

Jan

${stop}
`,
    look: { lang: langTag(lang), button: { label: button, url: o.link }, links: [{ url: o.stop, words: wordsFor(stop, o.stop) }] }
  };
}

type Row = { user_id: string; email: string; brand: string | null; lang: string | null; has_plan: number; in_chat: number; was_read: number };

export async function sendConnectReminders(env: Pick<Env, "DB" | "RESEND_API_KEY" | "BETTER_AUTH_SECRET">, now = Date.now()): Promise<number> {
  if (!env.RESEND_API_KEY || !env.BETTER_AUTH_SECRET) return 0;
  const rows =
    (
      await env.DB.prepare(
        `WITH last AS (
           SELECT user_id, MAX(at) AS at FROM (
             SELECT user_id, last_at AS at FROM funnel_event WHERE kind IN ('interview_ai', 'interview_connect')
             UNION ALL SELECT user_id, updated_at AS at FROM first_plan
           ) GROUP BY user_id
         )
         SELECT l.user_id, u.email, u.brand, COALESCE(pc.lang, sf.lang) AS lang, EXISTS (SELECT 1 FROM first_plan p WHERE p.user_id = l.user_id) AS has_plan,
                EXISTS (SELECT 1 FROM funnel_event f WHERE f.user_id = l.user_id AND f.kind = 'interview_connect') AS in_chat,
                EXISTS (SELECT 1 FROM funnel_event f WHERE f.user_id = l.user_id AND f.kind = 'start_fetched' AND (f.feature != 'other'
                  OR EXISTS (SELECT 1 FROM funnel_event g WHERE g.user_id = l.user_id AND g.kind = 'interview_ai' AND g.feature = 'grok-bot'))) AS was_read
           FROM last l JOIN "user" u ON u.id = l.user_id LEFT JOIN plan_mail_code pc ON pc.user_id = l.user_id LEFT JOIN start_flow sf ON sf.user_id = l.user_id
          WHERE l.at <= ?1 AND l.at >= ?2
            AND u.emailVerified = 1 AND u.email IS NOT NULL AND u.email NOT LIKE '%@trial.invalid' AND ${notEvalUser("l.user_id")}
            AND NOT EXISTS (SELECT 1 FROM mcp_grant g WHERE g.user_id = l.user_id AND g.client_id NOT IN ('agent-trial', 'connection-token'))
            AND NOT EXISTS (SELECT 1 FROM connect_reminder r WHERE r.user_id = l.user_id)
            AND NOT EXISTS (SELECT 1 FROM weekly_review_stop s WHERE s.user_id = l.user_id)
            -- A company of their own (also the one Jan builds for them) or a team's: not this
            AND NOT EXISTS (SELECT 1 FROM "company" c WHERE c.user_id = l.user_id)
            AND NOT EXISTS (SELECT 1 FROM company_member cm WHERE cm.user_id = l.user_id)
            -- Invited to someone's company: they come to work there
            AND ${noOpenInvite("?3")}
          ORDER BY l.at
          LIMIT ${PER_RUN}`
      )
        .bind(new Date(now - REMIND_AFTER_MS).toISOString(), new Date(now - REMIND_WINDOW_MS).toISOString(), now)
        .all<Row>()
    ).results ?? [];
  let sent = 0;
  const release = (userId: string) => env.DB.prepare(`DELETE FROM connect_reminder WHERE user_id = ?`).bind(userId).run();
  for (const r of rows) {
    const brand = brandOf(r.brand);
    const ai = await addAiFor(env.DB, r.user_id);
    // Claimed first: a second run never sends it again
    const claimed = await env.DB.prepare(`INSERT OR IGNORE INTO connect_reminder (user_id, ai, sent_at) VALUES (?, ?, ?) RETURNING user_id`)
      .bind(r.user_id, ai, new Date(now).toISOString())
      .first();
    if (!claimed) continue;
    // The day's cap counts only emails that may go out; past it, the claim is given back
    if (!(await reserveDailyLimit(env.DB, "connect_reminder_email", PER_DAY))) {
      await release(r.user_id);
      break;
    }
    const lang: Lang = isLang(r.lang) ? r.lang : DEFAULT_LANG;
    const stop = await stopUrl(env.BETTER_AUTH_SECRET, r.user_id, brand);
    const stage: ReminderStage = r.has_plan ? "plan" : r.in_chat ? "chat" : r.was_read ? "started" : "unread";
    const link = stage === "unread" ? `https://${brand.siteDomain}${FIRST_RUN_PATH}` : addUrl(brand, ai);
    const mail = reminderEmail(brand, lang, { ai: ai ? AI_NAMES[ai] : null, link, stage, stop });
    const got = await platformEmailOutcome(
      env.RESEND_API_KEY,
      { to: r.email, ...mail, brand, replyTo: WELCOME_REPLY_TO, textIsData: true, headers: { "List-Unsubscribe": `<${stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } },
      `connect-reminder:${r.user_id}`
    );
    if (got === "sent") sent++;
    // No clear answer (Resend down): the next hourly run tries again, the
    // idempotency key keeps it to one email. Refused (a bad address): kept, never again
    else if (got === "unknown") await release(r.user_id);
  }
  return sent;
}
