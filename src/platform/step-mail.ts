// Emails with the founder's next step (Firmkit company files:
// plans/onboarding-emails.md, approved by Jan 16 Dec 2026): eleven emails,
// each about one step from the one founder-step.ts keeps for them, most with
// a short true story of Jan's (others' only without names). Only to who said
// yes under "We email you your next step ... [ ] No thanks" (mail-steps.ts:
// never asked or No thanks, none). Off until STEP_MAILS is "on".
//
// The daily cron (07:00 UTC): everyone's step read once (founders), then for
// each yes whose last one is a week old, the first of its step's emails not
// sent yet (nextEmail), if nothing changed in 3 days and daily ideas are off
// (those carry the step). Not while Jan builds their first version
// (start-build.ts). An email that gives a message to their AI opens it with
// that message filled in (connect-welcome.ts promptUrl), else it is pasted.
//
// Ends: a reply to one (they go to ideas@, replies.ts: Jan gets it), two
// in a row unanswered (crm/playbook.md rule 6; Jan's list: /admin/stuck),
// the last step. The stop link is weekly-review.ts's, the
// same No thanks as on /account; turned on again there, they go on. Kept in
// mail_steps (migration 0169). English for now (Dutch waits for Jan).
import { brandMail, brandOf, type Brand } from "./brand";
import { clientLabel, promptUrl } from "./connect-welcome";
import { notEvalUser } from "./evals";
import { founders, GET_PAID_PATH, type Founder, type StepId } from "./founder-step";
import { BUILDER_EMAIL } from "./members";
import { CLAUDE_CONNECTORS_URL, CLIENTS } from "./pages/clients";
import { stopUrl } from "./weekly-review";
import type { EmailLink } from "./email-layout";
import type { Env } from "./types";
import { connectedClients, type AppRef } from "../mcp/mcp-clients";
import { platformEmailOutcome } from "../capabilities/email/mail";

const DAY = 86400_000;
/** Emails a run sends at most */
const PER_RUN = 50;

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
    // (Jan writes to who didn't connect after a day by hand: this one a week later)
    connect: [days(m.signedUp) >= 8 && 1],
    ask: [2],
    company: [2],
    live: [3],
    form: [4],
    voice: [5],
    voiceConfirm: [5],
    // (after the two reminders of stripe-onboarding-reminder.ts)
    payForm: [days(m.payForm) >= 14 && 8],
    offer: [app !== "chatgpt" && 7],
    choose: [n.visitors < 10 && days(m.live) >= 7 && 9, !m.domain && days(m.live) >= 14 && 6, !!m.domain && days(m.live) >= 21 && 10, sell],
    pay: [sell],
    ideas: [11]
  };
  return (by[step] ?? []).find((e): e is number => !!e && !sent.includes(e)) ?? null;
}

// ---------- The emails ----------

/** By number; an answer is known by them (stepMailAnswered) */
export const SUBJECTS = [
  "",
  "I made a website on my walk to work",
  "Under three minutes",
  "Live eight times in one morning",
  "Does your form save anything?",
  "One minute, then just talk",
  "Your own web address",
  "Put a price on it",
  "One real euro, as a test",
  "770 visitors, nobody started",
  "My mother's hair salon",
  "Nine ideas, two wrong"
];

export interface To {
  brand: Brand;
  firstName: string;
  /** The AI they connected (clientLabel), or chose (email 1); null: not known */
  ai: string | null;
  app: AppRef | null;
  /** The step it is about (5: Always allow already on; 7: real payments already on) */
  step?: StepId | null;
  /** When they signed up, ISO (email 1) */
  signedUp?: string;
}

interface Say {
  b: string;
  ai: string;
  site: string;
  to: To;
  /** "words: address", the words its link */
  link: (words: string, url: string) => string;
  /** "[Ask Claude to ...] and tap send. It says:" and the message; to paste where no link fills it in */
  ask: (lead: string, words: string, message: string) => string[];
}

