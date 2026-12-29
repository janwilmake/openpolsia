// Where a founder stands: the first time each milestone happened, in three
// tracks, and from those the one next step. One source: /admin/stuck, the
// dashboard's "Next" line, the founder's own AI (nextStep in whoami,
// companyOverview, a page put live and a form tested: mcp.ts), and what
// comes after it (the emails: Firmkit company files, plans/never-stuck.md).
// Beside the one step, the setup still open per company (setupOpen: the
// instructions' line once a chat, whoami's setup and /connect).
//
// Read from what other tables hold already (SOURCES below), for everyone
// (the hourly cron) or for one person (the dashboard). Kept in founder_step
// (migration 0164), since those tables forget: a milestone, once seen, stays.
// Dates and our own keys only. A company's milestones are its owner's; who
// is only in someone else's company has no step.
//
// Per company (0170): each company of theirs has its own step, so a second
// company starts at its own first one. The founder's own milestones (an AI
// connected, daily ideas, voice, their shared Stripe) count in each; a
// company's (live, form, payments, socials) only in that one. The founder's
// step is the one of the company used last (company.last_used_at: set by
// any member's tool call or a dashboard visit too).
//
// What can't be known: a tool question nobody answered in Claude, an admin's
// block, whether a visitor is the founder (a day with two or more counts),
// whether a form that was sent was a test. Stripe gives no time for "form
// finished" and "can take payments": the first hour we saw it.
import { CLAUDE_APP_IDS } from "../mcp/client-ids";
import { TOOL_META } from "../mcp/mcp-tool-meta";
import { notEvalUser } from "./evals";
import { recordFunnel } from "./paywall";
import { noStripeIn } from "../capabilities/payments/no-stripe";
import { AUTO_CHARGE_READY_SQL } from "./pricing";
import type { CompanyFacts } from "./source-funnel";
import { waitlistOn, type Env } from "./types";
import { companyDo } from "./company-region";
import { DM_PREFIX, DM_REFS, MESSAGE_DAYS, trafficKeptFrom } from "../capabilities/analytics/analytics";
import { SOCIALS_WAIT } from "../capabilities/social/personal";

const DAY = 86400_000;
/** The dashboard's Get paid (get-paid.ts) */
export const GET_PAID_PATH = "/get-paid";
/** The launch skill's recipe for orders without Stripe (the step "order") */
export const LOCAL_ORDERS_FILE = "local-orders.md";
/** Their AI read it (readSkill, or the file itself), kept with the founder:
 *  a page put live after it ends the step. companyId: the one the call
 *  named. The file itself (asked: false) counts only while a company of
 *  theirs is on the step: an app may load every skill file unasked. */
export async function localOrdersRead(db: D1Database, userId: string, o: { file: unknown; companyId?: string | null; asked: boolean }): Promise<void> {
  if (typeof o.file !== "string" || o.file.split("/").at(-1) !== LOCAL_ORDERS_FILE) return;
  if (!o.asked) {
    const on = await db.prepare(`SELECT 1 AS y FROM founder_step WHERE user_id = ?1 AND (step = 'order' OR companies LIKE '%"step":"order"%')`).bind(userId).first().catch(() => null);
    if (!on) return;
  }
  await recordFunnel(db, userId, "orders_read", { feature: o.companyId ?? "", companyId: o.companyId });
}
const HOUR = 3600_000;

// ---------- The milestones ----------

export const TRACKS = {
  online: {
    name: "Online",
    steps: {
      signedUp: "Signed up",
      connected: "AI connected",
      used: "First tool used",
      company: "Company",
      live: "Page live",
      form: "Form sent (a test or a visitor)",
      visitor: "A day with 2+ visitors",
      domain: "Own domain",
      ideasOffered: "Daily ideas offered",
      ideasTried: "Daily ideas tried",
      ideasOn: "Daily ideas on"
    }
  },
  paid: {
    name: "Get paid",
    steps: {
      order: "Orders without Stripe, live",
      payAsked: "Asked for payments",
      payForm: "Stripe's form started",
      payDone: "Form finished",
      payReady: "Can take payments",
      offerTest: "Something to buy, in test",
      offer: "Something to buy",
      paid: "First real payment"
    }
  },
  seen: {
    name: "Get seen",
    steps: {
      socialAsked: "Asked to connect a social",
      socialOpened: "Link opened",
      social: "First social connected",
      postProposed: "First post proposed",
      posted: "First post out",
      dms: "Messages to people they know: links made",
      dmsAgain: "Messages: one more, or an ad",
      firstTen: "10 visitors or a sign-up"
    }
  },
  // Talking to it from a phone (Jan, 16 Dec 2026: "it works greatly but only
  // if you set it up right"): Always allow in their AI, which we can't see
  // (they tell us, or 3 calls of one connection within 10 seconds, too fast
  // for a question before each), and Confirm in the chat (confirm-switch.ts)
  voice: {
    name: "Voice",
    steps: {
      allowSaid: "Always allow: they said so",
      allowSeen: "Always allow: seen (3 calls in 10 s, one a change)",
      confirmOn: "Confirm in the chat on",
      voice: "Ready for voice"
    }
  }
} as const;
export type Track = keyof typeof TRACKS;
export type Milestone = { [T in Track]: keyof (typeof TRACKS)[T]["steps"] }[Track];
export const MILESTONES = Object.values(TRACKS).flatMap((t) => Object.keys(t.steps)) as Milestone[];
export type Milestones = Partial<Record<Milestone, string>>;
/** The founder's own, not a company's: in each company of theirs, kept once (founder_step.milestones) */
const OWN = ["signedUp", "connected", "used", "ideasOffered", "ideasTried", "ideasOn", "allowSaid", "allowSeen", "confirmOn"] as const satisfies readonly Milestone[];

// ---------- The steps ----------

export interface Step {
  /** In /admin/stuck */
  name: string;
  track: Track;
  /** The founder's line on the dashboard; none: nothing for them to do there */
  next?: string;
  /** The button: a message to their AI, or a page */
  button?: { label: string; say: string } | { label: string; href: string };
  /** A quiet answer beside it, kept as theirs (STEP_SAID_PATH): what, and its words */
  said?: { what: string; label: string };
  /** Only for the founder's AI, where it isn't the dashboard's line (daily ideas, the first post): its line and their yes */
  ai?: { next: string; yes: string };
  /** On it longer than this: stuck */
  after: number;
}
/** Before a button's message to their AI (left out in the AI's own nextStep) */
const ASK_PREFIX = "Use OpenPolsia: ";
const ask = (label: string, say: string) => ({ label, say: ASK_PREFIX + say });
export const STEPS = {
  wait: { name: "Waiting for Jan", track: "online", after: 2 * DAY },
  // (the dashboard shows the invite itself, with its button)
  invite: { name: "Accept the invite", track: "online", after: 2 * DAY },
  connect: { name: "Connect an AI", track: "online", next: "Connect your AI.", button: { label: "Connect", href: "/start/ai" }, after: DAY },
  ask: { name: "First message", track: "online", next: "Your AI is ready: send it your first message.", button: ask("Start", "show me what you can do for my business, and start."), after: HOUR },
  company: { name: "Make a company", track: "online", next: "Tell your AI what you want to make.", button: ask("Start", "start a company with me."), after: DAY },
  live: { name: "Put the page live", track: "online", next: "Your website isn't live yet.", button: ask("Put it live", "show me my website, then put it live when I say yes."), after: DAY },
  card: { name: "Add a card", track: "online", next: "What you asked for needs a card.", button: { label: "Add your card", href: "/billing" }, after: DAY },
  form: { name: "Test the form", track: "online", next: "Check that your form saves sign-ups.", button: ask("Test it", "test the form on my website, fix it if it doesn't save, and show me my sign-ups. No form yet? Add one."), after: 3 * DAY },
  // (not picked since 16 Dec 2026, get seen comes first: kept for rows stored before)
  choose: { name: "Choose: get paid or get seen", track: "online", next: "Take payments, or tell people about it?", button: ask("Choose", "my website is live. Shall we take payments, or tell people about it? Ask me which, then start."), after: 3 * DAY },
  // Get paid: straight to Stripe's form, or back into it (get-paid.ts); the dashboard's own "Get paid" then hides
  payForm: { name: "Finish Stripe's form", track: "paid", next: "Stripe still needs a few details.", button: { label: "Finish it", href: GET_PAID_PATH }, after: DAY },
  offer: { name: "Make something to buy", track: "paid", next: "You can take payments. Make something to buy.", button: ask("Make it", "make something people can buy on my website."), after: 3 * DAY },
  // Get seen, from the first day (Jan, 19 Dec 2026: of 24 founders with an AI
  // connected none had a link to connect an account): their AI shows a finished
  // first post, and connecting one account is how it goes out. Its ai line
  // holds the post itself, said as what helps, not as an order (the Claude
  // directory's rule); the recipe: start-my-business, "The first post"
  social: {
    name: "First post: connect an account",
    track: "seen",
    next: "Put out your first post.",
    button: ask("Write it", "write my first post and show it to me, then help me connect the one account it should go out from."),
    ai: {
      next: 'The first post of this business. What helps a founder most is the finished post itself, from what you know of the business (their words, no invented facts, no website needed), with one question under it: "Shall we put this on your LinkedIn?" (X instead, only when their customers are there; no other network for the first one). It goes out once they approve it, or under a posting rule they turned on.',
      yes: "connect that one account, then make this post a card for me to approve."
    },
    after: 3 * DAY
  },
  post: { name: "First post", track: "seen", next: "Your social account is connected. Draft your first launch post.", button: ask("Draft it", "draft my first launch post about my business as a post card for me to approve."), after: 3 * DAY },
  // The first visitors come from people the founder knows (Jan, 24 Dec 2026:
  // of 23 founders with a page live since 1 Dec, 2 had 10 visitors in a week
  // and none a sign-up): three short messages they send from their own
  // phone, each with its own link, until 10 visitors or a sign-up. No
  // account, no money; never sent for them. The recipe: grow, "Messages to
  // people you know"
  dms: {
    name: "Messages to people they know",
    track: "seen",
    next: "Write 3 short messages for people you know, each with its own link.",
    button: ask(
      "Write them",
      `write 3 short messages for people I know, in my words and my language: one for friends and family, one for people in my niche, one for a group or community I'm in. Each with its own link to my website (socialMedia shareLinks, channels ${DM_REFS.join(", ")}). Show them ready to copy: I send them myself, from my own phone. Never send them for me.`
    ),
    after: 3 * DAY
  },
  // DMS_AGAIN_DAYS on, still under 10 visitors and no sign-up: once more
  dmsAgain: {
    name: "Messages: one more, or a small ad",
    track: "seen",
    next: "Not 10 visitors or a sign-up yet: write one new, different message.",
    button: ask(
      "Write it",
      "tell me what my messages brought, then write one new, different message for other people I know, with its own link (socialMedia shareLinks, a new channel such as dm-2). I send it myself, from my own phone: never send it for me. If I'd rather reach new people: a small ad instead (the run-ads skill; nothing starts without my yes)."
    ),
    after: 7 * DAY
  },
  // Offered once the page is live and the form tested (and nothing begun is half done), for a week, so
  // never "stuck" there; at once when they said "it asks every time"
  voice: { name: "Ready for voice", track: "voice", next: "Want to do this by voice, from your phone? Two settings, one minute.", button: { label: "Show me", href: "/help#voice" }, said: { what: "allow", label: "Always allow is on" }, after: 7 * DAY },
  // Always allow said or seen, the switch still off: the other half
  voiceConfirm: { name: "Voice: turn on Confirm in the chat", track: "voice", next: "Always allow is on. Now turn on Confirm in the chat.", button: { label: "Turn it on", href: "/account" }, after: 7 * DAY },
  // (the dashboard has its own button for it: routines-button.ts; their AI
  // gets it as nextStep, Jan 18 Dec 2026: of 8 founders who connected that
  // week none turned it on)
  ideas: { name: "Daily ideas on", track: "online", ai: { next: "Every morning, your next step by email.", yes: "turn on my daily ideas." }, after: 7 * DAY },
  pay: { name: "Take payments", track: "paid", next: "Ready to get paid?", button: { label: "Get paid", href: GET_PAID_PATH }, after: 7 * DAY },
  // Instead of "pay" where Stripe takes no businesses (19 Dec 2026: 7 of the
  // 29 founders with a company and a country we know were sent to a form that
  // can't take them). The recipe: launch, local-orders.md
  order: {
    name: "Take orders without Stripe",
    track: "paid",
    next: "Stripe isn't in your country yet: take orders another way.",
    button: ask("Set it up", "make it easy to order from me on my website without Stripe, with the launch skill's local-orders.md. Ask me first how my customers order or pay today."),
    after: 7 * DAY
  }
} satisfies Record<string, Step>;
export type StepId = keyof typeof STEPS;
export const stepOfId = (id: string | null | undefined): Step | null => (id && Object.hasOwn(STEPS, id) ? STEPS[id as StepId] : null);

