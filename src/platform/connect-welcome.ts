// The welcome email: a founder connected (their first MCP connection ever)
// and made no call in the first hour. In Claude a new connector waits for
// the founder to type; half of new connections never did (7 Dec 2026). One
// email per founder, ever, with a first message: a link that opens their AI
// with it filled in where that works, else to paste (Jan, 16 Dec 2026: an
// email with a prompt always has that link). Hourly cron; not for agent
// trials or connection tokens, eval companies' founders, placeholder
// addresses, or founders who stopped our reminders (weekly_review_stop).
// Replies go to a person.
import { brandOf } from "./brand";
import { reserveDailyLimit } from "./caps";
import { sendPlatformEmail } from "../capabilities/email/mail";
import { appOf, type AppRef } from "../mcp/mcp-clients";
import type { Look } from "./email-layout";
import { LINKS } from "./pages/routines-button";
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

/** The first message. What they want to do isn't in it: their AI already
 *  knows it from /start (onboarding.ts, whoami), and else asks. */
export const firstMessage = (brandName: string): string => `Use ${brandName} to start my company. Put a landing page live, then turn on my daily ideas.`;

/** Not in LINKS yet: no connection of theirs has shown us what proves it
 *  (mcp-clients.ts), so these go by the name. The worst a false name gets is
 *  a link to the real Grok. Checked 16 Dec 2026: Grok asks "Send this
 *  message?" first; Grok Bot's web link opens its app with the box filled in,
 *  nothing sent (docs.grok.com/grok-bot/deep-links). */
const BY_NAME: Record<string, (message: string) => string> = {
  Grok: (m) => `https://grok.com/?q=${encodeURIComponent(m)}`,
  "Grok Bot": (m) => `https://cursor.com/grok-bot/link/v1/prompt?text=${encodeURIComponent(m)}`
};

/** app: what the connection proved to be (appOf), null: not known. Claude,
 *  ChatGPT, Grok and Grok Bot get a link that opens them with the message
 *  filled in, so the founder only taps send; any other AI (or one that lives
 *  on a computer, where the link does nothing on a phone) gets the message
 *  to paste. */
export function welcomeEmail(brandName: string, client: string, app: AppRef | null = null): { subject: string; text: string; look: Look } {
  const message = firstMessage(brandName);
  const link = app ? LINKS[app] : undefined;
  // (a full stop at the end would be taken for the sentence's, not the link's)
  const url = (link ? (link.computer ? "" : link.href(message)) : BY_NAME[client]?.(message) ?? "").replace(/\.$/, "%2E");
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

export async function sendConnectWelcomes(env: Pick<Env, "DB" | "RESEND_API_KEY">, now = Date.now()): Promise<number> {
  if (!env.RESEND_API_KEY) return 0;
  const rows =
    (
      await env.DB.prepare(
        `SELECT g.id, g.user_id, g.client_id, g.client_name, c.redirect_uris, u.email, u.brand
           FROM mcp_grant g JOIN "user" u ON u.id = g.user_id LEFT JOIN mcp_client c ON c.client_id = g.client_id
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
        .all<{ id: string; user_id: string; client_id: string | null; client_name: string | null; redirect_uris: string | null; email: string; brand: string | null }>()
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
    const mail = welcomeEmail(brand.name, app?.name ?? clientLabel(r.client_name), app?.ref ?? null);
    if (await sendPlatformEmail(env.RESEND_API_KEY, { to: r.email, ...mail, brand, replyTo: WELCOME_REPLY_TO, textIsData: true }, `connect-welcome:${r.user_id}`)) sent++;
    // Not sent (Resend down): the next hourly run tries again; the
    // idempotency key keeps it to one email
    else await env.DB.prepare(`DELETE FROM connect_welcome WHERE user_id = ?`).bind(r.user_id).run();
  }
  return sent;
}