/** The texts after "Hi Kim," and before "Jan", by number */
const BODIES: Record<number, (s: Say) => string[]> = {
  1: ({ b, ai, site, to, link }) => [
    `You signed up for ${b} on ${new Date(to.signedUp ?? Date.now()).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "Europe/Amsterdam" })}.`,
    "On 11 December I walked to work, talking to Claude on my phone about an idea for people with noisy neighbours. Before ten it was online, with its own web address.",
    `I used ${b}, which I make.`,
    `${to.ai ? `Your ${ai}` : "Your AI"} isn't connected yet. ${link(to.ai ? `Connect ${ai}` : "Connect it", `${site}/start/ai`)}, then click Connect and Allow.`
  ],
  2: ({ b, ai, ask }) => [
    "Someone with no help from me told their own Claude an idea. It made the company, and under three minutes later the first page was live.",
    ...ask("Yours can go the same way.", `Tell ${ai} your idea`, `Use ${b} to start my company. First ask me what I want to sell, and to whom.`)
  ],
  3: ({ b, ai, ask }) => [
    "I put my last website live at 9:01 in the morning. It wasn't finished. Before ten I had put it live eight times.",
    ...ask("Yours is still only visible to you.", `Ask ${ai} to put it live`, `Use ${b}: show me my website, then put it live when I say yes.`),
    "You can change it as often as you like."
  ],
  4: ({ b, ai, ask }) => [
    `We found a website on ${b} whose sign-up form looked fine and saved nobody. Its owner didn't know until we told them. That was our mistake, and it's fixed.`,
    ...ask("Still, test yours once.", `Ask ${ai} to try your form`, `Use ${b}: test the sign-up form on my website and show me where the sign-ups arrive.`)
  ],
  5: ({ b, site, to, link }) => {
    const bot = to.ai === "Grok Bot";
    const confirm = `In ${b}, turn on ${link("Confirm in the chat", `${site}/account`)}. Your spoken yes then counts as your click.`;
    return [
      ...(to.step === "voiceConfirm"
        ? [`I made a website on my walk to work, talking to Claude. ${to.ai ? `Your ${to.ai}` : "Your AI"} already uses ${b} without asking. One setting is left:`, confirm]
        : [
            "I made a website on my walk to work, talking to Claude. Two settings, one minute:",
            `${bot ? `1. When your Bot asks before a ${b} step, choose Always allow.` : `1. In Claude, set ${b} to ${link("Always allow", CLAUDE_CONNECTORS_URL)}.`}\n2. ${confirm}`
          ]),
      // (no message in a link: it is spoken, and a filled box doesn't carry into voice; Grok Bot documents no link that only opens it)
      bot ? "Then open your Bot, start a voice chat and say:" : `Then ${link("open Claude", "https://claude.ai/new")}, tap the voice button and say:`,
      `"Use ${b}: look at my website. What would you change first?"`
    ];
  },
  6: ({ b, ai, ask }) => [
    "Claude checked seventeen names for my last website. I bought one at 9:21, and at 9:30 the site was on it.",
    ...ask("", `Ask ${ai} for yours`, `Use ${b}: find five domain names I can still buy for my company, with the price per year.`),
    "A .com is about $12 a year. Buying it needs a card; looking doesn't."
  ],
  7: ({ b, ai, to, ask }) =>
    to.step === "offer"
      ? ["You can take real payments now. Nobody can buy anything yet.", ...ask("", `Ask ${ai} to add one thing to buy`, `Use ${b}: help me choose one thing to sell and put it on my website, so people can pay for it.`)]
      : [
          "My last website had a payment page the same morning, in test mode. Nobody has bought anything yet. But now it has a price.",
          ...ask("", `Ask ${ai} to add one thing to buy`, `Use ${b}: help me choose one thing to sell and put a test payment on my website.`)
        ],
  8: ({ site, link }) => [
    "On 12 December I paid my own company €1, for real, to try it. It came through.",
    "Nobody can pay you yet: Stripe still needs a few details. It asks who you are and for your bank account, so have both at hand.",
    `${link("Go on where you stopped", site + GET_PAID_PATH)}.`
  ],
  9: ({ b, ai, ask }) => [
    "My last website, for people with noisy neighbours, had 770 visitors in its first six days by our own counter. Nobody started a recording. Strangers passing by aren't customers.",
    ...ask("So begin with people you know.", `Ask ${ai} to write the message`, `Use ${b}: write one short message with my website's link, for ten people I know.`)
  ],
  10: ({ b, ai, ask }) => [
    `My mother has a hair salon. Its website moved to ${b}, and in its first six days Google sent it seven visits. That isn't many, but they're free.`,
    ...ask("", `Ask ${ai} how yours looks to Google`, `Use ${b}: check how Google shows my website, and tell me the one thing to fix.`)
  ],
  11: ({ b, to, ask }) => [
    "My own Claude emails me what to do next. The first four emails had nine ideas. Two were wrong. One I started on right away.",
    ...ask("It changes nothing by itself: you pick.", "Turn on your daily ideas", `Turn on my daily ideas from ${b}.`),
    ...(to.app === "claude" || to.app === "chatgpt" ? [`You need a paid ${to.app === "claude" ? "Claude" : "ChatGPT"} plan for this.`] : [])
  ]
};