/** What isn't a milestone: it can change back */
export interface Now {
  /** A connection that isn't revoked */
  connected: boolean;
  /** A company of their own, and one with an app live */
  company: boolean;
  live: boolean;
  /** The website is built, and only a preview (company_app.live 0: repo-index.ts) */
  preview?: boolean;
  /** A business they had already, with its own site or socials (createCompany "existing") */
  existing?: boolean;
  /** Under another company of theirs (an agency's client): no first-day post from their own accounts */
  client?: boolean;
  /** "Later" on the dashboard, still on: the step and until when */
  later?: { step: string; until: string };
  /** On the waiting list's page, so in Jan's list (waitlist.ts) */
  listed: boolean;
  /** In someone else's company */
  member: boolean;
  /** An open invite to their verified address (a team, or a company to take over): when it was made, ISO */
  invited?: string;
  /** Their AI's last tool call, any (not only changes), in the last week, ISO */
  called?: string;
  /** "Confirm in the chat" is on now (confirm-switch.ts) */
  confirmOn?: boolean;
  /** Payments were asked for with setupPayments (stripeStatus alone only looks) */
  paying: boolean;
  /** They signed up from a country where Stripe takes no businesses (stripe-countries.ts): orders another way */
  noStripe?: boolean;
  /** Their AI's last change in a company, in the last week, ISO */
  did?: string;
  /** Their AI's last contact, ISO, and when its connection was made */
  seen?: string;
  since?: string;
  ai?: string;
  /** A tool asked for a card (the last time), and there is none */
  paywall?: string;
  card: boolean;
  visitors: number;
  /** Their last "Still stuck?" on /help: "asks:claude", and when */
  help?: { what: string; at: string };
  /** A tool that failed with the same error 3 times or more in a day */
  error?: string;
  ideasStopped: boolean;
}

export interface Place {
  step: StepId | null;
  since: string | null;
  stuck: boolean;
  reason: string | null;
}

/** The AIs voice is offered in, by the name their connection gave (a
 *  false name only gets the offer; "seen" goes by proof: CLAUDE_APP_IDS) */
export const VOICE_AIS = /^(Claude|Grok Bot)$/;
/** How long after the form the voice step is offered; then the next one comes */
const VOICE_OFFER_DAYS = 7;
/** Daily ideas come first for this long once the page is live (or its first
 *  offer, if that came earlier); then at their old place, after the form */
export const IDEAS_FIRST_DAYS = 3;

const HELP_SAID: Record<string, string> = { connect: "can't connect it", nothing: "nothing happens", asks: "it asks every time", admin: "the admin has to allow it", live: "the page isn't live", form: "the form saves nothing", pay: "can't pay or buy", voice: "wants to use it by voice" };

/** The messages' follow-up (dmsAgain) comes this long after the first ones, and stays this long */
export const DMS_AGAIN_DAYS = 2;
const DMS_AGAIN_FOR = 7;
/** How long the messages are the step (as POST_DAYS: the rest never waits
 *  for them), from the first sign of the page live, or from when the step
 *  came (DMS_FROM) for a page live before it */
export const DMS_DAYS = 7;
export const DMS_FROM = "2026-12-25T00:00:00.000Z";

/** The first post comes first for this long after the company was made or
 *  their AI connected (whichever came last), also before a page is live; then
 *  at its old place, after daily ideas */
export const FIRST_POST_DAYS = 1;
/** A new idea's page goes live in minutes and gives the post its link: the
 *  post waits this long for it. A business they had already doesn't wait,
 *  unless its page here is built already: putting that live is one yes */
const PAGE_FIRST_MS = HOUR;

/** The one step: the first post on the first day, else online first, then
 *  messages to people they know (until 10 visitors or a sign-up), daily
 *  ideas for a few days once the page is live, then get seen (an account,
 *  the first post), the form, then get paid when they began it; then daily
 *  ideas, then payments, once there are 10 visitors or a sign-up. Pure: the
 *  checks and the callers share it. */
/** How long the first posts are the step once an account is connected; then the next one */
export const POST_DAYS = 7;

/** The first day's post, still open: "social" (nothing connected, not asked
 *  yet) or "post" (connected, none out); null: out, asked once and not
 *  connected, "later" said to it, made for someone else, or the day is over.
 *  The day: from the later of the company made and an AI connected for the
 *  first time (connected again: not a new first day). */
function firstPostOpen(m: Milestones, n: Now, now: number): "social" | "post" | null {
  const from = [m.company, m.connected ?? n.since].filter((d): d is string => !!d).sort().at(-1);
  if (m.posted || n.client || !from || now - Date.parse(from) >= FIRST_POST_DAYS * DAY) return null;
  const step = m.social ? "post" : m.socialAsked ? null : "social";
  const later = n.later && Date.parse(n.later.until) > now ? n.later : null;
  if (!step || later?.step === step) return null;
  // "Later" to a step after it, that day: past the post already (only the last "later" is kept)
  const said = later ? Date.parse(later.until) - LATER_DAYS * DAY : 0;
  // (an idea's page comes before its post in the first hour: "later" to the page then says nothing about the post)
  const pageFirst = later?.step === "live" && !n.existing && !!m.company && said < Date.parse(m.company) + PAGE_FIRST_MS;
  const past = later && !pageFirst && !["card", "payForm", "social"].includes(later.step) && said >= Date.parse(from);
  return past ? null : step;
}

