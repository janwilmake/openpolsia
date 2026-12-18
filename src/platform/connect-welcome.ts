// The welcome email: a founder connected (their first MCP connection ever)
// and made no call in the first hour. In Claude a new connector waits for
// the founder to type; half of new connections never did (7 Dec 2026). One
// email per founder, ever, with a first message: a link that opens their AI
// with it filled in where that works, else to paste (Jan, 16 Dec 2026: an
// email with a prompt always has that link). Hourly cron; not for agent
// trials or connection tokens, eval companies' founders, placeholder
// addresses, or founders who stopped our reminders (weekly_review_stop).
// Replies go to a person.
//
// A founder with a plan from the interview (first_plan: emailed or pasted,
// first-run.ts) gets their plan's first message instead, in the language
// they did the interview in (plan_mail_code.lang, else start_flow.lang): "I connected <brand>.
// Read my plan and start on it." Their AI finds the plan in whoami
// (firstPlan, doNow: onboarding.ts firstPlanStep). Nothing in these emails
// assumes the plan's shape (days, a "day 1": Jan, 18 Dec 2026).
import { brandOf } from "./brand";
import { reserveDailyLimit } from "./caps";
import { sendPlatformEmail } from "../capabilities/email/mail";
import { appOf, type AppRef } from "../mcp/mcp-clients";
import type { Look } from "./email-layout";
import { BY_NAME, LINKS } from "./pages/routines-button";
import { DEFAULT_LANG, fill, isLang, langTag, stringsOf, type Lang } from "./strings";
import type { Env } from "./types";

/** No call for this long after connecting: the email */
export const WELCOME_AFTER_MS = 60 * 60_000;
/** Connections older than this are left alone (the feature's start, and a missed run) */
export const WELCOME_WINDOW_MS = 6 * 3600_000;
/** At most this many a run and a day */
const PER_RUN = 50;
const PER_DAY = 300;
export const WELCOME_REPLY_TO = "jan@firmkit.ai";

/** Known clients by name; any other (a name a client chose itself at
 *  registration, which could carry a link) is "your AI". */
const KNOWN_CLIENTS = ["Claude Code", "Claude", "ChatGPT", "Cursor", "Gemini", "Pally", "Poke", "Instinct", "Codex", "Windsurf", "Cline", "Zed", "Goose", "LM Studio", "VS Code", "Raycast", "Perplexity", "Grok Bot", "Grok", "Le Chat", "Manus", "Lindy"];
export function clientLabel(name: string | null | undefined): string {
  const s = String(name || "").trim().toLowerCase();
  return KNOWN_CLIENTS.find((k) => s === k.toLowerCase() || s.startsWith(k.toLowerCase() + " ")) || "your AI";
}

/** The first message. What they want to do isn't in it: their AI asks it
 *  in the chat (onboarding.ts firstCompanyStep, whoami). */
export const firstMessage = (brandName: string): string => `Use ${brandName} to start my company. Put a landing page live, then turn on my daily ideas.`;

/** app: what the connection proved to be (appOf), null: not known. Claude,
 *  ChatGPT, Grok and Grok Bot get a link that opens them with the message
 *  filled in, so the founder only taps send; any other AI (or one that lives
 *  on a computer, where the link does nothing on a phone) gets the message
 *  to paste. */
export function welcomeEmail(brandName: string, client: string, app: AppRef | null = null, plan: { lang: Lang } | null = null): { subject: string; text: string; look: Look } {
  if (plan) return planWelcomeEmail(brandName, client, app, plan.lang);
  const message = firstMessage(brandName);
  const url = promptUrl(app, client, message);
  return {
    subject: "You're connected: here's your first message",
    text: `You added ${brandName} to ${client}. ${url ? `Your first message is ready: open ${client} and tap send.

Start in ${client}: ${url}

It says:` : "Paste this into a new chat to start:"}

"${message}"

In a few minutes you'll have a name, a website and a sign-up form. Stuck? Just reply to this email.
`,
    look: url ? { button: { label: `Start in ${client}`, url } } : {}
  };
}

/** In an email, the link that opens their AI with the message filled in;
 *  "": none, the message is pasted */
export function promptUrl(app: AppRef | null, client: string, message: string): string {
  const link = app ? LINKS[app] : undefined;
  // (a full stop at the end would be taken for the sentence's, not the link's)
  return (link ? (link.computer ? "" : link.href(message)) : BY_NAME[client]?.(message) ?? "").replace(/\.$/, "%2E");
}

/** The first message of a founder with a saved plan, in their language */
export const planMessage = (brandName: string, lang: Lang): string => fill(stringsOf(lang).connectMail.planMessage, { brand: brandName });