/** One of the eleven, as text; the words before each address are its link */
export function stepEmail(e: number, to: To, stop: string): { subject: string; text: string; links: EmailLink[] } {
  const b = to.brand.name, ai = to.ai ?? "your AI";
  const links: EmailLink[] = [];
  const link = (words: string, url: string) => (links.push({ url, words }), `${words}: ${url}`);
  const ask = (lead: string, words: string, message: string): string[] => {
    const url = promptUrl(to.app, ai, message);
    const send = to.app === "chatgpt" ? `, type @ and pick ${b}, then tap send` : " and tap send";
    return [`${lead}${lead ? " " : ""}${url ? `${link(words, url)}${send}. It says:` : `${words}. Send it this:`}`, `"${message}"`];
  };
  const body = BODIES[e]({ b, ai, site: `https://${to.brand.siteDomain}`, to, link, ask });
  return { subject: SUBJECTS[e], text: [`Hi${to.firstName ? ` ${to.firstName}` : ""},`, ...body, "Jan", link("Stop these emails", stop)].join("\n\n") + "\n", links };
}

/** Why they get it (the footer) */
export const stepWhy = (brand: Brand): string => `You get this because you said yes to emails with your next step. These are our own tips about ${brand.name}.`;

// ---------- Sending ----------

type MailEnv = Pick<Env, "DB" | "WAITLIST" | "RESEND_API_KEY" | "BETTER_AUTH_SECRET" | "STEP_MAILS">;
type Row = { user_id: string; emails: string; emailed_at: string | null; emailed_step: string | null; idle: number; email: string; name: string | null; brand: string | null; chose: string | null };

export async function sendStepMails(env: MailEnv, now = Date.now()): Promise<number> {
  if (env.STEP_MAILS !== "on" || !env.RESEND_API_KEY || !env.BETTER_AUTH_SECRET) return 0;
  const { results } = await env.DB.prepare(
    `SELECT m.user_id, m.emails, m.emailed_at, m.emailed_step, m.idle, u.email, u.name, u.brand, f.ai AS chose
       FROM mail_steps m JOIN "user" u ON u.id = m.user_id LEFT JOIN start_flow f ON f.user_id = m.user_id
      WHERE m.choice = 'yes' AND m.ended IS NULL AND (m.emailed_at IS NULL OR m.emailed_at <= ?1) AND u.emailVerified = 1 AND ${notEvalUser("m.user_id")}
        -- Not while Jan builds their first version (start-build.ts, as weekly-review.ts)
        AND NOT EXISTS (SELECT 1 FROM "company" c WHERE c.user_id = m.user_id
          AND EXISTS (SELECT 1 FROM company_member cm JOIN "user" b ON b.id = cm.user_id WHERE cm.company_id = c.id AND b.email = ?2)
          AND EXISTS (SELECT 1 FROM company_audit a WHERE a.company_id = c.id AND a.action = 'start.build')
          AND NOT EXISTS (SELECT 1 FROM company_audit a WHERE a.company_id = c.id AND a.action = 'start.ready'))
      ORDER BY m.emailed_at`
  )
    .bind(new Date(now - 7 * DAY + 3600_000).toISOString(), BUILDER_EMAIL)
    .all<Row>();
  if (!results?.length) return 0;
  const all = await founders(env, { now });
  let sent = 0;
  for (const r of results) {
    if (sent >= PER_RUN) break;
    try {
      if (await sendOne(env, r, all.get(r.user_id), now)) sent++;
    } catch (e) {
      console.error("step mail failed", String((e as Error)?.message || e).slice(0, 160));
    }
  }
  return sent;
}