export function placeOf(m: Milestones, n: Now, o: { now?: number; waitlist?: boolean; posts?: boolean } = {}): Place {
  const now = o.now ?? Date.now();
  const paying = !!(n.paying || m.payForm || m.payReady || m.offer);
  // Voice: only in an AI with a phone app and our confirm (not ChatGPT: mcp-chatgpt.ts; not Claude Code)
  const talks = !!n.ai && VOICE_AIS.test(n.ai) && !m.voice;
  const allowed = m.allowSaid || m.allowSeen;
  const asks = !!n.help && n.help.what.startsWith("asks") && now - Date.parse(n.help.at) < 14 * DAY;
  const pick = (): [StepId | null, ...(string | undefined)[]] => {
    if (n.invited && !n.company && !n.member) return ["invite", n.invited, m.signedUp];
    if (!n.connected) return n.company || n.member || !o.waitlist ? ["connect", m.company, m.signedUp] : ["wait", m.signedUp];
    if (!m.used) return ["ask", n.since, m.connected];
    // "It asks me every time": Always allow is the fix, and with it voice
    if (talks && asks && !allowed) return ["voice", n.help!.at];
    if (!n.company) return n.member ? [null] : ["company", m.used];
    const needsCard = n.paywall && !n.card && now - Date.parse(n.paywall) < 30 * DAY;
    const halfPaid = paying && !m.payDone && !m.payReady;
    // The first post on the first day (Jan, 19 Dec 2026), once: a link to
    // connect an account made and not used, the next step comes
    const first = needsCard || halfPaid || o.posts === false ? null : firstPostOpen(m, n, now);
    // A page built and still a preview: live first, one yes, and the post has
    // its link. "Later" to it: past the post too (firstPostOpen), or the two
    // would take turns, as only the last "later" is kept. (m.live: put live
    // just now, and company_app not written yet)
    const built = !n.live && !m.live && !!n.preview && !(n.later?.step === "live" && Date.parse(n.later.until) > now);
    if (first && !built && (n.live || n.existing || !m.company || now - Date.parse(m.company) >= PAGE_FIRST_MS)) return first === "post" ? ["post", m.social, m.postProposed] : ["social", m.company, m.live];
    if (!n.live) return ["live", m.company];
    if (needsCard) return ["card", n.paywall];
    // Halfway through Stripe's form: that first
    if (halfPaid) return ["payForm", m.payForm, m.payAsked];
    // Messages to people they know (Jan, 24 Dec 2026), until 10 visitors or a
    // sign-up (or a payment): written, then once more DMS_AGAIN_DAYS on, for
    // DMS_AGAIN_FOR. Get paid waits for it (below); what they began, above,
    // doesn't. Not a client's company, not where there are no share links
    // (an edition without posts: as before, payments not held back)
    // Stripe ready already: the offer right after them, not nothing
    const dms = !m.firstTen && !m.paid && !n.client && o.posts !== false;
    const liveFrom = [m.live, m.form, m.visitor].filter((d): d is string => !!d).sort()[0];
    if (dms && !m.dms && liveFrom && now - Date.parse([liveFrom, DMS_FROM].sort()[1]) < DMS_DAYS * DAY) return ["dms", liveFrom];
    const sent = dms && m.dms ? now - Date.parse(m.dms) : -1;
    if (!m.dmsAgain && sent >= DMS_AGAIN_DAYS * DAY && sent < (DMS_AGAIN_DAYS + DMS_AGAIN_FOR) * DAY) return ["dmsAgain", m.dms];
    if (dms && m.payReady && !m.offer) return ["offer", m.payReady];
    // Daily ideas, early (Jan, 18 Dec 2026): connected, active, a page live
    // and nothing half done, for IDEAS_FIRST_DAYS from its first offer or
    // the first sign of the page (live, a form, visitors: as below), while
    // their AI calls (in the last IDEAS_FIRST_DAYS); never once a run was
    // recorded (tried or on) or they said no
    const ideasFrom = [m.ideasOffered, m.live, m.form, m.visitor].filter((d): d is string => !!d).sort()[0];
    const fresh = (d?: string) => !!d && now - Date.parse(d) < IDEAS_FIRST_DAYS * DAY;
    if (!m.ideasOn && !m.ideasTried && !n.ideasStopped && fresh(ideasFrom) && fresh(n.called)) return ["ideas", ideasFrom];
    // Get seen first (Jan, 16 Dec 2026): connect or make the accounts, then
    // the first posts (POST_DAYS at most: the rest never waits for one);
    // then the form and payments
    // (Live since the first sign of it: a site live from before it was
    // recorded has live "now", while its form or visitors say earlier)
    if (o.posts !== false && !m.social) return ["social", [m.live, m.form, m.visitor].filter(Boolean).sort()[0], m.socialAsked];
    if (o.posts !== false && m.social && !m.posted && now - Date.parse(m.social) < POST_DAYS * DAY) return ["post", m.social, m.postProposed];
    if (!m.form) return ["form", m.posted ?? m.social];
    if (m.payReady && !m.offer) return ["offer", m.payReady];
    // (after what they began: never in the middle of Stripe's form)
    if (talks && now - Date.parse(m.form) < VOICE_OFFER_DAYS * DAY) return allowed ? ["voiceConfirm", m.form, allowed] : ["voice", m.form];
    if (!m.ideasOn && !n.ideasStopped) return ["ideas", m.form, m.posted, m.offer];
    if (dms) return [null];
    // (where Stripe takes no businesses: orders another way, until that is live; a business elsewhere still has Get paid;
    // a client's company may be in another country than the founder: setupPayments for it asks)
    if (!paying && n.noStripe && !n.client) return m.order ? [null] : ["order", m.ideasOn, m.posted];
    if (!paying) return ["pay", m.ideasOn, m.posted];
    return [null];
  };
  const [step, ...dates] = pick();
  if (!step) return { step: null, since: null, stuck: false, reason: null };
  // Since the step before it was done, or they last connected or used a
  // tool, whichever came last
  const since = [...dates, n.since, n.called].filter((d): d is string => !!d).sort().at(-1) ?? null;
  // Any tool call, or a change, in the last 3 days: not stuck
  const recent = (d?: string) => !!d && now - Date.parse(d) <= 3 * DAY;
  const quiet = !recent(n.did) && !recent(n.called);
  const stuck = !!since && now - Date.parse(since) > STEPS[step].after && quiet;
  const back = !!n.seen && !!n.since && Date.parse(n.seen) - Date.parse(n.since) > 10 * 60_000;
  const said = n.help && now - Date.parse(n.help.at) < 14 * DAY ? n.help.what.split(":") : null;
  const reason =
    said ? `they said: ${HELP_SAID[said[0]] ?? said[0]}`
    : step === "ask" ? (back ? "their AI came back, no tool used: a question not answered, the connector off, or an admin" : "their AI never came back after connecting")
    : step === "wait" && !n.listed ? "never saw the waiting list: not in Jan's list"
    : n.error ? `the same error again and again: ${n.error}`
    : step === "live" && n.did ? "their AI works on it, nothing live"
    : (step === "social" || step === "post" || step === "dms") && n.live && !n.visitors ? "nobody has seen the page"
    : null;
  return { step, since, stuck, reason };
}

// ---------- Where it comes from ----------

type Row = { u: string; co?: string | null; k: string; v: string | number | null };
const iso = (v: string | number | null | undefined): string | undefined => {
  if (v === null || v === undefined || v === "") return undefined;
  const t = typeof v === "number" ? v : /^\d{4}-\d{2}-\d{2}/.test(v) ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
};
/** Objects made in Stripe that a customer can buy or pay with */
const OFFER_PATHS = ["/v1/products", "/v1/prices", "/v1/payment_links", "/v1/checkout/sessions"].map((p) => `'${p}'`).join(", ");
/** Tools that change something (mcp-tool-meta.ts), and Claude's client ids, for SQL */
const WRITES = Object.entries(TOOL_META).filter(([, t]) => !t.annotations.readOnlyHint).map(([name]) => `'${name}'`).join(", ");
const CLAUDE_IDS = CLAUDE_APP_IDS.map((id) => `'${id}'`).join(", ");
const called = (...tools: string[]) => `m.tool IN (${tools.map((t) => `'${t}'`).join(", ")})`;
const SHARE_LINKS = "shareLinks";
/** A day after an ISO time column, as ISO (for SQL) */
const DAY_ON = (col: string) => `strftime('%Y-%m-%dT%H:%M:%fZ', ${col}, '+1 day')`;

/** The tools that make a link to connect a social account */
export const SOCIAL_ASKS: readonly string[] = ["connectSocial", "socialAccountsApp", "connectUnipile", "inviteSocial"];

/** Each gives rows (u: the founder, co: the company, for what is one
 *  company's; k: what, v: when or how many). mine(x): the part of WHERE that
 *  keeps it to one person. Milestones are k = their name; what can change
 *  back starts with "=". */
