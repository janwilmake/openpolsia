// Emails with the founder's next step (Firmkit company files:
// plans/onboarding-emails.md, approved by Jan 16 Dec 2026): eleven emails,
// each about one step from the one founder-step.ts keeps for them, most with
// a short true story of Jan's (others' only without names). Only to who said
// yes under "We email you your next step ... [ ] No thanks" (mail-steps.ts:
// never asked or No thanks, none). Off until STEP_MAILS is "on".
//
// The daily cron (07:00 UTC), for each yes whose last one is a week old:
// their step read again now (founders), then the first of its emails not
// sent yet (nextEmail), at most one, if nothing changed in 3 days and daily
// ideas are off (those carry the step). An email that gives a message to
// their AI opens it with that message filled in (connect-welcome.ts
// promptUrl); an AI without such a link gets it to paste.
//
// Ends for good: a reply to one (they go to ideas@, replies.ts: Jan gets
// it), two in a row after which the step wasn't taken (Jan's list:
// /admin/stuck), the stop link (or the mail app's one-click unsubscribe,
// the same No thanks as on /account), or the last step. Kept in mail_steps
// (migration 0169). English for now (the Dutch ones wait for Jan).
import { brandMail, brandOf, brandOfHost, type Brand } from "./brand";
import { reserveDailyLimit } from "./caps";
import { clientLabel, promptUrl } from "./connect-welcome";
import { notEvalUser } from "./evals";
import { founders, GET_PAID_PATH, type Founder, type StepId } from "./founder-step";
import { mailStepsChoice, setMailSteps } from "./mail-steps";
import { CLAUDE_CONNECTORS_URL, CLIENTS } from "./pages/clients";
import { timingSafeEqual } from "./encode";
import { escapeHtml, type Env } from "./types";
import type { EmailLink } from "./email-layout";
import { connectedClients, type AppRef } from "../mcp/mcp-clients";
import { sendPlatformEmail } from "../capabilities/email/mail";
// (last: as in signup-mail.ts)
import { gone, HEADERS, page, signed } from "./ideas/links";

export const STOP_PATH = "/steps/stop/";
const DAY = 86400_000;
const PER_RUN = 50;
const PER_DAY = 300;

// ---------- Which one ----------

/** The founder's next email, by the step they are on: the first of its
 *  emails not sent yet; null: none now. On "choose" (live, form tested,
 *  nothing begun) people first, then a name, Google, something to sell */
export function nextEmail(f: Pick<Founder, "place" | "milestones" | "now">, sent: number[], app: AppRef | null, now = Date.now()): number | null {
  const { step, since } = f.place;
  const m = f.milestones, n = f.now;
  // Daily ideas carry the step; nothing changed in 3 days
  if (!step || !since || (m.ideasOn && !n.ideasStopped)) return null;
  if ([since, n.did, n.called].some((d) => d && now - Date.parse(d) < 3 * DAY)) return null;
  const days = (d?: string) => (d ? (now - Date.parse(d)) / DAY : 0);
  const sell = days(m.live) >= 21 && !m.offerTest && app !== "chatgpt" && 7;
  const by: Partial<Record<StepId, (number | false)[]>> = {
    connect: [1],
    ask: [2],
    company: [2],
    live: [3],
    form: [4],
    voice: [5],
    voiceConfirm: [5],
    // (after the two reminders of stripe-onboarding-reminder.ts)
    payForm: [days(m.payForm) >= 14 && 8],
    offer: [!m.offerTest && app !== "chatgpt" && 7],
    choose: [n.visitors < 10 && days(m.live) >= 7 && 9, !m.domain && days(m.live) >= 14 && 6, !!m.domain && days(m.live) >= 21 && 10, sell],
    pay: [sell],
    ideas: [11]
  };
  return (by[step] ?? []).find((e): e is number => !!e && !sent.includes(e)) ?? null;
}

// ---------- The emails ----------

interface To {
  brand: Brand;
  firstName: string;
  /** The AI they connected (clientLabel), or chose (email 1); null: not known */
  ai: string | null;
  app: AppRef | null;
}
interface Email {
  subject: string;
  text: string;
  links: EmailLink[];
}