async function sendOne(env: MailEnv, r: Row, f: Founder | undefined, now: number): Promise<boolean> {
  const [client] = f ? await connectedClients(env.DB, r.user_id) : [];
  const before = r.emails ? r.emails.split(",").map(Number) : [];
  const e = f && nextEmail(f, before, client?.ref ?? null, now);
  if (!f || !e) return false;
  // Two in a row unanswered (an answer ends them: stepMailAnswered): they end (playbook rule 6; Jan's list)
  if (r.idle >= 2) {
    await env.DB.prepare(`UPDATE mail_steps SET ended = 'unanswered twice' WHERE user_id = ? AND ended IS NULL`).bind(r.user_id).run();
    return false;
  }
  // Claimed first: a second run at once sends none
  const claimed = await env.DB.prepare(`UPDATE mail_steps SET emails = ?1, emailed_at = ?2, emailed_step = ?3, idle = ?4 WHERE user_id = ?5 AND choice = 'yes' AND ended IS NULL AND emailed_at IS ?6 RETURNING user_id`)
    .bind([...before, e].join(","), new Date(now).toISOString(), f.place.step, r.idle + 1, r.user_id, r.emailed_at)
    .first();
  if (!claimed) return false;
  const brand = brandOf(r.brand);
  const stop = await stopUrl(env.BETTER_AUTH_SECRET!, r.user_id, brand);
  const ai = e === 1 ? (CLIENTS.find((c) => c.ref === r.chose)?.name ?? null) : client ? clientLabel(client.name) : null;
  const to: To = { brand, firstName: (r.name || "").trim().split(/\s+/)[0].slice(0, 40), ai: ai === "your AI" ? null : ai, app: client?.ref ?? null, step: f.place.step, signedUp: f.milestones.signedUp };
  const m = stepEmail(e, to, stop);
  const from = brandMail(brand).ideas;
  const got = await platformEmailOutcome(
    env.RESEND_API_KEY!,
    // (their name is theirs: never in our brand's words)
    { to: r.email, brand, subject: m.subject, text: m.text, textIsData: true, look: { links: m.links, why: stepWhy(brand) }, from, replyTo: from, headers: { "List-Unsubscribe": `<${stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } },
    `step-mail-${r.user_id}-${e}`
  );
  // Refused: as it was, the next day tries again. No clear answer: it may have arrived, so it counts
  if (got === "refused") await env.DB.prepare(`UPDATE mail_steps SET emails = ?, emailed_at = ?, emailed_step = ?, idle = ? WHERE user_id = ?`).bind(r.emails, r.emailed_at, r.emailed_step, r.idle, r.user_id).run();
  return got === "sent";
}

/** An answer from the founder to one of these (ideas/replies.ts, by its
 *  subject): no more of them. True: it was one */
export async function stepMailAnswered(db: D1Database, userId: string, subject: string): Promise<boolean> {
  const r = await db.prepare(`SELECT emails FROM mail_steps WHERE user_id = ? AND emails != ''`).bind(userId).first<{ emails: string }>();
  const s = subject.trim().toLowerCase();
  if (!r || !r.emails.split(",").some((e) => SUBJECTS[Number(e)] && s.endsWith(SUBJECTS[Number(e)].toLowerCase()))) return false;
  await db.prepare(`UPDATE mail_steps SET ended = 'replied' WHERE user_id = ? AND ended IS NULL`).bind(userId).run();
  return true;
}