function sources(mine: (col: string) => string): string[] {
  const own = `JOIN "company" c ON c.id = {t}.company_id AND c.id NOT IN (SELECT id FROM eval_company)`;
  const of = (t: string) => own.replace("{t}", t);
  const w = (col: string, rest = "1") => `WHERE ${rest}${mine(col)}`;
  // A company's calls count for its owner only when made by the owner's own
  // connection: not the previous owner's or a builder's before a handover
  const mineCall = `JOIN mcp_grant mg ON mg.id = m.grant_id AND mg.user_id = c.user_id`;
  return [
    `SELECT u.id AS u, 'signedUp' AS k, u."createdAt" AS v FROM "user" u ${w("u.id", notEvalUser("u.id"))}`,
    `SELECT g.user_id AS u, 'connected' AS k, MIN(g.created_at) AS v FROM mcp_grant g ${w("g.user_id", "g.client_id <> 'agent-trial'")} GROUP BY 1`,
    // The live connection used last, or else the newest
    `SELECT g.user_id AS u, '=grant' AS k, MAX(COALESCE(g.last_used_at, g.created_at)) || '|' || g.created_at || '|' || g.client_name AS v FROM mcp_grant g ${w("g.user_id", "g.client_id <> 'agent-trial' AND g.revoked_at IS NULL")} GROUP BY 1`,
    `SELECT g.user_id AS u, '=seen' AS k, MAX(MAX(COALESCE(g.seen_at, ''), COALESCE(g.last_used_at, ''))) AS v FROM mcp_grant g ${w("g.user_id", "g.revoked_at IS NULL")} GROUP BY 1`,
    `SELECT g.user_id AS u, 'used' AS k, MIN(m.at) AS v FROM mcp_call m JOIN mcp_grant g ON g.id = m.grant_id ${w("g.user_id")} GROUP BY 1`,
    `SELECT c.user_id AS u, c.id AS co, 'company' AS k, MIN(c.created_at) AS v FROM "company" c ${w("c.user_id", "c.id NOT IN (SELECT id FROM eval_company)")} GROUP BY 1, 2`,
    // (v: when their AI last used it, for the step of the one they work on)
    `SELECT c.user_id AS u, c.id AS co, '=company' AS k, COALESCE(c.last_used_at, c.created_at) AS v FROM "company" c ${w("c.user_id", "c.id NOT IN (SELECT id FROM eval_company)")} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, '=existing' AS k, 1 AS v FROM "company" c ${w("c.user_id", "c.method = 'existing' AND c.id NOT IN (SELECT id FROM eval_company)")}`,
    // (2: a live redirect, live too: repo-index.ts)
    `SELECT c.user_id AS u, c.id AS co, '=live' AS k, 1 AS v FROM company_app a ${of("a")} ${w("c.user_id", "a.live IN (1, 2)")} GROUP BY 1, 2`,
    // (0: only a preview)
    `SELECT c.user_id AS u, c.id AS co, '=preview' AS k, 1 AS v FROM company_app a ${of("a")} ${w("c.user_id", "a.name = 'site' AND a.live = 0")} GROUP BY 1, 2`,
    // Under another company of theirs (an agency's client: company-tree.ts)
    `SELECT c.user_id AS u, c.id AS co, '=client' AS k, 1 AS v FROM company_parent cp ${of("cp")} AND c.user_id = cp.user_id ${w("c.user_id")} GROUP BY 1, 2`,
    `SELECT l.user_id AS u, '=listed' AS k, 1 AS v FROM waitlist_contact l ${w("l.user_id")}`,
    `SELECT cm.user_id AS u, '=member' AS k, 1 AS v FROM company_member cm ${w("cm.user_id")} GROUP BY 1`,
    // An open invite to their verified address (waitlist.ts INVITES_SQL)
    `SELECT iu.id AS u, '=invited' AS k, MIN(i.created_at) AS v FROM company_invite i JOIN "user" iu ON iu.emailVerified = 1 AND i.email = lower(iu.email) ${w("iu.id", "i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > {nowMs}")} GROUP BY 1`,
    `SELECT g.user_id AS u, '=called' AS k, MAX(m.at) AS v FROM mcp_call m JOIN mcp_grant g ON g.id = m.grant_id ${w("g.user_id", "m.at > {week}")} GROUP BY 1`,
    // (one row per app name, so mostly the first company's; '': none known, the founder's only)
    `SELECT e.user_id AS u, COALESCE(e.company_id, '') AS co, 'live' AS k, MIN(e.first_at) AS v FROM funnel_event e ${w("e.user_id", "e.kind = 'site_live'")} GROUP BY 1, 2`,
    // Live, but from before it was recorded: from now on
    `SELECT c.user_id AS u, c.id AS co, 'live' AS k, 'now' AS v FROM company_app a ${of("a")} ${w("c.user_id", "a.live IN (1, 2)")} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, 'form' AS k, MIN(t.day) AS v FROM company_traffic_day t ${of("t")} ${w("c.user_id", "t.signups > 0")} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, 'form' AS k, MIN(m.at) AS v FROM mcp_call m ${of("m")} ${mineCall} ${w("c.user_id", `m.ok = 1 AND ${called("testAppWrite")}`)} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, 'visitor' AS k, MIN(t.day) AS v FROM company_traffic_day t ${of("t")} ${w("c.user_id", "t.visitors >= 2")} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, '=visitors' AS k, SUM(t.visitors) AS v FROM company_traffic_day t ${of("t")} ${w("c.user_id")} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, 'domain' AS k, MIN(d.active_at) AS v FROM custom_domain d ${of("d")} ${w("c.user_id", "d.active_at IS NOT NULL AND d.added_by IS NULL")} GROUP BY 1, 2`,
    // Daily ideas: on is the second day it ran by itself (ideas/state.ts)
    `SELECT s.user_id AS u, 'ideasOffered' AS k, s.first_offered_at AS v FROM ideas_state s ${w("s.user_id")}`,
    `SELECT s.user_id AS u, '=ideasStopped' AS k, 1 AS v FROM ideas_state s ${w("s.user_id", "s.stopped_at IS NOT NULL")}`,
    `SELECT r.user_id AS u, 'ideasTried' AS k, MIN(r.at) AS v FROM ideas_run r ${w("r.user_id")} GROUP BY 1`,
    `SELECT r.user_id AS u, 'ideasOn' AS k, MIN(r.at) AS v FROM ideas_run r ${w("r.user_id", "r.asked = 0 AND r.day > (SELECT MIN(x.day) FROM ideas_run x WHERE x.user_id = r.user_id AND x.asked = 0)")} GROUP BY 1`,
    // Orders without Stripe: that company's page put live within a week of their AI reading how
    // (mcp.ts orders_read: which company, or '' when the call named none: then any of theirs)
    `SELECT c.user_id AS u, c.id AS co, 'order' AS k, MIN(m.at) AS v FROM funnel_event e JOIN "company" c ON c.user_id = e.user_id AND e.feature IN ('', c.id) AND c.id NOT IN (SELECT id FROM eval_company)
       JOIN mcp_grant mg ON mg.user_id = e.user_id JOIN mcp_call m ON m.grant_id = mg.id AND m.company_id = c.id AND m.at >= e.first_at AND m.at <= strftime('%Y-%m-%dT%H:%M:%fZ', e.last_at, '+7 days')
       ${w("e.user_id", `e.kind = 'orders_read' AND m.ok = 1 AND (${called("promoteApp")} OR (${called("deployApp")} AND m.args LIKE '%"goLive":true%'))`)} GROUP BY 1, 2`,
    `SELECT u.id AS u, '=country' AS k, u.country AS v FROM "user" u ${w("u.id", "u.country IS NOT NULL")}`,
    // Get paid: the company's own account, or the founder's shared one (stripe-owner.ts)
    `SELECT c.user_id AS u, c.id AS co, 'payAsked' AS k, MIN(m.at) AS v FROM mcp_call m ${of("m")} ${mineCall} ${w("c.user_id", called("setupPayments", "stripeStatus"))} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, '=paying' AS k, 1 AS v FROM mcp_call m ${of("m")} ${mineCall} ${w("c.user_id", `m.ok = 1 AND ${called("setupPayments")}`)} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, 'payForm' AS k, MIN(CASE WHEN s.onboarding_for_email IS NULL THEN s.created_at ELSE s.onboarding_opened_at END) AS v FROM stripe_account s ${of("s")} ${w("c.user_id", "s.mode = 'live'")} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, 'payDone' AS k, 'now' AS v FROM stripe_account s ${of("s")} ${w("c.user_id", "s.mode = 'live' AND s.details_submitted = 1")} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, 'payReady' AS k, 'now' AS v FROM stripe_account s ${of("s")} ${w("c.user_id", "s.mode = 'live' AND s.charges_enabled = 1")} GROUP BY 1, 2`,
    `SELECT s.user_id AS u, 'payForm' AS k, s.created_at AS v FROM stripe_owner_account s ${w("s.user_id")}`,
    `SELECT s.user_id AS u, 'payDone' AS k, 'now' AS v FROM stripe_owner_account s ${w("s.user_id", "s.details_submitted = 1")}`,
    `SELECT s.user_id AS u, 'payReady' AS k, 'now' AS v FROM stripe_owner_account s ${w("s.user_id", "s.charges_enabled = 1")}`,
    `SELECT c.user_id AS u, c.id AS co, CASE l.mode WHEN 'live' THEN 'offer' ELSE 'offerTest' END AS k, MIN(l.at) AS v FROM stripe_api_log l ${of("l")} ${w("c.user_id", `l.method = 'POST' AND l.status BETWEEN 200 AND 299 AND l.path IN (${OFFER_PATHS})`)} GROUP BY 1, 2, 3`,
    `SELECT c.user_id AS u, c.id AS co, 'offer' AS k, MIN(l.created_at) AS v FROM stripe_shared_link l ${of("l")} ${w("c.user_id", "l.url IS NOT NULL")} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, 'paid' AS k, MIN(s.created_at) AS v FROM stripe_charge s ${of("s")} ${w("c.user_id", "s.mode = 'live' AND s.captured > 0")} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, 'paid' AS k, MIN(s.created_at) AS v FROM stripe_shared_charge s ${of("s")} ${w("c.user_id")} GROUP BY 1, 2`,
    // Get seen
    `SELECT c.user_id AS u, c.id AS co, 'socialAsked' AS k, MIN(m.at) AS v FROM mcp_call m ${of("m")} ${mineCall} ${w("c.user_id", called(...SOCIAL_ASKS))} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, 'socialAsked' AS k, MIN(l.created_at) AS v FROM social_connect_link l ${of("l")} ${w("c.user_id")} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, 'socialOpened' AS k, MIN(l.used_at) AS v FROM social_connect_link l ${of("l")} ${w("c.user_id", "l.used_at IS NOT NULL")} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, 'social' AS k, MIN(s.connected_at) AS v FROM social_account s ${of("s")} ${w("c.user_id")} GROUP BY 1, 2`,
    // A personal account of the owner's or a member's counts in each company it is usable in (social/personal.ts), from when the company was there
    `SELECT c.user_id AS u, c.id AS co, 'social' AS k, MIN(MAX(s.connected_at, c.created_at)) AS v FROM "company" c JOIN social_account s ON s.company_id = 'user:' || c.user_id ${w("c.user_id")} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, 'social' AS k, MIN(MAX(s.connected_at, m.created_at)) AS v FROM "company" c JOIN company_member m ON m.company_id = c.id JOIN social_account s ON s.company_id = 'user:' || m.user_id AND NOT ${SOCIALS_WAIT("m")} ${w("c.user_id")} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, 'social' AS k, MIN(s.connected_at) AS v FROM unipile_account s ${of("s")} ${w("c.user_id", "s.connected_at IS NOT NULL")} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, 'social' AS k, MIN(s.created_at) AS v FROM whatsapp_sender s ${of("s")} ${w("c.user_id", "s.status = 'ONLINE'")} GROUP BY 1, 2`,
    // Messages to people they know: the owner's links made (shareLinks with a dm-* channel, from the call's own channels:
    // messagesMade), then new ones or an ad that started a day or more on
    `SELECT c.user_id AS u, c.id AS co, 'dms' AS k, MIN(e.first_at) AS v FROM funnel_event e ${of("e")} AND c.user_id = e.user_id ${w("c.user_id", "e.kind = 'dm_links'")} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, 'dmsAgain' AS k, MIN(e.last_at) AS v FROM funnel_event e ${of("e")} AND c.user_id = e.user_id ${w("c.user_id", `e.kind = 'dm_links' AND e.last_at >= ${DAY_ON("e.first_at")}`)} GROUP BY 1, 2`,
    `SELECT c.user_id AS u, c.id AS co, 'dmsAgain' AS k, MIN(a.launched_at) AS v FROM ad_campaign a ${of("a")} JOIN funnel_event e ON e.kind = 'dm_links' AND e.user_id = c.user_id AND e.company_id = a.company_id
       ${w("c.user_id", `a.launched_at IS NOT NULL AND a.launched_at >= ${DAY_ON("e.first_at")}`)} GROUP BY 1, 2`,
    // 10 visitors (each day's, added up) or a form a person sent, live
    `SELECT c.user_id AS u, c.id AS co, 'firstTen' AS k, MIN(t.day) AS v FROM (SELECT company_id, day, signups, SUM(visitors) OVER (PARTITION BY company_id ORDER BY day) AS seen FROM company_traffic_day) t ${of("t")} ${w("c.user_id", "(t.seen >= 10 OR t.signups > 0)")} GROUP BY 1, 2`,
    // The first post out, the moment it was (firstPostOut); one from before: the company's own database, hourly
    `SELECT e.user_id AS u, COALESCE(e.company_id, '') AS co, 'posted' AS k, MIN(e.first_at) AS v FROM funnel_event e ${w("e.user_id", "e.kind = 'first_post'")} GROUP BY 1, 2`,
    // Voice: Always allow, said (STEP_SAID_PATH) or seen: 3 calls of one connection within 10 seconds
    `SELECT e.user_id AS u, 'allowSaid' AS k, e.first_at AS v FROM funnel_event e ${w("e.user_id", "e.kind = 'voice' AND e.feature = 'allow'")}`,
    // (Claude only, by proof: mcp-clients.ts; at least one of the three a change, as reads may run unasked; only this person's calls when one)
    `SELECT g.user_id AS u, 'allowSeen' AS k, MIN(m.at) AS v FROM (SELECT c.grant_id, c.at, LAG(c.at, 2) OVER win AS p,
       (c.tool IN (${WRITES})) + COALESCE(LAG(c.tool, 1) OVER win IN (${WRITES}), 0) + COALESCE(LAG(c.tool, 2) OVER win IN (${WRITES}), 0) AS changes
       FROM mcp_call c WHERE c.grant_id IN (SELECT x.id FROM mcp_grant x WHERE x.client_id IN (${CLAUDE_IDS})${mine("x.user_id")}) WINDOW win AS (PARTITION BY c.grant_id ORDER BY c.at)) m
       JOIN mcp_grant g ON g.id = m.grant_id ${w("g.user_id", "m.p IS NOT NULL AND m.changes > 0 AND (julianday(m.at) - julianday(m.p)) * 86400 <= 10")} GROUP BY 1`,
    `SELECT s.user_id AS u, 'confirmOn' AS k, MIN(s.on_at) AS v FROM confirm_in_chat s ${w("s.user_id")} GROUP BY 1`,
    `SELECT s.user_id AS u, '=confirmOn' AS k, 1 AS v FROM confirm_in_chat s ${w("s.user_id", "s.off_at IS NULL")} GROUP BY 1`,
    // What can change back
    `SELECT a.actor_id AS u, '=did' AS k, MAX(a.at) AS v FROM company_audit a ${w("a.actor_id", "a.at > {week} AND a.actor_kind = 'mcp' AND a.ok = 1")} GROUP BY 1`,
    `SELECT e.user_id AS u, '=paywall' AS k, MAX(e.last_at) AS v FROM funnel_event e ${w("e.user_id", "e.kind = 'paywall'")} GROUP BY 1`,
    `SELECT e.user_id AS u, '=card' AS k, 1 AS v FROM funnel_event e ${w("e.user_id", `e.kind = 'paywall' AND ${AUTO_CHARGE_READY_SQL("e.user_id")}`)} GROUP BY 1`,
    `SELECT e.user_id AS u, '=help' AS k, MAX(e.last_at) || '|' || e.feature AS v FROM funnel_event e ${w("e.user_id", "e.kind = 'stuck'")} GROUP BY 1`,
    `SELECT g.user_id AS u, '=error' AS k, m.tool AS v FROM mcp_call m JOIN mcp_grant g ON g.id = m.grant_id ${w("g.user_id", "m.ok = 0 AND m.error IS NOT NULL AND m.at > {day}")} GROUP BY g.user_id, m.tool, m.error HAVING COUNT(*) >= 3`
  ];
}