/** The welcome for a founder with a saved plan: their plan waits, the first
 *  message goes on with it. In their language; the AI's name as it is
 *  ("your AI" in theirs) */
function planWelcomeEmail(brandName: string, client: string, app: AppRef | null, lang: Lang): { subject: string; text: string; look: Look } {
  const t = stringsOf(lang).connectMail;
  const message = planMessage(brandName, lang);
  const url = promptUrl(app, client, message);
  const ai = client === "your AI" ? t.yourAi : client;
  const v = { brand: brandName, ai };
  return {
    subject: t.welcomeSubject,
    text: `${fill(t.welcomeAdded, v)} ${url ? `${fill(t.welcomeReady, v)}

${fill(t.welcomeStart, v)}: ${url}

${t.welcomeSays}` : t.welcomePaste}

"${message}"

${t.welcomeEnd}
`,
    look: { lang: langTag(lang), ...(url ? { button: { label: fill(t.welcomeStart, v), url } } : {}) }
  };
}

export async function sendConnectWelcomes(env: Pick<Env, "DB" | "RESEND_API_KEY">, now = Date.now()): Promise<number> {
  if (!env.RESEND_API_KEY) return 0;
  const rows =
    (
      await env.DB.prepare(
        `SELECT g.id, g.user_id, g.client_id, g.client_name, c.redirect_uris, u.email, u.brand,
                EXISTS (SELECT 1 FROM first_plan p WHERE p.user_id = g.user_id) AS has_plan, COALESCE(pc.lang, sf.lang) AS lang
           FROM mcp_grant g JOIN "user" u ON u.id = g.user_id LEFT JOIN mcp_client c ON c.client_id = g.client_id
           LEFT JOIN plan_mail_code pc ON pc.user_id = g.user_id LEFT JOIN start_flow sf ON sf.user_id = g.user_id
          WHERE g.created_at <= ?1 AND g.created_at >= ?2
            AND g.client_id NOT IN ('agent-trial', 'connection-token')
            AND g.created_at = (SELECT MIN(created_at) FROM mcp_grant x WHERE x.user_id = g.user_id)
            AND NOT EXISTS (SELECT 1 FROM mcp_call m JOIN mcp_grant y ON y.id = m.grant_id WHERE y.user_id = g.user_id)
            AND NOT EXISTS (SELECT 1 FROM connect_welcome w WHERE w.user_id = g.user_id)
            AND NOT EXISTS (SELECT 1 FROM weekly_review_stop s WHERE s.user_id = g.user_id)
            -- A founder who has a company already (from before the MCP move, a
            -- claimed trial) or is a member of one doesn't need "start a company"
            AND NOT EXISTS (SELECT 1 FROM "company" c WHERE c.user_id = g.user_id)
            AND NOT EXISTS (SELECT 1 FROM company_member cm WHERE cm.user_id = g.user_id)
            AND u.email IS NOT NULL AND u.email NOT LIKE '%@trial.invalid'
          LIMIT ${PER_RUN}`
      )
        .bind(new Date(now - WELCOME_AFTER_MS).toISOString(), new Date(now - WELCOME_WINDOW_MS).toISOString())
        .all<{ id: string; user_id: string; client_id: string | null; client_name: string | null; redirect_uris: string | null; email: string; brand: string | null; has_plan: number; lang: string | null }>()
    ).results ?? [];
  let sent = 0;
  for (const r of rows) {
    if (!(await reserveDailyLimit(env.DB, "connect_welcome_email", PER_DAY))) break;
    // Claimed first: a second run never sends it again
    const claimed = await env.DB.prepare(`INSERT OR IGNORE INTO connect_welcome (user_id, grant_id, sent_at) VALUES (?, ?, ?) RETURNING user_id`)
      .bind(r.user_id, r.id, new Date(now).toISOString())
      .first();
    if (!claimed) continue;
    const brand = brandOf(r.brand);
    const app = appOf(r);
    // A plan from the interview: its first message, in the language of the interview
    const plan = r.has_plan ? { lang: isLang(r.lang) ? r.lang : DEFAULT_LANG } : null;
    const mail = welcomeEmail(brand.name, app?.name ?? clientLabel(r.client_name), app?.ref ?? null, plan);
    if (await sendPlatformEmail(env.RESEND_API_KEY, { to: r.email, ...mail, brand, replyTo: WELCOME_REPLY_TO, textIsData: true }, `connect-welcome:${r.user_id}`)) sent++;
    // Not sent (Resend down): the next hourly run tries again; the
    // idempotency key keeps it to one email
    else await env.DB.prepare(`DELETE FROM connect_welcome WHERE user_id = ?`).bind(r.user_id).run();
  }
  return sent;
}