/** One of the eleven, as text; the words before each address are its link */
export function stepEmail(e: number, to: To, stop: string): Email {
  const b = to.brand.name, site = `https://${to.brand.siteDomain}`;
  const ai = to.ai ?? "your AI";
  const links: EmailLink[] = [];
  const link = (words: string, url: string) => (links.push({ url, words }), `${words}: ${url}`);
  /** "[Ask Claude to ...] and tap send. It says:" and the message; to paste where no link fills it in */
  const ask = (lead: string, words: string, message: string): string[] => {
    const url = promptUrl(to.app, ai, message);
    const chatgpt = to.app === "chatgpt" ? [`In ChatGPT, type @ and pick ${b} first.`] : [];
    return [`${lead}${lead ? " " : ""}${url ? `${link(words, url)} and tap send. It says:` : `${words}. Send it this:`}`, `"${message}"`, ...chatgpt];
  };
  const grokBot = to.ai === "Grok Bot";
  const body: [string, string[]] =
    e === 1 ? ["I made a website on my walk to work", [
      "On 11 December I walked to work, talking to Claude on my phone about an idea for people with noisy neighbours. Before ten it was online, with its own web address.",
      `I used ${b}, which I make. Talking takes two settings, one minute. Typing works too.`,
      `${to.ai ? `Your ${ai}` : "Your AI"} isn't connected yet. ${link(to.ai ? `Connect ${ai}` : "Connect it", `${site}/start/ai`)}, then click Connect and Allow.`
    ]]
    : e === 2 ? ["Under three minutes", [
      "A founder I didn't help told their own Claude an idea. It made the company, and under three minutes later the first page was live.",
      ...ask("Yours can go the same way.", `Tell ${ai} your idea`, `Use ${b} to start my company. First ask me what I want to sell, and to whom.`)
    ]]
    : e === 3 ? ["Live eight times in one morning", [
      "I put my last website live at 9:01 in the morning. It wasn't finished. Before ten I had put it live eight times.",
      ...ask("Yours is still only visible to you.", `Ask ${ai} to put it live`, `Use ${b}: show me my website, then put it live when I say yes.`),
      "You can change it as often as you like."
    ]]
    : e === 4 ? ["Does your form save anything?", [
      `We found a website on ${b} whose sign-up form looked fine and saved nobody. Its owner didn't know until we told them. That was our mistake, and it's fixed.`,
      ...ask("Still, test yours once.", `Ask ${ai} to try your form`, `Use ${b}: test the sign-up form on my website and show me where the sign-ups arrive.`)
    ]]
    : e === 5 ? ["Two settings, then just talk", [
      `I made a website on my walk to work, talking to ${grokBot ? "my AI" : "Claude"}. It takes two settings, one minute:`,
      `${grokBot ? `1. When your Bot asks before a ${b} step: Always allow.` : `1. In Claude: ${b} on ${link("Always allow", CLAUDE_CONNECTORS_URL)}.`}\n2. In ${b}: ${link("Confirm in the chat", `${site}/account`)} on. Your spoken yes then counts as your click.`,
      // (Claude: no message, it is spoken; a filled box doesn't carry into voice)
      grokBot ? `Then ${link("open your Bot", promptUrl(null, "Grok Bot", `Use ${b}: look at my website. What would you change first?`))}, start a voice chat and say:` : `Then ${link("open Claude", "https://claude.ai/new")}, tap the voice button and say:`,
      `"Use ${b}: look at my website. What would you change first?"`
    ]]
    : e === 6 ? ["Seventeen names", [
      "Claude checked seventeen names for my last website. I bought one at 9:21, and at 9:30 the site was on it.",
      ...ask("", `Ask ${ai} for yours`, `Use ${b}: find five domain names I can still buy for my company, with the price per year.`),
      "A .com is about $12 a year. Buying it needs a card; looking doesn't."
    ]]
    : e === 7 ? ["Put a price on it", [
      "My last website had a payment page the same morning, in test mode. Nobody has bought anything yet. But now it has a price.",
      ...ask("", `Ask ${ai} to add one thing to buy`, `Use ${b}: help me choose one thing to sell and put a test payment on my website.`)
    ]]
    : e === 8 ? ["One real euro, as a test", [
      "On 12 December my company took its first real payment: €1, marked as a test. It came through.",
      "Nobody can pay you yet: Stripe still needs a few details. It asks who you are and for your bank account, so have both at hand.",
      `${link("Go on where you stopped", site + GET_PAID_PATH)}. Then try it with one euro.`
    ]]
    : e === 9 ? ["770 visitors, nobody started", [
      "My last website, for people with noisy neighbours, had 770 visitors in its first six days by our own counter. Nobody started a recording. Strangers passing by aren't customers.",
      ...ask("So begin with people you know.", `Ask ${ai} to write the message`, `Use ${b}: write one short message with my website's link, for ten people I know.`)
    ]]
    : e === 10 ? ["My mother's hair salon", [
      `My mother has a hair salon. Its website moved to ${b}, and in its first six days Google sent it seven visits. That isn't many, but they're free.`,
      ...ask("", `Ask ${ai} how yours looks to Google`, `Use ${b}: check how Google shows my website, and tell me the one thing to fix.`)
    ]]
    : ["Nine ideas, two wrong", [
      "My own Claude emails me what to do next. The first four emails had nine ideas. Two were wrong. One I started on right away.",
      ...ask("It changes nothing by itself: you pick.", "Turn on your daily ideas", `Turn on my daily ideas from ${b}.`),
      ...(to.app === "claude" ? ["You need a paid Claude plan for this."] : [])
    ]];
  const text = [`Hi${to.firstName ? ` ${to.firstName}` : ""},`, ...body[1], "Jan", link("Stop these emails", stop)].join("\n\n") + "\n";
  return { subject: body[0], text, links };
}