/** One company of theirs: the founder's own milestones (an AI connected,
 *  daily ideas, voice) with this company's, what is true of it now, its step */
export interface CompanyPlace {
  milestones: Milestones;
  now: Now;
  place: Place;
}

export interface Founder {
  id: string;
  /** All their companies together: the first time anywhere */
  milestones: Milestones;
  now: Now;
  /** The step of the company used last (company; company.last_used_at), else the founder's own (connect, make a company) */
  place: Place;
  company: string | null;
  /** Each company of their own, by id */
  companies: Map<string, CompanyPlace>;
}

/** Everyone (user: one person), from the sources and what was kept before.
 *  A source whose table isn't there (a migration not applied) is left out. */
export async function founders(env: Pick<Env, "DB" | "WAITLIST">, o: { user?: string; now?: number; posts?: Map<string, PostFacts> } = {}): Promise<Map<string, Founder>> {
  const db = env.DB;
  const now = o.now ?? Date.now();
  const at = new Date(now).toISOString();
  const list = sources((col) => (o.user ? ` AND ${col} = ?1` : "")).map((q) => q.replace("{day}", `'${new Date(now - DAY).toISOString()}'`).replace("{week}", `'${new Date(now - 7 * DAY).toISOString()}'`).replace("{nowMs}", String(now)));
  const bind = (q: string) => (o.user ? db.prepare(q).bind(o.user) : db.prepare(q));
  // In one request; a table that isn't there (a migration not applied) fails
  // them all, so then one by one, without it
  const answers: Row[][] = await db
    .batch<Row>(list.map(bind))
    .then((rs) => rs.map((r) => r.results ?? []))
    .catch(() =>
      Promise.all(
        list.map((q, i) =>
          bind(q)
            .all<Row>()
            .then((r) => r.results ?? [])
            .catch((e) => (console.error("founder step source failed", i, String((e as Error)?.message || e).slice(0, 120)), [] as Row[]))
        )
      )
    );
  const kept = await (o.user ? db.prepare(`SELECT user_id AS u, milestones AS v, companies AS c FROM founder_step WHERE user_id = ?1`).bind(o.user) : db.prepare(`SELECT user_id AS u, milestones AS v, companies AS c FROM founder_step`))
    .all<{ u: string; v: string; c: string | null }>()
    .then((r) => r.results ?? [])
    .catch(() => []);
  // "Later" on the dashboard: the first day's post then makes way
  const laters = await (o.user ? db.prepare(`SELECT user_id AS u, later_step AS step, later_until AS until FROM founder_step WHERE later_until > ?2 AND user_id = ?1`).bind(o.user, at) : db.prepare(`SELECT user_id AS u, later_step AS step, later_until AS until FROM founder_step WHERE later_until > ?1`).bind(at))
    .all<{ u: string; step: string; until: string }>()
    .then((r) => new Map((r.results ?? []).map((x) => [x.u, { step: x.step, until: x.until }])))
    .catch(() => new Map<string, { step: string; until: string }>());
  type Who = { m: Milestones; n: Now };
  const blank = (): Who => ({ m: {}, n: { connected: false, company: false, live: false, listed: false, member: false, paying: false, card: false, visitors: 0, ideasStopped: false } });
  const people = new Map<string, Who & { cos: Map<string, Who & { used?: string; made?: string }> }>();
  // Only who has an account (and no eval or trial user): the first source
  for (const r of answers[0]) people.set(r.u, { ...blank(), cos: new Map() });
  // Their companies, when each was made and last used
  for (const rows of answers) {
    for (const r of rows) {
      const cos = r.co && (r.k === "=company" || r.k === "company") ? people.get(r.u)?.cos : undefined;
      if (!cos) continue;
      const c = cos.get(r.co!) ?? cos.set(r.co!, blank()).get(r.co!)!;
      if (r.k === "=company") c.used = iso(r.v);
      else c.made = iso(r.v);
    }
  }
  const merge = (m: Milestones, json: unknown) => {
    for (const [k, v] of Object.entries(json && typeof json === "object" ? json : {})) if (MILESTONES.includes(k as Milestone) && typeof v === "string") m[k as Milestone] = v;
  };
  for (const r of kept) {
    const p = people.get(r.u);
    if (!p) continue;
    try {
      merge(p.m, JSON.parse(r.v));
      const each = r.c ? JSON.parse(r.c) : null;
      if (each) for (const [id, c] of p.cos) merge(c.m, each[id]?.m);
      else {
        // Kept from before steps were per company (0170): their first company's
        const oldest = [...p.cos.values()].sort((a, b) => (a.made ?? "").localeCompare(b.made ?? ""))[0];
        if (oldest) merge(oldest.m, JSON.parse(r.v));
      }
    } catch {}
  }
  const first = (m: Milestones, k: Milestone, v: string | undefined) => {
    if (v && (!m[k] || v < m[k]!)) m[k] = v;
  };
  const apply = ({ m, n }: Who, r: Row) => {
    if (!r.k.startsWith("=")) {
      // "now": true now, no date known: the first hour we saw it
      if (r.v === "now") m[r.k as Milestone] ??= at;
      else first(m, r.k as Milestone, iso(r.v));
      return;
    }
    const [a = "", b = "", ...c] = String(r.v).split("|");
    if (r.k === "=grant") (n.connected = true), (n.since = iso(b)), (n.ai = c.join("|").slice(0, 40));
    else if (r.k === "=seen") n.seen = iso(r.v);
    else if (r.k === "=company") n.company = true;
    else if (r.k === "=live") n.live = true;
    else if (r.k === "=preview") n.preview = true;
    else if (r.k === "=existing") n.existing = true;
    else if (r.k === "=client") n.client = true;
    else if (r.k === "=paying") n.paying = true;
    else if (r.k === "=country") n.noStripe = noStripeIn(String(r.v));
    else if (r.k === "=listed") n.listed = true;
    else if (r.k === "=member") n.member = true;
    else if (r.k === "=invited") n.invited = iso(r.v);
    else if (r.k === "=called") n.called = iso(r.v);
    else if (r.k === "=confirmOn") n.confirmOn = true;
    else if (r.k === "=visitors") n.visitors += Number(r.v) || 0;
    else if (r.k === "=ideasStopped") n.ideasStopped = true;
    else if (r.k === "=did") n.did = iso(r.v);
    else if (r.k === "=paywall") n.paywall = iso(r.v);
    else if (r.k === "=card") n.card = true;
    else if (r.k === "=help") n.help = { what: b, at: a };
    else if (r.k === "=error") n.error = String(r.v).slice(0, 40);
  };
  // The founder's own rows count in each company of theirs; a company's, in that one
  for (const rows of answers) {
    for (const r of rows) {
      const p = people.get(r.u);
      if (!p || r.v === null) continue;
      apply(p, r);
      if (typeof r.co !== "string") for (const c of p.cos.values()) apply(c, r);
      else if (p.cos.has(r.co)) apply(p.cos.get(r.co)!, r);
    }
  }
  const place = ({ m, n }: Who, posts: (PostFacts | undefined)[]) => {
    for (const f of posts) if (f) first(m, "postProposed", iso(f.proposedAt)), first(m, "posted", iso(f.postedAt));
    // A later one means the ones it can't be without, also where we didn't see them
    if (m.social) first(m, "socialOpened", m.social), first(m, "socialAsked", m.social);
    if (m.payForm) first(m, "payAsked", m.payForm);
    // 10 visitors or a sign-up from days company_traffic_day no longer
    // keeps: a day with visitors, or a form, before them is past the goal
    // (a page live long ago doesn't go back to the messages)
    const gone = trafficKeptFrom(now);
    first(m, "firstTen", [m.visitor, m.form].filter((d): d is string => !!d && d < gone).sort()[0]);
    // Ready for voice: both halves (the later of the two), while the switch is on
    const allow = [m.allowSaid, m.allowSeen].filter((d): d is string => !!d).sort()[0];
    if (allow && m.confirmOn && n.confirmOn) first(m, "voice", [allow, m.confirmOn].sort()[1]);
    return placeOf(m, n, { now, waitlist: waitlistOn(env) });
  };
  const out = new Map<string, Founder>();
  for (const [id, p] of people) {
    // The founder's own, also what only the kept row still has (mcp_call forgets after 30 days)
    for (const c of p.cos.values()) for (const k of OWN) first(c.m, k, p.m[k]);
    const later = laters.get(id);
    if (later) for (const w of [p, ...p.cos.values()]) w.n.later = later;
    const companies = new Map<string, CompanyPlace>([...p.cos].map(([co, c]) => [co, { milestones: c.m, now: c.n, place: place(c, [o.posts?.get(co)]) }]));
    const founderPlace = place(p, [...p.cos.keys()].map((co) => o.posts?.get(co)));
    // The company they work on: the one used last (company.last_used_at, which any member's call or a dashboard visit sets too)
    const company = [...p.cos].sort(([, a], [, b]) => (b.used ?? "").localeCompare(a.used ?? ""))[0]?.[0] ?? null;
    out.set(id, { id, milestones: p.m, now: p.n, place: company ? companies.get(company)!.place : founderPlace, company, companies });
  }
  return out;
}

/** How long "later" on the dashboard hides a step */
export const LATER_DAYS = 21;
/** The dashboard waits this long for the step, then shows none */
const DASHBOARD_WAIT_MS = 1500;

/** The dashboard's step: the hourly run's row (one query), or, for who has
 *  none yet (or a company that is newer), worked out now; none while they
 *  said "later" to it, or when it can't be read in time. At most an hour
 *  behind. company: that company's step (theirs: a member's has none);
 *  without: the one of the company they work on. */
export async function dashboardStep(env: Pick<Env, "DB" | "WAITLIST">, userId: string, now = Date.now(), company?: string): Promise<StepId | null> {
  return (await dashboardPlace(env, userId, now, company))?.step ?? null;
}

/** The same, with its milestones (Get paid: something to buy yet?) and the
 *  company it is about; null: not read in time */
export async function dashboardPlace(env: Pick<Env, "DB" | "WAITLIST">, userId: string, now = Date.now(), company?: string): Promise<{ step: StepId | null; milestones: Milestones; company: string | null; hidden?: StepId | null } | null> {
  const read = async () => {
    const row = await env.DB.prepare(`SELECT step, milestones, company_id, companies, later_step, later_until FROM founder_step WHERE user_id = ?`).bind(userId).first<{ step: string | null; milestones: string; company_id: string | null; companies: string | null; later_step: string | null; later_until: string | null }>();
    let kept: { step: string | null; m: Milestones; company: string | null } | undefined;
    if (row) try {
      if (!company) kept = { step: row.step, m: JSON.parse(row.milestones), company: row.company_id };
      else if (row.companies) { const c = JSON.parse(row.companies)[company]; if (c) kept = { step: c.step ?? null, m: c.m ?? {}, company }; }
    } catch {}
    const f = kept ? null : await founderNow(env, userId, now);
    const fresh = company ? f?.companies.get(company) : f;
    const step = kept ? kept.step : fresh?.place.step ?? null;
    const shown = step && stepOfId(step) && !(row?.later_step === step && row.later_until && Date.parse(row.later_until) > now) ? (step as StepId) : null;
    // hidden: the step they said "later" to (the setup plan passes it over, and a guard stays one: setup-plan.ts)
    return { step: shown, milestones: kept?.m ?? fresh?.milestones ?? {}, company: kept ? kept.company : company ? (fresh ? company : null) : f?.company ?? null, hidden: !shown && step && stepOfId(step) ? (step as StepId) : null };
  };
  return inTime(read);
}

/** A step about one of several companies: the message to their AI names it */
export function forCompany(s: Step | null, name: string | null | undefined): Step | null {
  return s?.button && name && "say" in s.button ? { ...s, button: { ...s.button, say: s.button.say.replace(ASK_PREFIX, `${ASK_PREFIX}for ${name}, `) } } : s;
}

/** read's answer, or null when it fails or takes longer than waitMs */
export async function inTime<T>(read: () => Promise<T>, waitMs = DASHBOARD_WAIT_MS): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    read().catch((e) => (console.error("founder step not read", String(e).slice(0, 120)), null)),
    new Promise<null>((ok) => (timer = setTimeout(() => (console.error("founder step not read in time"), ok(null)), waitMs)))
  ]).finally(() => clearTimeout(timer));
}

/** The step as the founder's own AI gets it (mcp.ts nextStep): the
 *  dashboard's line, and what a yes means: the button's message (the
 *  founder's words to their AI) or the page to open. How to offer it: the
 *  server instructions (mcp.ts NEXT_STEP_LINE). */
export interface AiStep {
  /** setup:<item>: an item of the company's setup plan that is no step here (setup-plan.ts planAiStep, /mcp/latest) */
  id: StepId | `setup:${string}`;
  /** The dashboard's Next line, to the founder */
  next: string;
  /** Their yes: what they'd ask you, in their words */
  yes?: string;
  /** Their yes: the page they open (absolute) */
  link?: string;
  /** What their messages to people they know brought so far (withMessages) */
  messages?: { since: string; links: Record<string, { visits: number; signups: number }>; goal: string; say: string };
}

/** A step as the AI gets it (pure: the eval uses it too); none for a step
 *  with nothing in it for the AI to offer (a wait, an invite), or, on
 *  ChatGPT, one that needs a card or our Stripe tools. Daily ideas: its own
 *  line for the AI (Step.ai) */
export function aiStepOf(id: StepId, o: { origin: string; chatgpt?: boolean }): AiStep | null {
  if (o.chatgpt && (id === "card" || PAID_STEPS.includes(id))) return null;
  const s: Step = STEPS[id];
  if (s.ai) return { id, ...s.ai };
  if (!s.next || !s.button) return null;
  return { id, next: s.next, ...("say" in s.button ? { yes: s.button.say.replace(ASK_PREFIX, "") } : { link: new URL(s.button.href, o.origin).href }) };
}

/** A company's step without the two about posts, for an edition that has
 *  none (mcp/editions.ts); the dashboard keeps its own. Worked out now */
export async function stepPastPosts(env: Pick<Env, "DB" | "WAITLIST">, userId: string, companyId: string, now = Date.now()): Promise<StepId | null> {
  const f = await founderNow(env, userId, now);
  const c = f?.companies.get(companyId);
  const step = c ? placeOf(c.milestones, c.now, { now, waitlist: waitlistOn(env), posts: false }).step : null;
  const later = c?.now.later;
  return later?.step === step && Date.parse(later?.until ?? "") > now ? null : step;
}

/** "Later" on the dashboard: that step hidden for LATER_DAYS */
export async function stepLater(db: D1Database, userId: string, step: string, now = Date.now()): Promise<boolean> {
  if (!stepOfId(step)) return false;
  const at = new Date(now).toISOString();
  await db
    .prepare(
      `INSERT INTO founder_step (user_id, step, later_step, later_until, updated_at) VALUES (?1, ?2, ?2, ?3, ?4)
       ON CONFLICT(user_id) DO UPDATE SET later_step = excluded.later_step, later_until = excluded.later_until`
    )
    .bind(userId, step, new Date(now + LATER_DAYS * DAY).toISOString(), at)
    .run();
  return true;
}

/** One person's kept step made again now (after an answer of theirs on the
 *  dashboard), so the dashboard moves on without waiting for the hour */
export async function refreshStep(env: Pick<Env, "DB" | "WAITLIST">, userId: string, now = Date.now()): Promise<void> {
  const f = (await founders(env, { user: userId, now }))?.get(userId);
  if (f) await keepStep(env.DB, f, now);
}

/** The same for a company's owner, whoever changed it (an admin who connected
 *  its account), and for one more person. Never throws. */
export async function refreshOwner(env: Pick<Env, "DB" | "WAITLIST">, companyId: string | null, also: string | null = null): Promise<void> {
  try {
    const c = companyId ? await env.DB.prepare(`SELECT user_id AS u FROM "company" WHERE id = ?`).bind(companyId).first<{ u: string }>() : null;
    for (const u of new Set([c?.u, also])) if (u) await refreshStep(env, u);
  } catch (e) {
    console.error("step not refreshed", String(e).slice(0, 120));
  }
}

/** Is the first day's post still open in this company (without: the one used
 *  last)? Then nothing else is offered beside it: the daily ideas' offer
 *  (mcp.ts) waits for it. One small query for everyone past their first day.
 *  Never throws; false when it can't be read in time. */
export async function firstPostWaits(env: Pick<Env, "DB" | "WAITLIST">, userId: string, company?: string | null, now = Date.now()): Promise<boolean> {
  const read = async () => {
    const day = new Date(now - FIRST_POST_DAYS * DAY).toISOString();
    const r = await env.DB.prepare(
      `SELECT EXISTS (SELECT 1 FROM "company" WHERE user_id = ?1 AND created_at > ?2) OR COALESCE((SELECT MIN(created_at) FROM mcp_grant WHERE user_id = ?1 AND client_id <> 'agent-trial'), '') > ?2 AS early`
    )
      .bind(userId, day)
      .first<{ early: number }>();
    if (!r?.early) return false;
    const f = await founderNow(env, userId, now);
    const c = f?.companies.get(company || f.company || "");
    return !!c && !!firstPostOpen(c.milestones, c.now, now);
  };
  return (await inTime(read)) ?? false;
}