/** Why they get it (the footer) */
export const stepWhy = (brand: Brand): string => `You get this because you signed up for ${brand.name}. These are our own tips about ${brand.name}.`;

// ---------- Sending ----------

type MailEnv = Pick<Env, "DB" | "WAITLIST" | "RESEND_API_KEY" | "BETTER_AUTH_SECRET" | "STEP_MAILS">;

export async function sendStepMails(env: MailEnv, now = Date.now()): Promise<number> {
  if (env.STEP_MAILS !== "on" || !env.RESEND_API_KEY || !env.BETTER_AUTH_SECRET) return 0;
  const rows =
    (
      await env.DB.prepare(
        `SELECT m.user_id, m.emails, m.emailed_at, m.emailed_step, m.idle, u.email, u.name, u.brand, f.ai AS chose
           FROM mail_steps m JOIN "user" u ON u.id = m.user_id LEFT JOIN start_flow f ON f.user_id = m.user_id
          WHERE m.choice = 'yes' AND m.ended IS NULL AND (m.emailed_at IS NULL OR m.emailed_at <= ?) AND u.emailVerified = 1 AND ${notEvalUser("m.user_id")}
          ORDER BY m.emailed_at LIMIT ${PER_RUN}`
      )
        .bind(new Date(now - 7 * DAY + 3600_000).toISOString())
        .all<{ user_id: string; emails: string; emailed_at: string | null; emailed_step: string | null; idle: number; email: string; name: string | null; brand: string | null; chose: string | null }>()
    ).results ?? [];
  let sent = 0;
  for (const r of rows) {
    const f = (await founders(env, { user: r.user_id, now }).catch(() => null))?.get(r.user_id);
    const [client] = f ? await connectedClients(env.DB, r.user_id) : [];
    const before = r.emails ? r.emails.split(",").map(Number) : [];
    const e = f && nextEmail(f, before, client?.ref ?? null, now);
    if (!f || !e) continue;
    // The one before brought no step: twice in a row, they end (Jan's list)
    const idle = r.emailed_step === f.place.step ? r.idle + 1 : 0;
    if (idle >= 2) {
      await env.DB.prepare(`UPDATE mail_steps SET ended = 'no step twice' WHERE user_id = ? AND ended IS NULL`).bind(r.user_id).run();
      continue;
    }
    // Claimed first: a second run at once sends none
    const claimed = await env.DB.prepare(`UPDATE mail_steps SET emails = ?1, emailed_at = ?2, emailed_step = ?3, idle = ?4 WHERE user_id = ?5 AND choice = 'yes' AND ended IS NULL AND emailed_at IS ?6 RETURNING user_id`)
      .bind([...before, e].join(","), new Date(now).toISOString(), f.place.step, idle, r.user_id, r.emailed_at)
      .first();
    if (!claimed) continue;
    const brand = brandOf(r.brand);
    const stop = await stopUrl(env.BETTER_AUTH_SECRET, r.user_id, brand);
    const ai = e === 1 ? (CLIENTS.find((c) => c.ref === r.chose)?.name ?? null) : client ? clientLabel(client.name) : null;
    const m = stepEmail(e, { brand, firstName: (r.name || "").trim().split(/\s+/)[0].slice(0, 40), ai: ai === "your AI" ? null : ai, app: client?.ref ?? null }, stop);
    const from = brandMail(brand).ideas;
    const ok =
      (await reserveDailyLimit(env.DB, "step_mail_email", PER_DAY)) &&
      (await sendPlatformEmail(
        env.RESEND_API_KEY,
        // (their name is theirs: never in our brand's words)
        { to: r.email, brand, subject: m.subject, text: m.text, textIsData: true, look: { links: m.links, why: stepWhy(brand) }, from, replyTo: from, headers: { "List-Unsubscribe": `<${stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } },
        `step-mail-${r.user_id}-${e}`
      ));
    if (ok) sent++;
    // Not sent: as it was, the next day tries again
    else await env.DB.prepare(`UPDATE mail_steps SET emails = ?, emailed_at = ?, emailed_step = ?, idle = ? WHERE user_id = ?`).bind(r.emails, r.emailed_at, r.emailed_step, r.idle, r.user_id).run();
  }
  return sent;
}

/** An answer from the founder to one of these (ideas/replies.ts, by its
 *  subject): no more of them. True: it was one */
export async function stepMailAnswered(db: D1Database, userId: string, subject: string): Promise<boolean> {
  const r = await db.prepare(`SELECT emails FROM mail_steps WHERE user_id = ? AND emails != ''`).bind(userId).first<{ emails: string }>();
  const s = subject.trim().toLowerCase();
  const to: To = { brand: brandOf(null), firstName: "", ai: null, app: null };
  if (!r || !r.emails.split(",").some((e) => s.endsWith(stepEmail(Number(e), to, "").subject.toLowerCase()))) return false;
  await db.prepare(`UPDATE mail_steps SET ended = 'replied' WHERE user_id = ? AND ended IS NULL`).bind(userId).run();
  return true;
}

// ---------- Stop ----------

const proof = (secret: string, userId: string) => signed(secret, "step-mail-stop:" + userId);
export const stopUrl = async (secret: string, userId: string, brand: Brand): Promise<string> => `https://${brand.siteDomain}${STOP_PATH}${encodeURIComponent(userId)}.${await proof(secret, userId)}`;
const STOPPED = "[Stop these emails] the link in an email with the next step";

/** /steps/stop/<user id>.<signature>: GET asks, POST (its button, a mail
 *  app's one-click unsubscribe) is the No thanks of /account */
export async function handleStepMailStop(request: Request, env: Pick<Env, "DB" | "BETTER_AUTH_SECRET">, url: URL): Promise<Response> {
  if (!["GET", "HEAD", "POST"].includes(request.method)) return new Response("Method not allowed", { status: 405, headers: { ...HEADERS, Allow: "GET, HEAD, POST" } });
  const token = url.pathname.slice(STOP_PATH.length), dot = token.lastIndexOf(".");
  let userId = "";
  try {
    userId = dot > 0 ? decodeURIComponent(token.slice(0, dot)) : "";
  } catch {}
  if (!userId || userId.length > 200 || !env.BETTER_AUTH_SECRET || !timingSafeEqual(token.slice(dot + 1), await proof(env.BETTER_AUTH_SECRET, userId))) return gone();
  const brand = brandOfHost(url.hostname);
  if (request.method !== "POST") return page(brand, "en", 200, "Stop the emails with your next step?", `<form method="post"><button>Stop them</button></form>`);
  if ((await mailStepsChoice(env.DB, userId)) === "yes") await setMailSteps(env.DB, userId, false, STOPPED);
  return page(brand, "en", 200, "Stopped", `<p>${escapeHtml(`You won't get these emails again. To have them back: your account page on ${brand.siteDomain}.`)}</p>`);
}