/** A post just went out from the company (social.ts publishPost): its first
 *  one is kept with the owner and their step made again, so the dashboard
 *  and their AI move on now, not at the next hourly run. Never throws. */
export async function firstPostOut(env: Pick<Env, "DB" | "WAITLIST">, companyId: string, now = Date.now()): Promise<void> {
  const c = await env.DB.prepare(`SELECT c.user_id AS u FROM "company" c WHERE c.id = ?1 AND NOT EXISTS (SELECT 1 FROM funnel_event e WHERE e.user_id = c.user_id AND e.kind = 'first_post' AND e.feature = ?1)`)
    .bind(companyId)
    .first<{ u: string }>()
    .catch(() => null);
  if (!c?.u) return;
  await recordFunnel(env.DB, c.u, "first_post", { feature: companyId, companyId, at: new Date(now).toISOString() });
  await inTime(() => refreshStep(env, c.u, now));
}

/** One person's place and milestones, as worked out now, over their kept
 *  row (none yet: the hourly run makes it) */
export async function keepStep(db: D1Database, f: Founder, now = Date.now()): Promise<void> {
  const p = f.place;
  await db
    .prepare(`UPDATE founder_step SET step = ?, since = ?, reason = ?, stuck = ?, milestones = ?, company_id = ?, companies = ?, updated_at = ? WHERE user_id = ?`)
    .bind(p.step, p.since, p.reason, p.stuck ? 1 : 0, JSON.stringify(keptJson(f.milestones)), f.company, companiesJson(f), new Date(now).toISOString(), f.id)
    .run();
}

/** Milestones as kept: in MILESTONES' order, only what happened */
const keptJson = (m: Milestones, leaveOut: readonly Milestone[] = []) => Object.fromEntries(MILESTONES.filter((k) => m[k] && !leaveOut.includes(k)).map((k) => [k, m[k]]));
/** founder_step.companies: each company's step and its own milestones (the founder's: milestones) */
const companiesJson = (f: Founder) => JSON.stringify(Object.fromEntries([...f.companies].map(([id, c]) => [id, { step: c.place.step, m: keptJson(c.milestones, OWN) }])));

/** A company's milestones as the hourly row keeps them: the founder's own
 *  (OWN) with that company's; null when the row can't be read */
export function keptMilestones(row: { milestones: string | null; companies: string | null }, companyId: string): Milestones | null {
  try {
    const own = JSON.parse(row.milestones || "{}") as Milestones;
    const mine = (row.companies ? (JSON.parse(row.companies) as Record<string, { m?: Milestones } | undefined>)[companyId]?.m : undefined) ?? {};
    return { ...Object.fromEntries(OWN.filter((k) => own[k]).map((k) => [k, own[k]])), ...mine };
  } catch {
    return null;
  }
}

/** One person, now: their step and milestones; null: it can't be read */
export const founderNow = async (env: Pick<Env, "DB" | "WAITLIST">, userId: string, now = Date.now()): Promise<Founder | null> =>
  (await founders(env, { user: userId, now }).catch((e) => (console.error("founder step not read", String(e).slice(0, 120)), null)))?.get(userId) ?? null;
export const placeNow = async (env: Pick<Env, "DB" | "WAITLIST">, userId: string): Promise<Place | null> => (await founderNow(env, userId))?.place ?? null;

/** Steps whose button is Get paid's: the dashboard shows no second one */
export const PAID_STEPS: readonly StepId[] = ["pay", "payForm", "offer"];
/** Steps done with a connected social account */
export const SEEN_STEPS: readonly StepId[] = ["social", "post"];
/** Steps with share links (socialMedia shareLinks): an edition without posts skips them too (stepPastPosts) */
export const DM_STEPS: readonly StepId[] = ["dms", "dmsAgain"];

/** A call that made the links for messages (milestone dms, dmsAgain): the step moves on */
export const dmLinks = (tool: string, args: unknown): boolean =>
  tool === SHARE_LINKS && Array.isArray((args as { channels?: unknown } | null)?.channels) && (args as { channels: unknown[] }).channels.some((c) => typeof c === "string" && c.trim().toLowerCase().startsWith(DM_PREFIX));

/** The owner's own AI made the links for messages (dmLinks): kept for the
 *  milestones dms and dmsAgain (first and last time, per company). Never throws */
export const messagesMade = (db: D1Database, userId: string, companyId: string, at: string): Promise<void> => recordFunnel(db, userId, "dm_links", { feature: companyId, companyId, at });

/** The messages are out, under 10 visitors and no sign-up, for as long as their visits are counted */
const messagesOpen = (m: Milestones, now: number) => !!m.dms && !m.firstTen && !m.paid && now - Date.parse(m.dms) < MESSAGE_DAYS * DAY;

/** A step for their AI with what the messages brought (the company's
 *  object: funnelFacts), while they are out and the goal isn't reached;
 *  as it was when that can't be read in time */
export async function withMessages(env: Pick<Env, "DB" | "COMPANY_DO">, step: AiStep, m: Milestones, companyId: string, now = Date.now()): Promise<AiStep> {
  if (!messagesOpen(m, now)) return step;
  const f = await inTime(() => (companyDo(env, companyId) as unknown as { funnelFacts(): Promise<CompanyFacts> }).funnelFacts());
  return f?.messages ? { ...step, messages: messagesOf(f.messages, m.dms!) } : step;
}

/** What the messages brought, as their AI gets it */
export function messagesOf(counts: Record<string, { clicks: number; signups: number }>, since: string): NonNullable<AiStep["messages"]> {
  return {
    since: since.slice(0, 10),
    links: Object.fromEntries(Object.entries(counts).map(([ref, c]) => [ref, { visits: c.clicks, signups: c.signups }])),
    goal: "ten visitors or a first sign-up",
    say: "Once in this chat, before the question: in one line, what each message brought (visits and sign-ups per link, these numbers only)."
  };
}

/** Each company of theirs whose messages are out, under the goal: when they were made (the hourly row) */
export async function messagesOut(db: D1Database, userId: string, now = Date.now()): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  try {
    const row = await db.prepare(`SELECT companies FROM founder_step WHERE user_id = ?`).bind(userId).first<{ companies: string | null }>();
    for (const [id, c] of Object.entries((JSON.parse(row?.companies || "{}") ?? {}) as Record<string, { m?: Milestones }>)) if (c?.m && messagesOpen(c.m, now)) out.set(id, c.m.dms!);
  } catch {}
  return out;
}

// ---------- Setup: what a company still needs, each until it is done ----------
//
// Jan, 16 Dec 2026: every chat about a company reminds the founder once of
// the setup still open there, so payments and socials are one click away
// right after their first message. From the milestones above, nothing new
// tracked: the founder's own AI gets it in its instructions and whoami
// (mcp.ts SETUP_LINE), the founder a page with a button for each (/connect:
// connect-setup.ts). Per company where the milestone is (payments,
// socials), the founder's own for daily ideas and voice.

/** The page with a button for each (connect-setup.ts): ?company=<slug> */
export const SETUP_PATH = "/connect";
export const SETUP_ITEMS = ["pay", "social", "ideas", "voice"] as const;
export type SetupItem = (typeof SETUP_ITEMS)[number];
/** Each as the founder's AI says it */
export const SETUP_WORDS: Record<SetupItem, string> = {
  pay: "taking payments (Stripe)",
  social: "a social account",
  ideas: "daily ideas",
  voice: "voice from the phone (Always allow, Confirm in the chat)"
};

export interface SetupFacts {
  /** The founder's own milestones and this company's */
  m: Milestones;
  /** "Confirm in the chat" is on now */
  confirmOn: boolean;
  /** They turned the daily ideas off: not asked again */
  ideasStopped: boolean;
}

/** What is open, in SETUP_ITEMS' order. Payments: until Stripe takes them
 *  (payReady); socials: until one is connected; daily ideas: until they ran
 *  by themselves (ideasOn), or never once turned off; voice: Always allow
 *  seen (3 calls in 10 s; their word for it doesn't count) and Confirm in
 *  the chat on now, only where it applies (voice: Claude), as payments
 *  (pay: not on ChatGPT, as aiStepOf). Pure: the checks use it too. */
export function setupOpen(f: SetupFacts, o: { voice: boolean; pay: boolean }): SetupItem[] {
  const open: Record<SetupItem, boolean> = {
    pay: o.pay && !f.m.payReady,
    social: !f.m.social,
    ideas: !f.m.ideasOn && !f.ideasStopped,
    voice: o.voice && !(f.m.allowSeen && f.confirmOn)
  };
  return SETUP_ITEMS.filter((k) => open[k]);
}

/** The setup facts of one company of theirs, from what was just worked out */
export const setupFactsOf = (f: Founder, companyId: string): SetupFacts | null => {
  const c = f.companies.get(companyId);
  return c ? { m: c.milestones, confirmOn: !!c.now.confirmOn, ideasStopped: c.now.ideasStopped } : null;
};

export interface Setup {
  /** The company it is about (theirs) */
  company: { id: string; slug: string; name: string };
  open: SetupItem[];
  /** The page, absolute */
  link: string;
}

export const setupLink = (origin: string, slug: string): string => `${origin}${SETUP_PATH}?company=${encodeURIComponent(slug)}`;

/** What is still open in a company the founder owns (company: its id;
 *  without: the one used last), for their AI: the hourly row (one query),
 *  worked out now when it has none of this company yet. null: not theirs,
 *  none, or not read in time (waitMs). */
export async function setupOf(env: Pick<Env, "DB" | "WAITLIST">, userId: string, o: { company?: string | null; origin: string; voice: boolean; pay: boolean; waitMs?: number }): Promise<Setup | null> {
  const read = async (): Promise<Setup | null> => {
    const row = await env.DB.prepare(`SELECT milestones, company_id, companies FROM founder_step WHERE user_id = ?`).bind(userId).first<{ milestones: string; company_id: string | null; companies: string | null }>();
    const id = o.company || row?.company_id;
    if (!id) return null;
    const co = await env.DB.prepare(
      `SELECT c.id, c.slug, c.name, EXISTS (SELECT 1 FROM confirm_in_chat s WHERE s.user_id = ?2 AND s.off_at IS NULL) AS confirm_on,
         EXISTS (SELECT 1 FROM ideas_state s WHERE s.user_id = ?2 AND s.stopped_at IS NOT NULL) AS stopped,
         EXISTS (SELECT 1 FROM company_parent cp WHERE cp.company_id = c.id AND cp.user_id = ?2) AS client,
         (SELECT u.country FROM "user" u WHERE u.id = ?2) AS country
       FROM "company" c WHERE c.id = ?1 AND c.user_id = ?2`
    )
      .bind(id, userId)
      .first<{ id: string; slug: string; name: string; confirm_on: number; stopped: number; client: number; country: string | null }>();
    if (!co?.slug) return null;
    let facts: SetupFacts | null = null;
    // Payments begun (a card that waits, or Stripe's form), for a country they named
    let begun = false;
    try {
      const kept = row?.companies ? (JSON.parse(row.companies)[co.id] as { step?: string | null; m?: Milestones } | undefined) : undefined;
      begun = kept?.step === "payForm";
      // (a row that can't be read: founderNow, below)
      const m = kept?.m && row ? keptMilestones(row, co.id) : null;
      if (m) facts = { m, confirmOn: !!co.confirm_on, ideasStopped: !!co.stopped };
    } catch {}
    if (!facts) {
      const f = await founderNow(env, userId);
      facts = f ? setupFactsOf(f, co.id) : null;
      begun = f?.companies.get(co.id)?.now.paying ?? false;
    }
    // Where Stripe takes no businesses, payments aren't open setup, unless they began them for another country (or it's a client's company)
    const pay = o.pay && (!noStripeIn(co.country) || !!co.client || begun || !!facts?.m.payForm);
    return facts ? { company: { id: co.id, slug: co.slug, name: co.name }, open: setupOpen(facts, { voice: o.voice, pay }), link: setupLink(o.origin, co.slug) } : null;
  };
  return inTime(read, o.waitMs);
}

// ---------- Posts: in the company's own database ----------

export interface PostFacts {
  proposedAt?: string | null;
  postedAt?: string | null;
}
/** Companies asked in a run: the ones used last */
const ASK_COMPANIES = 50;

/** The first post proposed and the first one out, per company: asked of the
 *  companies that connected a social or added a card (their cards are in
 *  their own database). */
async function readPostFacts(env: Pick<Env, "DB" | "COMPANY_DO">): Promise<Map<string, PostFacts>> {
  const { results } = await env.DB.prepare(
    `SELECT c.id FROM "company" c WHERE c.id NOT IN (SELECT id FROM eval_company) AND (c.id IN (SELECT company_id FROM social_account) OR c.id IN (SELECT company_id FROM unipile_account)
       OR c.id IN (SELECT m.company_id FROM mcp_call m WHERE ${called("requestApproval", "proposeCard")}))
     ORDER BY COALESCE(c.last_used_at, c.created_at) DESC LIMIT ${ASK_COMPANIES}`
  ).all<{ id: string }>();
  const out = new Map<string, PostFacts>();
  await Promise.all(
    (results ?? []).map(async (c) => {
      const f = await (companyDo(env, c.id) as unknown as { funnelFacts(): Promise<CompanyFacts> }).funnelFacts().catch(() => null);
      if (f) out.set(c.id, { proposedAt: f.postAt, postedAt: f.postedAt });
    })
  );
  return out;
}

// ---------- The hourly run ----------

/** Rows written at once */
const BATCH = 50;
/** Kept this long after the last sign of life (the privacy page says so) */
export const KEEP_DAYS = 365;

/** Signs of life in the last KEEP_DAYS: a milestone, a contact, a tool
 *  call or change; or what is there now (a live page, a connected AI) */
export function alive(f: Pick<Founder, "milestones" | "now">, now: number): boolean {
  if (f.now.live || f.now.connected) return true;
  const last = [...Object.values(f.milestones), f.now.seen, f.now.called, f.now.did].filter((d): d is string => !!d).sort().at(-1);
  return !!last && now - Date.parse(last) <= KEEP_DAYS * DAY;
}

/** Everyone's place, kept. Only rows that changed are written. */
export async function founderStepTick(env: Pick<Env, "DB" | "WAITLIST" | "COMPANY_DO">, now = Date.now()): Promise<{ people: number; stuck: number; written: number; dropped: number }> {
  const posts = await readPostFacts(env).catch(() => undefined);
  const all = await founders(env, { now, posts });
  const before = new Map(
    ((await env.DB.prepare(`SELECT user_id, step, since, reason, stuck, milestones, company_id, companies FROM founder_step`).all<{ user_id: string; step: string | null; since: string | null; reason: string | null; stuck: number; milestones: string; company_id: string | null; companies: string | null }>()).results ?? []).map((r) => [r.user_id, r])
  );
  const at = new Date(now).toISOString();
  const writes: D1PreparedStatement[] = [];
  let stuck = 0;
  let dropped = 0;
  for (const f of all.values()) {
    const { place } = f;
    // A year without a sign of life, and no live page or connected AI: not kept
    if (!alive(f, now)) {
      if (before.has(f.id)) writes.push(env.DB.prepare(`DELETE FROM founder_step WHERE user_id = ?`).bind(f.id)), dropped++;
      continue;
    }
    if (place.stuck) stuck++;
    const milestones = JSON.stringify(keptJson(f.milestones));
    const companies = companiesJson(f);
    const b = before.get(f.id);
    if (b && b.step === place.step && b.since === place.since && b.reason === place.reason && !!b.stuck === place.stuck && b.milestones === milestones && b.company_id === f.company && b.companies === companies) continue;
    // (only for who still has an account: one deleted meanwhile doesn't come back)
    writes.push(
      env.DB.prepare(
        `INSERT INTO founder_step (user_id, step, since, reason, stuck, milestones, company_id, companies, updated_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 WHERE EXISTS (SELECT 1 FROM "user" WHERE id = ?1)
         ON CONFLICT(user_id) DO UPDATE SET step = excluded.step, since = excluded.since, reason = excluded.reason, stuck = excluded.stuck, milestones = excluded.milestones, company_id = excluded.company_id, companies = excluded.companies, updated_at = excluded.updated_at`
      ).bind(f.id, place.step, place.since, place.reason, place.stuck ? 1 : 0, milestones, f.company, companies, at)
    );
  }
  for (let i = 0; i < writes.length; i += BATCH) await env.DB.batch(writes.slice(i, i + BATCH));
  return { people: all.size, stuck, written: writes.length - dropped, dropped };
}

// ---------- The report (/admin/stuck) ----------

export interface StuckRow {
  id: string;
  email: string | null;
  name: string | null;
  step: StepId | null;
  since: string | null;
  stuck: boolean;
  reason: string | null;
  ai: string | null;
  milestones: Milestones;
  /** The company of their step (the one used last), and its setup plan's next item (setup-plan.ts; adminStuckResponse adds it) */
  company?: { id: string; user_id: string } | null;
  planNext?: string | null;
}
export interface StuckReport {
  /** The last hourly run, ISO; null: it never ran */
  at: string | null;
  /** Milestone: how many people, all time, and of who signed up in the last 30 days */
  totals: Record<Milestone, { all: number; recent: number }>;
  people: { all: number; recent: number };
  /** Who shows: a sign of life in the last 30 days. Stuck first, the longest on top */
  rows: StuckRow[];
  /** "Still stuck?" on /help, last 30 days: stop:ai and how often (signed in or not) */
  help: { what: string; n: number }[];
}

/** leaveOut: our own addresses (our-emails.ts), lowercase */
export async function stuckReport(db: D1Database, leaveOut: string[] = [], now = Date.now()): Promise<StuckReport> {
  const from = new Date(now - 30 * DAY).toISOString();
  const { results } = await db
    .prepare(
      `SELECT s.*, u.email, u.name, (SELECT g.client_name FROM mcp_grant g WHERE g.user_id = s.user_id AND g.revoked_at IS NULL ORDER BY COALESCE(g.last_used_at, g.created_at) DESC LIMIT 1) AS ai
         FROM founder_step s JOIN "user" u ON u.id = s.user_id WHERE ${notEvalUser("s.user_id")}`
    )
    .all<{ user_id: string; email: string | null; name: string | null; step: string | null; since: string | null; reason: string | null; stuck: number; milestones: string; updated_at: string; ai: string | null; company_id: string | null }>();
  const totals = Object.fromEntries(MILESTONES.map((k) => [k, { all: 0, recent: 0 }])) as StuckReport["totals"];
  const people = { all: 0, recent: 0 };
  const rows: StuckRow[] = [];
  let at: string | null = null;
  for (const r of results ?? []) {
    if (!at || r.updated_at > at) at = r.updated_at;
    if (leaveOut.includes(String(r.email || "").toLowerCase())) continue;
    let m: Milestones = {};
    try {
      m = JSON.parse(r.milestones);
    } catch {}
    const recent = !!m.signedUp && m.signedUp >= from;
    people.all++;
    if (recent) people.recent++;
    for (const k of MILESTONES) if (m[k]) totals[k].all++, recent && totals[k].recent++;
    if (Object.values(m).some((d) => d! >= from)) rows.push({ id: r.user_id, email: r.email, name: r.name, step: stepOfId(r.step) ? (r.step as StepId) : null, since: r.since, stuck: !!r.stuck, reason: r.reason, ai: r.ai, milestones: m, company: r.company_id ? { id: r.company_id, user_id: r.user_id } : null });
  }
  rows.sort((a, b) => Number(b.stuck) - Number(a.stuck) || (a.since ?? "9").localeCompare(b.since ?? "9"));
  const help = ((await db.prepare(`SELECT detail AS what, SUM(n) AS n FROM start_count WHERE step = 'stuck' AND day >= ? GROUP BY detail ORDER BY n DESC`).bind(from.slice(0, 10)).all<{ what: string; n: number }>().catch(() => ({ results: [] }))).results ?? []).map((h) => ({ what: h.what, n: Number(h.n) }));
  return { at, totals, people, rows, help };
}
